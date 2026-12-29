/*
 * What a database file holds, read the same way by `iris-eval backup` and
 * `iris-eval restore` (0.26.0): whether it is an Iris database at all, what
 * it holds (for the sentence each command prints), and whether SQLite finds
 * it whole.
 */
import { closeSync, openSync, readSync, realpathSync, statSync } from 'node:fs';
import { basename, dirname, resolve } from 'node:path';
import type { Driver } from './driver.js';
import { inspectMigrations, type MigrationPlan } from './migrations/index.js';

const SQLITE_HEADER = Buffer.from('SQLite format 3\0', 'latin1');

/** A file that is not an Iris database: the message is the sentence. */
export class NotAnIrisDatabaseError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'NotAnIrisDatabaseError';
  }
}

/** Whether the file starts with SQLite's 16-byte header. A file of 0 bytes does not. */
export function hasSqliteHeader(path: string): boolean {
  const fd = openSync(path, 'r');
  try {
    const head = Buffer.alloc(16);
    return readSync(fd, head, 0, 16, 0) === 16 && head.equals(SQLITE_HEADER);
  } finally {
    closeSync(fd);
  }
}

function hasTable(db: Driver, name: string): boolean {
  return db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?").get(name) !== undefined;
}

function hasColumn(db: Driver, table: string, column: string): boolean {
  return (db.prepare(`PRAGMA table_info('${table}')`).all() as Array<{ name: string }>).some((c) => c.name === column);
}

/** Refuse an open file that has no Iris migrations ledger with a row in it, or lacks the two tables every release has had. */
export function assertIrisDatabase(db: Driver, path: string): void {
  const ledger = hasTable(db, '_iris_migrations') && db.prepare('SELECT 1 FROM _iris_migrations LIMIT 1').get() !== undefined;
  if (!ledger || !hasTable(db, 'traces') || !hasTable(db, 'eval_results')) {
    throw new NotAnIrisDatabaseError(`${path} is a SQLite database but not an Iris one: it has no Iris migrations ledger, or no trace and evaluation tables.`);
  }
}

export interface DatabaseSummary {
  traces: number;
  evaluations: number;
  /** Each tenant with rows in the file, the most traces first. One install is one tenant, `local`. */
  tenants: Array<{ tenant: string; traces: number; evaluations: number }>;
  /** The verdict labels in the file, across its tenants: at twenty on one rule's fires, that rule's own number is in force (eval/labels.ts), so a restore says how many it brings in. 0 for a file from before labels. */
  labels: number;
  plan: MigrationPlan;
}

/** What an Iris database holds, across every tenant in the file. */
export function describeDatabase(db: Driver): DatabaseSummary {
  const per = (table: string): Map<string, number> => {
    if (!hasColumn(db, table, 'tenant_id')) {
      // Before 0.6.0's migration 004 every row was the one install's.
      return new Map([['local', Number((db.prepare(`SELECT COUNT(*) AS n FROM ${table}`).get() as { n: number }).n)]]);
    }
    return new Map((db.prepare(`SELECT tenant_id AS t, COUNT(*) AS n FROM ${table} GROUP BY tenant_id`).all() as Array<{ t: string; n: number }>).map((r) => [String(r.t), Number(r.n)]));
  };
  const traces = per('traces');
  const evaluations = per('eval_results');
  const tenants = [...new Set([...traces.keys(), ...evaluations.keys()])]
    .map((tenant) => ({ tenant, traces: traces.get(tenant) ?? 0, evaluations: evaluations.get(tenant) ?? 0 }))
    .filter((t) => t.traces + t.evaluations > 0)
    .sort((a, b) => b.traces - a.traces || a.tenant.localeCompare(b.tenant));
  const sum = (m: Map<string, number>) => [...m.values()].reduce((a, b) => a + b, 0);
  const labels = hasTable(db, 'verdict_labels') ? Number((db.prepare('SELECT COUNT(*) AS n FROM verdict_labels').get() as { n: number }).n) : 0;
  return { traces: sum(traces), evaluations: sum(evaluations), tenants, labels, plan: inspectMigrations(db) };
}

