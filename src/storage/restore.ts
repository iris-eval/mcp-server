/*
 * `iris-eval restore` (0.26.0): replace the database with a backup, and keep
 * what it replaced.
 *
 * The order is chosen so nothing touches the database until every check on
 * the backup has passed, and the lock on it is held for the shortest time:
 *
 *   1. The backup, read-only: SQLite's header, an Iris ledger, and the same
 *      compatibility rule a start applies (a file a newer release migrated
 *      past this one's floor is refused; an older one is restored as it is,
 *      and the next start migrates it with its own copy first, so a restore
 *      can also take a file back to an older release).
 *   2. Room for all three files below, on the database's disk.
 *   3. Staged: `VACUUM INTO` beside the database, then integrity_check. The
 *      bytes checked are the bytes written; a hand-copied file's free pages
 *      do not come along; the backup itself is only ever read.
 *   4. The database locked exclusively (OpenOptions.exclusive): refused at
 *      once while another connection holds a lock on it. Every Iris server
 *      holds one from its start, idle or writing, and so does any program
 *      reading or writing the file through SQLite (36 of 36 holders refused,
 *      measured). A plain file handle, or a connection that has not read the
 *      file yet, holds none and is not refused: it reads the restored file
 *      when it does read. Under the lock, a copy of the database, the writes
 *      still in its log included, written under a temporary name and renamed
 *      once whole: `<db>.<release>-before-restore.<time>.bak`.
 *   5. The lock let go, and the staged copy written into the database with
 *      SQLite's online backup API (Driver.backupInto): one transaction
 *      through the database's own log, so it holds the old database or the
 *      new one and never a mix (the tests kill it in the middle of the
 *      write and just after it commits), and the file keeps its identity. A rename would not: on Windows it fails
 *      while a process has the file open, and on POSIX a process that opened
 *      it keeps writing to the old file through the log's name, which is how
 *      SQLite files get corrupted.
 *   6. Read back: the pages written are the staged copy's, the ledger and the
 *      counts match, quick_check passes; the log folded in (TRUNCATE), so it
 *      is on disk. Then the lock tried again: a process that opened the file
 *      meanwhile is said, so the person restarts it.
 *
 * Restore leaves config.json, the deployed rules, the audit log and the
 * preferences alone: they are configuration, and the audit log is
 * append-only, so an older one put back would erase the record of every
 * rule change since. The output says so.
 */
import { closeSync, existsSync, mkdirSync, openSync, statSync } from 'node:fs';
import { randomBytes } from 'node:crypto';
import { dirname } from 'node:path';
import { DatabaseHeldError, openDriver, type BackupStep, type Driver, type OpenOptions } from './driver.js';
import { inspectMigrations, type MigrationPlan } from './migrations/index.js';
import { copyDatabase, copyDatabaseAs, deleteLeftovers, LEFTOVER_AGE_MS, noRoom, pruneBackups, removeCopy, restoreCopyPath, stamp, usedBytes, type CopyOptions } from './backup.js';
import { assertIrisDatabase, describeDatabase, hasSqliteHeader, integrityProblem, isTheDatabase, type DatabaseSummary } from './database-file.js';
import { BUSY_TIMEOUT_MS, NOT_THE_BASELINE_RUN } from './sqlite-adapter.js';
import { ensureOwnerOnly, OWNER_ONLY_FILE_MODE } from '../utils/write-atomic.js';
import { IRIS_HOME_DIR_MODE } from '../config/index.js';
import { PKG_VERSION } from '../config/defaults.js';
import { latestVersion } from '../utils/versions.js';
import { LOCAL_TENANT } from '../types/tenant.js';
import { COMMAND } from '../identity.js';

/** Refused, with nothing changed: the message is the sentence. */
export class RestoreRefusedError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'RestoreRefusedError';
  }
}

/** The write ran and the database does not read back as the backup: the message names the copy of what it replaced. */
export class RestoreFailedError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'RestoreFailedError';
  }
}

