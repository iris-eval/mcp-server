/*
 * A change recorded in the audit log and then not made is recorded as not
 * made (custom-rule-store.ts, persistChange; tools/delete-trace.ts).
 *
 * The entry is written before the change, so a change that cannot be
 * recorded is not made. The rules file could then fail to be written, and
 * the entries stayed, for a deploy, a replace, a delete or a toggle that
 * was not made: nothing in the log said it was not. Now a second line of
 * the same action says so, naming the first by its ts, and the reader reads
 * it into the first as `notMade`.
 *
 * Every write to the log holds its lock (`audit.log.lock`), so another
 * Iris process that writes to it in the middle of an append, a cut one
 * included, waits and writes after it: run here from a process of its own
 * (tests/fixtures/audit-append-once.ts).
 *
 * Each change here is made while one write fails in turn: the audit entry's
 * (refused, nothing written), the rules file's (refused, recorded as not
 * made), and the rules file's and then the log's (refused, and the reply
 * says the log holds the entry with no outcome). After each, what the log
 * lists as made, replayed onto what the file held before, must be what the
 * file holds now. The store is checked on its own, and through the MCP
 * tools and the dashboard's routes.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Server } from 'node:http';
import { spawn } from 'node:child_process';
import { appendFileSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { appendAuditEntry, AuditLogLockedError, AuditWriteError, ChangeNotMadeError, createCustomRuleStore, type CustomRuleStore } from '../../src/custom-rule-store.js';
import { readAuditLog } from '../../src/audit-log-reader.js';
import { createIrisServer } from '../../src/server.js';
import { createDashboardServer } from '../../src/dashboard/server.js';
import { EvalEngine } from '../../src/eval/engine.js';
import { ruleContentHash } from '../../src/eval/rules/custom.js';
import { defaultConfig } from '../../src/config/defaults.js';
import { SqliteAdapter } from '../../src/storage/sqlite-adapter.js';
import { errorEnvelopeSchema } from '../../src/tools/respond.js';
import { LOCAL_TENANT } from '../../src/types/tenant.js';
import type { AuditLogEntry } from '../../src/types/custom-rule.js';
import type { IrisConfig } from '../../src/types/config.js';
import type { CustomRuleDefinition } from '../../src/types/eval.js';
import { textOf, type ToolResult } from '../helpers/mcp-results.js';
import { holdHere } from '../helpers/held-rules-file.js';

/** The writes made to fail. Reset before each test. */
const fault = vi.hoisted(() => ({
  /** A rename onto this path fails with ENOSPC; with `shutsLog`, the audit log can be opened no more from then on. */
  renameOnto: undefined as string | undefined,
  shutsLog: false,
  /** Opens of this path fail with ENOSPC. */
  openOf: undefined as string | undefined,
  /**
   * The disk fills at the next write to the audit log: it takes the bytes
   * this gives for that write's buffer, and then no more (ENOSPC), as a disk
   * that fills mid-write does, with the short write POSIX allows first.
   */
  cutAt: undefined as ((bytes: Buffer) => number) | undefined,
  /** What the disk still takes, once a cut has begun. */
  takes: undefined as number | undefined,
  /** With `renameOnto`: the cut begins at the log's next write, once the rename has failed. */
  cutsLogAt: undefined as ((bytes: Buffer) => number) | undefined,
  /** The audit log cannot be cut back to a size (EPERM), by its handle or by its path. */
  cannotCut: false,
  /** Run once when the cut write fails, before it throws: another process's write, in the moment between. */
  between: undefined as (() => void) | undefined,
  /** Run once at the next write to the audit log, before it: another process's write, once this one has read the log's last byte. */
  beforeWrite: undefined as (() => void) | undefined,
  /** Run once when the rename onto `renameOnto` fails, before it throws. */
  atRename: undefined as (() => void) | undefined,
  /** The line a lock file at this path is given cannot be written (ENOSPC), as on a disk too full for it. */
  lockLineOf: undefined as string | undefined,
  /** The audit log, for `shutsLog`, the cuts and `cannotCut`. */
  log: '',
}));

/** The handles open on the audit log, and on the lock file whose line cannot be written. */
const logHandles = vi.hoisted(() => new Set<number>());
const lockHandles = vi.hoisted(() => new Set<number>());

vi.mock('node:fs', async (importOriginal) => {
  const fs = await importOriginal<typeof import('node:fs')>();
  const enospc = (syscall: string, path: string): Error => Object.assign(new Error(`ENOSPC: no space left on device, ${syscall} '${path}'`), { code: 'ENOSPC', errno: -28, syscall, path });
  const eperm = (syscall: string): Error => Object.assign(new Error(`EPERM: operation not permitted, ${syscall}`), { code: 'EPERM', errno: -1, syscall });
  return {
    ...fs,
    renameSync: (from: import('node:fs').PathLike, to: import('node:fs').PathLike): void => {
      if (fault.renameOnto !== undefined && String(to) === fault.renameOnto) {
        if (fault.shutsLog) fault.openOf = fault.log;
        if (fault.cutsLogAt !== undefined) fault.cutAt = fault.cutsLogAt;
        const atRename = fault.atRename;
        fault.atRename = undefined;
        atRename?.();
        throw enospc('rename', String(to));
      }
      fs.renameSync(from, to);
    },
    openSync: (...args: Parameters<typeof fs.openSync>): number => {
      if (fault.openOf !== undefined && String(args[0]) === fault.openOf) throw enospc('open', String(args[0]));
      const fd = fs.openSync(...args);
      if (String(args[0]) === fault.log) logHandles.add(fd);
      if (String(args[0]) === fault.lockLineOf) lockHandles.add(fd);
      return fd;
    },
    closeSync: (fd: number): void => {
      logHandles.delete(fd);
      lockHandles.delete(fd);
      fs.closeSync(fd);
    },
    writeSync: ((fd: number, buffer: NodeJS.ArrayBufferView | string, offset?: number, length?: number) => {
      if (lockHandles.has(fd)) throw enospc('write', String(fault.lockLineOf));
      if (logHandles.has(fd) && fault.beforeWrite !== undefined) {
        const beforeWrite = fault.beforeWrite;
        fault.beforeWrite = undefined;
        beforeWrite();
      }
      if (!logHandles.has(fd) || fault.cutAt === undefined || !Buffer.isBuffer(buffer)) return (fs.writeSync as (...a: unknown[]) => number)(fd, buffer, offset, length);
      const at = offset ?? 0;
      const want = length ?? buffer.length - at;
      fault.takes ??= fault.cutAt(buffer.subarray(at, at + want));
      const n = Math.min(want, fault.takes);
      if (n === 0) {
        const between = fault.between;
        if (between !== undefined) {
          const { cutAt } = fault;
          Object.assign(fault, { between: undefined, cutAt: undefined });
          between();
          fault.cutAt = cutAt;
        }
        throw enospc('write', fault.log);
      }
      fault.takes -= n;
      return fs.writeSync(fd, buffer, at, n);
    }) as typeof fs.writeSync,
    ftruncateSync: (fd: number, len?: number): void => {
      if (fault.cannotCut && logHandles.has(fd)) throw eperm('ftruncate');
      fs.ftruncateSync(fd, len);
    },
    truncateSync: (path: import('node:fs').PathLike, len?: number): void => {
      if (fault.cannotCut && String(path) === fault.log) throw eperm(`open '${String(path)}'`);
      fs.truncateSync(path, len);
    },
  };
});

