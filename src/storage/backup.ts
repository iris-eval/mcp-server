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
 * Which copy is newer is read from the number in its name and not from its
 * time: a copy taken while another is kept carries a number one past the
 * largest in use (nextCopyPath), so the copies are counted and listed in the
 * order they were taken, whatever the clock read at each. The copy a restore
 * or an upgrade has just taken carries the largest number, so it is one of
 * the kept, and the sentence that names it names a file that is there. A
 * name's time is the clock's when the copy was taken, or the last write of
 * the database it copies where the clock read earlier (copyTime): a copy's
 * age is read from it, and nothing else is.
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
 * `git add .` would publish every trace. Its name carries the database's
 * stem and, for any database but the default `<IRIS_HOME>/iris.db`, a tag
 * from the database's real path (databaseTag), so the backups of two
 * databases with one file name stay apart: `--list`, `--purge` and the
 * cleanups each reach only their own database's. The retention sweep leaves
 * backups alone; `--purge` deletes the database's backups in `backups/`
 * and names each; a backup written to a file the person named is theirs.
 *
 * Every copy is written under a temporary name, `<name>.partial-<hex>`, and
 * renamed once it is whole, so a copy stopped part-way is never listed,
 * never restored, and never one of the newest three kept. What a stopped
 * copy or restore leaves beside the database (listLeftovers) is deleted
 * once it is an hour old, by the next start, restore or retention sweep,
 * and at once by `--purge`; what a stopped backup leaves, by the next
 * backup to the same place, and by `--purge` in `backups/`.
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
import { createHash, randomBytes } from 'node:crypto';
import { basename, dirname, join, resolve } from 'node:path';
import { openDriver, type Driver, type OpenOptions } from './driver.js';
import { OWNER_ONLY_FILE_MODE } from '../utils/write-atomic.js';
import { irisHome } from '../utils/iris-home.js';
import { assertIrisDatabase, describeDatabase, hasSqliteHeader, integrityProblem, isTheDatabase, realPathOf, type DatabaseSummary } from './database-file.js';
import { IRIS_HOME_DIR_MODE } from '../config/index.js';
import { said } from '../utils/shown.js';

/** How many copies of each kind are kept per database. */
export const BACKUPS_KEPT = 3;

/** Room left beyond the copy's own size, so the copy never takes the last of the disk. */
const FREE_SPACE_MARGIN_BYTES = 64 * 1024 * 1024;

/** A copy Iris took itself, beside the database. */
export type BackupFile = (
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
    }
) & {
  /** SQLite's header, and no rollback journal beside it: false for a copy a release before 0.26.0 was still writing under its final name when it stopped. */
  complete: boolean;
  /** The number its name carries, which gives the order the copies were taken in: 0 for one taken when no other was kept, which carries none. */
  n: number;
};

export type BackupResult = { taken: true; path: string; bytes: number } | { taken: false; reason: string };

export function stamp(at: Date): string {
  return at.toISOString().replace(/[-:]/g, '').replace(/\.\d{3}Z$/, 'Z');
}

function fromStamp(s: string): Date {
  return new Date(`${s.slice(0, 4)}-${s.slice(4, 6)}-${s.slice(6, 8)}T${s.slice(9, 11)}:${s.slice(11, 13)}:${s.slice(13, 15)}Z`);
}

/** The most characters of a version a file name carries: a pre-release part may be any length, and a path may not. */
const VERSION_IN_NAME_MOST = 32;

/** A version as it may appear in a file name. */
function safe(version: string): string {
  return version.replace(/[^0-9A-Za-z.+-]/g, '_').slice(0, VERSION_IN_NAME_MOST);
}

/** The name of a copy taken at `at`; `n` is its number among the copies kept (nextCopyPath), and 0 is not written. */
export function backupPath(dbPath: string, from: string, to: string, at: Date, n = 0): string {
  return `${dbPath}.${safe(from)}-to-${safe(to)}.${stamp(at)}${n > 0 ? `-${n}` : ''}.bak`;
}