export interface RestoreOptions {
  now?: Date;
  /** Injectable for tests: free bytes on the disk. */
  freeBytes?: (dir: string) => number | undefined;
  /** Driver choice for tests (OpenOptions.driver, loadNode, loadNative). */
  open?: Pick<OpenOptions, 'driver' | 'loadNode' | 'loadNative' | 'allowFallback'>;
  /** retention.days: what the next start's sweep deletes is counted against it. */
  retentionDays?: number;
  /** Tests: runs after the lock is let go and before the write, where a process that starts meanwhile lands. */
  beforeWrite?: () => void | Promise<void>;
  /** Tests: the write in steps (Driver.backupInto). */
  writeStep?: BackupStep;
  /** Tests: runs the VACUUM INTO that stages the backup (CopyOptions.exec). */
  exec?: CopyOptions['exec'];
  /** Tests: runs the VACUUM INTO that writes the copy of what is replaced (CopyOptions.exec). */
  keepExec?: CopyOptions['exec'];
  /** Tests: runs once the write has committed, before it is read back. */
  afterWrite?: () => void | Promise<void>;
}

export interface RestoreReport {
  dbPath: string;
  source: string;
  /** What the database holds now. */
  restored: DatabaseSummary;
  /** What it held before, when it was an Iris database; undefined when there was none. */
  replaced?: DatabaseSummary;
  /** The copy of what it replaced; undefined when there was nothing to replace. */
  keptAt?: string;
  /** The local tenant's traces and evaluations older than retention.days outside the pinned baseline run: what the next start's sweep deletes. */
  pastRetention?: { days: number; traces: number; evaluations: number };
  /** Another process opened the database during the restore, and has it open still. */
  openedMeanwhile: boolean;
}

/** The sentence for a database another connection has open. */
export function heldSentence(dbPath: string): string {
  return (
    `${dbPath} is open in another process: an Iris server (an MCP client's, or the dashboard's), another ${COMMAND} command, or another program reading it through SQLite. ` +
    'Close the MCP clients that run Iris and stop any other Iris process or program using the file, then run restore again. Nothing was changed.'
  );
}

function newerSentence(source: string, plan: MigrationPlan): string {
  const writers = [...new Set(plan.blocking.map((r) => r.writerVersion ?? 'an unknown version'))].join(', ');
  const floors = plan.blocking.map((r) => r.compatFloor);
  const needs = floors.every((f) => f !== null) ? `Iris ${latestVersion(floors)} or later` : 'a newer Iris';
  return (
    `${source} was migrated by a newer Iris (${writers}): migration(s) ${plan.blocking.map((r) => r.id).join(', ')} need ${needs}, and this is ${PKG_VERSION}. ` +
    `Restore it with that release: npx -y @iris-eval/mcp-server@latest restore <file>. Nothing was changed.`
  );
}

const message = (err: unknown): string => (err instanceof Error ? err.message : String(err));

function removeQuietly(path: string | undefined): void {
  if (path !== undefined) removeCopy(path);
}

/** The file this restore created, deleted when it still holds nothing and no process has opened it since (a server that started meanwhile keeps it). */
function removeIfStillEmpty(dbPath: string, open: RestoreOptions['open'] = {}): void {
  let empty = false;
  try {
    const db = openDriver(dbPath, { fileMustExist: true, exclusive: true, ...open });
    try {
      empty = Number((db.prepare('SELECT COUNT(*) AS n FROM sqlite_master').get() as { n: number }).n) === 0;
    } finally {
      db.close();
    }
  } catch {
    // Open elsewhere, or unreadable: left as it is.
  }
  if (empty) removeCopy(dbPath);
}

/** The bytes the file holds on disk, its log included: at most what a copy of it takes. */
function onDisk(dbPath: string): number {
  let n = 0;
  for (const p of [dbPath, `${dbPath}-wal`]) {
    try {
      n += statSync(p).size;
    } catch {
      // Not there.
    }
  }
  return n;
}

