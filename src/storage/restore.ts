/*
 * `iris-eval restore` (0.26.1): replace the database with a backup, and keep
 * what it replaced.
 *
 * The order is chosen so nothing touches the database until every check on
 * the backup has passed, and the lock on it is held for the shortest time:
 *
 *   1. The backup, read as bytes by Iris's own reader and never opened
 *      with SQLite (sqlite-file.ts says why: SQLite runs what a file it
 *      opens defines, and a backup can come from someone else): SQLite's
 *      header, an Iris ledger, and every migration in it one this build
 *      knows (step 3 rebuilds the tables from them, so a backup a newer
 *      release migrated is restored with that release). An older one is
 *      restored at the migrations it holds, and the next start migrates it
 *      with its own copy first, so a restore can also take a file back to
 *      an older release.
 *   2. Room for the files below, on the database's disk.
 *   3. Staged beside the database: a store this build makes, with the
 *      backup's rows written into the tables its own migrations create
 *      (restore-rows.ts). What the file held that Iris did not create is
 *      left in the file and named in the report; the search index is built
 *      again from the traces at the next start. Then integrity_check: the
 *      bytes checked are the bytes written, and the backup itself is only
 *      ever read.
 *   4. The database locked exclusively (OpenOptions.exclusive): refused at
 *      once while another connection holds a lock on it. Every Iris server
 *      holds one from its start, idle or writing, and so does any program
 *      reading or writing the file through SQLite (36 of 36 holders refused,
 *      measured). A plain file handle, or a connection that has not read the
 *      file yet, holds none and is not refused: it reads the restored file
 *      when it does read. Under the lock, a copy of the database, the writes
 *      still in its log included, written under a temporary name and renamed
 *      once whole: `<db>.<release>-before-restore.<time>.bak`. And what
 *      judge calls have spent of each day's budget: that count is the
 *      database's own and never a backup's (judge-spend.ts), so SQLite
 *      copies it from the database into the staged copy, and that one table
 *      of the staged copy is checked again.
 *   5. The lock let go, and the staged copy written into the database with
 *      SQLite's online backup API (Driver.backupInto): one transaction
 *      through the database's own log, so it holds the old database or the
 *      new one and never a mix (the tests kill it in the middle of the
 *      write and just after it commits), and the file keeps its identity.
 *      A rename would not: on Windows it fails while a process has the file
 *      open, and on POSIX a process that opened it keeps writing to the old
 *      file through the log's name, which is how SQLite files get corrupted.
 *   6. Read back: the pages written are the staged copy's, the ledger and the
 *      counts match, quick_check passes; the log folded in (TRUNCATE), so it
 *      is on disk. Then the lock tried again: a process that opened the file
 *      meanwhile is said, so the person restarts it.
 *
 * Restore leaves config.json, the deployed rules, the audit log and the
 * preferences alone: they are configuration, and the audit log is
 * append-only, so an older one put back would erase the record of every
 * rule change since. It leaves what judge calls have spent as the database
 * had it, as a restart does: the count is of what was spent through this
 * database, whatever traces it holds. The output says so, or says that the
 * count could not be copied, and the restored database then counts from
 * zero. A path with no database holds no count, so the database a restore
 * creates there counts from zero as well, and each sentence that sends a
 * person that way (moveAway) says so.
 */
