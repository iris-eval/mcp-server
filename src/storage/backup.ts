/*
 * The copies of the database: the one taken before a migration (0.20.0,
 * #704), the one taken before a restore, and the backups `iris-eval backup`
 * writes (0.26.0).
 *
 * A migration cannot be undone, and the release before it refuses the file
 * once it has run, so without a copy there is no way back. Before the first
 * pending migration is applied to a file that already holds data, the
 * adapter writes a consistent copy next to it with `VACUUM INTO` — a
 * snapshot of the committed state, the write-ahead log included, readable
 * by any SQLite and written while other processes keep reading — named for
 * the release that last migrated the file and the one migrating it now:
 *
 *   iris.db.0.19.0-to-0.20.0.20260928T101500Z.bak
 *
 * A restore (storage/restore.ts) keeps the file it replaces the same way,
 * named for the release that last migrated it:
 *
 *   iris.db.0.24.0-before-restore.20261223T221500Z.bak
 *
 * `iris-eval restore` puts either back. The newest BACKUPS_KEPT of each kind
 * are kept and older ones deleted, so the copies cannot grow without bound,
 * and three restores cannot push out the only way back across a migration.
 * A copy holds every trace as it was, so it is created owner-only like the
 * database, `--purge` deletes it with everything else, and the retention
 * sweep deletes one taken longer ago than `retention.days`.
 *
 * When the disk has no room for the copy before a migration, or it cannot
 * be written, the migration goes ahead without one and says so: refusing to
 * start would take every MCP client down over a copy the user may never
 * need, and the sentence tells them how to make one themselves. A restore
 * refuses instead: it is something the person asked for, and can wait.
 *
 * A backup (`iris-eval backup`) is the person's own copy: by default in
 * `backups/` under the Iris home (owner-only, like the home), never beside
 * the database, and never in the directory the command ran from, where one
 * `git add .` would publish every trace. The retention sweep leaves those
 * alone; `--purge`, whose promise is that no stored text is left in the
 * Iris home, deletes them and names each.
 *
 * Every copy is written by copyDatabase: `VACUUM INTO` an owner-only file
 * created empty first. Measured against the online backup API, which copies
 * page for page (`strategy/.../backup-restore/evidence`): `VACUUM INTO`
 * writes a compact file in rollback-journal mode with no free pages, so the
 * copy opens read-only anywhere and carries no deleted text left on a free
 * page; and while another process wrote a trace every 5 ms it finished in
 * about 0.6 s on 87 MB, where the backup API in steps restarted at each
 * write and finished only once the writer stopped.
 */
import { closeSync, existsSync, fsyncSync, mkdirSync, openSync, readdirSync, renameSync, statSync, statfsSync, unlinkSync } from 'node:fs';
import { randomBytes } from 'node:crypto';
import { basename, dirname, join } from 'node:path';
import { openDriver, type Driver, type OpenOptions } from './driver.js';
import { OWNER_ONLY_FILE_MODE } from '../utils/write-atomic.js';
import { irisHome } from '../utils/iris-home.js';
import { assertIrisDatabase, describeDatabase, hasSqliteHeader, integrityProblem, isTheDatabase, type DatabaseSummary } from './database-file.js';
import { IRIS_HOME_DIR_MODE } from '../config/index.js';

/** How many copies of each kind are kept per database. */
export const BACKUPS_KEPT = 3;

/** Room left beyond the copy's own size, so the copy never takes the last of the disk. */
const FREE_SPACE_MARGIN_BYTES = 64 * 1024 * 1024;

/** A copy Iris took itself, beside the database. */
export type BackupFile =
  | {
      kind: 'upgrade';
      path: string;
      /** The release that last migrated the file the copy was taken from (`unknown` when none was recorded). */
      from: string;
      /** The release that was about to migrate it. */
      to: string;
      /** When the copy was taken. */
      takenAt: Date;
    }
  | {
      kind: 'restore';
      path: string;
      /** The release that last migrated the file the restore replaced (`unknown` when none was recorded). */
      from: string;
      takenAt: Date;
    };

export type BackupResult = { taken: true; path: string; bytes: number } | { taken: false; reason: string };

export function stamp(at: Date): string {
  return at.toISOString().replace(/[-:]/g, '').replace(/\.\d{3}Z$/, 'Z');
}

function fromStamp(s: string): Date {
  return new Date(`${s.slice(0, 4)}-${s.slice(4, 6)}-${s.slice(6, 8)}T${s.slice(9, 11)}:${s.slice(11, 13)}:${s.slice(13, 15)}Z`);
}