/** An entry this version puts in quarantine on sight (nested quantifiers), with an id and a name. */
const QUARANTINED = {
  id: 'rule-q1',
  name: 'shape',
  description: '',
  evalType: 'custom',
  severity: 'high',
  definition: { name: 'shape', type: 'regex_match', config: { pattern: '(a+)+$' } },
  enabled: true,
  createdAt: '2026-12-01T00:00:00.000Z',
  updatedAt: '2026-12-01T00:00:00.000Z',
  version: 1,
};
const definition = (name: string, pattern = 'Acme'): CustomRuleDefinition => ({ name, type: 'regex_no_match', config: { pattern } });
const input = (name: string, pattern?: string) => ({ name, evalType: 'custom' as const, severity: 'high' as const, definition: definition(name, pattern) });

let dir: string;
let rulesPath: string;
let auditPath: string;
/** The deployed rule a replace, a delete or a toggle is sent for. */
let storedId: string;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'iris-audit-not-made-'));
  rulesPath = join(dir, 'custom-rules.json');
  auditPath = join(dir, 'audit.log');
  writeFileSync(rulesPath, JSON.stringify({ version: 1, rules: [QUARANTINED] }));
  storedId = createCustomRuleStore({ pathFor: () => rulesPath, auditPath }).deploy(LOCAL_TENANT, input('stored')).id;
  Object.assign(fault, { ...HEALED, log: auditPath });
});

afterEach(() => {
  Object.assign(fault, HEALED);
  rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
});

const HEALED = {
  renameOnto: undefined,
  shutsLog: false,
  openOf: undefined,
  cutAt: undefined,
  takes: undefined,
  cutsLogAt: undefined,
  cannotCut: false,
  between: undefined,
  beforeWrite: undefined,
  atRename: undefined,
  lockLineOf: undefined,
};

const FIXTURE = resolve(import.meta.dirname, '../fixtures/audit-append-once.ts');

/** How long this process goes on holding the log's lock once the other is waiting for it. */
const HELD_MS = 300;