/** The name of the copy a restore keeps of the file it replaces. */
export function restoreCopyPath(dbPath: string, from: string, at: Date, n = 0): string {
  return `${dbPath}.${safe(from)}-before-restore.${stamp(at)}${n > 0 ? `-${n}` : ''}.bak`;
}

const NAME = /^(.+?)-to-(.+)\.(\d{8}T\d{6}Z)(?:-(\d{1,9}))?\.bak$/;
const RESTORE_NAME = /^(.+?)-before-restore\.(\d{8}T\d{6}Z)(?:-(\d{1,9}))?\.bak$/;

/** Windows and macOS name files without regard to case by default. */
const FOLDS_CASE = process.platform === 'win32' || process.platform === 'darwin';
const fold = (name: string) => (FOLDS_CASE ? name.toLowerCase() : name);

/** The names in `dir` that begin `prefix`, each with the rest of its name; none when `dir` cannot be read. */
function namesBeginning(dir: string, prefix: string): Array<{ name: string; rest: string }> {
  let names: string[];
  try {
    names = readdirSync(dir);
  } catch {
    return [];
  }
  return names.filter((name) => fold(name).startsWith(fold(prefix))).map((name) => ({ name, rest: name.slice(prefix.length) }));
}

/** Whether a copy is whole: SQLite's header, and no rollback journal beside it (SQLite was still writing it when it stopped). */
function isWhole(path: string): boolean {
  try {
    return hasSqliteHeader(path) && !existsSync(`${path}-journal`);
  } catch {
    return false;
  }
}

/** The copies taken of `dbPath`, before an upgrade and before a restore, newest first. */
export function listBackups(dbPath: string): BackupFile[] {
  const dir = dirname(dbPath);
  const out: BackupFile[] = [];
  for (const { name, rest } of namesBeginning(dir, `${basename(dbPath)}.`)) {
    const path = join(dir, name);
    const r = RESTORE_NAME.exec(rest);
    if (r) {
      const takenAt = fromStamp(r[2]);
      if (!Number.isNaN(takenAt.getTime())) out.push({ kind: 'restore', path, from: r[1], takenAt, complete: isWhole(path), n: Number(r[3] ?? 0) });
      continue;
    }
    const m = NAME.exec(rest);
    if (!m) continue;
    const takenAt = fromStamp(m[3]);
    if (Number.isNaN(takenAt.getTime())) continue;
    out.push({ kind: 'upgrade', path, from: m[1], to: m[2], takenAt, complete: isWhole(path), n: Number(m[4] ?? 0) });
  }
  // By the number, which is the order the copies were taken in (10 is after 9). Copies with one number, as releases before 0.26.0 left
  // them, by the time in the name, then by the name itself as its characters are numbered: the same order on every system.
  return out.sort((a, b) => b.n - a.n || b.takenAt.getTime() - a.takenAt.getTime() || (a.path < b.path ? 1 : a.path > b.path ? -1 : 0));
}

/**
 * When `dbPath` was last written, as its files record it: the later of the
 * file's own time and its write-ahead log's. undefined where there is no
 * file. It is read before the database is opened, since opening one can
 * write to it, and a copy is named for it where the clock reads earlier
 * (copyTime).
 */
export function lastWriteOf(dbPath: string): Date | undefined {
  let latest: number | undefined;
  for (const path of [dbPath, `${dbPath}-wal`]) {
    try {
      const at = statSync(path).mtimeMs;
      if (latest === undefined || at > latest) latest = at;
    } catch {
      // No such file.
    }
  }
  return latest === undefined ? undefined : new Date(latest);
}

/**
 * The time a copy is named for, taken when the clock reads `at` of a
 * database last written at `lastWrite`: the later of the two. A copy's age
 * is read from this time, and the retention sweep deletes one older than
 * retention.days. So it is never before the last write of what the copy
 * holds, to the second: a copy named for a clock that read months behind,
 * as a machine's does before its time is set, would be deleted as months
 * old by the first sweep after the clock was put right, with rows in it
 * written the day before. The last write is what the files record
 * (lastWriteOf), and whatever changes them is one: a trace stored, the start
 * of an Iris server (it writes to a store it adds no row to), a backup that
 * folds into the file the log a stopped server left. Where one of those ran
 * while the clock read so, the files carry the clock's time and the name
 * does too. Listing the copies, a restore that is refused and a backup of a
 * closed database leave the files' time as it was.
 */
