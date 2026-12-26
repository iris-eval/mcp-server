/*
 * `iris-eval backup` and `iris-eval restore` (0.26.0), on the storage they
 * write: storage/backup.ts (writeBackup), storage/restore.ts
 * (restoreDatabase) and the exclusive open in storage/driver.ts.
 *
 * Every database here is a real file in a scratch directory, every server a
 * real process (tests/fixtures/backup-restore), and each test runs on the
 * driver the CI cell chooses (IRIS_SQLITE_DRIVER), so both drivers run each.
 */
import { execFileSync, spawn, type ChildProcess } from 'node:child_process';
import { createHash } from 'node:crypto';
import { chmodSync, closeSync, copyFileSync, existsSync, linkSync, mkdirSync, mkdtempSync, openSync, readFileSync, readdirSync, realpathSync, rmSync, statSync, symlinkSync, truncateSync, utimesSync, writeFileSync, writeSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { dirname, join, resolve, sep } from 'node:path';
import { Writable } from 'node:stream';

import Database from 'better-sqlite3';
import { afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { SqliteAdapter } from '../../../src/storage/sqlite-adapter.js';
import { DatabaseHeldError, nodeSqliteAvailable, openDriver, type OpenOptions } from '../../../src/storage/driver.js';
import { backupDatabaseWith, backupPath, backupsDir, databaseTag, deleteUserBackups, listBackups, listLeftovers, listOtherBackups, listUserBackups, pruneBackups, restoreCopyPath, stamp, userBackupPath, writeBackup } from '../../../src/storage/backup.js';
import { isTheDatabase } from '../../../src/storage/database-file.js';
import { heldSentence, restoreDatabase, RestoreRefusedError } from '../../../src/storage/restore.js';
import { runRetentionSweep } from '../../../src/retention.js';
import { runBackup } from '../../../src/cli/backup.js';
import { runRestore } from '../../../src/cli/restore.js';
import { defaultConfig } from '../../../src/config/defaults.js';
import { LOCAL_TENANT, asTenantId } from '../../../src/types/tenant.js';
import type { Trace } from '../../../src/types/trace.js';
import type { EvalResult } from '../../../src/types/eval.js';

const repoRoot = resolve(import.meta.dirname, '../../..');
const FIXTURES = join(repoRoot, 'tests', 'fixtures', 'backup-restore');
const FIXTURE_019 = join(repoRoot, 'tests', 'fixtures', 'db', 'iris-0.19.0.db');
const DRIVERS = nodeSqliteAvailable() ? (['native', 'node'] as const) : (['native'] as const);
const POSIX = process.platform !== 'win32';
type NodeSqliteModule = ReturnType<NonNullable<OpenOptions['loadNode']>>;
/** The scratch home's backups folder, named here: a test checks a path the code computes against it before writing there. */
const HOME_BACKUPS = join(process.env.IRIS_HOME!, 'backups');
/** The files SQLite keeps beside a database. */
const SIDECARS = ['-wal', '-journal', '-shm'];
/** A path on this machine's own network share (\\localhost\C$\...), on Windows; reachable when the admin share is on. */
const uncOf = (path: string) => `\\\\localhost\\${path[0]}$${path.slice(2)}`;
const UNC_REACHABLE = !POSIX && existsSync(uncOf(tmpdir()));

const dirs: string[] = [];
const children: ChildProcess[] = [];
// Every delete in the Iris home below (the database the two-database test writes there, the configuration files a restore test writes) rests on
// IRIS_HOME being the scratch folder tests/setup/iris-home.ts makes under the system's temporary folder: checked first, so under any other setup no test here runs.
beforeAll(() => {
  const real = (p: string) => (POSIX ? realpathSync.native(p) : realpathSync.native(p).toLowerCase());
  expect(real(process.env.IRIS_HOME!).startsWith(real(tmpdir()) + sep)).toBe(true);
});
// A backup in the default place goes where backupsDir() says: checked before every test, so one pointed anywhere but the scratch home fails here, before anything is written.
beforeEach(() => {
  expect(backupsDir()).toBe(HOME_BACKUPS);
});
afterEach(async () => {
  for (const c of children.splice(0)) {
    if (c.exitCode === null && c.signalCode === null) {
      c.kill('SIGKILL');
      await new Promise((r) => c.once('exit', r));
    }
  }
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
  // The scratch home's folder, named here and not read from backupsDir(): a mutant of backupsDir() must not point this at the working tree.
  rmSync(HOME_BACKUPS, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
});

function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'iris-backup-restore-'));
  dirs.push(dir);
  return dir;
}

const trace = (id: string, over: Partial<Trace> = {}): Trace => ({ trace_id: id, agent_name: 'agent', output: `the output of ${id}`, timestamp: new Date().toISOString(), ...over }) as Trace;
const evaluation = (id: string, over: Partial<EvalResult>): EvalResult =>
  ({ id, eval_type: 'all', output_text: 'text', score: 1, passed: true, rule_results: [{ ruleName: 'non_empty_output', passed: true, score: 1, message: 'ok' }], ...over }) as EvalResult;
const range = (prefix: string, n: number) => Array.from({ length: n }, (_, i) => `${prefix}-${String(i).padStart(4, '0')}`);

/** An Iris database at `path` holding the traces `ids`, closed. */
async function store(path: string, ids: string[], more: (s: SqliteAdapter) => Promise<void> = async () => {}): Promise<string> {
  const s = new SqliteAdapter(path);
  await s.initialize();
  for (const id of ids) await s.insertTrace(LOCAL_TENANT, trace(id));
  await more(s);
  await s.close();
  return path;
}

/** Rows added straight to a closed store, many at once: a large file in a second. */
function addRows(path: string, ids: string[], bytes = 1500): void {
  const db = openDriver(path, { fileMustExist: true });
  try {
    const insert = db.prepare("INSERT INTO traces (tenant_id, trace_id, agent_name, output, timestamp) VALUES ('local', ?, 'agent', ?, ?)");
    db.transaction(() => {
      for (const id of ids) insert.run(id, `${id} `.repeat(Math.ceil(bytes / (id.length + 1))), new Date().toISOString());
    })();
  } finally {
    db.close();
  }
}

function read<T>(path: string, sql: string): T[] {
  const db = openDriver(path, { fileMustExist: true });
  try {
    return db.prepare(sql).all() as T[];
  } finally {
    db.close();
  }
}
const traceIds = (path: string) => read<{ trace_id: string }>(path, 'SELECT trace_id FROM traces ORDER BY trace_id').map((r) => r.trace_id);
const evalIds = (path: string) => read<{ id: string }>(path, 'SELECT id FROM eval_results ORDER BY id').map((r) => r.id);
const ledger = (path: string) => read<{ id: string }>(path, 'SELECT id FROM _iris_migrations ORDER BY id').map((r) => r.id);
const check = (path: string, pragma = 'integrity_check') => read<Record<string, string>>(path, `PRAGMA ${pragma}`).map((r) => Object.values(r)[0]).join('; ');
const sha256 = (path: string) => createHash('sha256').update(readFileSync(path)).digest('hex');
const mode = (path: string) => statSync(path).mode & 0o777;

/**
 * Who can read a file Iris made, as docs/your-data.md ("Who can read these files") says: on Linux and macOS
 * its mode; on Windows, where a file has no such mode, no access entry of Iris's own, each one inherited from
 * the folder it is in (icacls marks an inherited entry with (I)).
 */
function expectReadableAsDocumented(path: string, posixMode: number): void {
  if (POSIX) {
    expect(mode(path), path).toBe(posixMode);
    return;
  }
  const listed = execFileSync(join(process.env.SystemRoot ?? 'C:\\Windows', 'System32', 'icacls.exe'), [path], { encoding: 'utf8' });
  const entries = listed.split(/\r?\n/).map((line) => line.trim()).filter((line) => /:(\([A-Za-z,]+\))+$/.test(line));
  expect(entries.length, `icacls listed no access entry for ${path}:\n${listed}`).toBeGreaterThan(0);
  expect(entries.filter((entry) => !entry.slice(entry.lastIndexOf(':')).includes('(I)')), path).toEqual([]);
}
/** What a restore or a backup can leave beside a file: staged copies, copies kept, unfinished backups. */
const leftovers = (dir: string) => readdirSync(dir).filter((n) => n.includes('.restoring-') || n.includes('-before-restore.') || n.includes('.partial-'));