/**
 * SQLite's integrity_check: undefined when it answers `ok`, else what it found (the first three lines). With `table`, of that table
 * and its indexes only; the name is one this build defines, never one read from a file.
 */
export function integrityProblem(db: Driver, table?: string): string | undefined {
  let rows: Array<Record<string, unknown>>;
  try {
    rows = db.prepare(table === undefined ? 'PRAGMA integrity_check' : `PRAGMA integrity_check(${table})`).all() as Array<Record<string, unknown>>;
  } catch (err) {
    // A page too damaged to walk: SQLite throws rather than lists it.
    return err instanceof Error ? err.message : String(err);
  }
  // One finding a line, in as many rows as SQLite gives (one row can hold them all, measured), under a header naming the schema.
  const lines = rows.flatMap((r) => String(Object.values(r)[0]).split('\n')).map((l) => l.trim()).filter((l) => l !== '' && !l.startsWith('*** in database'));
  if (lines.length === 1 && lines[0] === 'ok') return undefined;
  const shown = lines.slice(0, 3).join('; ');
  return lines.length > 3 ? `${shown}; and ${lines.length - 3} more` : shown;
}

/** The file behind a path as this process names it, whether or not it exists yet: its full real path, in lower case where the file system ignores case. */
export function realPathOf(path: string): string {
  const full = resolve(path);
  let real: string;
  try {
    real = realpathSync.native(full);
  } catch {
    try {
      real = resolve(realpathSync.native(dirname(full)), basename(full));
    } catch {
      real = full;
    }
  }
  // Windows and macOS name files without regard to case by default.
  return process.platform === 'win32' || process.platform === 'darwin' ? real.toLowerCase() : real;
}

/** A file's identity, its volume and its file id, when it exists and the file system gives one. */
function identityOf(path: string): string | undefined {
  try {
    const s = statSync(path, { bigint: true });
    // A file system with no stable file ids reports 0 for every file: no identity, and the paths decide.
    return s.ino === 0n ? undefined : `${s.dev}:${s.ino}`;
  } catch {
    return undefined;
  }
}

/** A file name as the file system compares it: without regard to case on Windows and macOS. */
const asCompared = (name: string) => (process.platform === 'win32' || process.platform === 'darwin' ? name.toLowerCase() : name);

/**
 * Whether `path` names the database at `dbPath` or one of the files SQLite
 * keeps beside it, `-wal`, `-shm` and `-journal`, whether that file is on
 * disk yet or not. First by real path. Then, for a file that exists, by the
 * file itself, its volume and file id; for one that does not exist yet, by
 * its folder's volume and file id and its name. A hard link, a symbolic
 * link, a path through this machine's own network share
 * (\\localhost\C$\..., \\127.0.0.1\C$\..., \\?\UNC\...) or a bind mount
 * names the same file, or the same folder, by a path no real-path
 * comparison matches: a share's folder resolves to itself (measured on
 * Windows: a hard link and a \\localhost\C$ path each gave the database's
 * volume and file id exactly, and a share path to its folder the folder's).
 * A sidecar not on disk yet matters as much as one that is: SQLite deletes
 * or overwrites a file of that name at the next open.
 */
export function isTheDatabase(path: string, dbPath: string): boolean {
  const p = realPathOf(path);
  const id = identityOf(path);
  const full = resolve(path);
  // A file not on disk yet has no id of its own; its folder has one (NTFS, ext4, APFS), and the name decides within it.
  const sameFolder = id === undefined && identityOf(dirname(full)) !== undefined && identityOf(dirname(full)) === identityOf(dirname(resolve(dbPath)));
  const name = asCompared(basename(full));
  return ['', '-wal', '-shm', '-journal'].some((suffix) => {
    const other = `${dbPath}${suffix}`;
    if (realPathOf(other) === p) return true;
    return id !== undefined ? identityOf(other) === id : sameFolder && name === asCompared(basename(resolve(other)));
  });
}