export function copyTime(at: Date, lastWrite: Date | undefined): Date {
  return new Date(Math.max(at.getTime(), lastWrite?.getTime() ?? 0));
}

/**
 * The name `name(n)` gives the next copy of `dbPath`: with no number when no
 * copy is kept, else numbered one past the largest number in use. The number
 * is the order the copies were taken in. The time in a name cannot be: it is
 * the clock's, and a clock that read ahead or behind for a while leaves
 * copies whose times are out of the order they were taken in, where the
 * newest three by their times are not the last three taken. A number a prune
 * has freed is not used again while a larger one is in use.
 */
export function nextCopyPath(dbPath: string, name: (n: number) => string): string {
  let n = 0;
  for (const b of listBackups(dbPath)) n = Math.max(n, b.n + 1);
  // A file under that name that the list did not show (a folder that cannot be listed, a copy another process has just taken) is not written over.
  while (existsSync(name(n))) n += 1;
  return name(n);
}

/**
 * Delete copies of `dbPath`: all but the newest `keep` whole copies of each
 * kind, in the order they were taken (listBackups), and, when `olderThan` is
 * given, every one whose name carries a time before it. A copy that is not
 * whole is never one of the copies kept, so copies stopped part-way cannot
 * push out good ones. Returns the paths removed.
 */