/** An Iris store with 300 rows whose traces table's root page is overwritten: SQLite opens it, and integrity_check finds it damaged. */
function damagedStore(path: string): string {
  addRows(path, range('d', 300));
  const root = read<{ rootpage: number }>(path, "SELECT rootpage FROM sqlite_master WHERE name = 'traces'")[0].rootpage;
  const fd = openSync(path, 'r+');
  writeSync(fd, Buffer.alloc(4096, 0xff), 0, 4096, (root - 1) * 4096);
  closeSync(fd);
  return path;
}

/** A whole SQLite file at `path`: what a finished copy is, to the lists and the newest-three count. */
function wholeCopy(path: string): string {
  const db = new Database(path);
  db.exec('CREATE TABLE t (x TEXT)');
  db.close();
  return path;
}

/** The file a `VACUUM INTO '<path>'` statement writes. */
const vacuumTarget = (sql: string): string => /^VACUUM INTO '(.*)'$/s.exec(sql)![1].replace(/''/g, "'");

/** A fixture in its own process, on the CI cell's driver unless told otherwise. */
function fixture(script: string, ...args: string[]) {
  const proc = spawn(process.execPath, ['--import', 'tsx', join(FIXTURES, script), ...args], {
    cwd: repoRoot,
    env: { ...process.env, IRIS_NO_AUTO_LAUNCH: '1' },
    stdio: ['pipe', 'pipe', 'pipe'],
    windowsHide: true,
  });
  children.push(proc);
  let out = '';
  let err = '';
  const waiting: Array<() => void> = [];
  const wake = () => {
    for (const w of waiting.splice(0)) w();
  };
  proc.stdout!.setEncoding('utf8');
  proc.stderr!.setEncoding('utf8');
  proc.stdout!.on('data', (c: string) => {
    out += c;
    wake();
  });
  proc.stderr!.on('data', (c: string) => (err += c));
  const exit = new Promise<number | null>((r) =>
    proc.once('exit', (code) => {
      wake();
      r(code);
    }),
  );
  const until = (text: string, ms = 45_000) =>
    new Promise<void>((resolveWait, rejectWait) => {
      const timer = setTimeout(() => rejectWait(new Error(`${script} did not print "${text}" in ${ms} ms. stdout: ${out} stderr: ${err}`)), ms);
      const look = () => {
        if (out.includes(text)) {
          clearTimeout(timer);
          resolveWait();
        } else if (proc.exitCode !== null || proc.signalCode !== null) {
          clearTimeout(timer);
          rejectWait(new Error(`${script} exited before it printed "${text}". stderr: ${err}`));
        } else waiting.push(look);
      };
      look();
    });
  /** Close stdin, which the holders and the writer take as "stop". */
  const release = async () => {
    proc.stdin!.end();
    return exit;
  };
  return { proc, until, exit, release, out: () => out };
}

function capture(): { io: { stdout: Writable; stderr: Writable }; stdout: () => string; stderr: () => string } {
  let out = '';
  let err = '';
  const sink = (add: (s: string) => void) =>
    new Writable({
      write(chunk, _enc, done) {
        add(String(chunk));
        done();
      },
    });
  return { io: { stdout: sink((s) => (out += s)), stderr: sink((s) => (err += s)) }, stdout: () => out, stderr: () => err };
}

describe('the exclusive open restore takes before it writes', () => {
  for (const holder of DRIVERS) {
    for (const probe of DRIVERS) {
      it(`on ${probe}, is refused while a ${holder} connection in another process has the file open, and taken once it closes`, async () => {
        const path = await store(join(tempDir(), 'iris.db'), ['t-1']);
        const h = fixture('hold.ts', path, 'open', holder);
        await h.until('held');
        expect(() => openDriver(path, { fileMustExist: true, exclusive: true, driver: probe })).toThrow(DatabaseHeldError);
        expect(await h.release()).toBe(0);
        openDriver(path, { fileMustExist: true, exclusive: true, driver: probe }).close();
      }, 60_000);
    }
  }
});

