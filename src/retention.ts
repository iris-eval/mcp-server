/*
 * Retention — the sweep that keeps `retention.days` true.
 *
 * It used to run once, at startup. A server that runs for a month never
 * swept again, so "traces older than 30 days are deleted" held only on
 * the day the process started. The sweep now also runs on a timer
 * (`retention.sweepIntervalHours`, default 24, 0 disables the timer) that
 * never keeps the process alive on its own (`unref`), and both paths are
 * one function so they cannot drift.
 *
 * The server starts the boot sweep after its transport is connected and
 * does not wait for it: the store deletes in short steps with the event
 * loop free between them (SqliteAdapter.deleteTracesOlderThan), so a
 * client is answered while a large sweep runs.
 *
 * The sweep deletes traces (spans cascade) and evaluations by their own
 * age; an evaluation younger than the window whose trace is swept keeps
 * its scores and loses its text (see SqliteAdapter.deleteTracesOlderThan).
 *
 * One thing is kept past the window: the pinned baseline run, with its
 * evaluations. It is the `before` every later run is compared against, and
 * the sweep used to delete it at the window like everything else. Every
 * sweep that keeps some of it says so in the log, with the run and the
 * counts, so the window is never quietly longer than its number. Dataset
 * cases and labels are not traces or evaluations and were never swept.
 *
 * After a sweep that deleted rows, the file is rewritten from the rows it
 * keeps (retention.rewriteAfterSweep, on by default for a file up to
 * retention.rewriteMaxMB; SqliteAdapter.rewriteFile). Deleting a row zeroes
 * it where it is, but SQLite moves rows between pages as they fill and
 * empty, and a page a row left can keep its old copy in its unused space
 * (#758). No delete reaches that copy, and a rewrite does not carry it
 * over. Every sweep that deleted rows says in its line whether the file
 * was rewritten, how long that took, and when it was not, why.
 */
import type { IrisConfig } from './types/config.js';
import type { FileRewrite, IStorageAdapter } from './types/query.js';
import { LOCAL_TENANT } from './types/tenant.js';
import { deleteLeftovers, LEFTOVER_AGE_MS, pruneBackups } from './storage/backup.js';
import { heldTimerMs } from './utils/timer.js';

export interface RetentionLogger {
  info(msg: string): void;
  warn(msg: string): void;
}

export interface SweepOutcome {
  deletedTraces: number;
  deletedEvals: number;
  /** Copies of the database taken before a migration and older than the window (storage/backup.ts). */
  deletedBackups: number;
  /** What is older than the window and was kept: the pinned baseline run's traces and evaluations. Null when there is none. */
  kept: { runId: string; traces: number; evaluations: number } | null;
  /** Whether iris.db was rewritten after the sweep, and when it was not, why. */
  rewrite: SweepRewrite;
}

/** The rewrite after a sweep: what rewriteFile did, or why it was not asked. */
export type SweepRewrite = FileRewrite | { rewritten: false; reason: 'off' | 'nothing-deleted' } | { rewritten: false; reason: 'failed'; error: string };

/** A megabyte in retention.rewriteMaxMB: 1,048,576 bytes. */
export const MB = 2 ** 20;
const mb = (bytes: number) => `${(bytes / MB).toFixed(1)} MB`;

/** After the sweep's deletes: rewrite the file unless the setting is off; a failure is reported, not thrown. */
async function rewriteAfterSweep(storage: IStorageAdapter, config: IrisConfig): Promise<SweepRewrite> {
  if (!config.retention.rewriteAfterSweep) return { rewritten: false, reason: 'off' };
  try {
    return await storage.rewriteFile(config.retention.rewriteMaxMB * MB);
  } catch (err) {
    return { rewritten: false, reason: 'failed', error: err instanceof Error ? err.message : String(err) };
  }
}

/** The end of the sweep's line: what the rewrite did, and when it did not run, why and what that leaves in the file. */
function rewriteClause(r: SweepRewrite, config: IrisConfig): string {
  const moved = 'where SQLite moved a row inside the file before it was deleted, a copy of its text can stay readable in the file';
  if (r.rewritten) {
    const where = r.on === 'worker' ? '' : " on the server's own connection, which held requests meanwhile (the checkpoint worker is not running)";
    const tail = r.logEmptied
      ? ': no copy of a deleted row is left in it or in its write-ahead log'
      : ': something was reading the file or the server was closing, so its old pages leave the file as soon as the write-ahead log can be emptied';
    return `; the database file was rewritten from the rows it keeps in ${(r.ms / 1000).toFixed(2)} s${where} (${mb(r.bytesBefore)} before, ${mb(r.bytesAfter)} after)${tail}`;
  }
  switch (r.reason) {
    case 'off':
      return `; the database file was not rewritten (retention.rewriteAfterSweep is false): ${moved} until --purge`;
    case 'over-size':
      return `; the database file was not rewritten: it is ${mb(r.bytes)}, over retention.rewriteMaxMB (${config.retention.rewriteMaxMB} MB): ${moved} until a sweep rewrites it or --purge`;
    case 'failed':
      return `; rewriting the database file failed (${r.error}): ${moved} until a sweep rewrites it or --purge. The next sweep that deletes rows tries again`;
    case 'closing':
      return '; the database file was not rewritten: the server was closing';
    default:
      return '';
  }
}