/** A version as it may appear in a file name. */
function safe(version: string): string {
  return version.replace(/[^0-9A-Za-z.+-]/g, '_');
}

/** The name of a copy taken at `at`; `n` tells apart two taken in the same second. */
export function backupPath(dbPath: string, from: string, to: string, at: Date, n = 0): string {
  return `${dbPath}.${safe(from)}-to-${safe(to)}.${stamp(at)}${n > 0 ? `-${n}` : ''}.bak`;
}

/** The name of the copy a restore keeps of the file it replaces. */
export function restoreCopyPath(dbPath: string, from: string, at: Date, n = 0): string {
  return `${dbPath}.${safe(from)}-before-restore.${stamp(at)}${n > 0 ? `-${n}` : ''}.bak`;
}

const NAME = /^(.+?)-to-(.+)\.(\d{8}T\d{6}Z)(?:-\d+)?\.bak$/;
const RESTORE_NAME = /^(.+?)-before-restore\.(\d{8}T\d{6}Z)(?:-\d+)?\.bak$/;

/** The copies taken of `dbPath`, before an upgrade and before a restore, newest first. */
export function listBackups(dbPath: string): BackupFile[] {
  const dir = dirname(dbPath);
  const prefix = `${basename(dbPath)}.`;
  let names: string[];
  try {
    names = readdirSync(dir);
  } catch {
    return [];
  }
  const out: BackupFile[] = [];
  for (const name of names) {
    if (!name.startsWith(prefix)) continue;
    const rest = name.slice(prefix.length);
    const r = RESTORE_NAME.exec(rest);
    if (r) {
      const takenAt = fromStamp(r[2]);
      if (!Number.isNaN(takenAt.getTime())) out.push({ kind: 'restore', path: join(dir, name), from: r[1], takenAt });
      continue;
    }
    const m = NAME.exec(rest);
    if (!m) continue;
    const takenAt = fromStamp(m[3]);
    if (Number.isNaN(takenAt.getTime())) continue;
    out.push({ kind: 'upgrade', path: join(dir, name), from: m[1], to: m[2], takenAt });
  }
  return out.sort((a, b) => b.takenAt.getTime() - a.takenAt.getTime() || b.path.localeCompare(a.path));
}

/**
 * Delete copies of `dbPath`: all but the newest `keep` of each kind, and,
 * when `olderThan` is given, every one taken before it. Returns the paths
 * removed.
 */
export function pruneBackups(dbPath: string, options: { keep?: number; olderThan?: Date } = {}): string[] {
  const keep = options.keep ?? BACKUPS_KEPT;
  const removed: string[] = [];
  const seen = { upgrade: 0, restore: 0 };
  for (const b of listBackups(dbPath)) {
    const i = seen[b.kind]++;
    if (i < keep && !(options.olderThan && b.takenAt < options.olderThan)) continue;
    try {
      unlinkSync(b.path);
      removed.push(b.path);
    } catch {
      // Held open by another process or already gone: the next prune tries again.
    }
  }
  return removed;
}

/* ---- The person's own backups (iris-eval backup) ---- */

/** Where `iris-eval backup` writes when it is given no file: `backups/` under the Iris home. */
export function backupsDir(): string {
  return join(irisHome(), 'backups');
}

/** `iris.db` gives `iris`: the stem a backup of it is named for. */
function stemOf(dbPath: string): string {
  const name = basename(dbPath);
  return name.toLowerCase().endsWith('.db') ? name.slice(0, -3) : name;
}

const escapeRegExp = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

/** The default name of a backup of `dbPath` taken at `at`, in backupsDir(). */
export function userBackupPath(dbPath: string, at: Date, n = 0): string {
  return join(backupsDir(), `${stemOf(dbPath)}-backup-${stamp(at)}${n > 0 ? `-${n}` : ''}.db`);
}

/** The backups of `dbPath` in backupsDir() under their default names, newest first; `partial` adds the files a backup that never finished left there. */
export function listUserBackups(dbPath: string, options: { partial?: boolean } = {}): Array<{ path: string; takenAt: Date }> {
  const dir = backupsDir();
  const pattern = new RegExp(`^${escapeRegExp(stemOf(dbPath))}-backup-(\\d{8}T\\d{6}Z)(?:-\\d+)?\\.db${options.partial ? '(?:\\.partial-[0-9a-f]+)?' : ''}$`);
  let names: string[];
  try {
    names = readdirSync(dir);
  } catch {
    return [];
  }
  const out: Array<{ path: string; takenAt: Date }> = [];
  for (const name of names) {
    const m = pattern.exec(name);
    if (!m) continue;
    const takenAt = fromStamp(m[1]);
    if (!Number.isNaN(takenAt.getTime())) out.push({ path: join(dir, name), takenAt });
  }
  return out.sort((a, b) => b.takenAt.getTime() - a.takenAt.getTime() || b.path.localeCompare(a.path));
}