export function pruneBackups(dbPath: string, options: { keep?: number; olderThan?: Date } = {}): string[] {
  const keep = options.keep ?? BACKUPS_KEPT;
  const removed: string[] = [];
  const seen = { upgrade: 0, restore: 0 };
  for (const b of listBackups(dbPath)) {
    const beyond = b.complete ? seen[b.kind]++ >= keep : keep === 0;
    if (!beyond && !(options.olderThan && b.takenAt < options.olderThan)) continue;
    // Held open by another process: the next prune tries again.
    if (removeCopy(b.path)) removed.push(b.path);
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

/**
 * The tag a backup's name carries for a database other than the default
 * one, `<IRIS_HOME>/iris.db`: the first 8 hex digits of the SHA-256 of its
 * real path. Two databases named iris.db in two folders get two tags, so
 * `--list` and `--purge` on one never reach the other's backups. A key
 * stored inside the database would follow the file when it moves, but a
 * copy of the file made by hand would carry it too, and `--purge` on the
 * copy would then delete the original's backups; the path cannot be shared
 * that way. The default database has no tag, so its backups keep the plain
 * name (iris-backup-<time>.db), and an Iris home moved whole to another
 * folder or machine keeps them its own.
 */
export function databaseTag(dbPath: string): string | undefined {
  const real = realPathOf(dbPath);
  if (real === realPathOf(join(irisHome(), 'iris.db'))) return undefined;
  return createHash('sha256').update(real).digest('hex').slice(0, 8);
}

/** What a backup of `dbPath` is named for: `iris` for the default database, `<stem>-<tag>` for any other. */
function backupStem(dbPath: string): string {
  const tag = databaseTag(dbPath);
  return tag === undefined ? stemOf(dbPath) : `${stemOf(dbPath)}-${tag}`;
}

/** The default name of a backup of `dbPath` taken at `at`, in backupsDir(). */
export function userBackupPath(dbPath: string, at: Date, n = 0): string {
  return join(backupsDir(), `${backupStem(dbPath)}-backup-${stamp(at)}${n > 0 ? `-${n}` : ''}.db`);
}

/** A file in backupsDir() named the way `iris-eval backup` names one. */
export interface UserBackup {
  path: string;
  takenAt: Date;
  /** What a backup that never finished left there (`<name>.partial-<hex>`). */
  partial: boolean;
}

const USER_BACKUP_NAME = /^(.+)-backup-(\d{8}T\d{6}Z)(?:-\d+)?\.db(\.partial-[0-9a-f]+)?$/;

/** Every file in backupsDir() named the way `iris-eval backup` names one, with the stem it was named for, newest first. */
function backupsInDir(): Array<UserBackup & { stem: string }> {
  const dir = backupsDir();
  const out: Array<UserBackup & { stem: string }> = [];
  for (const { name } of namesBeginning(dir, '')) {
    const m = USER_BACKUP_NAME.exec(name);
    if (!m) continue;
    const takenAt = fromStamp(m[2]);
    if (!Number.isNaN(takenAt.getTime())) out.push({ path: join(dir, name), takenAt, partial: m[3] !== undefined, stem: fold(m[1]) });
  }
  return out.sort((a, b) => b.takenAt.getTime() - a.takenAt.getTime() || b.path.localeCompare(a.path));
}

/** The backups of `dbPath` in backupsDir() under their default names, newest first; `partial` adds the files a backup that never finished left there. */
export function listUserBackups(dbPath: string, options: { partial?: boolean } = {}): UserBackup[] {
  const stem = fold(backupStem(dbPath));
  return backupsInDir().filter((b) => b.stem === stem && (options.partial === true || !b.partial));
}

/** The finished backups in backupsDir() that are not of `dbPath`: another database's, or this one's from when it was at another path. */
export function listOtherBackups(dbPath: string): UserBackup[] {
  const stem = fold(backupStem(dbPath));
  return backupsInDir().filter((b) => b.stem !== stem && !b.partial);
}

/** What a stopped restore or copy left beside a database. */
export interface Leftover {
  path: string;
  at: Date;
  /** `staged`: a restore's copy of the backup it was restoring (`<db>.restoring-<time>-<hex>`); `copy`: a copy before an upgrade or a restore that never finished (`<copy>.bak.partial-<hex>`). */
  kind: 'staged' | 'copy';
}

/** How long what a stopped restore, copy or backup left is kept for the process that may still be writing it: each takes seconds to minutes (measured: about 0.6 s a backup on 87 MB). */
export const LEFTOVER_AGE_MS = 3_600_000;

const STAGED_NAME = /^restoring-(\d{8}T\d{6}Z)-[0-9a-f]+$/;
const PARTIAL_COPY_NAME = /^.+?\.(\d{8}T\d{6}Z)(?:-\d+)?\.bak\.partial-[0-9a-f]+$/;

/** What a stopped restore or copy left beside `dbPath`, oldest first; `olderThan` keeps the ones a process running now may still be writing. */
export function listLeftovers(dbPath: string, options: { olderThan?: Date } = {}): Leftover[] {
  const dir = dirname(dbPath);
  const out: Leftover[] = [];
  for (const { name, rest } of namesBeginning(dir, `${basename(dbPath)}.`)) {
    const staged = STAGED_NAME.exec(rest);
    const m = staged ?? PARTIAL_COPY_NAME.exec(rest);
    if (!m) continue;
    const at = fromStamp(m[1]);
    if (Number.isNaN(at.getTime()) || (options.olderThan && at >= options.olderThan)) continue;
    out.push({ path: join(dir, name), at, kind: staged ? 'staged' : 'copy' });
  }
  return out.sort((a, b) => a.at.getTime() - b.at.getTime() || a.path.localeCompare(b.path));
}

/** Delete what listLeftovers names, with what SQLite left beside each. Returns the paths removed. */
export function deleteLeftovers(dbPath: string, options: { olderThan?: Date } = {}): string[] {
  // One still open in a restore that is running is left: it removes the file itself.
  return listLeftovers(dbPath, options)
    .filter((l) => removeCopy(l.path))
    .map((l) => l.path);
}

/** `--purge`: delete every backup of `dbPath` in backupsDir(), and what an unfinished one left. Returns the paths removed. */
export function deleteUserBackups(dbPath: string): string[] {
  // Held open by another process: the next purge tries again.
  return listUserBackups(dbPath, { partial: true })
    .filter((b) => removeCopy(b.path))
    .map((b) => b.path);
}

/** What a stopped backup to `path` left beside it (`<path>.partial-<hex>`). */
function partialsOf(path: string): string[] {
  const dir = dirname(path);
  return namesBeginning(dir, `${basename(path)}.partial-`)
    .filter(({ rest }) => /^[0-9a-f]+$/.test(rest))
    .map(({ name }) => join(dir, name));
}

const modifiedBefore = (path: string, ms: number): boolean => {
  try {
    return statSync(path).mtimeMs < ms;
  } catch {
    return false;
  }
};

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
    // What SQLite says of a database it cannot copy can hold a name read from it (said).
    throw new Error(`writing ${dest} failed (${said(err)})`);
  }
  return needed;
}