/**
 * One sweep for the local tenant. Never throws — a failed sweep is logged
 * and the server keeps serving; the next tick tries again.
 */
export async function runRetentionSweep(storage: IStorageAdapter, config: IrisConfig, logger: RetentionLogger): Promise<SweepOutcome | null> {
  if (config.retention.days <= 0) return null;
  try {
    const deletedTraces = await storage.deleteTracesOlderThan(LOCAL_TENANT, config.retention.days);
    /*
     * Evaluations too (#372). Deleting a trace only NULLs trace_id on
     * its evaluations, so every eval row — output_text verbatim,
     * including whatever no_pii flagged — used to outlive the retention
     * window indefinitely while the traces around it were swept.
     */
    const deletedEvals = await storage.deleteEvalResultsOlderThan(LOCAL_TENANT, config.retention.days);
    let rewrite: SweepRewrite = { rewritten: false, reason: 'nothing-deleted' };
    if (deletedTraces + deletedEvals > 0) {
      // Fold the WAL into the main file and truncate it, so the swept
      // rows do not survive as readable text in iris.db-wal.
      await storage.checkpoint();
      rewrite = await rewriteAfterSweep(storage, config);
      const line = `Retention cleanup: deleted ${deletedTraces} trace(s) and ${deletedEvals} evaluation(s) older than ${config.retention.days} days${rewriteClause(rewrite, config)}`;
      if (!rewrite.rewritten && rewrite.reason === 'failed') logger.warn(line);
      else logger.info(line);
    } else {
      logger.info(`Retention cleanup: nothing older than ${config.retention.days} days was deleted, so the database file was not rewritten`);
    }
    /*
     * A copy taken before a migration or a restore holds every trace as it
     * was then, so one older than the window holds traces the window says
     * are gone: it goes too, even when it is the only copy (#704). The
     * backups `iris-eval backup` wrote are the person's own copies, kept
     * where they chose: the sweep leaves them (storage/backup.ts).
     */
    const deletedBackups = config.storage.path === ':memory:' ? 0 : pruneBackups(config.storage.path, { olderThan: new Date(Date.now() - config.retention.days * 86_400_000) }).length;
    if (deletedBackups > 0) logger.info(`Retention cleanup: deleted ${deletedBackups} copy(ies) of the database taken before an upgrade or a restore, older than ${config.retention.days} days`);
    // What a stopped restore or copy left beside the database: a server running for weeks would otherwise keep it as long.
    const leftovers = config.storage.path === ':memory:' ? 0 : deleteLeftovers(config.storage.path, { olderThan: new Date(Date.now() - LEFTOVER_AGE_MS) }).length;
    if (leftovers > 0) logger.info(`Retention cleanup: deleted ${leftovers} file(s) a stopped restore or copy left beside the database`);
    // What was kept is a report on a sweep that already ran: a failure to count it does not undo the sweep or hide what it deleted.
    let kept: SweepOutcome['kept'] = null;
    try {
      kept = await storage.keptPastRetention(LOCAL_TENANT, config.retention.days);
    } catch (err) {
      logger.warn(`Retention cleanup: could not count what the pinned baseline run keeps past the window: ${err instanceof Error ? err.message : String(err)}`);
    }
    if (kept) {
      logger.info(
        `Retention cleanup: kept ${kept.traces} trace(s) and ${kept.evaluations} evaluation(s) older than ${config.retention.days} days: they belong to the pinned baseline run ${kept.runId}. ` +
          'Unpin the run and the next sweep deletes them.',
      );
    }
    return { deletedTraces, deletedEvals, deletedBackups, kept, rewrite };
  } catch (err) {
    logger.warn(`Retention cleanup skipped: ${err instanceof Error ? err.message : String(err)}`);
    return null;
  }
}

/**
 * The timer. Returns the handle (already unref'd) so a caller can clear it
 * on shutdown, or null when retention or the timer is disabled.
 */
export function scheduleRetentionSweep(storage: IStorageAdapter, config: IrisConfig, logger: RetentionLogger): NodeJS.Timeout | null {
  const hours = config.retention.sweepIntervalHours;
  if (config.retention.days <= 0 || !(hours > 0)) return null;
  // Held at the longest a timer waits (about 596 hours): past it the interval would be 1 ms, a sweep on every tick.
  const timer = setInterval(() => {
    void runRetentionSweep(storage, config, logger);
  }, heldTimerMs(hours * 60 * 60 * 1000));
  timer.unref();
  return timer;
}