const pragmaNumber = (db: Driver, name: string): number => Number(Object.values(db.prepare(`PRAGMA ${name}`).get() as Record<string, number>)[0]);

function hasColumn(db: Driver, table: string, column: string): boolean {
  return (db.prepare(`PRAGMA table_info('${table}')`).all() as Array<{ name: string }>).some((c) => c.name === column);
}

/** What the next start's sweep deletes from the restored file: the local tenant's rows past the window, the pinned baseline run's kept (retention.ts). */
function countPastRetention(db: Driver, days: number, now: Date): RestoreReport['pastRetention'] {
  if (days <= 0) return undefined;
  const cutoff = new Date(now.getTime() - days * 86_400_000).toISOString();
  const tenant = hasColumn(db, 'traces', 'tenant_id');
  const baseline = hasColumn(db, 'runs', 'baseline') && hasColumn(db, 'traces', 'run_id');
  const evalRun = baseline && hasColumn(db, 'eval_results', 'run_id');
  const traceArgs: unknown[] = [...(tenant ? [LOCAL_TENANT] : []), cutoff, ...(baseline ? [LOCAL_TENANT] : [])];
  const traces = Number(
    (
      db
        .prepare(`SELECT COUNT(*) AS n FROM traces t WHERE ${tenant ? 't.tenant_id = ? AND ' : ''}t.timestamp < ?${baseline ? ` AND ${NOT_THE_BASELINE_RUN('t.run_id')}` : ''}`)
        .get(...traceArgs) as { n: number }
    ).n,
  );
  const evalArgs: unknown[] = [...(tenant ? [LOCAL_TENANT] : []), cutoff, ...(evalRun ? [LOCAL_TENANT] : [])];
  const evaluations = Number(
    (
      db
        .prepare(
          `SELECT COUNT(*) AS n FROM eval_results e WHERE ${tenant ? 'e.tenant_id = ? AND ' : ''}e.created_at < ?${
            evalRun ? ` AND ${NOT_THE_BASELINE_RUN('COALESCE(e.run_id, (SELECT t.run_id FROM traces t WHERE t.tenant_id = e.tenant_id AND t.trace_id = e.trace_id))')}` : ''
          }`,
        )
        .get(...evalArgs) as { n: number }
    ).n,
  );
  return traces + evaluations > 0 ? { days, traces, evaluations } : undefined;
}

const ledgerIds = (s: DatabaseSummary): string => s.plan.applied.map((r) => r.id).sort().join(',');

/**
 * Replace the database at `dbPath` with the backup at `source`. Throws
 * RestoreRefusedError (nothing changed) or RestoreFailedError (the write
 * ran and did not read back; the message names the copy of what it
 * replaced).
 */