/**
 * The copies a restore stages beside the database (`<db>.restoring-<time>-<hex>`)
 * that a killed restore left behind, oldest first; `olderThan` keeps the ones
 * a restore running now may still be using.
 */
export function listRestoreLeftovers(dbPath: string, options: { olderThan?: Date } = {}): string[] {
  const dir = dirname(dbPath);
  const pattern = new RegExp(`^${escapeRegExp(basename(dbPath))}\\.restoring-(\\d{8}T\\d{6}Z)-[0-9a-f]+$`);
  let names: string[];
  try {
    names = readdirSync(dir);
  } catch {
    return [];
  }
  const out: Array<{ path: string; at: Date }> = [];
  for (const name of names) {
    const m = pattern.exec(name);
    if (!m) continue;
    const at = fromStamp(m[1]);
    if (!Number.isNaN(at.getTime()) && !(options.olderThan && at >= options.olderThan)) out.push({ path: join(dir, name), at });
  }
  return out.sort((a, b) => a.at.getTime() - b.at.getTime()).map((l) => l.path);
}

/** Delete the files listRestoreLeftovers names. Returns the paths removed. */
export function deleteRestoreLeftovers(dbPath: string, options: { olderThan?: Date } = {}): string[] {
  const removed: string[] = [];
  for (const path of listRestoreLeftovers(dbPath, options)) {
    try {
      unlinkSync(path);
      removed.push(path);
    } catch {
      // Open in a restore still running: it removes the file itself.
    }
  }
  return removed;
}

/** `--purge`: delete every backup of `dbPath` in backupsDir(), and what an unfinished one left. Returns the paths removed. */
export function deleteUserBackups(dbPath: string): string[] {
  const removed: string[] = [];
  for (const b of listUserBackups(dbPath, { partial: true })) {
    try {
      unlinkSync(b.path);
      removed.push(b.path);
    } catch {
      // Held open by another process: the next purge tries again.
    }
  }
  return removed;
}

/* ---- Writing a copy ---- */

/** Free bytes for this user on the disk holding `dir`, or undefined when the platform cannot say. */
function freeBytesOn(dir: string): number | undefined {
  try {
    const s = statfsSync(dir);
    return Number(s.bavail) * Number(s.bsize);
  } catch {
    return undefined;
  }
}

