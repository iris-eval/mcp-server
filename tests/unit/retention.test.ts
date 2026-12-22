/*
 * The retention sweep runs at boot AND on a timer; the timer never keeps
 * the process alive; both paths are one function. After a sweep that
 * deleted rows it asks the store to rewrite the file, and its line says
 * what the rewrite did or why it did not run (#758).
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { runRetentionSweep, scheduleRetentionSweep } from '../../src/retention.js';
import { defaultConfig } from '../../src/config/defaults.js';
import type { FileRewrite, IStorageAdapter } from '../../src/types/query.js';

const REWRITTEN: FileRewrite = { rewritten: true, ms: 420, bytesBefore: 12.4 * 2 ** 20, bytesAfter: 11.9 * 2 ** 20, on: 'worker', logEmptied: true };

function fakeStorage(traces = 2, evals = 1, kept: { runId: string; traces: number; evaluations: number } | null = null, rewrite: () => Promise<FileRewrite> = async () => REWRITTEN) {
  return {
    deleteTracesOlderThan: vi.fn(async () => traces),
    deleteEvalResultsOlderThan: vi.fn(async () => evals),
    keptPastRetention: vi.fn(async () => kept),
    checkpoint: vi.fn(async () => undefined),
    rewriteFile: vi.fn(rewrite),
  } as unknown as IStorageAdapter & {
    deleteTracesOlderThan: ReturnType<typeof vi.fn>;
    deleteEvalResultsOlderThan: ReturnType<typeof vi.fn>;
    checkpoint: ReturnType<typeof vi.fn>;
    rewriteFile: ReturnType<typeof vi.fn>;
  };
}
const logger = { info: vi.fn(), warn: vi.fn() };

describe('retention', () => {
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => vi.useRealTimers());

  it('the shipped default sweeps every 24 hours, and rewrites a file of up to 64 MB after a sweep that deleted rows', () => {
    expect(defaultConfig.retention.sweepIntervalHours).toBe(24);
    expect(defaultConfig.retention.days).toBe(30);
    expect(defaultConfig.retention.rewriteAfterSweep).toBe(true);
    expect(defaultConfig.retention.rewriteMaxMB).toBe(64);
  });

  it('one sweep deletes traces and evaluations older than the window and checkpoints when anything went', async () => {
    const storage = fakeStorage();
    const out = await runRetentionSweep(storage, defaultConfig, logger);
    expect(out).toEqual({ deletedTraces: 2, deletedEvals: 1, deletedBackups: 0, kept: null, rewrite: REWRITTEN });
    expect(storage.deleteTracesOlderThan).toHaveBeenCalledWith(expect.anything(), 30);
    expect(storage.checkpoint).toHaveBeenCalledTimes(1);
    const quiet = fakeStorage(0, 0);
    await runRetentionSweep(quiet, defaultConfig, logger);
    expect(quiet.checkpoint).not.toHaveBeenCalled();
  });

  it('a sweep that keeps the pinned baseline run past the window says so, with the run and the counts', async () => {
    const info = vi.fn();
    const out = await runRetentionSweep(fakeStorage(0, 0, { runId: 'release-1', traces: 40, evaluations: 40 }), defaultConfig, { info, warn: vi.fn() });
    expect(out?.kept).toEqual({ runId: 'release-1', traces: 40, evaluations: 40 });
    expect(info).toHaveBeenCalledWith(
      'Retention cleanup: kept 40 trace(s) and 40 evaluation(s) older than 30 days: they belong to the pinned baseline run release-1. Unpin the run and the next sweep deletes them.',
    );
    // Nothing kept, nothing said about it: the one line says nothing was deleted.
    const quiet = vi.fn();
    await runRetentionSweep(fakeStorage(0, 0), defaultConfig, { info: quiet, warn: vi.fn() });
    expect(quiet.mock.calls).toEqual([['Retention cleanup: nothing older than 30 days was deleted, so the database file was not rewritten']]);
  });

  it('a sweep whose report of what was kept fails still reports what it deleted', async () => {
    const storage = fakeStorage();
    (storage as unknown as { keptPastRetention: () => Promise<never> }).keptPastRetention = async () => {
      throw new Error('database is locked');
    };
    const warn = vi.fn();
    const out = await runRetentionSweep(storage, defaultConfig, { info: vi.fn(), warn });
    expect(out).toEqual({ deletedTraces: 2, deletedEvals: 1, deletedBackups: 0, kept: null, rewrite: REWRITTEN });
    expect(warn).toHaveBeenCalledWith(expect.stringMatching(/could not count what the pinned baseline run keeps past the window: database is locked/));
  });

  describe('the rewrite after a sweep (#758)', () => {
    const DELETED = 'Retention cleanup: deleted 2 trace(s) and 1 evaluation(s) older than 30 days';
    const MOVED = 'where SQLite moved a row inside the file before it was deleted, a copy of its text can stay readable in the file';
    async function lineFor(storage: IStorageAdapter, config = defaultConfig): Promise<{ info: string[]; warn: string[]; rewrite: unknown }> {
      const info: string[] = [];
      const warn: string[] = [];
      const out = await runRetentionSweep(storage, config, { info: (m) => void info.push(m), warn: (m) => void warn.push(m) });
      return { info, warn, rewrite: out?.rewrite };
    }

    it('asks the store for it after the checkpoint, with the size cap in bytes, and says it rewrote the file, in how long, and the size before and after', async () => {
      const storage = fakeStorage();
      const { info, rewrite } = await lineFor(storage);
      expect(storage.rewriteFile).toHaveBeenCalledWith(64 * 2 ** 20);
      expect(storage.checkpoint.mock.invocationCallOrder[0]).toBeLessThan(storage.rewriteFile.mock.invocationCallOrder[0]);
      expect(rewrite).toEqual(REWRITTEN);
      expect(info).toEqual([`${DELETED}; the database file was rewritten from the rows it keeps in 0.42 s (12.4 MB before, 11.9 MB after): no copy of a deleted row is left in it or in its write-ahead log`]);
    });

    it('says where it ran when the checkpoint worker is not running, and when a reader held the log, that the old pages go when the read ends', async () => {
      const onConnection = await lineFor(fakeStorage(2, 1, null, async () => ({ ...REWRITTEN, on: 'connection' })));
      expect(onConnection.info[0]).toBe(
        `${DELETED}; the database file was rewritten from the rows it keeps in 0.42 s on the server's own connection, which held requests meanwhile (the checkpoint worker is not running) (12.4 MB before, 11.9 MB after): no copy of a deleted row is left in it or in its write-ahead log`,
      );
      const held = await lineFor(fakeStorage(2, 1, null, async () => ({ ...REWRITTEN, logEmptied: false })));
      expect(held.info[0]).toBe(`${DELETED}; the database file was rewritten from the rows it keeps in 0.42 s (12.4 MB before, 11.9 MB after): something was reading the file or the server was closing, so its old pages leave the file as soon as the write-ahead log can be emptied`);
    });

    it('with retention.rewriteAfterSweep false, does not ask, and says what that leaves', async () => {
      const storage = fakeStorage();
      const config = structuredClone(defaultConfig);
      config.retention.rewriteAfterSweep = false;
      const { info, rewrite } = await lineFor(storage, config);
      expect(storage.rewriteFile).not.toHaveBeenCalled();
      expect(rewrite).toEqual({ rewritten: false, reason: 'off' });
      expect(info).toEqual([`${DELETED}; the database file was not rewritten (retention.rewriteAfterSweep is false): ${MOVED} until --purge`]);
    });

    it('over retention.rewriteMaxMB, says the size, the setting and what that leaves', async () => {
      const { info, rewrite } = await lineFor(fakeStorage(2, 1, null, async () => ({ rewritten: false, reason: 'over-size', bytes: 812.34 * 2 ** 20 })));
      expect(rewrite).toEqual({ rewritten: false, reason: 'over-size', bytes: 812.34 * 2 ** 20 });
      expect(info).toEqual([`${DELETED}; the database file was not rewritten: it is 812.3 MB, over retention.rewriteMaxMB (64 MB): ${MOVED} until a sweep rewrites it or --purge`]);
    });

    it('a rewrite that fails is a warning with the reason; the sweep still reports what it deleted, and what it kept', async () => {
      const storage = fakeStorage(2, 1, { runId: 'release-1', traces: 1, evaluations: 0 }, async () => {
        throw new Error('database or disk is full');
      });
      const info: string[] = [];
      const warn: string[] = [];
      const out = await runRetentionSweep(storage, defaultConfig, { info: (m) => void info.push(m), warn: (m) => void warn.push(m) });
      expect(out).toMatchObject({ deletedTraces: 2, deletedEvals: 1, rewrite: { rewritten: false, reason: 'failed', error: 'database or disk is full' } });
      expect(warn).toEqual([`${DELETED}; rewriting the database file failed (database or disk is full): ${MOVED} until a sweep rewrites it or --purge. The next sweep that deletes rows tries again`]);
      expect(info).toEqual([expect.stringMatching(/^Retention cleanup: kept 1 trace\(s\)/)]);
    });

    it('a store that was closing says the file was not rewritten; a store in memory says nothing of a file', async () => {
      const closing = await lineFor(fakeStorage(2, 1, null, async () => ({ rewritten: false, reason: 'closing' })));
      expect(closing.info).toEqual([`${DELETED}; the database file was not rewritten: the server was closing`]);
      const memory = await lineFor(fakeStorage(2, 1, null, async () => ({ rewritten: false, reason: 'in-memory' })));
      expect(memory.info).toEqual([DELETED]);
    });

    it('a sweep that deleted nothing does not ask', async () => {
      const storage = fakeStorage(0, 0);
      const { info, rewrite } = await lineFor(storage);
      expect(storage.rewriteFile).not.toHaveBeenCalled();
      expect(rewrite).toEqual({ rewritten: false, reason: 'nothing-deleted' });
      expect(info).toEqual(['Retention cleanup: nothing older than 30 days was deleted, so the database file was not rewritten']);
    });
  });

  it('the timer fires the same sweep every sweepIntervalHours and is unref\'d so it never holds the process open', async () => {
    const storage = fakeStorage();
    const config = structuredClone(defaultConfig);
    config.retention.sweepIntervalHours = 1;
    const timer = scheduleRetentionSweep(storage, config, logger)!;
    expect(timer).not.toBeNull();
    expect(typeof timer.hasRef === 'function' ? timer.hasRef() : false).toBe(false);
    expect(storage.deleteTracesOlderThan).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(60 * 60 * 1000);
    expect(storage.deleteTracesOlderThan).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(60 * 60 * 1000);
    expect(storage.deleteTracesOlderThan).toHaveBeenCalledTimes(2);
    clearInterval(timer);
  });

  it('no timer when retention is off or the interval is 0', () => {
    const off = structuredClone(defaultConfig);
    off.retention.days = 0;
    expect(scheduleRetentionSweep(fakeStorage(), off, logger)).toBeNull();
    const noTimer = structuredClone(defaultConfig);
    noTimer.retention.sweepIntervalHours = 0;
    expect(scheduleRetentionSweep(fakeStorage(), noTimer, logger)).toBeNull();
  });

  it('a failing sweep is logged and returns null instead of throwing', async () => {
    const storage = fakeStorage();
    storage.deleteTracesOlderThan.mockRejectedValueOnce(new Error('disk gone'));
    expect(await runRetentionSweep(storage, defaultConfig, logger)).toBeNull();
    expect(logger.warn).toHaveBeenCalledWith(expect.stringContaining('disk gone'));
  });
});