describe('restoreDatabase refuses, and changes nothing', () => {
  it('while a server in this process has the database open', async () => {
    const dir = tempDir();
    const live = await store(join(dir, 'iris.db'), ['old-1']);
    const backup = await store(join(dir, 'backup.db'), ['new-1']);
    const s = new SqliteAdapter(live);
    await s.initialize();
    try {
      await expect(restoreDatabase(live, backup)).rejects.toThrow(heldSentence(live));
    } finally {
      await s.close();
    }
    expect(traceIds(live)).toEqual(['old-1']);
    expect(leftovers(dir)).toEqual([]);
  }, 60_000);

  it('while a server in another process has it open, as an MCP client starts one', async () => {
    const dir = tempDir();
    const live = await store(join(dir, 'iris.db'), ['old-1']);
    const backup = await store(join(dir, 'backup.db'), ['new-1']);
    const server = fixture('hold.ts', live, 'server');
    await server.until('held');
    const err = await restoreDatabase(live, backup).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(RestoreRefusedError);
    expect((err as Error).message).toBe(heldSentence(live));
    expect((err as Error).message).toContain('Close the MCP clients that run Iris');
    expect(await server.release()).toBe(0);
    expect(traceIds(live)).toEqual(['old-1']);
    expect(leftovers(dir)).toEqual([]);
  }, 60_000);

  it('for a file that is not SQLite, a SQLite file that is not Iris, and a damaged Iris file', async () => {
    const dir = tempDir();
    const live = await store(join(dir, 'iris.db'), ['old-1']);
    const before = sha256(live);

    const text = join(dir, 'notes.txt');
    writeFileSync(text, 'not a database\n'.repeat(20));
    const other = join(dir, 'other.db');
    const o = new Database(other);
    o.exec('CREATE TABLE notes (body TEXT)');
    o.close();
    // Truncated: the header says more pages than the file has.
    const truncated = await store(join(dir, 'truncated.db'), []);
    addRows(truncated, range('t', 300));
    truncateSync(truncated, Math.floor(statSync(truncated).size / 2));
    const damaged = damagedStore(await store(join(dir, 'damaged.db'), []));

    await expect(restoreDatabase(live, text)).rejects.toThrow(`${text} is not a SQLite database. Nothing was changed.`);
    await expect(restoreDatabase(live, other)).rejects.toThrow(`${other} is a SQLite database but not an Iris one`);
    await expect(restoreDatabase(live, truncated)).rejects.toThrow(/truncated\.db (could not be opened|could not be read|is damaged).*(malformed|integrity_check).*Nothing was changed\.$/s);
    await expect(restoreDatabase(live, damaged)).rejects.toThrow(/damaged\.db (could not be opened|could not be read|is damaged).*Nothing was changed\.$/s);
    await expect(restoreDatabase(live, join(dir, 'missing.db'))).rejects.toThrow('does not exist. Nothing was changed.');
    await expect(restoreDatabase(live, live)).rejects.toThrow('is the database itself');
    expect(sha256(live)).toBe(before);
    expect(leftovers(dir)).toEqual([]);
  }, 60_000);

  it('for a backup a newer Iris migrated past this release; one whose newer migrations this release can read is restored', async () => {
    const dir = tempDir();
    const live = await store(join(dir, 'iris.db'), ['old-1']);
    const before = sha256(live);
    const future = (path: string, floor: string) => {
      const db = new Database(path);
      db.prepare("INSERT INTO _iris_migrations (id, writer_version, compat_floor) VALUES ('099-future', '99.0.0', ?)").run(floor);
      db.close();
      return path;
    };
    const newer = future(await store(join(dir, 'newer.db'), ['n-1']), '99.0.0');
    await expect(restoreDatabase(live, newer)).rejects.toThrow(/newer\.db was migrated by a newer Iris \(99\.0\.0\): migration\(s\) 099-future need Iris 99\.0\.0 or later.*Nothing was changed\./);
    expect(sha256(live)).toBe(before);
    expect(leftovers(dir)).toEqual([]);

    const readable = future(await store(join(dir, 'readable.db'), ['r-1']), '0.1.0');
    await restoreDatabase(live, readable);
    expect(traceIds(live)).toEqual(['r-1']);
    expect(ledger(live)).toContain('099-future');
  }, 60_000);

  it('when the staged copy fails SQLite\'s integrity_check, and removes it', async () => {
    const dir = tempDir();
    const live = await store(join(dir, 'iris.db'), ['old-1']);
    const backup = await store(join(dir, 'backup.db'), ['new-1']);
    const broken = damagedStore(await store(join(dir, 'broken.db'), []));
    const before = sha256(live);
    await expect(restoreDatabase(live, backup, { exec: (sql) => copyFileSync(broken, vacuumTarget(sql)) })).rejects.toThrow(/the copy of .*backup\.db staged at .*\.restoring-\d{8}T\d{6}Z-[0-9a-f]+ fails SQLite's integrity_check \(Tree \d+ page \d+: [^;]+; [^;]+; [^;]+; and \d+ more\)\. Nothing was changed\./);
    expect(sha256(live)).toBe(before);
    expect(leftovers(dir)).toEqual([]);
  }, 60_000);

  it('when the disk has no room for the staged copy, the copy of what it replaces and the write, naming the numbers', async () => {
    const dir = tempDir();
    const live = await store(join(dir, 'iris.db'), ['old-1']);
    const backup = await store(join(dir, 'backup.db'), ['new-1']);
    const before = sha256(live);
    await expect(restoreDatabase(live, backup, { freeBytes: () => 1024 * 1024 })).rejects.toThrow(/there is no room to restore into .*: the disk has 1\.0 MB free and this needs about [\d.]+ MB plus 64\.0 MB to spare\. Nothing was changed\./);
    expect(sha256(live)).toBe(before);
    expect(leftovers(dir)).toEqual([]);
  }, 60_000);

  it("on a node:sqlite with no backup() (Node 22.13 to 22.15 and 23.0 to 23.7), before any work, with what to run instead", async () => {
    if (!nodeSqliteAvailable()) return;
    const dir = tempDir();
    const live = await store(join(dir, 'iris.db'), ['old-1']);
    const backup = await store(join(dir, 'backup.db'), ['new-1']);
    const before = sha256(live);
    const real = createRequire(import.meta.url)('node:sqlite') as NodeSqliteModule;
    const loadNode = () => ({ ...real, backup: undefined }) as NodeSqliteModule;
    const sentence = /Node's built-in SQLite on Node [\d.]+ has no backup function \(it came in Node 22\.16 and 23\.8\), and a restore writes through it\. Run it on Node 22\.16 or a later 22, Node 23\.8 or later, or with the native driver \(unset IRIS_SQLITE_DRIVER, or install better-sqlite3\)\./;

    const db = openDriver(backup, { fileMustExist: true, readOnly: true, driver: 'node', loadNode });
    try {
      expect(db.cannotBackup).toMatch(sentence);
      await expect(db.backupInto(join(dir, 'never.db'))).rejects.toThrow(sentence);
    } finally {
      db.close();
    }
    await expect(restoreDatabase(live, backup, { open: { driver: 'node', loadNode } })).rejects.toThrow(sentence);
    expect(sha256(live)).toBe(before);
    expect(leftovers(dir)).toEqual([]);
    expect(existsSync(join(dir, 'never.db'))).toBe(false);
  }, 60_000);
});

describe('restoreDatabase', () => {
  it('replaces the database, keeps what it replaced with the writes only in its log, and no stale log reaches the restored file', async () => {
    const dir = tempDir();
    const live = await store(join(dir, 'iris.db'), ['old-1', 'old-2']);
    // A server killed with 50 traces committed only in the log beside the file.
    const w = fixture('wal-then-die.ts', live, 'wal', '50');
    await w.until('stored');
    await w.exit;
    expect(statSync(`${live}-wal`).size).toBeGreaterThan(0);
    const backup = await store(join(dir, 'backup.db'), ['new-1', 'new-2', 'new-3']);

    const r = await restoreDatabase(live, backup);
    expect(traceIds(live)).toEqual(['new-1', 'new-2', 'new-3']);
    expect(check(live)).toBe('ok');
    expect(r.restored.traces).toBe(3);
    expect(r.replaced?.traces).toBe(52);
    expect(r.keptAt).toMatch(/iris\.db\.[\w.+-]+-before-restore\.\d{8}T\d{6}Z\.bak$/);
    expect(listBackups(live).map((b) => [b.kind, b.path])).toEqual([['restore', r.keptAt]]);
    const before = ['old-1', 'old-2', ...Array.from({ length: 50 }, (_, i) => `wal-${i}`)].sort();
    expect(traceIds(r.keptAt!)).toEqual(before);
    expect(leftovers(dir).filter((n) => !n.includes('-before-restore.'))).toEqual([]);

    // The copy is the undo.
    await restoreDatabase(live, r.keptAt!);
    expect(traceIds(live)).toEqual(before);
  }, 90_000);

  it('a write stopped between its steps leaves the database as it was', async () => {
    const dir = tempDir();
    const live = await store(join(dir, 'iris.db'), ['old-1']);
    const backup = await store(join(dir, 'backup.db'), []);
    addRows(backup, range('new', 400));
    let steps = 0;
    const err = await restoreDatabase(live, backup, {
      writeStep: {
        pages: 8,
        between: () => {
          if (++steps === 3) throw new Error('stopped in the middle');
        },
      },
    }).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(RestoreRefusedError);
    expect((err as Error).message).toMatch(/^Nothing was replaced: stopped in the middle\. SQLite rolls an unfinished write back\..* The copy taken first is at .*-before-restore\./);
    expect(steps).toBe(3);
    expect(traceIds(live)).toEqual(['old-1']);
    expect(check(live)).toBe('ok');
    expect(listLeftovers(live)).toEqual([]);
  }, 60_000);

  it('killed in the middle of the write, with pages in the log, the database reads back as it was; the next restore runs', async () => {
    const dir = tempDir();
    const live = await store(join(dir, 'iris.db'), ['old-1', 'old-2']);
    const backup = await store(join(dir, 'backup.db'), []);
    // About 8,000 pages, stopped at 6,000: past the page cache of both drivers (from about 3,600 pages
    // on better-sqlite3 and 500 on node:sqlite, measured), so the write has spilled pages into the log.
    addRows(backup, range('new', 8000), 4000);
    const r = fixture('restore-then-stop.ts', live, backup, '6000');
    await r.until('writing');
    expect(statSync(`${live}-wal`).size).toBeGreaterThan(500 * 4096);
    r.proc.kill('SIGKILL');
    await r.exit;

    expect(traceIds(live)).toEqual(['old-1', 'old-2']);
    expect(check(live, 'quick_check')).toBe('ok');
    // The killed restore left its staged copy: the next restore, an hour on, deletes it; --purge deletes it at once.
    expect(listLeftovers(live).map((l) => l.kind)).toEqual(['staged']);
    await restoreDatabase(live, backup, { now: new Date(Date.now() + 2 * 3_600_000) });
    expect(traceIds(live)).toHaveLength(8000);
    expect(listLeftovers(live)).toEqual([]);
  }, 120_000);

  it('killed just after its write commits, the database reads back as the backup, and its staged copy is listed as left', async () => {
    const dir = tempDir();
    const live = await store(join(dir, 'iris.db'), ['old-1', 'old-2']);
    const backup = await store(join(dir, 'backup.db'), []);
    addRows(backup, range('new', 400));
    const r = fixture('restore-then-die.ts', live, backup, 'committed');
    await r.exit;
    expect(r.out()).not.toContain('finished');
    expect(traceIds(live)).toEqual(range('new', 400));
    expect(check(live, 'quick_check')).toBe('ok');
    expect(listLeftovers(live).map((l) => l.kind)).toEqual(['staged']);
  }, 60_000);

  it('two restores killed as they begin the copy of what they replace, then one that finishes: the copies kept are the newest three whole ones', async () => {
    const dir = tempDir();
    const live = await store(join(dir, 'iris.db'), ['old-1']);
    const backup = await store(join(dir, 'backup.db'), ['new-1']);
    const t = (d: number) => new Date(Date.UTC(2026, 10, d, 12));
    const good = [1, 2, 3].map((d) => wholeCopy(restoreCopyPath(live, '0.24.0', t(d))));
    for (let i = 0; i < 2; i++) {
      const r = fixture('restore-then-die.ts', live, backup, 'keep');
      await r.exit;
      expect(r.out()).not.toContain('finished');
    }
    // Each left its copy under a temporary name: listed as left, never as a copy to restore.
    expect(listLeftovers(live).map((l) => l.kind).sort()).toEqual(['copy', 'copy', 'staged', 'staged']);
    expect(listBackups(live).map((b) => b.path)).toEqual([good[2], good[1], good[0]]);
    expect(traceIds(live)).toEqual(['old-1']);

    const done = await restoreDatabase(live, backup);
    expect(listBackups(live).map((b) => b.path)).toEqual([done.keptAt, good[2], good[1]]);
    expect(existsSync(good[0])).toBe(false);
  }, 90_000);

  it('a process that takes the write lock between the probe and the write is caught: nothing is replaced, and the sentence says so', async () => {
    const dir = tempDir();
    const live = await store(join(dir, 'iris.db'), ['old-1']);
    const backup = await store(join(dir, 'backup.db'), ['new-1']);
    let writer: ReturnType<typeof fixture> | undefined;
    const err = await restoreDatabase(live, backup, {
      beforeWrite: async () => {
        writer = fixture('hold.ts', live, 'immediate');
        await writer.until('held');
      },
    }).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(RestoreRefusedError);
    expect((err as Error).message).toMatch(/^Nothing was replaced: .*iris\.db was not written: another connection held it locked \(0 of \d+ pages written, and SQLite rolled the write back\)\./);
    expect(await writer!.release()).toBe(0);
    expect(traceIds(live)).toEqual(['old-1']);
    expect(check(live)).toBe('ok');
  }, 60_000);

  it('restores a file 0.19.0 wrote as it is, and the next start migrates it with its own copy first', async () => {
    const dir = tempDir();
    const live = await store(join(dir, 'iris.db'), ['old-1']);
    const old = join(dir, 'iris-0.19.0.db');
    copyFileSync(FIXTURE_019, old);
    const r = await restoreDatabase(live, old);
    expect(ledger(live)).toEqual(ledger(old));
    expect(r.restored.plan.pending.length).toBeGreaterThan(0);

    const s = new SqliteAdapter(live);
    await s.initialize();
    const report = s.upgradeReport();
    await s.close();
    expect(report?.from).toBe('0.19.0');
    expect(report?.backup.taken).toBe(true);
    expect(listBackups(live).map((b) => b.kind).sort()).toEqual(['restore', 'upgrade']);
  }, 60_000);

  it('into a database that does not exist yet: it creates the file, and keeps no copy', async () => {
    const dir = tempDir();
    const backup = await store(join(dir, 'backup.db'), ['new-1']);
    const live = join(dir, 'home', 'iris.db');
    const r = await restoreDatabase(live, backup);
    expect(r.keptAt).toBeUndefined();
    expect(r.replaced).toBeUndefined();
    expect(traceIds(live)).toEqual(['new-1']);
    if (POSIX) expect(mode(live)).toBe(0o600);
  }, 60_000);

  it('counts what the next start deletes past retention.days, leaving out the pinned baseline run, and the sweep deletes exactly that', async () => {
    const dir = tempDir();
    const OLD = '2020-01-01T00:00:00.000Z';
    const live = await store(join(dir, 'iris.db'), ['old-1']);
    const backup = await store(join(dir, 'backup.db'), [], async (s) => {
      for (const [id, run] of [['b1', 'baseline'], ['b2', 'baseline'], ['o1', 'other'], ['loose', undefined]] as const) {
        await s.insertTrace(LOCAL_TENANT, trace(id, { timestamp: OLD, ...(run ? { run_id: run } : {}) }));
        await s.insertEvalResult(LOCAL_TENANT, evaluation(`e-${id}`, { trace_id: id }));
      }
      await s.insertTrace(LOCAL_TENANT, trace('fresh'));
      await s.setRunBaseline(LOCAL_TENANT, 'baseline', true);
      (s as unknown as { db: { prepare(sql: string): { run(...a: unknown[]): unknown } } }).db.prepare("UPDATE eval_results SET created_at = ? WHERE id LIKE 'e-%'").run(OLD);
    });
    const r = await restoreDatabase(live, backup, { retentionDays: 30 });
    expect(r.pastRetention).toEqual({ days: 30, traces: 2, evaluations: 2 });

    const s = new SqliteAdapter(live);
    await s.initialize();
    try {
      const swept = await runRetentionSweep(s, { ...defaultConfig, storage: { ...defaultConfig.storage, path: live }, retention: { ...defaultConfig.retention, days: 30 } }, { info: () => {}, warn: () => {} });
      expect(swept).toMatchObject({ deletedTraces: 2, deletedEvals: 2 });
    } finally {
      await s.close();
    }
  }, 60_000);
});

describe('writeBackup', () => {
  it('writes a copy holding what the database holds, checked, and replaces a file only with force', async () => {
    const dir = tempDir();
    const live = await store(join(dir, 'iris.db'), ['a', 'b'], async (s) => {
      await s.insertEvalResult(LOCAL_TENANT, evaluation('e-a', { trace_id: 'a' }));
    });
    const target = join(dir, 'copy.db');
    const w = await writeBackup(live, target);
    expect(w.path).toBe(target);
    expect(traceIds(target)).toEqual(['a', 'b']);
    expect(evalIds(target)).toEqual(['e-a']);
    expect(w.summary).toMatchObject({ traces: 2, evaluations: 1, tenants: [{ tenant: 'local', traces: 2, evaluations: 1 }] });
    if (POSIX) expect(mode(target)).toBe(0o600);

    await expect(writeBackup(live, target)).rejects.toThrow(`${target} already exists. Name another file, or pass --force to replace it.`);
    addRows(live, ['c']);
    await writeBackup(live, target, { force: true });
    expect(traceIds(target)).toEqual(['a', 'b', 'c']);

    for (const p of [live, `${live}-wal`, `${live}-shm`]) {
      await expect(writeBackup(live, p, { force: true })).rejects.toThrow('is the database itself, or a file SQLite keeps beside it');
    }
    expect(leftovers(dir)).toEqual([]);
  }, 60_000);

  it('leaves no file under the target name, and no partial one, when the copy fails', async () => {
    const dir = tempDir();
    const live = await store(join(dir, 'iris.db'), ['a']);
    const target = join(dir, 'copy.db');
    await expect(
      writeBackup(live, target, {
        exec: () => {
          throw new Error('disk I/O error');
        },
      }),
    ).rejects.toThrow(/writing .*copy\.db\.partial-[0-9a-f]+ failed \(disk I\/O error\)/);
    expect(existsSync(target)).toBe(false);
    expect(leftovers(dir)).toEqual([]);
  }, 60_000);

  it('leaves no file under the target name when the copy fails integrity_check', async () => {
    const dir = tempDir();
    const live = await store(join(dir, 'iris.db'), ['a']);
    const broken = damagedStore(await store(join(dir, 'broken.db'), []));
    const target = join(dir, 'copy.db');
    await expect(writeBackup(live, target, { exec: (sql) => copyFileSync(broken, vacuumTarget(sql)) })).rejects.toThrow(/SQLite's integrity_check found the copy damaged \(Tree \d+ page \d+: [^;]+; [^;]+; [^;]+; and \d+ more\)$/);
    expect(existsSync(target)).toBe(false);
    expect(leftovers(dir)).toEqual([]);
  }, 60_000);

  it('refuses when the disk has no room, naming the numbers, with nothing written', async () => {
    const dir = tempDir();
    const live = await store(join(dir, 'iris.db'), ['a']);
    const target = join(dir, 'copy.db');
    await expect(writeBackup(live, target, { freeBytes: () => 1024 * 1024 })).rejects.toThrow(/there is no room for a copy at .*: the disk has 1\.0 MB free and this needs about [\d.]+ MB plus 64\.0 MB to spare/);
    expect(existsSync(target)).toBe(false);
    expect(leftovers(dir)).toEqual([]);
  }, 60_000);

  it('is taken while a server writes, and the copy passes integrity_check', async () => {
    const dir = tempDir();
    const live = await store(join(dir, 'iris.db'), ['a']);
    const writer = fixture('write-loop.ts', live);
    await writer.until('writing');
    const target = join(dir, 'copy.db');
    const w = await writeBackup(live, target);
    expect(await writer.release()).toBe(0);
    expect(w.summary.traces).toBeGreaterThan(10);
    expect(check(target)).toBe('ok');
    expect(traceIds(target)).toHaveLength(w.summary.traces);
  }, 60_000);

  it('migrates nothing: a backup of a file 0.19.0 wrote leaves its ledger as it was and takes no copy beside it', async () => {
    const dir = tempDir();
    const old = join(dir, 'iris.db');
    copyFileSync(FIXTURE_019, old);
    const before = ledger(old);
    const w = await writeBackup(old, join(dir, 'copy.db'));
    expect(ledger(old)).toEqual(before);
    expect(ledger(w.path)).toEqual(before);
    expect(w.summary.plan.pending.length).toBeGreaterThan(0);
    expect(listBackups(old)).toEqual([]);
  }, 60_000);

  it('with no file, writes to backups/ in the Iris home, never the working directory; a second in the same second gets its own name', async () => {
    const dir = tempDir();
    const live = await store(join(dir, 'iris.db'), ['a']);
    const at = new Date('2026-12-23T10:00:00.000Z');
    // Before anything is written there: the folder the code computes is the scratch home's.
    expect(backupsDir()).toBe(HOME_BACKUPS);
    const first = await writeBackup(live, undefined, { now: at });
    const second = await writeBackup(live, undefined, { now: at });
    expect(first.path).toBe(userBackupPath(live, at));
    // Not the default database: its name carries the tag of its path.
    expect(first.path).toBe(join(HOME_BACKUPS, `iris-${databaseTag(live)}-backup-20261223T100000Z.db`));
    expect(second.path).toBe(userBackupPath(live, at, 1));
    expect(listUserBackups(live).map((b) => b.path).sort()).toEqual([first.path, second.path].sort());
    expect(readdirSync(process.cwd()).filter((n) => n.includes('-backup-'))).toEqual([]);
    expect(traceIds(first.path)).toEqual(['a']);
  }, 60_000);

  it('refuses a directory as the file to write', async () => {
    const dir = tempDir();
    const live = await store(join(dir, 'iris.db'), ['a']);
    const folder = join(dir, 'folder');
    mkdirSync(folder);
    await expect(writeBackup(live, folder, { force: true })).rejects.toThrow(`${folder} is a directory. Name a file to write the backup to.`);
    expect(readdirSync(folder)).toEqual([]);
    expect(leftovers(dir)).toEqual([]);
  }, 60_000);

  it.skipIf(POSIX)('on Windows, refuses a name ending in a dot or a space, which Explorer cannot rename or delete', async () => {
    const dir = tempDir();
    const live = await store(join(dir, 'iris.db'), ['a']);
    for (const target of [`${join(dir, 'copy.db')}.`, `${join(dir, 'copy.db')} `]) {
      await expect(writeBackup(live, target)).rejects.toThrow(`${target} ends in a dot or a space, a name Windows Explorer cannot rename or delete. Name another file.`);
    }
    expect(readdirSync(dir).filter((n) => n.startsWith('copy'))).toEqual([]);
  }, 60_000);

  it.skipIf(POSIX)('on Windows, a target another program holds open is left as it was, and the sentence says so', async () => {
    const dir = tempDir();
    const live = await store(join(dir, 'iris.db'), ['a']);
    const target = await store(join(dir, 'held.db'), ['theirs']);
    const held = new Database(target);
    held.prepare('SELECT COUNT(*) FROM traces').get();
    try {
      await expect(writeBackup(live, target, { force: true })).rejects.toThrow(
        /^the backup could not be given the name .*held\.db \((EPERM|EACCES|EBUSY)\): another program may have a file of that name open\. Close it, or name another file\.$/,
      );
    } finally {
      held.close();
    }
    expect(traceIds(target)).toEqual(['theirs']);
    expect(leftovers(dir)).toEqual([]);
  }, 60_000);

  it('deletes what a stopped backup to the same place left an hour ago or more, with its journal, says so, and leaves a younger one', async () => {
    const dir = tempDir();
    const live = await store(join(dir, 'iris.db'), ['a']);
    const hoursAgo = new Date(Date.now() - 2 * 3_600_000);
    const target = join(dir, 'mine.db');
    const old = `${target}.partial-0a1b2c3d4e5f`;
    const young = `${target}.partial-0a1b2c3d4e60`;
    for (const p of [old, `${old}-journal`, young]) writeFileSync(p, 'x');
    utimesSync(old, hoursAgo, hoursAgo);
    const named = await writeBackup(live, target);
    expect(named.cleaned).toEqual([old]);
    expect([existsSync(old), existsSync(`${old}-journal`), existsSync(young)]).toEqual([false, false, true]);

    const stopped = `${userBackupPath(live, hoursAgo)}.partial-0a1b2c3d4e5f`;
    expect(dirname(stopped)).toBe(HOME_BACKUPS);
    mkdirSync(HOME_BACKUPS, { recursive: true });
    writeFileSync(stopped, 'x');
    utimesSync(stopped, hoursAgo, hoursAgo);
    const c = capture();
    expect(await runBackup(['--db-path', live], c.io)).toBe(0);
    expect(c.stdout()).toContain(`Deleted 1 file(s) a stopped backup left there: ${stopped}.`);
    expect(existsSync(stopped)).toBe(false);
  }, 60_000);

  it('who can read what it writes: on Linux and macOS owner-only (the backups folder 700, a backup, the copy a restore keeps and the restored database 600); on Windows no access entry of its own, each inherited from the folder', async () => {
    const dir = tempDir();
    const live = await store(join(dir, 'iris.db'), ['a']);
    const mine = await writeBackup(live, undefined);
    expectReadableAsDocumented(backupsDir(), 0o700);
    expectReadableAsDocumented(mine.path, 0o600);
    const named = await writeBackup(live, join(dir, 'named.db'));
    expectReadableAsDocumented(named.path, 0o600);
    chmodSync(live, 0o644);
    const r = await restoreDatabase(live, named.path);
    expectReadableAsDocumented(r.keptAt!, 0o600);
    expectReadableAsDocumented(live, 0o600);
  }, 60_000);
});

describe('the database named by another path', () => {
  it('a hard link to it is refused as the backup to restore and as the file to back up to, and nothing changes', async () => {
    const dir = tempDir();
    const live = await store(join(dir, 'iris.db'), ['old-1']);
    const link = join(dir, 'hard.db');
    linkSync(live, link);
    const before = sha256(live);
    expect(isTheDatabase(link, live)).toBe(true);
    expect(isTheDatabase(join(dir, 'other.db'), live)).toBe(false);
    // A file of a sidecar's name in another folder, not on disk, is not one of the database's.
    expect(isTheDatabase(join(tempDir(), 'iris.db-wal'), live)).toBe(false);
    await expect(restoreDatabase(live, link)).rejects.toThrow(`${link} is the database itself. Name a backup to restore. Nothing was changed.`);
    await expect(writeBackup(live, link, { force: true })).rejects.toThrow(`${link} is the database itself, or a file SQLite keeps beside it. Write the backup to another file.`);
    expect(sha256(live)).toBe(before);
    expect(readdirSync(dir).sort()).toEqual(['hard.db', 'iris.db']);
  }, 60_000);

  it.skipIf(POSIX)('on Windows, named with `..` and in another case, it is refused', async () => {
    const dir = tempDir();
    const live = await store(join(dir, 'iris.db'), ['old-1']);
    const before = sha256(live);
    for (const other of [`${dir}\\sub\\..\\iris.db`, live.toUpperCase()]) {
      await expect(restoreDatabase(live, other)).rejects.toThrow('is the database itself');
      await expect(writeBackup(live, other, { force: true })).rejects.toThrow('is the database itself');
    }
    expect(sha256(live)).toBe(before);
  }, 60_000);

  it.skipIf(!UNC_REACHABLE)('on Windows, named through this machine\'s own network share (\\\\localhost\\C$), it is refused', async () => {
    const dir = tempDir();
    const live = await store(join(dir, 'iris.db'), ['old-1']);
    const before = sha256(live);
    const unc = uncOf(live);
    expect(isTheDatabase(unc, live)).toBe(true);
    await expect(restoreDatabase(live, unc)).rejects.toThrow(`${unc} is the database itself`);
    await expect(writeBackup(live, unc, { force: true })).rejects.toThrow(`${unc} is the database itself`);
    expect(sha256(live)).toBe(before);
    expect(leftovers(dir)).toEqual([]);
  }, 60_000);

  it('a link to it, or a path through a link to its folder, is refused: on Linux and macOS a symbolic link; on Windows a junction to its folder, which an account without administrator rights can make', async () => {
    const dir = tempDir();
    const live = await store(join(dir, 'iris.db'), ['old-1']);
    const before = sha256(live);
    const links: string[] = [];
    if (POSIX) {
      // A symbolic link to a file needs administrator rights or Developer Mode on Windows.
      const link = join(dir, 'link.db');
      symlinkSync(live, link);
      links.push(link);
    }
    const folder = join(tempDir(), 'folder');
    // A symbolic link to the folder on Linux and macOS (the type is read on Windows only), a junction on Windows.
    symlinkSync(dir, folder, 'junction');
    for (const other of [...links, join(folder, 'iris.db')]) {
      await expect(restoreDatabase(live, other)).rejects.toThrow('is the database itself');
      await expect(writeBackup(live, other, { force: true })).rejects.toThrow('is the database itself');
    }
    // The files SQLite keeps beside it, not on disk while no server has it open, through the link to its folder.
    for (const suffix of SIDECARS) {
      expect(existsSync(`${live}${suffix}`)).toBe(false);
      const other = join(folder, `iris.db${suffix}`);
      expect(isTheDatabase(other, live), other).toBe(true);
      await expect(writeBackup(live, other)).rejects.toThrow(`${other} is the database itself, or a file SQLite keeps beside it. Write the backup to another file.`);
    }
    expect(sha256(live)).toBe(before);
    expect(readdirSync(dir).sort()).toEqual(POSIX ? ['iris.db', 'link.db'] : ['iris.db']);
  }, 60_000);

  it.skipIf(POSIX)('on Windows, a file SQLite keeps beside it that is not on disk yet is refused as the file to back up to, named with `..`, in another case or through a junction to its folder', async () => {
    const dir = tempDir();
    const live = await store(join(dir, 'iris.db'), ['old-1']);
    const before = sha256(live);
    const junction = join(tempDir(), 'junction');
    symlinkSync(dir, junction, 'junction');
    for (const suffix of SIDECARS) {
      // No server has it open: SQLite folded the log in at close, so none of the three is on disk.
      expect(existsSync(`${live}${suffix}`)).toBe(false);
      for (const other of [`${dir}\\sub\\..\\iris.db${suffix}`, `${live}${suffix}`.toUpperCase(), join(junction, `iris.db${suffix}`)]) {
        expect(isTheDatabase(other, live), other).toBe(true);
        await expect(writeBackup(live, other)).rejects.toThrow(`${other} is the database itself, or a file SQLite keeps beside it. Write the backup to another file.`);
      }
    }
    expect(isTheDatabase(join(junction, 'iris.db-backup.db'), live)).toBe(false);
    expect(sha256(live)).toBe(before);
    expect(readdirSync(dir).sort()).toEqual(['iris.db']);
  }, 60_000);

  it.skipIf(!UNC_REACHABLE)("on Windows, a file SQLite keeps beside it that is not on disk yet, named through this machine's network share (\\\\localhost\\C$, \\\\127.0.0.1\\C$, \\\\?\\UNC), is refused as the file to back up to", async () => {
    const dir = tempDir();
    const live = await store(join(dir, 'iris.db'), ['old-1']);
    const before = sha256(live);
    const shares = (p: string) => [uncOf(p), `\\\\127.0.0.1\\${p[0]}$${p.slice(2)}`, `\\\\?\\UNC\\localhost\\${p[0]}$${p.slice(2)}`];
    // Each form reaches the database's folder here, or the test would show nothing.
    for (const folder of shares(dir)) expect(existsSync(folder), folder).toBe(true);
    for (const suffix of SIDECARS) {
      expect(existsSync(`${live}${suffix}`)).toBe(false);
      for (const other of shares(`${live}${suffix}`)) {
        expect(isTheDatabase(other, live), other).toBe(true);
        expect(isTheDatabase(other.toUpperCase(), live), other).toBe(true);
        await expect(writeBackup(live, other)).rejects.toThrow(`${other} is the database itself, or a file SQLite keeps beside it. Write the backup to another file.`);
      }
    }
    // A name beside it that is none of them is a backup like any other.
    expect(isTheDatabase(shares(`${live}-backup.db`)[0], live)).toBe(false);
    expect(sha256(live)).toBe(before);
    expect(readdirSync(dir).sort()).toEqual(['iris.db']);
  }, 60_000);

  it.skipIf(POSIX)('on Windows, refuses a name with a colon, which names a stream inside a file, the database\'s own log named with ::$DATA among them', async () => {
    const dir = tempDir();
    const live = await store(join(dir, 'iris.db'), ['old-1']);
    const before = sha256(live);
    for (const other of [`${live}-wal::$DATA`, `${live}::$DATA`, `${live}:copy`, join(dir, 'copy.db:stream')]) {
      await expect(writeBackup(live, other, { force: true })).rejects.toThrow(`${other} names a stream inside a file (the part after the colon), not a file. Name a file to write the backup to.`);
    }
    expect(sha256(live)).toBe(before);
    expect(readdirSync(dir).sort()).toEqual(['iris.db']);
  }, 60_000);
});

describe('two databases named iris.db, one Iris home', () => {
  it('each lists, purges and is cleaned of only its own backups; the default database keeps the plain name', async () => {
    const main = join(process.env.IRIS_HOME!, 'iris.db');
    const project = join(tempDir(), 'project-a', 'iris.db');
    mkdirSync(dirname(project));
    try {
      await store(main, ['main-1']);
      await store(project, ['proj-1']);
      const at = new Date('2026-12-23T10:00:00.000Z');
      expect(dirname(userBackupPath(main, at))).toBe(HOME_BACKUPS);
      const m = await writeBackup(main, undefined, { now: at });
      const p = await writeBackup(project, undefined, { now: at });
      expect(databaseTag(main)).toBeUndefined();
      expect(databaseTag(project)).toMatch(/^[0-9a-f]{8}$/);
      // Named by another path to the same file, the database has the same tag.
      expect(databaseTag(join(dirname(project), '..', 'project-a', 'iris.db'))).toBe(databaseTag(project));
      expect(m.path).toBe(join(HOME_BACKUPS, 'iris-backup-20261223T100000Z.db'));
      expect(p.path).toBe(join(HOME_BACKUPS, `iris-${databaseTag(project)}-backup-20261223T100000Z.db`));
      expect(listUserBackups(main).map((b) => b.path)).toEqual([m.path]);
      expect(listUserBackups(project).map((b) => b.path)).toEqual([p.path]);
      expect(listOtherBackups(main).map((b) => b.path)).toEqual([p.path]);
      expect(listOtherBackups(project).map((b) => b.path)).toEqual([m.path]);

      const c = capture();
      expect(await runRestore(['--db-path', project, '--list'], c.io)).toBe(0);
      const [own, others] = c.stdout().split('\nAlso in ');
      expect(own).toContain(p.path);
      expect(own).not.toContain(m.path);
      expect(others).toContain(m.path);

      expect(deleteUserBackups(project)).toEqual([p.path]);
      expect(existsSync(m.path)).toBe(true);
      expect(deleteUserBackups(main)).toEqual([m.path]);
    } finally {
      for (const suffix of ['', '-wal', '-shm']) rmSync(`${main}${suffix}`, { force: true });
    }
  }, 60_000);
});

describe('the copies Iris keeps, and the backups the person wrote', () => {
  it('keeps the newest three of each kind, so restores cannot push out the copy taken before an upgrade', () => {
    const dir = tempDir();
    const live = join(dir, 'iris.db');
    writeFileSync(live, '');
    const t = (s: number) => new Date(Date.UTC(2026, 0, 1, 0, 0, s));
    const upgrade = [0, 1, 2].map((s) => backupPath(live, '0.19.0', '0.20.0', t(s)));
    const restore = [3, 4, 5, 6].map((s) => restoreCopyPath(live, '0.25.0', t(s)));
    for (const p of [...upgrade, ...restore]) wholeCopy(p);
    expect(pruneBackups(live)).toEqual([restore[0]]);
    expect(listBackups(live).map((b) => b.kind)).toEqual(['restore', 'restore', 'restore', 'upgrade', 'upgrade', 'upgrade']);
    expect(listBackups(live)[3]).toMatchObject({ kind: 'upgrade', from: '0.19.0', to: '0.20.0' });
    expect(listBackups(live)[0]).toMatchObject({ kind: 'restore', from: '0.25.0' });
  });

  it('the copy before a migration is written under a temporary name and renamed once whole, leaving nothing else beside the database', async () => {
    const dir = tempDir();
    const live = join(dir, 'iris.db');
    const db = openDriver(live);
    let target = '';
    try {
      db.exec("CREATE TABLE t (x TEXT); INSERT INTO t VALUES ('a')");
      const result = await backupDatabaseWith(db, live, { from: '0.19.0', to: '0.20.0' }, async (sql) => {
        target = vacuumTarget(sql);
        db.exec(sql);
      });
      expect(result.taken).toBe(true);
      expect(target).toBe(`${(result as { path: string }).path}${target.slice(target.indexOf('.partial-'))}`);
      expect(target).toMatch(/\.bak\.partial-[0-9a-f]{12}$/);
    } finally {
      db.close();
    }
    expect(listBackups(live).map((b) => b.complete)).toEqual([true]);
    expect(listLeftovers(live)).toEqual([]);
    expect(leftovers(dir)).toEqual([]);
  }, 60_000);

  it('a copy that is not whole, as a release before 0.26.0 could leave under its final name, is never one of the three kept', () => {
    const dir = tempDir();
    const live = join(dir, 'iris.db');
    writeFileSync(live, '');
    const t = (d: number) => new Date(Date.UTC(2026, 10, d, 12));
    const whole = [1, 2, 3].map((d) => wholeCopy(restoreCopyPath(live, '0.24.0', t(d))));
    // Newer, and not whole: one empty, one SQLite was still writing (its rollback journal beside it).
    const empty = restoreCopyPath(live, '0.24.0', t(4));
    writeFileSync(empty, '');
    const unfinished = wholeCopy(restoreCopyPath(live, '0.24.0', t(5)));
    writeFileSync(`${unfinished}-journal`, 'x');
    expect(pruneBackups(live)).toEqual([]);
    expect(listBackups(live).map((b) => [b.path, b.complete])).toEqual([[unfinished, false], [empty, false], [whole[2], true], [whole[1], true], [whole[0], true]]);
    expect(pruneBackups(live, { keep: 0 }).sort()).toEqual([...whole, empty, unfinished].sort());
    expect(existsSync(`${unfinished}-journal`)).toBe(false);
  });

  it('a start deletes what a stopped restore or copy left beside the database an hour ago or more, with its journal, and leaves a younger one', async () => {
    const dir = tempDir();
    const live = await store(join(dir, 'iris.db'), ['a']);
    const old = new Date(Date.now() - 2 * 3_600_000);
    const staged = `${live}.restoring-${stamp(old)}-0a1b2c3d`;
    const keep = `${restoreCopyPath(live, '0.24.0', old)}.partial-0a1b2c3d4e5f`;
    const upgrade = `${backupPath(live, '0.19.0', '0.20.0', old)}.partial-0a1b2c3d4e5f`;
    const young = `${live}.restoring-${stamp(new Date())}-0a1b2c3e`;
    for (const p of [staged, `${staged}-journal`, keep, upgrade, young]) writeFileSync(p, 'x');
    // Oldest first, and by name within one time.
    expect(listLeftovers(live).map((l) => [l.path, l.kind])).toEqual([
      [upgrade, 'copy'],
      [keep, 'copy'],
      [staged, 'staged'],
      [young, 'staged'],
    ]);
    const s = new SqliteAdapter(live);
    await s.initialize();
    await s.close();
    for (const p of [staged, `${staged}-journal`, keep, upgrade]) expect(existsSync(p), p).toBe(false);
    expect(existsSync(young)).toBe(true);
  }, 60_000);

  it('the retention sweep deletes what a stopped restore or copy left an hour ago or more', async () => {
    const dir = tempDir();
    const live = join(dir, 'iris.db');
    const staged = `${live}.restoring-${stamp(new Date(Date.now() - 2 * 3_600_000))}-0a1b2c3d`;
    writeFileSync(staged, 'x');
    const lines: string[] = [];
    const storage = { deleteTracesOlderThan: async () => 0, deleteEvalResultsOlderThan: async () => 0, keptPastRetention: async () => null, checkpoint: async () => undefined } as never;
    await runRetentionSweep(storage, { ...defaultConfig, storage: { ...defaultConfig.storage, path: live } }, { info: (l) => lines.push(l), warn: (l) => lines.push(l) });
    expect(existsSync(staged)).toBe(false);
    expect(lines).toContain('Retention cleanup: deleted 1 file(s) a stopped restore or copy left beside the database');
  });

  it('the retention sweep deletes copies of both kinds past the window, and leaves the backups the person wrote', async () => {
    const dir = tempDir();
    const live = await store(join(dir, 'iris.db'), ['a']);
    const old = new Date(Date.UTC(2020, 0, 1));
    const copies = [backupPath(live, '0.19.0', '0.20.0', old), restoreCopyPath(live, '0.24.0', old)];
    for (const p of copies) writeFileSync(p, 'x');
    const mine = userBackupPath(live, old);
    expect(dirname(mine)).toBe(HOME_BACKUPS);
    mkdirSync(dirname(mine), { recursive: true });
    writeFileSync(mine, 'x');

    const s = new SqliteAdapter(live);
    await s.initialize();
    try {
      const swept = await runRetentionSweep(s, { ...defaultConfig, storage: { ...defaultConfig.storage, path: live }, retention: { ...defaultConfig.retention, days: 30 } }, { info: () => {}, warn: () => {} });
      expect(swept?.deletedBackups).toBe(2);
    } finally {
      await s.close();
    }
    for (const p of copies) expect(existsSync(p)).toBe(false);
    expect(existsSync(mine)).toBe(true);
  }, 60_000);
});

describe('the commands, in process', () => {
  it('backup with no file prints the full path, that a copy elsewhere is what protects against losing the disk, and what is not in it', async () => {
    const dir = tempDir();
    const live = await store(join(dir, 'iris.db'), ['a', 'b']);
    const c = capture();
    expect(await runBackup(['--db-path', live], c.io)).toBe(0);
    const [written] = listUserBackups(live);
    expect(c.stdout()).toContain(`iris-eval backup: wrote ${written.path} (`);
    expect(c.stdout()).toContain("2 traces and 0 evaluations (schema ");
    expect(c.stdout()).toContain("checked with SQLite's integrity_check");
    expect(c.stdout()).toContain(`It is in ${backupsDir()}, on the same disk as the database: a copy on another disk or machine is what protects against losing this one.`);
    expect(c.stdout()).toContain('Not in it: config.json, custom-rules.json (deployed rules), audit.log and preferences.json');
    expect(c.stderr()).toBe('');
  }, 60_000);

  it('both commands name each tenant when the file holds more than one', async () => {
    const dir = tempDir();
    const live = await store(join(dir, 'iris.db'), ['a', 'b'], async (s) => {
      await s.insertTrace(asTenantId('acme'), trace('acme-1'));
    });
    const b = capture();
    expect(await runBackup(['--db-path', live, join(dir, 'copy.db')], b.io)).toBe(0);
    expect(b.stdout()).toContain('2 tenants: local (2 traces), acme (1 traces)');
    expect(b.stdout()).not.toContain('another disk or machine');
    const r = capture();
    const other = await store(join(dir, 'other.db'), ['x']);
    expect(await runRestore(['--db-path', other, join(dir, 'copy.db')], r.io)).toBe(0);
    expect(r.stdout()).toContain('2 tenants: local (2 traces), acme (1 traces)');
  }, 60_000);

  it('restore leaves config.json, deployed rules, the audit log and preferences as they were, and says so', async () => {
    const dir = tempDir();
    const home = process.env.IRIS_HOME!;
    const kept = ['config.json', 'custom-rules.json', 'audit.log', 'preferences.json'].map((n) => join(home, n));
    for (const p of kept) writeFileSync(p, p.endsWith('.log') ? 'a line\n' : '{}\n');
    const sums = kept.map(sha256);
    try {
      const live = await store(join(dir, 'iris.db'), ['old-1']);
      const backup = await store(join(dir, 'backup.db'), ['new-1']);
      const c = capture();
      expect(await runRestore(['--db-path', live, backup], c.io)).toBe(0);
      expect(c.stdout()).toContain(`iris-eval restore: restored ${live} from ${backup}: 1 traces and 0 evaluations`);
      expect(c.stdout()).toContain('It replaced 1 traces and 0 evaluations.');
      expect(c.stdout()).toMatch(/The database it replaced is kept at .*-before-restore\.\d{8}T\d{6}Z\.bak; to undo, run iris-eval restore on it\./);
      expect(c.stdout()).toContain(`Deployed rules, the audit log, config.json and preferences in ${home} were not changed.`);
      expect(kept.map(sha256)).toEqual(sums);
    } finally {
      for (const p of kept) rmSync(p, { force: true });
    }
  }, 60_000);

  it('restore warns on stderr of what the next start deletes past retention.days', async () => {
    const dir = tempDir();
    const live = await store(join(dir, 'iris.db'), ['old-1']);
    const backup = await store(join(dir, 'backup.db'), [], async (s) => {
      await s.insertTrace(LOCAL_TENANT, trace('ancient', { timestamp: '2020-01-01T00:00:00.000Z' }));
    });
    const c = capture();
    expect(await runRestore(['--db-path', live, backup], c.io)).toBe(0);
    expect(c.stderr()).toContain(`1 traces and 0 evaluations in it are older than retention.days (${defaultConfig.retention.days}), and the next server start deletes them.`);
  }, 60_000);

  it('restore --list lists the backups and both kinds of copy, newest first, each labelled; then what a stopped one left, and the backups of other databases', async () => {
    const dir = tempDir();
    const live = await store(join(dir, 'iris.db'), ['a']);
    const t = (d: number) => new Date(Date.UTC(2026, 11, d, 12));
    const mine = userBackupPath(live, t(3));
    const stopped = `${userBackupPath(live, t(5))}.partial-0a1b2c3d4e5f`;
    const theirs = userBackupPath(join(dir, 'other', 'iris.db'), t(4));
    // Paths the code computes, checked to be in the scratch home before anything is written there.
    expect([mine, stopped, theirs].map((p) => dirname(p))).toEqual([HOME_BACKUPS, HOME_BACKUPS, HOME_BACKUPS]);
    mkdirSync(HOME_BACKUPS, { recursive: true });
    for (const p of [mine, stopped, theirs]) writeFileSync(p, 'x');
    wholeCopy(backupPath(live, '0.24.0', '0.25.0', t(1)));
    wholeCopy(restoreCopyPath(live, '0.25.0', t(2)));
    const staged = `${live}.restoring-${stamp(t(6))}-0a1b2c3d`;
    writeFileSync(staged, 'x');
    // A copy under its final name that is not whole, as a release before 0.26.0 could leave: listed as left, not as one to restore.
    const unwhole = restoreCopyPath(live, '0.24.0', t(7));
    writeFileSync(unwhole, '');
    const c = capture();
    expect(await runRestore(['--db-path', live, '--list'], c.io)).toBe(0);
    const [own, left, others] = c.stdout().split('\n\n');
    const labels = (s: string) => s.split('\n').filter((l) => /^\d{4}-/.test(l)).map((l) => l.replace(/^\S+\s+\S+ MB\s+/, ''));
    expect(labels(own)).toEqual(['your backup', 'taken before a restore (schema of Iris 0.25.0)', 'taken before an upgrade from Iris 0.24.0 to 0.25.0']);
    expect(own).toContain(mine);
    expect(left.split('\n')[0]).toBe('Left part-way by a restore, copy or backup that was stopped, and not for restoring (--purge deletes them all):');
    expect(labels(left)).toEqual([
      'an unfinished copy (the retention sweep deletes it once it is older than retention.days)',
      "a stopped restore's copy of its backup (the next start, restore or retention sweep deletes it once it is an hour old)",
      'an unfinished backup (the next backup of this database to backups/ deletes it once it is an hour old)',
    ]);
    expect(own).not.toContain(unwhole);
    expect(left).toContain(unwhole);
    expect(left).toContain(staged);
    expect(left).toContain(stopped);
    expect(others.split('\n')[0]).toBe(`Also in ${HOME_BACKUPS}, the backups of another database, or of this one when it was at another path:`);
    expect(labels(others)).toEqual(['not of this database']);
    expect(others).toContain(theirs);
  }, 60_000);

  it('restore --list with no backups says there are no copies beside the database only when it found none', async () => {
    const dir = tempDir();
    const live = await store(join(dir, 'iris.db'), ['a']);
    const none = capture();
    expect(await runRestore(['--db-path', live, '--list'], none.io)).toBe(0);
    expect(none.stdout()).toBe(`No backups of ${live} in ${HOME_BACKUPS}, and no copies of it beside it.\n`);
    // One unfinished copy beside it: the line names the backups alone, and the copy is listed under what was left.
    const partial = `${restoreCopyPath(live, '0.25.0', new Date(Date.UTC(2026, 11, 2, 12)))}.partial-0a1b2c3d4e5f`;
    writeFileSync(partial, '');
    const one = capture();
    expect(await runRestore(['--db-path', live, '--list'], one.io)).toBe(0);
    const [head, left] = one.stdout().split('\n\n');
    expect(head).toBe(`No backups of ${live} in ${HOME_BACKUPS}.`);
    expect(left.split('\n')[0]).toBe('Left part-way by a restore, copy or backup that was stopped, and not for restoring (--purge deletes them all):');
    expect(left).toContain(partial);
  }, 60_000);

  it('usage: restore needs one file, --list takes none, and --help exits 0', async () => {
    const restoreCases: Array<[string[], number]> = [[[], 2], [['a.db', 'b.db'], 2], [['--list', 'a.db'], 2], [['--nope'], 2], [['--help'], 0]];
    for (const [argv, code] of restoreCases) expect(await runRestore(argv, capture().io), argv.join(' ')).toBe(code);
    const backupCases: Array<[string[], number]> = [[['a.db', 'b.db'], 2], [['--nope'], 2], [['--help'], 0]];
    for (const [argv, code] of backupCases) expect(await runBackup(argv, capture().io), argv.join(' ')).toBe(code);
  });
});