export function mib(bytes: number): string {
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

/** What `VACUUM INTO` writes for the open database: the pages in use and none of the free ones. */
export function usedBytes(db: Driver): number {
  const read = (name: string) => Number(Object.values(db.prepare(`PRAGMA ${name}`).get() as Record<string, number>)[0]);
  return Math.max(0, read('page_count') - read('freelist_count')) * read('page_size');
}

/** Why the disk holding `dir` cannot take `needed` bytes plus `reserve` and the margin; undefined when it can, or cannot say. */
export function noRoom(dir: string, needed: number, reserve = 0, freeBytes: (dir: string) => number | undefined = freeBytesOn): string | undefined {
  const available = freeBytes(dir);
  if (available === undefined || available >= needed + reserve + FREE_SPACE_MARGIN_BYTES) return undefined;
  return `the disk has ${mib(available)} free and this needs about ${mib(needed + reserve)} plus ${mib(FREE_SPACE_MARGIN_BYTES)} to spare`;
}

const vacuumInto = (path: string) => `VACUUM INTO '${path.replace(/'/g, "''")}'`;

/** Create the file empty and owner-only (VACUUM INTO writes into an empty file), so the copy is never readable by other accounts and two processes never pick one name. */
function createEmpty(path: string): void {
  closeSync(openSync(path, 'wx', OWNER_ONLY_FILE_MODE));
}

function errorText(err: unknown): string {
  return (err as NodeJS.ErrnoException)?.code ?? (err instanceof Error ? err.message : String(err));
}

export interface CopyOptions {
  /** Injectable for tests: free bytes on the disk. */
  freeBytes?: (dir: string) => number | undefined;
  /** Bytes the caller will write on the same disk after this copy, checked for now. */
  reserve?: number;
  /** Runs the VACUUM INTO, by default on `db`: the adapter's upgrade after the start runs it on the checkpoint worker's connection. */
  exec?: (sql: string) => void | Promise<void>;
}

/**
 * Write a consistent copy of the open database to `dest`, which must not
 * exist: room checked, created owner-only, then `VACUUM INTO`. Throws a
 * sentence when it cannot, with nothing left at `dest`.
 */
export async function copyDatabase(db: Driver, dest: string, options: CopyOptions = {}): Promise<number> {
  const needed = usedBytes(db);
  const full = noRoom(dirname(dest), needed, options.reserve ?? 0, options.freeBytes);
  if (full !== undefined) throw new Error(`there is no room for a copy at ${dest}: ${full}`);
  try {
    createEmpty(dest);
  } catch (err) {
    throw new Error(`${dest} could not be created (${errorText(err)})`);
  }
  try {
    await (options.exec ?? ((sql: string) => db.exec(sql)))(vacuumInto(dest));
  } catch (err) {
    removeQuietly(dest);
    throw new Error(`writing ${dest} failed (${err instanceof Error ? err.message : String(err)})`);
  }
  return needed;
}

/** Delete a copy and anything SQLite made beside it (a copy in WAL mode, opened to be checked, gets a -wal and a -shm). */
export function removeCopy(path: string): void {
  for (const p of [path, `${path}-wal`, `${path}-shm`, `${path}-journal`]) {
    try {
      unlinkSync(p);
    } catch {
      // Nothing was written, or it is already gone.
    }
  }
}
const removeQuietly = removeCopy;

/** The first free name `name(n)` gives, created empty: a second copy in the same second gets `-1`. */
function claimName(name: (n: number) => string): string {
  for (let n = 0; ; n++) {
    const path = name(n);
    if (existsSync(path) && n < 100) continue;
    return path;
  }
}

export interface BackupOptions {
  /** The release that last migrated the file. */
  from: string | null;
  /** The release about to migrate it. */
  to: string;
  now?: Date;
  /** Injectable for tests: free bytes on the disk. */
  freeBytes?: (dir: string) => number | undefined;
}

/**
 * Write a consistent copy of the open database next to it, then prune the
 * older copies. Never throws: a copy that cannot be made is a reason.
 */
export function backupDatabase(db: Driver, dbPath: string, options: BackupOptions): BackupResult {
  const planned = planMigrationCopy(db, dbPath, options);
  if (!('path' in planned)) return planned;
  try {
    db.exec(vacuumInto(planned.path));
  } catch (err) {
    return copyFailed(planned.path, err);
  }
  pruneBackups(dbPath);
  return { taken: true, path: planned.path, bytes: planned.needed };
}

/**
 * backupDatabase, with the copy itself written by `exec` on another
 * connection to the same file: the checkpoint worker's, so the seconds a
 * large file takes to copy are not spent on the event loop
 * (sqlite-adapter.ts, the upgrade after the start). `db` only reads the
 * sizes the disk check needs.
 */
export async function backupDatabaseWith(db: Driver, dbPath: string, options: BackupOptions, exec: (sql: string) => Promise<void>): Promise<BackupResult> {
  const planned = planMigrationCopy(db, dbPath, options);
  if (!('path' in planned)) return planned;
  try {
    await exec(vacuumInto(planned.path));
  } catch (err) {
    return copyFailed(planned.path, err);
  }
  pruneBackups(dbPath);
  return { taken: true, path: planned.path, bytes: planned.needed };
}

/** The copy's path, created empty and owner-only, and the bytes it will take; or why there will be none. */
function planMigrationCopy(db: Driver, dbPath: string, options: BackupOptions): { path: string; needed: number } | { taken: false; reason: string } {
  const needed = usedBytes(db);
  const full = noRoom(dirname(dbPath), needed, 0, options.freeBytes);
  if (full !== undefined) return { taken: false, reason: full.replace('this needs', 'the copy needs') };
  const at = options.now ?? new Date();
  for (let n = 0; ; n++) {
    const path = backupPath(dbPath, options.from ?? 'unknown', options.to, at, n);
    try {
      createEmpty(path);
      return { path, needed };
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === 'EEXIST' && n < 100) continue;
      return { taken: false, reason: `${path} could not be created (${errorText(err)})` };
    }
  }
}

function copyFailed(path: string, err: unknown): BackupResult {
  removeQuietly(path);
  return { taken: false, reason: `writing ${path} failed (${err instanceof Error ? err.message : String(err)})` };
}

/* ---- iris-eval backup ---- */

/** Refused before anything was written: the sentence says why. */
export class BackupRefusedError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'BackupRefusedError';
  }
}