/**
 * Delete a copy and anything SQLite made beside it: a -journal beside a copy
 * stopped part-way, and a -wal and -shm beside one in WAL mode that was
 * opened. Returns whether the copy itself was there and is gone; one another
 * process holds open (Windows refuses the delete) keeps its sidecars.
 */
export function removeCopy(path: string): boolean {
  let removed = true;
  try {
    unlinkSync(path);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== 'ENOENT') return false;
    removed = false;
  }
  for (const p of [`${path}-wal`, `${path}-shm`, `${path}-journal`]) {
    try {
      unlinkSync(p);
    } catch {
      // Not there.
    }
  }
  return removed;
}
const removeQuietly = removeCopy;

/** The temporary name a copy is written under before it is renamed to `path`. */
const partialName = (path: string) => `${path}.partial-${randomBytes(6).toString('hex')}`;

/**
 * copyDatabase into a temporary name beside `dest`, renamed to `dest` once
 * it is written: a copy stopped part-way is never under the name the lists
 * and the newest-three count read (listBackups).
 */
export async function copyDatabaseAs(db: Driver, dest: string, options: CopyOptions = {}): Promise<number> {
  const partial = partialName(dest);
  const needed = await copyDatabase(db, partial, options);
  try {
    renameRetrying(partial, dest);
  } catch (err) {
    removeCopy(partial);
    throw new Error(`${partial} could not be renamed to ${dest} (${errorText(err)})`);
  }
  return needed;
}

/**
 * The first free name `name(n)` gives: a second backup of one second gets `-1`. For the backups a person asks for, which Iris
 * lists by name and never counts; the copies it keeps are numbered in the order they were taken (nextCopyPath).
 */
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
  /** When the file was last written, read before it was opened (lastWriteOf): the copy is named for it where the clock reads earlier (copyTime). */
  lastWrite?: Date | undefined;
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
    db.exec(vacuumInto(planned.partial));
    renameRetrying(planned.partial, planned.path);
  } catch (err) {
    return copyFailed(planned.partial, err);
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
    await exec(vacuumInto(planned.partial));
    renameRetrying(planned.partial, planned.path);
  } catch (err) {
    return copyFailed(planned.partial, err);
  }
  pruneBackups(dbPath);
  return { taken: true, path: planned.path, bytes: planned.needed };
}

/** The copy's name, the temporary name it is written under (created empty and owner-only), and the bytes it will take; or why there will be none. */
function planMigrationCopy(db: Driver, dbPath: string, options: BackupOptions): { path: string; partial: string; needed: number } | { taken: false; reason: string } {
  const needed = usedBytes(db);
  const full = noRoom(dirname(dbPath), needed, 0, options.freeBytes);
  if (full !== undefined) return { taken: false, reason: full.replace('this needs', 'the copy needs') };
  const at = copyTime(options.now ?? new Date(), options.lastWrite);
  const path = nextCopyPath(dbPath, (n) => backupPath(dbPath, options.from ?? 'unknown', options.to, at, n));
  const partial = partialName(path);
  try {
    createEmpty(partial);
  } catch (err) {
    return { taken: false, reason: `${partial} could not be created (${errorText(err)})` };
  }
  return { path, partial, needed };
}