import { closeSync, existsSync, mkdirSync, openSync, statSync } from 'node:fs';
import { randomBytes } from 'node:crypto';
import { dirname } from 'node:path';
import { DatabaseHeldError, openDriver, type BackupStep, type Driver, type OpenOptions } from './driver.js';
import { KNOWN_MIGRATION_IDS, planOf, type MigrationPlan } from './migrations/index.js';
import { BACKUPS_KEPT, copyDatabaseAs, copyTime, deleteLeftovers, lastWriteOf, LEFTOVER_AGE_MS, mib, nextCopyPath, noRoom, pruneBackups, removeCopy, restoreCopyPath, stamp, type CopyOptions } from './backup.js';
import { checkTables, holdsTable, NotRestorableError, readLedger, stagedCeiling, stageRows, type LeftOut, type StoredLedger } from './restore-rows.js';
import { carryJudgeSpend, JUDGE_SPEND_TABLE } from './judge-spend.js';
import { NotReadableError, openSqliteFile, type SqliteFile } from './sqlite-file.js';
import { assertIrisDatabase, describeDatabase, hasSqliteHeader, integrityProblem, isTheDatabase, type DatabaseSummary } from './database-file.js';
import { BUSY_TIMEOUT_MS, NOT_THE_BASELINE_RUN } from './sqlite-adapter.js';
import { ensureOwnerOnly, OWNER_ONLY_FILE_MODE } from '../utils/write-atomic.js';
import { IRIS_HOME_DIR_MODE } from '../config/index.js';
import { PKG_VERSION } from '../config/defaults.js';
import { latestVersion } from '../utils/versions.js';
import { said, shown, shownList } from '../utils/shown.js';
import { LOCAL_TENANT } from '../types/tenant.js';
import { COMMAND } from '../identity.js';