export interface WriteBackupOptions {
  /** Replace a file already at the target. */
  force?: boolean;
  now?: Date;
  freeBytes?: (dir: string) => number | undefined;
  /** Driver choice for tests (OpenOptions.driver, loadNode, loadNative). */
  open?: Pick<OpenOptions, 'driver' | 'loadNode' | 'loadNative' | 'allowFallback'>;
  /** Tests: runs the VACUUM INTO in place of the connection (CopyOptions.exec). */
  exec?: CopyOptions['exec'];
}

export interface WrittenBackup {
  path: string;
  bytes: number;
  summary: DatabaseSummary;
}

const TRANSIENT_RENAME_ERRORS = new Set(['EPERM', 'EACCES', 'EBUSY']);

function renameRetrying(from: string, to: string): void {
  for (let attempt = 0; ; attempt++) {
    try {
      renameSync(from, to);
      return;
    } catch (err) {
      // Windows can deny a rename for a moment while a scanner or indexer holds the file (utils/write-atomic.ts).
      if (attempt >= 4 || !TRANSIENT_RENAME_ERRORS.has((err as NodeJS.ErrnoException).code ?? '')) throw err;
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 10 * (attempt + 1));
    }
  }
}

/**
 * Write a backup of the database at `dbPath` to `target` (a path, or
 * undefined for a new name in backupsDir()). The file is written as
 * `<target>.partial-<hex>`, checked with SQLite's integrity_check, synced,
 * then renamed into place, so a backup that fails or is killed never leaves
 * a file under the target's name. Applies no migration: a backup is of the
 * file as it is. Safe while servers use the database: VACUUM INTO is one
 * read transaction, and writers carry on.
 */
export async function writeBackup(dbPath: string, target: string | undefined, options: WriteBackupOptions = {}): Promise<WrittenBackup> {
  if (!existsSync(dbPath)) throw new BackupRefusedError(`there is no database at ${dbPath}, so there is nothing to back up.`);
  if (!hasSqliteHeader(dbPath)) throw new BackupRefusedError(`${dbPath} is not a SQLite database, so there is nothing to back up.`);
  if (target !== undefined && isTheDatabase(target, dbPath)) {
    throw new BackupRefusedError(`${target} is the database itself, or a file SQLite keeps beside it. Write the backup to another file.`);
  }
  if (target === undefined) {
    // Owner-only, like the Iris home (IRIS_HOME_DIR_MODE): what goes in it is every trace, verbatim. A folder that exists keeps the mode its owner gave it.
    try {
      mkdirSync(backupsDir(), { recursive: true, mode: IRIS_HOME_DIR_MODE });
    } catch (err) {
      throw new BackupRefusedError(`${backupsDir()} could not be created (${errorText(err)}). Name a file to write the backup to instead.`);
    }
  }
  const path = target ?? claimName((n) => userBackupPath(dbPath, options.now ?? new Date(), n));
  if (!options.force && existsSync(path)) throw new BackupRefusedError(`${path} already exists. Name another file, or pass --force to replace it.`);
  if (!existsSync(dirname(path))) throw new BackupRefusedError(`the directory ${dirname(path)} does not exist.`);

  const db = openDriver(dbPath, { fileMustExist: true, timeout: 5000, ...options.open });
  const partial = `${path}.partial-${randomBytes(6).toString('hex')}`;
  let summary!: DatabaseSummary;
  try {
    assertIrisDatabase(db, dbPath);
    await copyDatabase(db, partial, { freeBytes: options.freeBytes, ...(options.exec ? { exec: options.exec } : {}) });
  } catch (err) {
    throw err instanceof Error && err.name !== 'NotAnIrisDatabaseError' ? new BackupRefusedError(`${err.message}.`) : err;
  } finally {
    db.close();
  }
  try {
    const check = openDriver(partial, { fileMustExist: true, readOnly: true, ...options.open });
    try {
      const problem = integrityProblem(check);
      if (problem !== undefined) throw new Error(`SQLite's integrity_check found the copy damaged (${problem})`);
      assertIrisDatabase(check, partial);
      // What the copy holds, read off the copy: a server writing meanwhile makes the database hold more by now.
      summary = describeDatabase(check);
    } finally {
      check.close();
    }
    const fd = openSync(partial, 'r+');
    try {
      fsyncSync(fd);
    } finally {
      closeSync(fd);
    }
    if (!options.force && existsSync(path)) throw new BackupRefusedError(`${path} appeared while the backup was written. Name another file, or pass --force to replace it.`);
    renameRetrying(partial, path);
  } catch (err) {
    removeQuietly(partial);
    throw err;
  }
  // The size of the file written, not the estimate the room check used.
  return { path, bytes: statSync(path).size, summary };
}