function copyFailed(path: string, err: unknown): BackupResult {
  removeQuietly(path);
  return { taken: false, reason: `writing ${path} failed (${said(err)})` };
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
  /** What a stopped backup to the same place left, an hour old or more, deleted before this one was written. */
  cleaned: string[];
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

const isDirectory = (path: string): boolean => {
  try {
    return statSync(path).isDirectory();
  } catch {
    return false;
  }
};

/**
 * Write a backup of the database at `dbPath` to `target` (a path, or
 * undefined for a new name in backupsDir()). The file is written as
 * `<target>.partial-<hex>`, checked with SQLite's integrity_check, synced,
 * then renamed into place, so a backup that fails or is killed never leaves
 * a file under the target's name; what a killed one left is deleted by the
 * next backup to the same place once it is an hour old. Applies no
 * migration: a backup is of the file as it is. Safe while servers use the
 * database: VACUUM INTO is one read transaction, and writers carry on.
 */
export async function writeBackup(dbPath: string, target: string | undefined, options: WriteBackupOptions = {}): Promise<WrittenBackup> {
  if (!existsSync(dbPath)) throw new BackupRefusedError(`there is no database at ${dbPath}, so there is nothing to back up.`);
  if (!hasSqliteHeader(dbPath)) throw new BackupRefusedError(`${dbPath} is not a SQLite database, so there is nothing to back up.`);
  if (target !== undefined) {
    // Windows keeps a trailing dot or space only in the call that creates the file: Explorer could then neither rename nor delete it (measured).
    if (process.platform === 'win32' && /[. ]$/.test(target)) throw new BackupRefusedError(`${target} ends in a dot or a space, a name Windows Explorer cannot rename or delete. Name another file.`);
    // A colon in a Windows file name names a stream inside a file: `x::$DATA` writes the file x itself, and `x:name` an empty x with the copy in a stream beside its data (measured).
    if (process.platform === 'win32' && basename(resolve(target)).includes(':')) throw new BackupRefusedError(`${target} names a stream inside a file (the part after the colon), not a file. Name a file to write the backup to.`);
    if (isTheDatabase(target, dbPath)) throw new BackupRefusedError(`${target} is the database itself, or a file SQLite keeps beside it. Write the backup to another file.`);
    if (isDirectory(target)) throw new BackupRefusedError(`${target} is a directory. Name a file to write the backup to.`);
  }
  if (target === undefined) {
    // Owner-only, like the Iris home (IRIS_HOME_DIR_MODE): what goes in it is every trace, verbatim. A folder that exists keeps the mode its owner gave it.
    try {
      mkdirSync(backupsDir(), { recursive: true, mode: IRIS_HOME_DIR_MODE });
    } catch (err) {
      throw new BackupRefusedError(`${backupsDir()} could not be created (${errorText(err)}). Name a file to write the backup to instead.`);
    }
  }
  const now = options.now ?? new Date();
  const path = target ?? claimName((n) => userBackupPath(dbPath, now, n));
  if (!options.force && existsSync(path)) throw new BackupRefusedError(`${path} already exists. Name another file, or pass --force to replace it.`);
  if (!existsSync(dirname(path))) throw new BackupRefusedError(`the directory ${dirname(path)} does not exist.`);

  // What a stopped backup to the same place left, by its last write: one a backup is writing now is younger than this.
  const stale = now.getTime() - LEFTOVER_AGE_MS;
  const unfinished = target === undefined ? listUserBackups(dbPath, { partial: true }).filter((b) => b.partial).map((b) => b.path) : partialsOf(path);
  const cleaned = unfinished.filter((p) => modifiedBefore(p, stale) && removeCopy(p));

  const db = openDriver(dbPath, { fileMustExist: true, timeout: 5000, ...options.open });
  const partial = partialName(path);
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
    try {
      renameRetrying(partial, path);
    } catch (err) {
      // Measured on Windows: a file another program holds open cannot be replaced.
      throw new BackupRefusedError(`the backup could not be given the name ${path} (${errorText(err)}): another program may have a file of that name open. Close it, or name another file.`);
    }
  } catch (err) {
    removeQuietly(partial);
    throw err;
  }
  // The size of the file written, not the estimate the room check used.
  return { path, bytes: statSync(path).size, summary, cleaned };
}