/** Refused, with nothing changed: the message is the sentence. */
export class RestoreRefusedError extends Error {
  /** `why` is `newer` for a file a release newer than this one migrated: that release's restore takes it. */
  constructor(
    message: string,
    readonly why?: 'newer',
  ) {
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
  /** Tests: runs once the backup's rows are in the copy being built, before the backup is checked to be the file it was when it was opened. */
  afterRows?: () => void;
  /** Tests: runs once the copy to write is built beside the database, before it is checked. */
  afterStage?: (staged: string) => void | Promise<void>;
  /** Tests: runs once the database's count of judge spending is in the staged copy, before that table of the copy is checked. */
  afterCount?: (staged: string) => void | Promise<void>;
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
  /** How to put back what it replaced, as a sentence: a restore of that copy, or what does it where a restore would refuse the copy. Undefined when there was nothing to replace. */
  undo?: string;
  /**
   * What the database that was replaced held that Iris did not create, where a restore of the copy is the way back: it is in the copy
   * (keptAt), and a restore of the copy does not bring it back. Absent where it held nothing of the kind.
   */
  leftInCopy?: LeftOut[];
  /** What the backup held that Iris did not create: left in the backup file, and not in the database. Empty for a backup Iris wrote that nothing else has changed. */
  leftOut: LeftOut[];
  /** The local tenant's traces and evaluations older than retention.days outside the pinned baseline run: what the next start's sweep deletes. */
  pastRetention?: { days: number; traces: number; evaluations: number };
  /** Another process opened the database during the restore, and has it open still. */
  openedMeanwhile: boolean;
  /**
   * Set where the database that was replaced held a count of what judge calls spent and it could not be copied into the restored one,
   * which then counts from zero: what SQLite said. Absent where the count is as it was, which is also so where there was none.
   */
  spendNotKept?: string;
}

/** The sentence for a database another connection has open. */
export function heldSentence(dbPath: string): string {
  return (
    `${dbPath} is open in another process: an Iris server (an MCP client's, or the dashboard's), another ${COMMAND} command, or another program reading it through SQLite. ` +
    'Close the MCP clients that run Iris and stop any other Iris process or program using the file, then run restore again. Nothing was changed.'
  );
}

/** The releases a ledger's rows name, and the rows' ids. Both are text from the file: each is made safe to print, and a long list is cut (utils/shown.ts). */
const writersOf = (rows: MigrationPlan['applied']): string => shownList([...new Set(rows.map((r) => r.writerVersion))].map((w) => (w === null ? 'an unknown version' : shown(w))));
const idsOf = (rows: MigrationPlan['applied']): string => shownList(rows.map((r) => shown(r.id)));

function newerSentence(source: string, plan: MigrationPlan): string {
  const floors = plan.blocking.map((r) => r.compatFloor);
  const needs = floors.every((f) => f !== null) ? `Iris ${shown(latestVersion(floors) ?? '')} or later` : 'a newer Iris';
  return (
    `${source} was migrated by a newer Iris (${writersOf(plan.blocking)}): migration(s) ${idsOf(plan.blocking)} need ${needs}, and this is ${PKG_VERSION}. ` +
    `Restore it with that release: npx -y @iris-eval/mcp-server@latest restore <file>. Nothing was changed.`
  );
}

/** A backup with a migration this build does not know, whose floor would let this build open the file: a restore builds the tables itself, so it is refused all the same. */
function unknownSentence(source: string, plan: MigrationPlan): string {
  return (
    `${source} was migrated by a newer Iris (${writersOf(plan.unknown)}): this is ${PKG_VERSION}, which does not know migration(s) ${idsOf(plan.unknown)}, and a restore builds the tables from the migrations it knows. ` +
    `Restore it with that release: npx -y @iris-eval/mcp-server@latest restore <file>. Nothing was changed.`
  );
}

const message = (err: unknown): string => (err instanceof Error ? err.message : String(err));

/**
 * The way through where a restore cannot write over the file at the database's path: with the file in another folder the path
 * holds no database, and a restore into such a path creates one. The log goes with the file: the writes still in it are the
 * database's, and SQLite reads the two together by their names.
 */
const moveAway = (dbPath: string): string => `move ${dbPath} to another folder, with ${dbPath}-wal if there is one, and run restore again: a restore into a path with no database creates one`;
/** What that way costs, said wherever it is named: the count of what judge calls have spent is the database's own (judge-spend.ts), so it goes with the file. */
const COUNTS_FROM_ZERO = "That database counts what judge calls have spent of each day's budget from zero";

/**
 * The sentence for a database SQLite cannot open, read or copy, of which a restore can therefore keep no copy: what SQLite said,
 * and the way through. A database that cannot be opened is said not to be read, as one that opens and cannot be read is: which
 * of the two a driver finds is its own (the built-in one reads a database's list as it opens it), and the way through is one.
 * `why` is what was said of it, as a sentence carries it: SQLite's own words of a database it could not read can hold a name read
 * from that database, so they come here as a text from a file does (said), and the words of a copy that failed come as the copy
 * wrote them (backup.ts), which carries what SQLite said the same way.
 */
function notReadSentence(dbPath: string, could: 'read' | 'copied before it was replaced', why: string): string {
  return `${dbPath} could not be ${could} (${why}). To restore in its place, ${moveAway(dbPath)}. ${COUNTS_FROM_ZERO}. Nothing was changed.`;
}

/** What becomes of a copy a restore kept, said where the copy holds something that a restore of it does not put back (pruneBackups, and the retention sweep). */
export const COPIES_KEPT = `Iris keeps the newest ${BACKUPS_KEPT} such copies, and deletes one older than retention.days`;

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

/** A backup that passed a restore's first checks. The caller closes `file`. */
interface OpenedBackup {
  file: SqliteFile;
  ledger: StoredLedger;
  plan: MigrationPlan;
}

/**
 * A restore's first checks on a backup, which is read as bytes and never
 * opened with SQLite: it is a SQLite file this reader reads, it holds an
 * Iris ledger and the two tables every release has had, and every migration
 * in the ledger is one this build knows. Throws RestoreRefusedError.
 */
function openBackup(source: string): OpenedBackup {
  const refuse = (sentence: string): never => {
    throw new RestoreRefusedError(sentence);
  };
  const unreadable = (err: unknown): never => refuse(`${source} could not be read (${message(err)}). Nothing was changed.`);
  let file: SqliteFile;
  try {
    file = openSqliteFile(source);
  } catch (err) {
    return unreadable(err);
  }
  try {
    let ledger: StoredLedger | undefined;
    try {
      ledger = readLedger(file, source);
    } catch (err) {
      if (err instanceof NotRestorableError) refuse(`${err.message} Nothing was changed.`);
      unreadable(err);
    }
    // The two things assertIrisDatabase asks of a database: a ledger with a row in it, and the two tables every release has had.
    if (ledger === undefined || !holdsTable(file, 'traces') || !holdsTable(file, 'eval_results')) {
      return refuse(`${source} is a SQLite database but not an Iris one: it has no Iris migrations ledger, or no trace and evaluation tables. Nothing was changed.`);
    }
    const plan = planOf(ledger.said);
    if (plan.blocking.length > 0) throw new RestoreRefusedError(newerSentence(source, plan), 'newer');
    if (plan.unknown.length > 0) throw new RestoreRefusedError(unknownSentence(source, plan), 'newer');
    return { file, ledger, plan };
  } catch (err) {
    file.close();
    throw err;
  }
}

/**
 * How to put back what a restore replaced, as the sentence it prints, and
 * what the database that was replaced held that Iris did not create. A
 * restore of the copy puts it back, unless a restore would refuse the copy:
 * a release newer than this one migrated the database, or the file at the
 * path was not a database Iris wrote, or is one no longer (a table of
 * Iris's altered by hand). The sentence then says what does, so the way
 * back that is printed is one that works. It is read from the copy on disk,
 * by the checks the undo itself will run on the copy's ledger, its tables
 * and their columns (checkTables). Of the rows of Iris's tables in the
 * copy, the ledger's alone are read for it: a row that a table Iris builds
 * would not take is found by the undo.
 */
function undoSentence(keptAt: string, open: NonNullable<RestoreOptions['open']>): { sentence: string; leftInCopy: LeftOut[] } {
  let why: 'newer' | 'refused' | undefined;
  let leftInCopy: LeftOut[] = [];
  try {
    const kept = openBackup(keptAt);
    try {
      leftInCopy = checkTables(kept.file, keptAt, kept.ledger, { open, known: KNOWN_MIGRATION_IDS, shown });
    } finally {
      kept.file.close();
    }
  } catch (err) {
    why = err instanceof RestoreRefusedError && err.why === 'newer' ? 'newer' : 'refused';
  }
  if (why === 'newer') {
    return { sentence: `The database it replaced was migrated by a newer Iris and is kept at ${keptAt}; to undo, restore it with that release: npx -y @iris-eval/mcp-server@latest restore <file>.`, leftInCopy: [] };
  }
  if (why === 'refused') {
    return { sentence: `What it replaced is kept at ${keptAt}. It is not a database Iris wrote, so ${COMMAND} restore does not put it back. To keep it, copy that file somewhere else: ${COPIES_KEPT}.`, leftInCopy: [] };
  }
  return { sentence: `The database it replaced is kept at ${keptAt}; to undo, run ${COMMAND} restore on it.`, leftInCopy };
}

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
  // The database's last write as its files record it, read before anything here opens it: what the copy kept of it is named for where the clock reads earlier (copyTime).
  const lastWrite = lastWriteOf(dbPath);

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
  let leftOut: LeftOut[] = [];
  let restored!: DatabaseSummary;
  let replaced: DatabaseSummary | undefined;
  let undo: string | undefined;
  let leftInCopy: LeftOut[] = [];
  let spendNotKept: string | undefined;
  try {
    // The write needs the driver's backup function: a driver without one is refused here, before any work. It is asked of a connection to no file.
    const driver = openDriver(':memory:', { ...open });
    const cannotBackup = driver.cannotBackup;
    driver.close();
    if (cannotBackup !== undefined) refuse(`${cannotBackup} Nothing was changed.`);

    const unreadable = (err: unknown): never => refuse(`${source} could not be read (${message(err)}). Nothing was changed.`);
    const { file, ledger } = openBackup(source);
    try {
      /*
       * 2. Room. While the copy is staged: the copy, at most its ceiling, which is where staging stops. After it: the copy, a copy of what
       * it replaces (at most its size on disk), and the log the write grows to (the pages plus 24 bytes a page).
       */
      const stagedBytes = stagedCeiling(file.usedBytes);
      const full = noRoom(dirname(dbPath), stagedBytes, onDisk(dbPath) + Math.ceil(stagedBytes * 1.01), options.freeBytes);
      if (full !== undefined) refuse(`there is no room to restore into ${dirname(dbPath)}: ${full}. Nothing was changed.`);

      /* 3. Staged beside the database. */
      try {
        mkdirSync(dirname(dbPath), { recursive: true, mode: IRIS_HOME_DIR_MODE });
      } catch (err) {
        refuse(`${dirname(dbPath)} could not be created (${message(err)}). Nothing was changed.`);
      }
      // A name a later restore tidies (listLeftovers), should this one be stopped part-way.
      staged = `${dbPath}.restoring-${stamp(at)}-${randomBytes(4).toString('hex')}`;
      try {
        // Every table is read row by row, so a damaged table page stops it, and every index is built from the rows: the copy holds every row the backup does but its count of judge spending (judge-spend.ts), or there is none.
        leftOut = stageRows(file, source, staged, ledger, { open, known: KNOWN_MIGRATION_IDS, shown, ...(options.afterRows ? { afterRows: options.afterRows } : {}) });
      } catch (err) {
        // stageRows removes what it made.
        staged = undefined;
        // A file written to while it was read can fail in any of these ways first: the reason said is that one.
        let cause: unknown = err;
        try {
          file.assertUnchanged();
        } catch (changed) {
          cause = changed;
        }
        if (cause instanceof NotRestorableError) refuse(`${cause.message} Nothing was changed.`);
        if (cause instanceof NotReadableError) unreadable(cause);
        const why = /database or disk is full/i.test(message(cause))
          ? `its rows took more than ${mib(stagedBytes)} as they were copied, more than a store holds whose header says it uses ${mib(file.usedBytes)}; or the disk filled`
          : message(cause);
        refuse(`${source} could not be read whole (${why}). Nothing was changed.`);
      }
    } finally {
      file.close();
    }
    await options.afterStage?.(staged!);
    stagedDb = openDriver(staged!, { fileMustExist: true, readOnly: true, ...open });
    const problem = integrityProblem(stagedDb);
    if (problem !== undefined) refuse(`the copy of ${source} staged at ${staged} fails SQLite's integrity_check (${problem}). Nothing was changed.`);
    restored = describeDatabase(stagedDb);
    // What is about to be written is a store this build starts on: its ledger, read as a start reads it, names no migration this build does not know.
    if (restored.plan.unknown.length > 0) refuse(`the copy of ${source} staged at ${staged} lists a migration this build does not know, so it is not written. Nothing was changed.`);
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
      return refuse(err instanceof DatabaseHeldError ? heldSentence(dbPath) : notReadSentence(dbPath, 'read', said(err)));
    }
    try {
      // A file with nothing in it (one this restore just created, which the lock gave its first page) has nothing to keep.
      let holdsSomething = false;
      try {
        holdsSomething = Number((lock.prepare('SELECT COUNT(*) AS n FROM sqlite_master').get() as { n: number }).n) > 0;
      } catch (err) {
        // The native driver opens a file without reading it: a database whose own list of what it holds cannot be read is found here.
        refuse(notReadSentence(dbPath, 'read', said(err)));
      }
      if (holdsSomething) {
        const wal = String(Object.values(lock.prepare('PRAGMA journal_mode').get() as Record<string, string>)[0]).toLowerCase() === 'wal';
        if (wal && pragmaNumber(lock, 'page_size') !== stagedPageSize) {
          // The copy has the backup's page size (restore-rows.ts), so this is a backup of a database with one page size restored into a database with another.
          refuse(
            `${source} uses ${stagedPageSize}-byte pages and ${dbPath} ${pragmaNumber(lock, 'page_size')}-byte ones, which SQLite cannot change on a database in WAL mode. ` +
              `To restore it, ${moveAway(dbPath)} with the backup's pages. ${COUNTS_FROM_ZERO}: the count so far stays in the file you moved. Nothing was changed.`,
          );
        }
        try {
          assertIrisDatabase(lock, dbPath);
          replaced = describeDatabase(lock);
        } catch {
          // Not an Iris database: it is replaced all the same, and kept first.
        }
        // What judge calls have spent of each day's budget is this database's own count, and stays with it (judge-spend.ts): SQLite copies it into the staged copy here, under the lock.
        const carried = carryJudgeSpend(lock, staged!, open);
        spendNotKept = carried.error;
        await options.afterCount?.(staged!);
        if (carried.rows > 0) {
          // The one table whose rows were written since the staged copy was checked whole is checked again.
          const miscopied = integrityProblem(stagedDb, JUDGE_SPEND_TABLE);
          if (miscopied !== undefined) refuse(`the copy of ${source} staged at ${staged} fails SQLite's integrity_check with the database's count of judge spending in it (${miscopied}). Nothing was changed.`);
        }
        // Named for the clock's time, or for the database's last write where the clock reads earlier: a copy's age is read from its name (copyTime).
        const takenAt = copyTime(at, lastWrite);
        keptAt = nextCopyPath(dbPath, (n) => restoreCopyPath(dbPath, replaced?.plan.lastWriter ?? 'unknown', takenAt, n));
        try {
          // Under a temporary name until it is whole: a restore killed here leaves no copy the lists or the newest three count.
          await copyDatabaseAs(lock, keptAt!, { freeBytes: () => undefined, ...(options.keepExec ? { exec: options.keepExec } : {}) });
        } catch (err) {
          keptAt = undefined;
          refuse(notReadSentence(dbPath, 'copied before it was replaced', message(err)));
        }
      }
    } finally {
      lock.close();
    }
    // Made before the write, from the copy as it is on disk.
    if (keptAt !== undefined) ({ sentence: undo, leftInCopy } = undoSentence(keptAt, open));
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
  const back = undo !== undefined ? ` ${undo}` : '';
  let pastRetention: RestoreReport['pastRetention'];
  const check = openDriver(dbPath, { fileMustExist: true, timeout: BUSY_TIMEOUT_MS, ...open });
  try {
    const now = describeDatabase(check);
    if (pragmaNumber(check, 'page_count') !== wrote || ledgerIds(now) !== ledgerIds(restored) || now.traces !== restored.traces || now.evaluations !== restored.evaluations) {
      throw new RestoreFailedError(`${dbPath} does not read back as ${source} after the write: ${now.traces} traces where the backup holds ${restored.traces}.${back}`);
    }
    const quick = String(Object.values(check.prepare('PRAGMA quick_check').get() as Record<string, string>)[0]);
    if (quick !== 'ok') throw new RestoreFailedError(`${dbPath} fails SQLite's quick_check after the write (${quick}).${back}`);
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
  // The copy this restore took carries the largest number, so it is one of the three kept: the line that names it is printed after this.
  pruneBackups(dbPath);
  return {
    dbPath,
    source,
    restored,
    ...(replaced ? { replaced } : {}),
    ...(keptAt ? { keptAt } : {}),
    ...(undo !== undefined ? { undo } : {}),
    ...(leftInCopy.length > 0 ? { leftInCopy } : {}),
    leftOut,
    ...(pastRetention ? { pastRetention } : {}),
    openedMeanwhile,
    ...(spendNotKept !== undefined ? { spendNotKept } : {}),
  };
}