export async function restoreDatabase(dbPath: string, source: string, options: RestoreOptions = {}): Promise<RestoreReport> {
  const refuse = (sentence: string): never => {
    throw new RestoreRefusedError(sentence);
  };
  if (dbPath === ':memory:') refuse('the configured database is in memory (:memory:), so there is no file to restore into.');
  const open = options.open ?? {};
  const at = options.now ?? new Date();

  /* 1. The backup. */
  let isFile = false;
  try {
    isFile = statSync(source).isFile();
  } catch {
    refuse(`${source} does not exist. Nothing was changed.`);
  }
  if (!isFile) refuse(`${source} is not a file. Nothing was changed.`);
  if (isTheDatabase(source, dbPath)) refuse(`${source} is the database itself. Name a backup to restore. Nothing was changed.`);
  if (!hasSqliteHeader(source)) refuse(`${source} is not a SQLite database. Nothing was changed.`);

  let staged: string | undefined;
  let keptAt: string | undefined;
  let createdEmpty = false;
  let stagedDb: Driver | undefined;
  let restored!: DatabaseSummary;
  let replaced: DatabaseSummary | undefined;
  try {
    let candidate: Driver;
    try {
      candidate = openDriver(source, { fileMustExist: true, readOnly: true, ...open });
    } catch (err) {
      return refuse(`${source} could not be opened (${message(err)}). Nothing was changed.`);
    }
    try {
      // The write needs the driver's backup function: a driver without one is refused here, before any work.
      if (candidate.cannotBackup !== undefined) refuse(`${candidate.cannotBackup} Nothing was changed.`);
      try {
        assertIrisDatabase(candidate, source);
      } catch (err) {
        refuse(`${err instanceof Error && err.name === 'NotAnIrisDatabaseError' ? err.message : `${source} could not be read (${message(err)}).`} Nothing was changed.`);
      }
      const plan = inspectMigrations(candidate);
      if (plan.blocking.length > 0) refuse(newerSentence(source, plan));

      /* 2. Room: the staged copy, a copy of what it replaces (at most its size on disk), and the log the write grows to (the pages plus 24 bytes a page). */
      const stagedBytes = usedBytes(candidate);
      const full = noRoom(dirname(dbPath), stagedBytes, onDisk(dbPath) + Math.ceil(stagedBytes * 1.01), options.freeBytes);
      if (full !== undefined) refuse(`there is no room to restore into ${dirname(dbPath)}: ${full}. Nothing was changed.`);

      /* 3. Staged beside the database. */
      try {
        mkdirSync(dirname(dbPath), { recursive: true, mode: IRIS_HOME_DIR_MODE });
      } catch (err) {
        refuse(`${dirname(dbPath)} could not be created (${message(err)}). Nothing was changed.`);
      }
      staged = `${dbPath}.restoring-${stamp(at)}-${randomBytes(4).toString('hex')}`;
      try {
        // VACUUM INTO stops on a damaged table page and rebuilds every index, so the staged copy holds every row the backup does, or there is none.
        await copyDatabase(candidate, staged, { freeBytes: () => undefined, ...(options.exec ? { exec: options.exec } : {}) });
      } catch (err) {
        staged = undefined;
        refuse(`${source} could not be read whole (${message(err)}). Nothing was changed.`);
      }
    } finally {
      candidate.close();
    }
    stagedDb = openDriver(staged!, { fileMustExist: true, readOnly: true, ...open });
    const problem = integrityProblem(stagedDb);
    if (problem !== undefined) refuse(`the copy of ${source} staged at ${staged} fails SQLite's integrity_check (${problem}). Nothing was changed.`);
    restored = describeDatabase(stagedDb);
    const stagedPageSize = pragmaNumber(stagedDb, 'page_size');

    /* 4. The database locked, and copied. */
    if (!existsSync(dbPath)) {
      closeSync(openSync(dbPath, 'wx', OWNER_ONLY_FILE_MODE));
      createdEmpty = true;
    }
    let lock: Driver;
    try {
      lock = openDriver(dbPath, { fileMustExist: true, exclusive: true, ...open });
    } catch (err) {
      return refuse(err instanceof DatabaseHeldError ? heldSentence(dbPath) : `${dbPath} could not be opened (${message(err)}). Nothing was changed.`);
    }
    try {
      // A file with nothing in it (one this restore just created, which the lock gave its first page) has nothing to keep.
      if (Number((lock.prepare('SELECT COUNT(*) AS n FROM sqlite_master').get() as { n: number }).n) > 0) {
        const wal = String(Object.values(lock.prepare('PRAGMA journal_mode').get() as Record<string, string>)[0]).toLowerCase() === 'wal';
        if (wal && pragmaNumber(lock, 'page_size') !== stagedPageSize) {
          refuse(`${source} uses ${stagedPageSize}-byte pages and ${dbPath} ${pragmaNumber(lock, 'page_size')}-byte ones, which SQLite cannot change on a database in WAL mode. Nothing was changed.`);
        }
        try {
          assertIrisDatabase(lock, dbPath);
          replaced = describeDatabase(lock);
        } catch {
          // Not an Iris database: it is replaced all the same, and kept first.
        }
        for (let n = 0; ; n++) {
          keptAt = restoreCopyPath(dbPath, replaced?.plan.lastWriter ?? 'unknown', at, n);
          if (!existsSync(keptAt) || n >= 100) break;
        }
        try {
          // Under a temporary name until it is whole: a restore killed here leaves no copy the lists or the newest three count.
          await copyDatabaseAs(lock, keptAt!, { freeBytes: () => undefined, ...(options.keepExec ? { exec: options.keepExec } : {}) });
        } catch (err) {
          keptAt = undefined;
          refuse(`${dbPath} could not be copied before it was replaced (${message(err)}). Nothing was changed.`);
        }
      }
    } finally {
      lock.close();
    }
  } catch (err) {
    stagedDb?.close();
    removeQuietly(staged);
    removeQuietly(keptAt);
    if (createdEmpty) removeIfStillEmpty(dbPath, open);
    throw err;
  }

  /* 5. The write. */
  const from = stagedDb!;
  let wrote: number;
  try {
    await options.beforeWrite?.();
    wrote = await from.backupInto(dbPath, options.writeStep);
  } catch (err) {
    from.close();
    removeQuietly(staged);
    const copy = keptAt ? ` The copy taken first is at ${keptAt}.` : '';
    throw new RestoreRefusedError(`Nothing was replaced: ${message(err)}. SQLite rolls an unfinished write back. If an Iris process started meanwhile, close it and run restore again.${copy}`);
  }
  from.close();
  await options.afterWrite?.();

  /* 6. Read back, on disk, and anyone who opened it meanwhile. */
  const undo = keptAt ? ` The database it replaced is at ${keptAt}; run ${COMMAND} restore on it to put it back.` : '';
  let pastRetention: RestoreReport['pastRetention'];
  const check = openDriver(dbPath, { fileMustExist: true, timeout: BUSY_TIMEOUT_MS, ...open });
  try {
    const now = describeDatabase(check);
    if (pragmaNumber(check, 'page_count') !== wrote || ledgerIds(now) !== ledgerIds(restored) || now.traces !== restored.traces || now.evaluations !== restored.evaluations) {
      throw new RestoreFailedError(`${dbPath} does not read back as ${source} after the write: ${now.traces} traces where the backup holds ${restored.traces}.${undo}`);
    }
    const quick = String(Object.values(check.prepare('PRAGMA quick_check').get() as Record<string, string>)[0]);
    if (quick !== 'ok') throw new RestoreFailedError(`${dbPath} fails SQLite's quick_check after the write (${quick}).${undo}`);
    try {
      pastRetention = countPastRetention(check, options.retentionDays ?? 0, at);
    } catch {
      // A count for a warning: a schema it cannot read leaves the warning out, never the restore.
    }
    check.pragma('wal_checkpoint(TRUNCATE)');
  } finally {
    check.close();
  }
  let openedMeanwhile = false;
  try {
    openDriver(dbPath, { fileMustExist: true, exclusive: true, ...open }).close();
  } catch (err) {
    if (err instanceof DatabaseHeldError) openedMeanwhile = true;
  }

  /* 7. Tidy: this restore's staged copy, and what a stopped restore or copy left more than an hour ago (one running now is younger). */
  removeQuietly(staged);
  deleteLeftovers(dbPath, { olderThan: new Date(at.getTime() - LEFTOVER_AGE_MS) });
  ensureOwnerOnly(dbPath, `${dbPath}-wal`, `${dbPath}-shm`);
  pruneBackups(dbPath);
  return { dbPath, source, restored, ...(replaced ? { replaced } : {}), ...(keptAt ? { keptAt } : {}), ...(pastRetention ? { pastRetention } : {}), openedMeanwhile };
}