function sleepSync(ms: number): void {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

/** What the other process says it did: its entry, where it wrote one, and how long its write took. */
interface OtherSaid {
  ok: boolean;
  ms: number;
  entry?: AuditLogEntry;
  name?: string;
}

/**
 * Another Iris process's write to the log (tests/fixtures/audit-append-once.ts),
 * started at a moment of this process's append, while it holds the log's
 * lock. `start` returns once that process is waiting to write and has
 * waited HELD_MS more; `said` is its answer once it has written.
 */
function anotherProcess(what: 'trace' | 'deploy' | 'cut', name = ''): { start: () => void; said: () => Promise<OtherSaid> } {
  let said: Promise<OtherSaid> | undefined;
  const start = (): void => {
    const ready = join(dir, `ready-${what}`);
    const child = spawn(process.execPath, ['--import', 'tsx', FIXTURE, what, ready, auditPath, rulesPath, name], { stdio: ['ignore', 'pipe', 'inherit'] });
    let out = '';
    child.stdout.on('data', (chunk: Buffer) => {
      out += chunk.toString('utf8');
    });
    said = new Promise((done, failed) => {
      child.once('error', failed);
      child.once('close', () => {
        const last = out.trim().split('\n').pop() ?? '';
        try {
          done(JSON.parse(last) as OtherSaid);
        } catch {
          failed(new Error(`the other process said: ${out}`));
        }
      });
    });
    const until = Date.now() + 20_000;
    while (!existsSync(ready)) {
      if (Date.now() > until) throw new Error('the other process did not start');
      sleepSync(15);
    }
    sleepSync(HELD_MS);
  };
  return {
    start,
    said: () => {
      if (said === undefined) throw new Error('the other process was not started');
      return said;
    },
  };
}

function heal(): void {
  Object.assign(fault, HEALED);
}

/** What the rules file holds: each entry's id, the hash of what it is, and whether it is on. */
function heldByFile(): Map<string, string> {
  const held = new Map<string, string>();
  const file = JSON.parse(readFileSync(rulesPath, 'utf-8')) as { rules: Array<{ id: string; definition: unknown; severity: string; enabled?: boolean }> };
  for (const r of file.rules) held.set(r.id, `${ruleContentHash(r.definition as CustomRuleDefinition, r.severity as 'high')}:${r.enabled !== false}`);
  return held;
}

/** The audit log before a change: its bytes, the rules file's, what the file holds, and how many entries the reader lists. */
function before(): { log: string; file: string; held: Map<string, string>; listed: number } {
  return { log: readFileSync(auditPath, 'utf-8'), file: readFileSync(rulesPath, 'utf-8'), held: heldByFile(), listed: readAuditLog({ filePath: auditPath, limit: 1000 }).total };
}

/** The lines written since `then`, each a whole entry. */
function linesSince(then: { log: string }): AuditLogEntry[] {
  const now = readFileSync(auditPath, 'utf-8');
  expect(now.startsWith(then.log), 'the audit log only grows').toBe(true);
  return now
    .slice(then.log.length)
    .split('\n')
    .filter((l) => l !== '')
    .map((l) => JSON.parse(l) as AuditLogEntry);
}

/**
 * The entries the reader lists since `then`, in the order written. The
 * reader lists newest first by ts, and entries of one ts in the order
 * written, so a change made in the millisecond of the one before it is put
 * back after it here.
 */
function listedSince(then: { listed: number }): AuditLogEntry[] {
  const { entries } = readAuditLog({ filePath: auditPath, limit: 1000 });
  return entries
    .slice()
    .sort((a, b) => a.ts.localeCompare(b.ts))
    .slice(then.listed);
}

/** What the log lists as made, replayed onto what the file held before. */
function replayed(held: Map<string, string>, entries: AuditLogEntry[]): Map<string, string> {
  const out = new Map(held);
  for (const e of entries) {
    if (e.notMade !== undefined || e.ruleId === undefined) continue;
    const d = e.details as { contentSha256?: string; enabled?: boolean };
    if (e.action === 'rule.deploy') out.set(e.ruleId, `${d.contentSha256}:true`);
    else if (e.action === 'rule.toggle') out.set(e.ruleId, `${d.contentSha256}:${d.enabled}`);
    else if (e.action === 'rule.delete') out.delete(e.ruleId);
  }
  return out;
}

/** What the log lists as made since `then` is what the file holds now. The entries it lists. */
function expectLogMatchesFile(then: { held: Map<string, string>; listed: number }): AuditLogEntry[] {
  const listed = listedSince(then);
  expect(replayed(then.held, listed)).toEqual(heldByFile());
  return listed;
}

/**
 * The lines a change not made leaves: its entries, then one line for each
 * of the same action, rule and user, saying it was not made and naming it
 * by its ts. The reader lists each entry once, marked not made.
 */
function expectRecordedNotMade(then: ReturnType<typeof before>): void {
  const lines = linesSince(then);
  expect(lines.length % 2).toBe(0);
  const firsts = lines.slice(0, lines.length / 2);
  const outcomes = lines.slice(lines.length / 2);
  expect(firsts.length).toBeGreaterThan(0);
  outcomes.forEach((o, i) => {
    const first = firsts[i]!;
    expect(o).toEqual({
      ts: o.ts,
      tenantId: first.tenantId,
      action: first.action,
      user: first.user,
      ruleId: first.ruleId,
      ...(first.ruleName !== undefined ? { ruleName: first.ruleName } : {}),
      details: { outcome: 'not made', of: first.ts, reason: 'the rules file could not be written (ENOSPC)' },
    });
    expect(o.ts >= first.ts).toBe(true);
  });
  const listed = expectLogMatchesFile(then);
  // Entries of one change share their ts, and the reader keeps them in the order written: compared as a set.
  const byText = (a: unknown, b: unknown) => JSON.stringify(a).localeCompare(JSON.stringify(b));
  expect(listed.map(({ notMade, ...e }) => [e, notMade?.reason]).sort(byText)).toEqual(firsts.map((f) => [f, 'the rules file could not be written (ENOSPC)']).sort(byText));
}

/** A change's entries and nothing after them: the log could not take the line saying it was not made. Each is listed as it was written. */
function expectEntriesWithNoOutcome(then: ReturnType<typeof before>): void {
  const lines = linesSince(then);
  expect(lines.length).toBeGreaterThan(0);
  expect(lines.every((l) => (l.details as { outcome?: unknown } | undefined)?.outcome === undefined)).toBe(true);
  expect(listedSince(then).every((e) => e.notMade === undefined)).toBe(true);
}

/** Each failure, set up for one change. */
const FAULTS = {
  'the audit entry cannot be written': () => {
    fault.openOf = auditPath;
  },
  'the rules file cannot be written': () => {
    fault.renameOnto = rulesPath;
  },
  'the rules file and then the line saying so cannot be written': () => {
    fault.renameOnto = rulesPath;
    fault.shutsLog = true;
  },
} as const;

/** Every change the store makes, as the store is called for it. */
const CHANGES: Record<string, (store: CustomRuleStore) => unknown> = {
  deploy: (s) => s.deploy(LOCAL_TENANT, input('fresh')),
  'deploy in place of a deployed rule': (s) => s.deployReplacing(LOCAL_TENANT, { ...input('stored', 'Other'), replace: true }),
  'deploy in place of an entry in quarantine': (s) => s.deployReplacing(LOCAL_TENANT, { ...input('shape', '^shape$'), replace: true }),
  delete: (s) => s.delete(LOCAL_TENANT, storedId),
  'delete of an entry in quarantine': (s) => s.delete(LOCAL_TENANT, QUARANTINED.id),
  toggle: (s) => s.setEnabled(LOCAL_TENANT, storedId, false),
};

describe('the store: a change recorded and not made is recorded as not made', () => {
  it("a change whose entry finds the audit log's lock file cannot be made: refused, saying so by its code with no path, and nothing written", () => {
    const store = createCustomRuleStore({ pathFor: () => rulesPath, auditPath });
    store.list(LOCAL_TENANT);
    const then = before();
    fault.openOf = `${auditPath}.lock`;
    let thrown: unknown;
    try {
      store.deploy(LOCAL_TENANT, input('fresh'));
    } catch (err) {
      thrown = err;
    }
    heal();
    expect(thrown).toBeInstanceOf(AuditWriteError);
    expect(thrown).toMatchObject({ lockNotMade: true });
    expect((thrown as Error).message).toBe(
      "The audit log's lock file could not be made beside the log (ENOSPC), so the change was refused. Every write to the audit log takes that lock, and a change to the rules or the stored evidence is made only when it can be recorded. Let Iris create files in the Iris home and try again.",
    );
    expect(readFileSync(auditPath, 'utf-8')).toBe(then.log);
    expect(readFileSync(rulesPath, 'utf-8')).toBe(then.file);
  });

  it('a change whose entry the audit log itself refuses: the log named, as before', () => {
    const store = createCustomRuleStore({ pathFor: () => rulesPath, auditPath });
    store.list(LOCAL_TENANT);
    FAULTS['the audit entry cannot be written']();
    let thrown: unknown;
    try {
      store.deploy(LOCAL_TENANT, input('fresh'));
    } catch (err) {
      thrown = err;
    }
    heal();
    expect(thrown).toMatchObject({ name: 'AuditWriteError', lockNotMade: false });
    expect((thrown as Error).message).toMatch(/^The audit log \(.+audit\.log\) could not be written, so the change was refused: ENOSPC/);
  });

  for (const [change, make] of Object.entries(CHANGES)) {
    it(`${change}, with every write working: one entry for each change it made, none marked`, () => {
      const then = before();
      make(createCustomRuleStore({ pathFor: () => rulesPath, auditPath }));
      const listed = expectLogMatchesFile(then);
      expect(listed.length).toBeGreaterThan(0);
      expect(listed.every((e) => e.notMade === undefined)).toBe(true);
      expect(heldByFile()).not.toEqual(then.held);
    });

    it(`${change}, when the audit entry cannot be written: refused, with no line and the file as it was`, () => {
      const store = createCustomRuleStore({ pathFor: () => rulesPath, auditPath });
      store.list(LOCAL_TENANT);
      const then = before();
      FAULTS['the audit entry cannot be written']();
      expect(() => make(store)).toThrow(AuditWriteError);
      heal();
      expect(readFileSync(auditPath, 'utf-8')).toBe(then.log);
      expect(readFileSync(rulesPath, 'utf-8')).toBe(then.file);
    });

    it(`${change}, when the rules file cannot be written: refused, the file as it was, and a line for each entry saying it was not made`, () => {
      const store = createCustomRuleStore({ pathFor: () => rulesPath, auditPath });
      store.list(LOCAL_TENANT);
      const then = before();
      FAULTS['the rules file cannot be written']();
      let thrown: unknown;
      try {
        make(store);
      } catch (err) {
        thrown = err;
      }
      heal();
      expect(thrown).toBeInstanceOf(ChangeNotMadeError);
      expect((thrown as ChangeNotMadeError).outcomeRecorded).toBe(true);
      expect((thrown as Error).message).toBe('The rules file could not be written (ENOSPC), so the change was not made. The audit log records that it was not made.');
      // The answer names the cause by its code; the server log's detail has it as it came, with the file's path.
      expect((thrown as ChangeNotMadeError).detail).toContain(rulesPath);
      expect(readFileSync(rulesPath, 'utf-8')).toBe(then.file);
      expectRecordedNotMade(then);
      // What the store holds is the file: once the write works again, the same change through it is made and recorded.
      const again = before();
      make(store);
      expect(expectLogMatchesFile(again).every((e) => e.notMade === undefined)).toBe(true);
      expect(heldByFile()).not.toEqual(then.held);
    });

    it(`${change}, refused and made again within one millisecond: the change refused is listed not made, and the change made as made`, () => {
      // Every entry of both changes carries one ts, as on a host fast enough to make both in one millisecond.
      const at = new Date().toISOString();
      const clock = vi.spyOn(Date.prototype, 'toISOString').mockReturnValue(at);
      try {
        const store = createCustomRuleStore({ pathFor: () => rulesPath, auditPath });
        store.list(LOCAL_TENANT);
        const then = before();
        FAULTS['the rules file cannot be written']();
        expect(() => make(store)).toThrow(ChangeNotMadeError);
        heal();
        make(store);
        const listed = expectLogMatchesFile(then);
        const half = listed.length / 2;
        expect(listed.map((e) => e.notMade !== undefined)).toEqual([...Array<boolean>(half).fill(true), ...Array<boolean>(half).fill(false)]);
        expect(heldByFile()).not.toEqual(then.held);
      } finally {
        clock.mockRestore();
      }
    });

    it(`${change}, when the rules file and then the line saying so cannot be written: refused, the file as it was, and the error says the log holds the entry with no outcome`, () => {
      const store = createCustomRuleStore({ pathFor: () => rulesPath, auditPath });
      store.list(LOCAL_TENANT);
      const then = before();
      FAULTS['the rules file and then the line saying so cannot be written']();
      let thrown: unknown;
      try {
        make(store);
      } catch (err) {
        thrown = err;
      }
      heal();
      expect(thrown).toBeInstanceOf(ChangeNotMadeError);
      expect((thrown as ChangeNotMadeError).outcomeRecorded).toBe(false);
      expect((thrown as Error).message).toBe(
        "The rules file could not be written (ENOSPC), so the change was not made. The audit log could not record that it was not made (ENOSPC): it holds the change's entry with no entry saying so, and the rules file is the record of what changed.",
      );
      expect((thrown as ChangeNotMadeError).detail).toContain(rulesPath);
      expect((thrown as ChangeNotMadeError).detail).toContain(auditPath);
      expect(readFileSync(rulesPath, 'utf-8')).toBe(then.file);
      expectEntriesWithNoOutcome(then);
    });
  }

  it('a log that ends part way through a line: the line is ended so it is not read, and the next entry is on a line of its own, and read', () => {
    appendFileSync(auditPath, '{"ts":"2026-12-02T00:00:00.000Z","action":"rule.de');
    const then = before();
    createCustomRuleStore({ pathFor: () => rulesPath, auditPath }).deploy(LOCAL_TENANT, input('after-a-torn-line'));
    const now = readFileSync(auditPath, 'utf-8');
    expect(now.slice(then.log.length).startsWith(' [not written whole]\n{')).toBe(true);
    expect(listedSince(then).map((e) => e.ruleName)).toEqual(['after-a-torn-line']);
  });

  it('a log whose last line is a whole entry with no newline, as a write stopped just short of it leaves: that entry is not listed, before or after the next change', () => {
    const stopped = { ts: '2026-12-02T00:00:00.000Z', tenantId: LOCAL_TENANT, action: 'rule.deploy', user: 'local', ruleId: 'rule-stopped', ruleName: 'stopped', details: { severity: 'high' } };
    const then = before();
    appendFileSync(auditPath, JSON.stringify(stopped));
    expect(readAuditLog({ filePath: auditPath, limit: 1000 }).total).toBe(then.listed);
    createCustomRuleStore({ pathFor: () => rulesPath, auditPath }).deploy(LOCAL_TENANT, input('after-it'));
    expect(readFileSync(auditPath, 'utf-8').slice(then.log.length).startsWith(`${JSON.stringify(stopped)} [not written whole]\n{`)).toBe(true);
    expect(listedSince(then).map((e) => e.ruleName)).toEqual(['after-it']);
  });

  it('a replace whose log takes its delete entry and then fills: refused, with neither entry in the log, and the rule still there', () => {
    const store = createCustomRuleStore({ pathFor: () => rulesPath, auditPath });
    store.list(LOCAL_TENANT);
    const then = before();
    fault.cutAt = (bytes) => bytes.indexOf(0x0a) + 1;
    expect(() => CHANGES['deploy in place of a deployed rule']!(store)).toThrow(AuditWriteError);
    heal();
    expect(readFileSync(auditPath, 'utf-8')).toBe(then.log);
    expect(readFileSync(rulesPath, 'utf-8')).toBe(then.file);
    store.deploy(LOCAL_TENANT, input('later'));
    expect(expectLogMatchesFile(then).map((e) => e.ruleName)).toEqual(['later']);
  });

  for (const [change, make] of Object.entries(CHANGES)) {
    it(`${change}, when the disk fills just before the last newline of its entries: refused, and the log cut back to what it held`, () => {
      const store = createCustomRuleStore({ pathFor: () => rulesPath, auditPath });
      store.list(LOCAL_TENANT);
      const then = before();
      fault.cutAt = (bytes) => bytes.length - 1;
      expect(() => make(store)).toThrow(AuditWriteError);
      heal();
      expect(readFileSync(auditPath, 'utf-8')).toBe(then.log);
      expect(readFileSync(rulesPath, 'utf-8')).toBe(then.file);
      store.deploy(LOCAL_TENANT, input('later'));
      expect(expectLogMatchesFile(then).map((e) => e.ruleName)).toEqual(['later']);
    });

    /*
     * A change of one entry. A replace writes a line for each of its
     * entries: where the disk fills after the first of them and the log
     * then cannot be cut back either, the lines written whole are read. The
     * cut-back (the test above) is what keeps them out.
     */
    if (change.startsWith('deploy in place')) continue;
    it(`${change}, the same, where the log cannot be cut back: refused, and its entry is not listed, then or after the next change`, () => {
      const store = createCustomRuleStore({ pathFor: () => rulesPath, auditPath });
      store.list(LOCAL_TENANT);
      const then = before();
      fault.cutAt = (bytes) => bytes.length - 1;
      fault.cannotCut = true;
      expect(() => make(store)).toThrow(AuditWriteError);
      heal();
      const cut = readFileSync(auditPath, 'utf-8').slice(then.log.length);
      expect(cut.length).toBeGreaterThan(0);
      expect(cut.endsWith('\n')).toBe(false);
      expect(readAuditLog({ filePath: auditPath, limit: 1000 }).total).toBe(then.listed);
      store.deploy(LOCAL_TENANT, input('later'));
      expect(readFileSync(auditPath, 'utf-8').slice(then.log.length).startsWith(`${cut} [not written whole]\n`)).toBe(true);
      expect(expectLogMatchesFile(then).map((e) => e.ruleName)).toEqual(['later']);
    });
  }

  /*
   * A replace of one rule writes a line for each of its entries. Where the
   * disk fills after the first of them and the log cannot be cut back (a
   * file the system lets Iris only append to), the delete entry written
   * whole stays and is read: the case the docs name. The cut deploy entry
   * is not read.
   */
  it('a replace whose log fills after its delete entry, where the log cannot be cut back: refused, the rule still there, and its delete entry listed', () => {
    const store = createCustomRuleStore({ pathFor: () => rulesPath, auditPath });
    store.list(LOCAL_TENANT);
    const then = before();
    fault.cutAt = (bytes) => bytes.indexOf(0x0a) + 1;
    fault.cannotCut = true;
    expect(() => CHANGES['deploy in place of a deployed rule']!(store)).toThrow(AuditWriteError);
    heal();
    expect(readFileSync(rulesPath, 'utf-8')).toBe(then.file);
    expect(listedSince(then).map((e) => [e.action, e.ruleId, e.notMade])).toEqual([['rule.delete', storedId, undefined]]);
  });

  describe('another process that writes to the log in the middle of an append', () => {
    it('a toggle cut just before its newline: the other waits, and writes its entry whole after the cut-back', async () => {
      const store = createCustomRuleStore({ pathFor: () => rulesPath, auditPath });
      store.list(LOCAL_TENANT);
      const then = before();
      const other = anotherProcess('trace');
      fault.cutAt = (bytes) => bytes.length - 1;
      fault.between = other.start;
      expect(() => store.setEnabled(LOCAL_TENANT, storedId, false)).toThrow(AuditWriteError);
      heal();
      const said = await other.said();
      expect(said).toMatchObject({ ok: true });
      expect(said.ms).toBeGreaterThanOrEqual(HELD_MS - 50);
      expect(readFileSync(auditPath, 'utf-8')).toBe(`${then.log}${JSON.stringify(said.entry)}\n`);
      expect(listedSince(then)).toEqual([said.entry]);
      expect(readFileSync(rulesPath, 'utf-8')).toBe(then.file);
    }, 30_000);

    it('a replace cut after its delete entry: the other waits, the replace leaves neither entry, and the other\'s is listed', async () => {
      const store = createCustomRuleStore({ pathFor: () => rulesPath, auditPath });
      store.list(LOCAL_TENANT);
      const then = before();
      const other = anotherProcess('trace');
      fault.cutAt = (bytes) => bytes.indexOf(0x0a) + 1;
      fault.between = other.start;
      expect(() => CHANGES['deploy in place of a deployed rule']!(store)).toThrow(AuditWriteError);
      heal();
      const said = await other.said();
      expect(said).toMatchObject({ ok: true });
      expect(said.ms).toBeGreaterThanOrEqual(HELD_MS - 50);
      expect(readFileSync(auditPath, 'utf-8')).toBe(`${then.log}${JSON.stringify(said.entry)}\n`);
      expect(listedSince(then)).toEqual([said.entry]);
      expect(readFileSync(rulesPath, 'utf-8')).toBe(then.file);
    }, 30_000);

    it("a trace deletion's entry cut just before its newline: a rule the other deploys meanwhile is in the file and in the log", async () => {
      const then = before();
      const other = anotherProcess('deploy', 'other');
      fault.cutAt = (bytes) => bytes.length - 1;
      fault.between = other.start;
      const entry: AuditLogEntry = { ts: new Date().toISOString(), tenantId: LOCAL_TENANT, action: 'trace.delete', user: 'local', traceId: 'd'.repeat(32) };
      expect(() => appendAuditEntry(entry, auditPath)).toThrow(AuditWriteError);
      heal();
      const said = await other.said();
      expect(said).toMatchObject({ ok: true });
      expect(said.ms).toBeGreaterThanOrEqual(HELD_MS - 50);
      expect(readFileSync(auditPath, 'utf-8').startsWith(then.log)).toBe(true);
      expect(expectLogMatchesFile(then).map((e) => [e.action, e.ruleName])).toEqual([['rule.deploy', 'other']]);
      expect([...heldByFile().keys()]).toHaveLength(then.held.size + 1);
    }, 30_000);

    it('a toggle whose write the other tries to join, with a cut write of its own in a log that cannot be cut back: the toggle is whole and listed', async () => {
      const store = createCustomRuleStore({ pathFor: () => rulesPath, auditPath });
      store.list(LOCAL_TENANT);
      const then = before();
      const other = anotherProcess('cut');
      fault.beforeWrite = other.start;
      store.setEnabled(LOCAL_TENANT, storedId, false);
      const said = await other.said();
      expect(said).toMatchObject({ ok: false, name: 'AuditWriteError' });
      expect(said.ms).toBeGreaterThanOrEqual(HELD_MS - 50);
      expect(expectLogMatchesFile(then).map((e) => [e.action, e.ruleId])).toEqual([['rule.toggle', storedId]]);
      // The other's cut line is last, and the next append ends it.
      store.deploy(LOCAL_TENANT, input('later'));
      expect(expectLogMatchesFile(then).map((e) => e.ruleName)).toEqual(['stored', 'later']);
    }, 30_000);
  });

  /*
   * A writer that does not take the lock (a person, or a program other than
   * Iris) can still append between a cut write and its cut-back. The
   * cut-back looks at the log's size first and leaves the log as it is
   * where it grew, so what that writer added stays and is read.
   */
  it('a writer that does not take the lock, appending between a cut write and its cut-back: the log is not cut, and its entry stays and is listed', () => {
    const store = createCustomRuleStore({ pathFor: () => rulesPath, auditPath });
    store.list(LOCAL_TENANT);
    const then = before();
    // Newer than every entry before it, as the reader lists them newest first.
    const other: AuditLogEntry = { ts: new Date(Date.now() + 1000).toISOString(), tenantId: LOCAL_TENANT, action: 'trace.delete', user: 'local', traceId: 'e'.repeat(32) };
    fault.cutAt = (bytes) => bytes.indexOf(0x0a) + 1;
    fault.between = () => appendFileSync(auditPath, `${JSON.stringify(other)}\n`);
    expect(() => CHANGES['deploy in place of a deployed rule']!(store)).toThrow(AuditWriteError);
    heal();
    expect(readFileSync(auditPath, 'utf-8').endsWith(`${JSON.stringify(other)}\n`)).toBe(true);
    expect(listedSince(then).at(-1)).toEqual(other);
    expect(readFileSync(rulesPath, 'utf-8')).toBe(then.file);
  });

  it('a lock file whose line the disk cannot take: the change refused as the log could not be written, and no lock left to keep the next one out', () => {
    const store = createCustomRuleStore({ pathFor: () => rulesPath, auditPath });
    store.list(LOCAL_TENANT);
    const then = before();
    fault.lockLineOf = `${auditPath}.lock`;
    expect(() => store.deploy(LOCAL_TENANT, input('fresh'))).toThrow(AuditWriteError);
    heal();
    expect(existsSync(`${auditPath}.lock`)).toBe(false);
    expect(readFileSync(auditPath, 'utf-8')).toBe(then.log);
    expect(readFileSync(rulesPath, 'utf-8')).toBe(then.file);
    store.deploy(LOCAL_TENANT, input('later'));
    expect(expectLogMatchesFile(then).map((e) => e.ruleName)).toEqual(['later']);
  });

  it("the rules file's lock, the same: the change refused with the disk's error, and no lock left", () => {
    const store = createCustomRuleStore({ pathFor: () => rulesPath, auditPath });
    store.list(LOCAL_TENANT);
    const then = before();
    fault.lockLineOf = `${rulesPath}.lock`;
    expect(() => store.deploy(LOCAL_TENANT, input('fresh'))).toThrow(/ENOSPC/);
    heal();
    expect(existsSync(`${rulesPath}.lock`)).toBe(false);
    expect(readFileSync(auditPath, 'utf-8')).toBe(then.log);
    store.deploy(LOCAL_TENANT, input('later'));
    expect(expectLogMatchesFile(then).map((e) => e.ruleName)).toEqual(['later']);
  });

  it('a line saying a change was not made, when another process holds the log for the whole wait: the error says the log holds the entry with no outcome, and why', () => {
    const store = createCustomRuleStore({ pathFor: () => rulesPath, auditPath });
    store.list(LOCAL_TENANT);
    const then = before();
    let release: (() => void) | undefined;
    fault.renameOnto = rulesPath;
    fault.atRename = () => {
      release = holdHere(auditPath);
    };
    let thrown: unknown;
    try {
      store.setEnabled(LOCAL_TENANT, storedId, false);
    } catch (err) {
      thrown = err;
    } finally {
      release?.();
    }
    heal();
    expect(thrown).toBeInstanceOf(ChangeNotMadeError);
    expect((thrown as ChangeNotMadeError).outcomeRecorded).toBe(false);
    expect((thrown as Error).message).toBe(
      "The rules file could not be written (ENOSPC), so the change was not made. The audit log could not record that it was not made (another Iris process held it for 5 seconds): it holds the change's entry with no entry saying so, and the rules file is the record of what changed.",
    );
    expect((thrown as ChangeNotMadeError).detail).toContain('stayed locked for 5 seconds');
    expect(readFileSync(rulesPath, 'utf-8')).toBe(then.file);
    expect(linesSince(then).map((l) => l.action)).toEqual(['rule.toggle']);
    expectEntriesWithNoOutcome(then);
  }, 20_000);

  it('a change whose entry waits out the lock another process holds: refused as one to send again, with nothing written', () => {
    const store = createCustomRuleStore({ pathFor: () => rulesPath, auditPath });
    store.list(LOCAL_TENANT);
    const then = before();
    const release = holdHere(auditPath);
    try {
      expect(() => store.deploy(LOCAL_TENANT, input('fresh'))).toThrow(AuditLogLockedError);
    } finally {
      release();
    }
    expect(readFileSync(auditPath, 'utf-8')).toBe(then.log);
    expect(readFileSync(rulesPath, 'utf-8')).toBe(then.file);
  }, 20_000);

  it('a line saying a change was not made, cut by a disk that fills just before its newline: cut back, so the log and the error agree that it could not be recorded', () => {
    const store = createCustomRuleStore({ pathFor: () => rulesPath, auditPath });
    store.list(LOCAL_TENANT);
    const then = before();
    fault.renameOnto = rulesPath;
    fault.cutsLogAt = (bytes) => bytes.length - 1;
    let thrown: unknown;
    try {
      store.setEnabled(LOCAL_TENANT, storedId, false);
    } catch (err) {
      thrown = err;
    }
    heal();
    expect(thrown).toBeInstanceOf(ChangeNotMadeError);
    expect((thrown as ChangeNotMadeError).outcomeRecorded).toBe(false);
    expect(readFileSync(rulesPath, 'utf-8')).toBe(then.file);
    expect(linesSince(then).map((l) => l.action)).toEqual(['rule.toggle']);
    expectEntriesWithNoOutcome(then);
  });

  it('a rules file that cannot be read: a change is refused before its entry is written', () => {
    writeFileSync(rulesPath, '{ not json');
    const log = readFileSync(auditPath, 'utf-8');
    expect(() => createCustomRuleStore({ pathFor: () => rulesPath, auditPath }).deploy(LOCAL_TENANT, input('fresh'))).toThrow(/could not be parsed/);
    expect(readFileSync(auditPath, 'utf-8')).toBe(log);
  });
});

describe('the reader: a line saying a change was not made', () => {
  const at = (s: number) => `2026-12-03T00:00:0${s}.000Z`;
  const deploy = { tenantId: 'local', action: 'rule.deploy', user: 'local', ruleId: 'rule-a', ruleName: 'a', details: { severity: 'high' } };
  const write = (...lines: object[]) => writeFileSync(auditPath, lines.map((l) => `${JSON.stringify(l)}\n`).join(''));
  const notMade = (of: string, ts: string, extra: object = {}) => ({ ...deploy, ts, details: { outcome: 'not made', of, reason: 'the rules file could not be written (ENOSPC)' }, ...extra });

  it('is read into the entry it names, which is listed once', () => {
    write({ ...deploy, ts: at(1) }, notMade(at(1), at(2)));
    const { entries, total } = readAuditLog({ filePath: auditPath });
    expect(total).toBe(1);
    expect(entries[0]).toEqual({ ...deploy, ts: at(1), notMade: { ts: at(2), reason: 'the rules file could not be written (ENOSPC)' } });
  });

  it('names one entry: a later change of the same rule, made, is not marked', () => {
    write({ ...deploy, ts: at(1) }, notMade(at(1), at(2)), { ...deploy, action: 'rule.toggle', ts: at(3) }, { ...deploy, ts: at(4) });
    const { entries } = readAuditLog({ filePath: auditPath });
    expect(entries.map((e) => [e.ts, e.notMade !== undefined])).toEqual([
      [at(4), false],
      [at(3), false],
      [at(1), true],
    ]);
  });

  it('of another rule, action or tenant marks nothing, and is listed on its own', () => {
    write({ ...deploy, ts: at(1) }, notMade(at(1), at(2), { ruleId: 'rule-b' }), notMade(at(1), at(3), { action: 'rule.delete' }), notMade(at(1), at(4), { tenantId: 'other' }));
    const { entries } = readAuditLog({ filePath: auditPath });
    expect(entries.map((e) => [e.ts, e.notMade !== undefined])).toEqual([
      [at(4), false],
      [at(3), false],
      [at(2), false],
      [at(1), false],
    ]);
  });

  it('before the entry it names marks nothing: a line is read only into an entry above it', () => {
    write(notMade(at(1), at(2)), { ...deploy, ts: at(1) });
    expect(readAuditLog({ filePath: auditPath }).entries.every((e) => e.notMade === undefined)).toBe(true);
  });

  it('a `notMade` field written into a line is not read: only a line saying so marks an entry', () => {
    write({ ...deploy, ts: at(1), notMade: { ts: at(2), reason: 'forged' } });
    expect(readAuditLog({ filePath: auditPath }).entries[0]?.notMade).toBeUndefined();
  });
});

/** The error envelope of a refused tool call. */
function refusal(r: ToolResult) {
  expect(r.isError).toBe(true);
  const parsed = errorEnvelopeSchema.safeParse(JSON.parse(textOf(r)));
  expect(parsed.success, textOf(r)).toBe(true);
  return parsed.success ? parsed.data.error : (undefined as never);
}

const DEPLOY_ARGS = (name: string, replace?: boolean) => ({ name, eval_type: 'custom', severity: 'high', definition: { type: 'regex_no_match', config: { pattern: 'Other' } }, ...(replace ? { replace } : {}) });

describe('over the MCP tools: a change recorded and not made is recorded as not made', () => {
  const CALLS: Record<string, () => { name: string; arguments: Record<string, unknown> }> = {
    deploy_rule: () => ({ name: 'deploy_rule', arguments: DEPLOY_ARGS('fresh') }),
    'deploy_rule with replace': () => ({ name: 'deploy_rule', arguments: DEPLOY_ARGS('stored', true) }),
    delete_rule: () => ({ name: 'delete_rule', arguments: { rule_id: storedId } }),
    'delete_rule with enabled': () => ({ name: 'delete_rule', arguments: { rule_id: storedId, enabled: false } }),
  };

  async function connect(): Promise<{ client: Client; storage: SqliteAdapter; close: () => Promise<void> }> {
    const storage = new SqliteAdapter(':memory:');
    await storage.initialize();
    const { mcpServer } = createIrisServer(defaultConfig, storage, createCustomRuleStore({ pathFor: () => rulesPath, auditPath }));
    const [c, s] = InMemoryTransport.createLinkedPair();
    await mcpServer.connect(s);
    const client = new Client({ name: 'audit-not-made', version: '0.1.0' });
    await client.connect(c);
    return {
      client,
      storage,
      close: async () => {
        await client.close();
        await storage.close();
      },
    };
  }

  for (const [door, call] of Object.entries(CALLS)) {
    it(`${door}, when the rules file cannot be written: IRIS_STORAGE_ERROR, the file as it was, and a line saying it was not made`, async () => {
      const { client, close } = await connect();
      try {
        const then = before();
        FAULTS['the rules file cannot be written']();
        const error = refusal(await client.callTool(call()));
        heal();
        expect(error).toMatchObject({ code: 'IRIS_STORAGE_ERROR', retryable: false });
        expect(error.message).toBe('The rules file could not be written (ENOSPC), so the change was not made. The audit log records that it was not made.');
        expect(error.recovery).toEqual([
          'Nothing was changed, and the audit log says so. Make the Iris home writable (it exists, is yours, and has free space), then retry.',
          'Run `npx @iris-eval/mcp-server --self-test` to probe the configured home and database.',
        ]);
        // No path reaches the agent: a path under the home names the OS user.
        expect(JSON.stringify(error)).not.toContain(dir);
        expect(readFileSync(rulesPath, 'utf-8')).toBe(then.file);
        expectRecordedNotMade(then);
      } finally {
        await close();
      }
    });

    it(`${door}, when the rules file and then the line saying so cannot be written: the recovery says the log holds the entry with no outcome`, async () => {
      const { client, close } = await connect();
      try {
        const then = before();
        FAULTS['the rules file and then the line saying so cannot be written']();
        const error = refusal(await client.callTool(call()));
        heal();
        expect(error.code).toBe('IRIS_STORAGE_ERROR');
        expect(error.recovery.join(' ')).toMatch(/^Nothing was changed, but the audit log holds the change's entry with no entry saying it was not made\./);
        expect(JSON.stringify(error)).not.toContain(dir);
        expect(readFileSync(rulesPath, 'utf-8')).toBe(then.file);
        expectEntriesWithNoOutcome(then);
      } finally {
        await close();
      }
    });
  }

  describe('delete_trace', () => {
    async function withTrace(): Promise<Awaited<ReturnType<typeof connect>> & { traceId: string }> {
      const conn = await connect();
      const traceId = 'd'.repeat(32);
      await conn.storage.insertTrace(LOCAL_TENANT, { trace_id: traceId, agent_name: 'a', output: 'x', timestamp: new Date().toISOString() });
      return { ...conn, traceId };
    }

    it('when the store cannot delete it: IRIS_STORAGE_ERROR, the trace kept, and a line saying it was not deleted', async () => {
      const { client, storage, close, traceId } = await withTrace();
      try {
        const then = before();
        vi.spyOn(storage, 'deleteTrace').mockRejectedValueOnce(Object.assign(new Error('database is locked'), { code: 'SQLITE_BUSY' }));
        const error = refusal(await client.callTool({ name: 'delete_trace', arguments: { trace_id: traceId } }));
        expect(error).toMatchObject({ code: 'IRIS_STORAGE_ERROR', retryable: true });
        expect(error.message).toBe('The trace could not be deleted from the store (SQLITE_BUSY), so the change was not made. The audit log records that it was not made.');
        expect(error.recovery).toEqual(['Nothing was changed, and the audit log says so. Retry the same call in a few seconds.']);
        expect(await storage.getTrace(LOCAL_TENANT, traceId)).not.toBeNull();
        const lines = linesSince(then);
        expect(lines).toEqual([
          { ts: lines[0]!.ts, tenantId: LOCAL_TENANT, action: 'trace.delete', user: 'local', traceId },
          { ts: lines[1]!.ts, tenantId: LOCAL_TENANT, action: 'trace.delete', user: 'local', traceId, details: { outcome: 'not made', of: lines[0]!.ts, reason: 'the trace could not be deleted from the store (SQLITE_BUSY)' } },
        ]);
        expect(listedSince(then)).toEqual([{ ...lines[0], notMade: { ts: lines[1]!.ts, reason: 'the trace could not be deleted from the store (SQLITE_BUSY)' } }]);
      } finally {
        await close();
      }
    });

    it('when the store throws after deleting it: the error, and its entry with no line saying it was not made', async () => {
      const { client, storage, close, traceId } = await withTrace();
      try {
        const then = before();
        const real = storage.deleteTrace.bind(storage);
        vi.spyOn(storage, 'deleteTrace').mockImplementationOnce(async (tenant, id) => {
          await real(tenant, id);
          throw Object.assign(new Error('disk I/O error'), { code: 'SQLITE_IOERR' });
        });
        refusal(await client.callTool({ name: 'delete_trace', arguments: { trace_id: traceId } }));
        expect(await storage.getTrace(LOCAL_TENANT, traceId)).toBeNull();
        expect(linesSince(then).map((l) => l.details)).toEqual([undefined]);
      } finally {
        await close();
      }
    });

    it('when another call deleted it first: deleted is false, and a line says this one was not made', async () => {
      const { client, storage, close, traceId } = await withTrace();
      try {
        const then = before();
        vi.spyOn(storage, 'deleteTrace').mockResolvedValueOnce(false);
        const r = (await client.callTool({ name: 'delete_trace', arguments: { trace_id: traceId } })) as ToolResult;
        expect(r.isError).toBeFalsy();
        expect(JSON.parse(textOf(r))).toMatchObject({ deleted: false, trace_id: traceId });
        expect(listedSince(then).map((e) => e.notMade?.reason)).toEqual(['no trace had this id when it was deleted: another call deleted it first']);
      } finally {
        await close();
      }
    });

    it('when the store cannot delete it and the line saying so cannot be written: the error says the log holds the entry with no outcome', async () => {
      const { client, storage, close, traceId } = await withTrace();
      try {
        const then = before();
        vi.spyOn(storage, 'deleteTrace').mockImplementationOnce(async () => {
          fault.openOf = auditPath;
          throw Object.assign(new Error('database is locked'), { code: 'SQLITE_BUSY' });
        });
        const error = refusal(await client.callTool({ name: 'delete_trace', arguments: { trace_id: traceId } }));
        heal();
        expect(error.message).toBe(
          "The trace could not be deleted from the store (SQLITE_BUSY), so the change was not made. The audit log could not record that it was not made (ENOSPC): it holds the change's entry with no entry saying so, and the trace store is the record of what changed.",
        );
        expect(JSON.stringify(error)).not.toContain(dir);
        expect(error.recovery.join(' ')).toMatch(/^Nothing was changed, but the audit log holds the change's entry/);
        expect(await storage.getTrace(LOCAL_TENANT, traceId)).not.toBeNull();
        expect(linesSince(then).map((l) => l.details)).toEqual([undefined]);
      } finally {
        await close();
      }
    });

    it("when the audit log's lock file cannot be made: IRIS_STORAGE_ERROR saying so, with no path, and the trace kept", async () => {
      const { client, storage, close, traceId } = await withTrace();
      try {
        const then = before();
        fault.openOf = `${auditPath}.lock`;
        const error = refusal(await client.callTool({ name: 'delete_trace', arguments: { trace_id: traceId } }));
        heal();
        expect(error.code).toBe('IRIS_STORAGE_ERROR');
        expect(error.message).toMatch(/^The audit log's lock file could not be made beside the log \(ENOSPC\), so the change was refused\./);
        expect(JSON.stringify(error)).not.toContain(dir);
        expect(error.recovery).toEqual(['Nothing was changed. Each write to the audit log makes a lock file beside it: let Iris create files in the Iris home (it exists, is yours, and has free space), then retry.']);
        expect(await storage.getTrace(LOCAL_TENANT, traceId)).not.toBeNull();
        expect(readFileSync(auditPath, 'utf-8')).toBe(then.log);
      } finally {
        await close();
      }
    });
  });
});

describe("over the dashboard's routes: a change recorded and not made is recorded as not made", () => {
  const json = { 'content-type': 'application/json' };
  const REQUESTS: Record<string, () => { path: string; init: RequestInit }> = {
    POST: () => ({ path: '', init: { method: 'POST', headers: json, body: JSON.stringify({ name: 'fresh', evalType: 'custom', severity: 'high', definition: { type: 'regex_no_match', config: { pattern: 'Other' } } }) } }),
    'POST with replace': () => ({ path: '', init: { method: 'POST', headers: json, body: JSON.stringify({ name: 'stored', evalType: 'custom', severity: 'high', replace: true, definition: { type: 'regex_no_match', config: { pattern: 'Other' } } }) } }),
    PATCH: () => ({ path: `/${storedId}`, init: { method: 'PATCH', headers: json, body: JSON.stringify({ enabled: false }) } }),
    DELETE: () => ({ path: `/${storedId}`, init: { method: 'DELETE' } }),
  };

  async function serve(): Promise<{ base: string; logged: string[]; close: () => Promise<void> }> {
    const storage = new SqliteAdapter(':memory:');
    await storage.initialize();
    const config: IrisConfig = { ...defaultConfig, dashboard: { ...defaultConfig.dashboard, host: '127.0.0.1', port: 0 } };
    const engine = new EvalEngine(config.eval.defaultThreshold, config.eval.ruleThresholds, config.eval);
    const logged: string[] = [];
    const quiet = { debug: () => {}, info: () => {}, warn: () => {}, error: (line: string) => void logged.push(line) };
    const server: Server = createDashboardServer(storage, config, quiet, { evalEngine: engine, customRuleStore: createCustomRuleStore({ pathFor: () => rulesPath, auditPath }) }).start();
    await new Promise((r) => server.once('listening', r));
    return {
      base: `http://127.0.0.1:${(server.address() as { port: number }).port}/api/v1`,
      logged,
      close: async () => {
        await new Promise((r) => server.close(r));
        await storage.close();
      },
    };
  }

  it("POST, when the audit log's lock file cannot be made: 503 saying so, the file as it was, and the cause in the server log", async () => {
    const { base, logged, close } = await serve();
    try {
      const then = before();
      const { path, init } = REQUESTS.POST!();
      fault.openOf = `${auditPath}.lock`;
      const r = await fetch(`${base}/rules/custom${path}`, init);
      heal();
      expect(r.status).toBe(503);
      expect(await r.json()).toEqual({
        error: "The audit log's lock file could not be made beside the log, so the change was refused. Nothing was changed. Let Iris create files in the Iris home; the server log names the cause.",
        code: 'IRIS_STORAGE_ERROR',
      });
      expect(readFileSync(rulesPath, 'utf-8')).toBe(then.file);
      expect(readFileSync(auditPath, 'utf-8')).toBe(then.log);
      expect(logged.join('\n')).toContain('(ENOSPC)');
    } finally {
      await close();
    }
  });

  for (const [door, request] of Object.entries(REQUESTS)) {
    it(`${door}, when the rules file cannot be written: 503, the file as it was, and a line saying it was not made, which the audit route reads in`, async () => {
      const { base, logged, close } = await serve();
      try {
        const then = before();
        const { path, init } = request();
        FAULTS['the rules file cannot be written']();
        const r = await fetch(`${base}/rules/custom${path}`, init);
        heal();
        expect(r.status).toBe(503);
        expect(await r.json()).toEqual({ error: 'The rules file could not be written, so the change was not made. The audit log records that it was not made. The server log names the file and the cause.', code: 'IRIS_STORAGE_ERROR' });
        expect(readFileSync(rulesPath, 'utf-8')).toBe(then.file);
        expectRecordedNotMade(then);
        const audit = (await (await fetch(`${base}/audit?limit=1000`)).json()) as { entries: AuditLogEntry[] };
        expect(audit.entries.filter((e) => e.notMade !== undefined).length).toBe(linesSince(then).length / 2);
        // The body says the server log names the file and the cause: it does.
        expect(logged.join('\n')).toContain(`ENOSPC: no space left on device, rename '${rulesPath}'`);
      } finally {
        await close();
      }
    });

    it(`${door}, when the rules file and then the line saying so cannot be written: 503, and the body says the log holds the entry with no outcome`, async () => {
      const { base, logged, close } = await serve();
      try {
        const then = before();
        const { path, init } = request();
        FAULTS['the rules file and then the line saying so cannot be written']();
        const r = await fetch(`${base}/rules/custom${path}`, init);
        heal();
        expect(r.status).toBe(503);
        expect(await r.json()).toEqual({
          error: "The rules file could not be written, so the change was not made. The audit log could not record that it was not made: it holds the change's entry with no entry saying so. The server log names the files and the causes.",
          code: 'IRIS_STORAGE_ERROR',
        });
        expect(readFileSync(rulesPath, 'utf-8')).toBe(then.file);
        expectEntriesWithNoOutcome(then);
        // The files and the causes, as the body says.
        expect(logged.join('\n')).toContain(`ENOSPC: no space left on device, rename '${rulesPath}'`);
        expect(logged.join('\n')).toContain(`ENOSPC: no space left on device, open '${auditPath}'`);
      } finally {
        await close();
      }
    });
  }
});
