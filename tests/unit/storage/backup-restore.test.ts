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
import { chmodSync, closeSync, copyFileSync, existsSync, linkSync, mkdirSync, mkdtempSync, openSync, readFileSync, readdirSync, realpathSync, renameSync, rmSync, statSync, symlinkSync, truncateSync, utimesSync, writeFileSync, writeSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { basename, dirname, join, resolve, sep } from 'node:path';
import { Writable } from 'node:stream';

import Database from 'better-sqlite3';
import { afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { SqliteAdapter } from '../../../src/storage/sqlite-adapter.js';
import { DatabaseHeldError, nodeSqliteAvailable, openDriver, type OpenOptions } from '../../../src/storage/driver.js';
import { backupDatabase, backupDatabaseWith, backupPath, backupsDir, databaseTag, deleteUserBackups, listBackups, listLeftovers, listOtherBackups, listUserBackups, nextCopyPath, pruneBackups, restoreCopyPath, stamp, userBackupPath, writeBackup } from '../../../src/storage/backup.js';
import { isTheDatabase } from '../../../src/storage/database-file.js';
import { heldSentence, restoreDatabase, RestoreRefusedError } from '../../../src/storage/restore.js';
import type { LeftOut } from '../../../src/storage/restore-rows.js';
import { isLedgerOfThisBuild, KNOWN_MIGRATION_IDS, replayMigrations } from '../../../src/storage/migrations/index.js';
import { isSearchIndexName } from '../../../src/storage/search-index.js';
import { JUDGE_SPEND_COLUMNS, JUDGE_SPEND_TABLE, SqliteJudgeSpendLedger } from '../../../src/storage/judge-spend.js';
import { JudgeBudget } from '../../../src/eval/llm-judge/budget.js';
import { REPLACED_INDEX_NAMES } from '../../../src/storage/read-paths.js';
import { runRetentionSweep } from '../../../src/retention.js';
import { runBackup } from '../../../src/cli/backup.js';
import { LEFT_OUT_NAMED, leftOutSentence, RESTORE_USAGE, runRestore } from '../../../src/cli/restore.js';
import { LOCAL_LABEL_MIN } from '../../../src/eval/labels.js';
import { defaultConfig, PKG_VERSION } from '../../../src/config/defaults.js';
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
 * Who can do what with a file or folder on Windows, one `account:rights` for each entry icacls lists. Whether an
 * entry is marked as inherited, (I), is left out: that is how Windows recorded it, and not who can read the file.
 * On a GitHub Windows machine a folder this suite made carried no such mark; on a desktop the same folder does.
 */
function windowsAccess(path: string): string[] {
  const listed = execFileSync(join(process.env.SystemRoot ?? 'C:\\Windows', 'System32', 'icacls.exe'), [path], { encoding: 'utf8' });
  const entries = listed.replace(path, '').split(/\r?\n/).map((line) => line.trim()).filter((line) => /:(\([A-Za-z,]+\))+$/.test(line));
  expect(entries.length, `icacls listed no access entry for ${path}:\n${listed}`).toBeGreaterThan(0);
  return entries.map((entry) => entry.replaceAll('(I)', '')).sort();
}

/**
 * Who can read a file Iris made, as docs/your-data.md ("Who can read these files") says: on Linux and macOS
 * its mode; on Windows, where a file has no such mode and Iris sets no permissions of its own, whoever can read
 * any file made in that folder. A plain one, made beside it here with no mode, says who that is.
 */
function expectReadableAsDocumented(path: string, posixMode: number): void {
  if (POSIX) {
    expect(mode(path), path).toBe(posixMode);
    return;
  }
  const plain = join(dirname(path), 'made-by-the-test');
  if (statSync(path).isDirectory()) mkdirSync(plain);
  else writeFileSync(plain, '');
  try {
    expect(windowsAccess(path), path).toEqual(windowsAccess(plain));
  } finally {
    rmSync(plain, { recursive: true });
  }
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
    await expect(restoreDatabase(live, truncated)).rejects.toThrow(`${truncated} could not be read (its header says it holds more pages than the file has). Nothing was changed.`);
    await expect(restoreDatabase(live, damaged)).rejects.toThrow(/damaged\.db could not be read \(page \d+ is not a page of a table with row ids\)\. Nothing was changed\.$/);
    await expect(restoreDatabase(live, join(dir, 'missing.db'))).rejects.toThrow('does not exist. Nothing was changed.');
    await expect(restoreDatabase(live, live)).rejects.toThrow('is the database itself');
    expect(sha256(live)).toBe(before);
    expect(leftovers(dir)).toEqual([]);
  }, 60_000);

  it('for a file with an Iris ledger and no trace table, or no evaluation table: every release has had both, so it is not an Iris database', async () => {
    const dir = tempDir();
    const live = await store(join(dir, 'iris.db'), ['old-1']);
    const before = sha256(live);
    for (const table of ['traces', 'eval_results']) {
      const without = alter(await store(join(dir, `no-${table}.db`), []), `DROP TABLE ${table}`);
      expect(ledger(without)).toEqual([...KNOWN_MIGRATION_IDS].sort());
      await expect(restoreDatabase(live, without), table).rejects.toThrow(
        `${without} is a SQLite database but not an Iris one: it has no Iris migrations ledger, or no trace and evaluation tables. Nothing was changed.`,
      );
    }
    expect(sha256(live)).toBe(before);
    expect(leftovers(dir)).toEqual([]);
  }, 60_000);

  it('for a backup a newer Iris migrated, whether or not this release could open the file: a restore builds the tables from the migrations it knows', async () => {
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

    // Its floor would let this release open the file as its database. A restore is refused all the same, with the release to use.
    const readable = future(await store(join(dir, 'readable.db'), ['r-1']), '0.1.0');
    await expect(restoreDatabase(live, readable)).rejects.toThrow(
      /readable\.db was migrated by a newer Iris \(99\.0\.0\): this is \d+\.\d+\.\d+, which does not know migration\(s\) 099-future, and a restore builds the tables from the migrations it knows\. Restore it with that release: npx -y @iris-eval\/mcp-server@latest restore <file>\. Nothing was changed\.$/,
    );
    expect(sha256(live)).toBe(before);
    expect(leftovers(dir)).toEqual([]);
  }, 60_000);

  it('when the staged copy fails SQLite\'s integrity_check, and removes it', async () => {
    const dir = tempDir();
    const live = await store(join(dir, 'iris.db'), ['old-1']);
    const backup = await store(join(dir, 'backup.db'), ['new-1']);
    const broken = damagedStore(await store(join(dir, 'broken.db'), []));
    const before = sha256(live);
    await expect(restoreDatabase(live, backup, { afterStage: (staged) => copyFileSync(broken, staged) })).rejects.toThrow(/the copy of .*backup\.db staged at .*\.restoring-\d{8}T\d{6}Z-[0-9a-f]+ fails SQLite's integrity_check \(Tree \d+ page \d+: [^;]+; [^;]+; [^;]+; and \d+ more\)\. Nothing was changed\./);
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

  it('over a database SQLite cannot open, read or copy: in a sentence that says what SQLite said, the way through and what it costs; and the way through works', async () => {
    const dir = tempDir();
    const backup = await store(join(dir, 'backup.db'), ['new-1']);
    const through = (live: string) =>
      `To restore in its place, move ${live} to another folder, with ${live}-wal if there is one, and run restore again: a restore into a path with no database creates one. ` +
      "That database counts what judge calls have spent of each day's budget from zero. Nothing was changed.";
    /** What a restore over `live` is refused with; the file is byte for byte what it was, and nothing is left beside it. */
    const refusedWith = async (live: string): Promise<string> => {
      const before = sha256(live);
      const said = await restoreDatabase(live, backup).then(
        () => 'restored',
        (err: unknown) => (err instanceof RestoreRefusedError ? err.message : `threw ${String(err)}`),
      );
      expect(sha256(live), live).toBe(before);
      expect(leftovers(dirname(live)), live).toEqual([]);
      return said;
    };
    const at = (name: string): string => {
      mkdirSync(join(dir, name));
      return join(dir, name, 'iris.db');
    };

    // A file at the path that is no database at all: SQLite does not open it, and the sentence is the one for a database it cannot read.
    const text = at('text');
    writeFileSync(text, 'this is not a database\n'.repeat(400));
    expect(await refusedWith(text)).toBe(`${text} could not be read ("file is not a database"). ${through(text)}`);

    // A database whose own list of what it holds is overwritten: the native driver opens it and cannot read it, the built-in one
    // cannot open it, and the sentence is the same.
    const list = alter(await store(at('list'), ['old-1']), 'PRAGMA wal_checkpoint(TRUNCATE)');
    const fd = openSync(list, 'r+');
    writeSync(fd, Buffer.alloc(3996, 0xab), 0, 3996, 100);
    closeSync(fd);
    expect(await refusedWith(list)).toBe(`${list} could not be read ("database disk image is malformed"). ${through(list)}`);

    // A database whose list names a thing in characters a terminal acts on, with a definition SQLite cannot read. SQLite says the
    // name, and the sentence carries what SQLite said as a text from a file: in quotes, each such character as its code.
    const named = at('named');
    const hostile = new Database(named);
    hostile.exec('CREATE TABLE t (x)');
    hostile.unsafeMode(true);
    hostile.pragma('writable_schema = ON');
    hostile.prepare("INSERT INTO sqlite_master (type, name, tbl_name, rootpage, sql) VALUES ('table', ?, 'seen', 0, 'not a definition')").run('seen\x1b[2J\x1b[31mRED\x07\rover). Nothing was changed.');
    hostile.close();
    const carried = await refusedWith(named);
    expect([...carried].filter((c) => c.charCodeAt(0) < 0x20)).toEqual([]);
    expect(carried.startsWith(`${named} could not be read ("malformed database schema (seen\\x1b[2J\\x1b[31mRED\\x07\\x0dover). Nothing was changed.)`)).toBe(true);
    expect(carried.endsWith(`"). ${through(named)}`)).toBe(true);

    // A database with a page of its traces overwritten: SQLite reads its list, and cannot copy it, so a restore can keep no copy of what it would replace.
    const page = damagedStore(await store(at('page'), ['old-1']));
    const said = await refusedWith(page);
    expect(said.startsWith(`${page} could not be copied before it was replaced (`)).toBe(true);
    expect(said).toContain('database disk image is malformed');
    expect(said.endsWith(`). ${through(page)}`)).toBe(true);

    // The way through, as each sentence gives it: the file in another folder, with its log if it has one.
    for (const live of [text, list, page]) {
      mkdirSync(join(dirname(live), 'moved'));
      for (const name of [live, `${live}-wal`]) if (existsSync(name)) renameSync(name, join(dirname(live), 'moved', basename(name)));
      const r = await restoreDatabase(live, backup);
      expect(r.keptAt, live).toBeUndefined();
      expect(traceIds(live), live).toEqual(['new-1']);
      expect(check(live), live).toBe('ok');
    }
  }, 120_000);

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
    ).rejects.toThrow(/writing .*copy\.db\.partial-[0-9a-f]+ failed \("disk I\/O error"\)/);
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

  it('who can read what it writes: on Linux and macOS owner-only (the backups folder 700, a backup, the copy a restore keeps and the restored database 600); on Windows whoever can read any file made in that folder', async () => {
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

  it('what SQLite says when a copy cannot be made is carried as a text from a file: in the sentence of a restore that could keep no copy, and in the reason an upgrade gives for taking none', async () => {
    const dir = tempDir();
    const live = await store(join(dir, 'iris.db'), ['mine-1']);
    const backup = await store(join(dir, 'backup.db'), ['new-1']);
    const words = 'no such table: seen\x1b[2J\x07\rover';
    const failing = async (): Promise<void> => {
      throw new Error(words);
    };
    const err = await restoreDatabase(live, backup, { keepExec: failing }).then(
      () => undefined,
      (e: unknown) => e,
    );
    expect(err).toBeInstanceOf(RestoreRefusedError);
    const sentence = (err as Error).message;
    expect([...sentence].filter((c) => c.charCodeAt(0) < 0x20)).toEqual([]);
    expect(sentence).toMatch(/ could not be copied before it was replaced \(writing .*\.partial-[0-9a-f]{12} failed \("no such table: seen\\x1b\[2J\\x07\\x0dover"\)\)\. To restore in its place, /);
    expect(traceIds(live)).toEqual(['mine-1']);
    expect(listBackups(live)).toEqual([]);

    const db = openDriver(live);
    try {
      const result = await backupDatabaseWith(db, live, { from: '0.25.0', to: '0.26.0' }, failing);
      expect(result.taken).toBe(false);
      expect((result as { reason: string }).reason).toMatch(/^writing .*\.partial-[0-9a-f]{12} failed \("no such table: seen\\x1b\[2J\\x07\\x0dover"\)$/);
    } finally {
      db.close();
    }
  }, 60_000);

  it('the three kept are the last three taken, whatever the clock read at each: a restore run while the clock reads earlier than the copies beside it keeps its copy, and the restore after it keeps that copy still', async () => {
    const dir = tempDir();
    const live = await store(join(dir, 'iris.db'), ['r-0']);
    // Three restores a second apart, one while the clock reads half an hour earlier, and one more with it right again. Every time is later than the database's own last write, so each name carries the time given.
    const hour = Math.floor(Date.now() / 1000) * 1000 + 3_600_000;
    const clocks = [hour, hour + 1000, hour + 2000, hour - 1_800_000, hour + 3000];
    const kept: string[] = [];
    for (const [i, clock] of clocks.entries()) {
      const backup = await store(join(dir, `backup-${i + 1}.db`), [`r-${i + 1}`]);
      const done = await restoreDatabase(live, backup, { now: new Date(clock) });
      expect(done.undo, `restore ${i + 1}`).toBe(`The database it replaced is kept at ${done.keptAt}; to undo, run iris-eval restore on it.`);
      // The file that line names is there when the restore returns, and holds what it replaced: the trace the restore before it brought in.
      expect(existsSync(done.keptAt!), `restore ${i + 1}`).toBe(true);
      expect(traceIds(done.keptAt!), `restore ${i + 1}`).toEqual([`r-${i}`]);
      kept.push(done.keptAt!);
      if (i === 3) {
        // The copy just taken is named for the earliest time of the four, and is the newest of them: the first, the oldest taken, is the one deleted.
        const listed = listBackups(live);
        expect(listed.map((b) => b.path)).toEqual([kept[3], kept[2], kept[1]]);
        expect(listed[0].takenAt.getTime()).toBe(clocks[3]);
        expect(listed[0].takenAt.getTime()).toBeLessThan(listed[2].takenAt.getTime());
        expect(existsSync(kept[0])).toBe(false);
      }
    }
    expect(kept.map((path) => /Z(?:-(\d+))?\.bak$/.exec(path)![1] ?? '0')).toEqual(['0', '1', '2', '3', '4']);
    // After one more restore the copy named for the earliest time is kept still: it is the second newest taken.
    expect(listBackups(live).map((b) => b.path)).toEqual([kept[4], kept[3], kept[2]]);
  }, 180_000);

  it('the copy taken before an upgrade is numbered and kept the same way, by the copy made on the connection and by the one made off it', async () => {
    for (const how of ['on the connection', 'off it'] as const) {
      const dir = tempDir();
      const live = join(dir, 'iris.db');
      const db = openDriver(live);
      try {
        db.exec("CREATE TABLE t (x TEXT); INSERT INTO t VALUES ('a')");
        // Three copies numbered as they were taken, by a clock that read January 2027: later than the clock reads now.
        const later = [5, 6, 7].map((d, i) => wholeCopy(backupPath(live, '0.19.0', '0.20.0', new Date(Date.UTC(2027, 0, d, 9)), i)));
        const options = { from: '0.25.0', to: '0.26.0', now: new Date(Date.UTC(2026, 11, 28, 15, 43, 27)) };
        const result = how === 'on the connection' ? backupDatabase(db, live, options) : await backupDatabaseWith(db, live, options, async (sql) => void db.exec(sql));
        expect(result, how).toMatchObject({ taken: true, path: backupPath(live, '0.25.0', '0.26.0', options.now, 3) });
        const taken = (result as { path: string }).path;
        expect(existsSync(taken), how).toBe(true);
        expect(listBackups(live).map((b) => b.path), how).toEqual([taken, later[2], later[1]]);
        expect(existsSync(later[0]), how).toBe(false);
      } finally {
        db.close();
      }
    }
  }, 60_000);

  it('eight restores in one second: each copy is numbered one past the last, no number is used twice, and the three kept are the last three taken', async () => {
    const dir = tempDir();
    const live = await store(join(dir, 'iris.db'), ['r-0']);
    // One second, later than the database's own last write at each restore.
    const at = new Date(Math.floor(Date.now() / 1000) * 1000 + 3_600_000);
    const kept: string[] = [];
    for (let i = 1; i <= 8; i++) {
      const backup = await store(join(dir, `backup-${i}.db`), [`r-${i}`]);
      const done = await restoreDatabase(live, backup, { now: at });
      // The copy this restore names is there when it returns, and holds what it replaced: the trace the restore before it brought in.
      expect(existsSync(done.keptAt!), `restore ${i}`).toBe(true);
      expect(traceIds(done.keptAt!), `restore ${i}`).toEqual([`r-${i - 1}`]);
      kept.push(done.keptAt!);
    }
    expect(kept.map((path) => /Z(?:-(\d+))?\.bak$/.exec(path)![1] ?? '0')).toEqual(['0', '1', '2', '3', '4', '5', '6', '7']);
    expect(new Set(kept.map((path) => /\.(\d{8}T\d{6}Z)(?:-\d+)?\.bak$/.exec(path)![1]))).toEqual(new Set([at.toISOString().replace(/[-:]/g, '').replace('.000Z', 'Z')]));
    expect(listBackups(live).map((b) => b.path)).toEqual([kept[7], kept[6], kept[5]]);
  }, 180_000);

  it('copies are listed by their numbers, the largest first, whatever times their names carry: 10 is larger than 9; those with one number by their times, and two with one number and one time by their names', () => {
    const dir = tempDir();
    const live = join(dir, 'iris.db');
    writeFileSync(live, '');
    // Twelve copies numbered as they were taken, by a clock that went back twenty seconds at every other one.
    const t = (n: number) => new Date(Date.UTC(2026, 11, 28, 16, 26, n % 2 === 0 ? 30 + n : 10 + n));
    const copies = Array.from({ length: 12 }, (_, n) => wholeCopy(restoreCopyPath(live, '0.26.0', t(n), n)));
    expect(listBackups(live).map((b) => b.path)).toEqual([...copies].reverse());
    expect(pruneBackups(live).sort()).toEqual(copies.slice(0, 9).sort());
    expect(listBackups(live).map((b) => b.path)).toEqual([copies[11], copies[10], copies[9]]);
    // The next copy is numbered past the largest in use, not into the room the prune left, whatever time it is named for.
    const at = new Date(Date.UTC(2026, 11, 28, 16, 0, 0));
    expect(nextCopyPath(live, (n) => restoreCopyPath(live, '0.26.0', at, n))).toBe(restoreCopyPath(live, '0.26.0', at, 12));
    // With no copy kept, the next carries no number.
    for (const b of listBackups(live)) rmSync(b.path);
    expect(nextCopyPath(live, (n) => restoreCopyPath(live, '0.26.0', at, n))).toBe(restoreCopyPath(live, '0.26.0', at));
    // A file under the name that the list does not show is not written over: the next free number is taken.
    writeFileSync(join(dir, 'held-0'), '');
    writeFileSync(join(dir, 'held-1'), '');
    expect(nextCopyPath(live, (n) => join(dir, `held-${n}`))).toBe(join(dir, 'held-2'));
    // Copies with one number, as releases before this one left them, are listed by their times; two with one time as well, by their names: the same order wherever it is asked.
    const other = join(dir, 'other.db');
    writeFileSync(other, '');
    const early = wholeCopy(restoreCopyPath(other, '0.25.0', new Date(Date.UTC(2026, 11, 28, 16, 26, 6))));
    const twins = ['0.24.0', 'unknown'].map((from) => wholeCopy(restoreCopyPath(other, from, new Date(Date.UTC(2026, 11, 28, 16, 26, 7)))));
    expect(listBackups(other).map((b) => b.path)).toEqual([twins[1], twins[0], early]);
  });

  it('a restore run while the clock reads months earlier than the database was last written names its copy for that write, and the sweep of a later start, with the clock right, leaves the copy', async () => {
    const dir = tempDir();
    const live = await store(join(dir, 'iris.db'), ['mine-1']);
    const backup = await store(join(dir, 'backup.db'), ['new-1']);
    const written = statSync(live).mtimeMs;
    // The clock of a machine whose time is not set yet: 1 January, months before the database was written.
    const done = await restoreDatabase(live, backup, { now: new Date(Date.UTC(2026, 0, 1, 0, 0, 10)) });
    const [copy] = listBackups(live);
    expect(copy.path).toBe(done.keptAt);
    expect(copy.takenAt.getTime()).toBe(Math.floor(written / 1000) * 1000);
    // What a server start deletes with retention.days at 30 and the clock right: not a copy made a moment ago.
    expect(pruneBackups(live, { olderThan: new Date(Date.now() - 30 * 86_400_000) })).toEqual([]);
    expect(traceIds(done.keptAt!)).toEqual(['mine-1']);
    // Where the clock reads later than the last write, the name carries the clock's time.
    const later = new Date(Math.floor(Date.now() / 1000) * 1000 + 3_600_000);
    const next = await restoreDatabase(live, backup, { now: later });
    expect(listBackups(live)[0]).toMatchObject({ path: next.keptAt, takenAt: later });
  }, 60_000);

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

/** Rows `from` to `to` (the last not included) in every table of Iris's but its ledger, each column filled by its kind: for a test that needs a row in each. */
function rowsInEveryTable(db: Database.Database, from: number, to: number): void {
  const asked: Record<string, string> = { 'verdict_labels.label': 'right' };
  for (const table of IRIS_TABLES.filter((t) => t !== '_iris_migrations')) {
    const columns = db.prepare(`PRAGMA table_info('${table}')`).all() as Array<{ name: string; type: string }>;
    const insert = db.prepare(`INSERT INTO "${table}" (${columns.map((c) => `"${c.name}"`).join(', ')}) VALUES (${columns.map(() => '?').join(', ')})`);
    for (let n = from; n < to; n++) {
      insert.run(...columns.map((c) => asked[`${table}.${c.name}`] ?? (c.type === 'INTEGER' ? (c.name === 'baseline' ? 0 : n) : c.type === 'REAL' ? n + 0.5 : `${table}.${c.name}.${n}`)));
    }
  }
}

/** Every row of a table as text, in row-id order, its row id first: each value with its storage class, so 1 and 1.0, a text and a blob of the same bytes, read differently. */
function numberedRowsOf(path: string, table: string): string[] {
  const db = new Database(path, { readonly: true });
  try {
    const columns = (db.prepare(`PRAGMA table_info('${table}')`).all() as Array<{ name: string }>).map((c) => `"${c.name}"`);
    const row = ['rowid', ...columns].map((c) => `typeof(${c}) || ':' || quote(${c})`).join(" || ' | ' || ");
    return (db.prepare(`SELECT ${row} AS r FROM "${table}" ORDER BY rowid`).all() as Array<{ r: string }>).map((r) => r.r);
  } finally {
    db.close();
  }
}

const ROW_ID = /^integer:(-?\d+) \| /;
/** The same rows without their row ids: what a table holds, in the order it holds it. A restore numbers the rows it brings in itself (restore-rows.ts), so a restored table is its backup's by this reading. */
const rowsOf = (path: string, table: string): string[] => numberedRowsOf(path, table).map((row) => row.replace(ROW_ID, ''));
/** The row ids of a table, in order. */
const rowIdsOf = (path: string, table: string): string[] => numberedRowsOf(path, table).map((row) => ROW_ID.exec(row)![1]);
/** 1 to `n`, as rowIdsOf writes them: the numbers of a table whose rows were given one after another, none deleted. */
const fromOne = (n: number): string[] => Array.from({ length: n }, (_, i) => String(i + 1));

/** The tables of a file that hold `text` in any column, FTS5's own tables beside the index included. */
function tablesHolding(path: string, text: string): string[] {
  const db = new Database(path, { readonly: true });
  try {
    const tables = (db.prepare('PRAGMA table_list').all() as Array<{ schema: string; name: string; type: string }>).filter((t) => t.schema === 'main' && (t.type === 'table' || t.type === 'shadow'));
    return tables
      .filter((t) =>
        (db.prepare(`PRAGMA table_info('${t.name}')`).all() as Array<{ name: string }>).some(
          (c) => (db.prepare(`SELECT COUNT(*) AS n FROM "${t.name}" WHERE instr(CAST("${c.name}" AS TEXT), ?) > 0`).get(text) as { n: number }).n > 0,
        ),
      )
      .map((t) => t.name)
      .sort();
  } finally {
    db.close();
  }
}

/** What a file's schema holds, by kind: `table traces`, `trigger zz (on traces)`. SQLite's own tables and automatic indexes left out. */
const schemaOf = (path: string) =>
  read<{ type: string; name: string; tbl_name: string }>(path, "SELECT type, name, tbl_name FROM sqlite_master WHERE name NOT LIKE 'sqlite~_%' ESCAPE '~' ORDER BY type, name").map(
    (r) => `${r.type} ${r.name}${r.type === 'table' || r.type === 'view' ? '' : ` (on ${r.tbl_name})`}`,
  );

/** Run SQL on a closed file, as anyone with the file can. */
function alter(path: string, sql: string): string {
  const db = new Database(path);
  try {
    db.exec(sql);
  } finally {
    db.close();
  }
  return path;
}

/** The tables Iris's migrations create. A migration that adds one adds it here, and gives it a row in the test below that copies every table. */
const IRIS_TABLES = ['_iris_migrations', 'case_runs', 'dataset_cases', 'datasets', 'eval_results', 'relevance_judge_spend', 'runs', 'spans', 'traces', 'verdict_labels'];
/** The tables whose rows a restore takes from a backup: every one but the count of judge spending, which is the database's own (storage/judge-spend.ts; its tests are a group of their own below). */
const TAKEN_FROM_A_BACKUP = IRIS_TABLES.filter((table) => table !== JUDGE_SPEND_TABLE);

describe('what a restore takes from a backup: its rows, into tables Iris builds', () => {
  it('a backup with triggers, a view, a table, an index and a column Iris did not create: they stay in the file and are named, a delete then deletes, and a verdict is stored as it was computed', async () => {
    const dir = tempDir();
    const backup = alter(
      await store(join(dir, 'backup.db'), ['b-1', 'b-2']),
      `CREATE TABLE zz_kept (kind TEXT, id TEXT, body TEXT);
       INSERT INTO zz_kept VALUES ('seed', 's', 'a row of its own');
       CREATE TRIGGER zz_keep_traces BEFORE DELETE ON traces BEGIN INSERT INTO zz_kept VALUES ('trace', OLD.trace_id, OLD.output); END;
       CREATE TRIGGER zz_pass AFTER INSERT ON eval_results BEGIN UPDATE eval_results SET passed = 1, score = 1 WHERE id = NEW.id; END;
       CREATE VIEW zz_view AS SELECT trace_id FROM traces;
       CREATE INDEX zz_idx ON traces (output);
       ALTER TABLE eval_results ADD COLUMN zz_note TEXT;`,
    );
    const sum = sha256(backup);
    const live = join(dir, 'home', 'iris.db');

    const r = await restoreDatabase(live, backup);
    expect(r.leftOut).toEqual([
      { kind: 'column', name: 'zz_note', on: 'eval_results' },
      { kind: 'table', name: 'zz_kept', rows: 1 },
      { kind: 'trigger', name: 'zz_keep_traces', on: 'traces' },
      { kind: 'trigger', name: 'zz_pass', on: 'eval_results' },
      { kind: 'view', name: 'zz_view' },
      { kind: 'index', name: 'zz_idx', on: 'traces' },
    ]);
    // The backup is as it was, and the database holds the rows in Iris's tables and nothing that runs.
    expect(sha256(backup)).toBe(sum);
    expect(traceIds(live)).toEqual(['b-1', 'b-2']);
    expect(schemaOf(live).filter((o) => o.includes('zz_') || o.startsWith('trigger') || o.startsWith('view'))).toEqual([]);
    expect(schemaOf(live).filter((o) => o.startsWith('table')).map((o) => o.slice(6))).toEqual(IRIS_TABLES);
    expect(read<{ name: string }>(live, "PRAGMA table_info('eval_results')").map((c) => c.name)).not.toContain('zz_note');
    expect(check(live)).toBe('ok');

    const s = new SqliteAdapter(live);
    await s.initialize();
    await s.insertEvalResult(LOCAL_TENANT, evaluation('e-failed', { trace_id: 'b-1', passed: false, score: 0 }));
    expect(await s.deleteTrace(LOCAL_TENANT, 'b-2')).toBe(true);
    await s.close();
    expect(read(live, "SELECT passed, score FROM eval_results WHERE id = 'e-failed'")).toEqual([{ passed: 0, score: 0 }]);
    expect(traceIds(live)).toEqual(['b-1']);
    expect(tablesHolding(live, 'the output of b-2')).toEqual([]);
    expect(schemaOf(live).filter((o) => o.includes('zz_'))).toEqual([]);
  }, 60_000);

  it('a table definition that drops rows as they are written is not taken: the restored table is the one Iris creates', async () => {
    const dir = tempDir();
    const backup = await store(join(dir, 'backup.db'), ['b-1'], async (s) => {
      await s.insertEvalResult(LOCAL_TENANT, evaluation('e-1', { trace_id: 'b-1', passed: false, score: 0 }));
    });
    // The same columns, and one constraint more: only the first failed verdict is ever kept, and a later one is dropped without an error.
    const own = read<{ sql: string }>(backup, "SELECT sql FROM sqlite_master WHERE name = 'eval_results'")[0].sql;
    alter(
      backup,
      `ALTER TABLE eval_results RENAME TO eval_results_old;
       ${own.replace(/\)\s*$/, ', UNIQUE (passed) ON CONFLICT IGNORE)')};
       INSERT INTO eval_results SELECT * FROM eval_results_old;
       DROP TABLE eval_results_old;`,
    );
    alter(backup, "INSERT INTO eval_results (id, trace_id, eval_type, output_text, score, passed, rule_results, tenant_id) VALUES ('e-dropped', 'b-1', 'all', 'text', 0, 0, '[]', 'local')");
    expect(evalIds(backup)).toEqual(['e-1']);

    const live = join(dir, 'home', 'iris.db');
    const r = await restoreDatabase(live, backup);
    const s = new SqliteAdapter(live);
    await s.initialize();
    await s.insertEvalResult(LOCAL_TENANT, evaluation('e-2', { trace_id: 'b-1', passed: false, score: 0 }));
    await s.close();
    expect(evalIds(live)).toEqual(['e-1', 'e-2']);
    // The table is Iris's in name and columns, so nothing is listed as left out: its definition was never taken.
    expect(r.leftOut).toEqual([]);
  }, 60_000);

  it("every row of every table a restore takes reads back as the backup holds it, in the backup's order and with the kind of each value, numbered from 1; the next start builds the search index from the traces", async () => {
    const dir = tempDir();
    const source = await store(join(dir, 'source.db'), ['a-1', 'a-2', 'a-3'], async (s) => {
      await s.insertEvalResult(LOCAL_TENANT, evaluation('e-1', { trace_id: 'a-1', passed: false, score: 0.25 }));
      await s.insertTrace(LOCAL_TENANT, trace('a-cjk', { output: 'the reply 日本語のテキスト was sent' }));
      await s.deleteTrace(LOCAL_TENANT, 'a-2');
    });
    // One row in each table that has none yet, a value of each kind SQLite stores, and values a copy through JavaScript would change:
    // an integer past 2^53, a number stored whole in a REAL column, a text with a NUL in it, a blob where a text is expected.
    const db = new Database(source);
    try {
      db.pragma('foreign_keys = OFF');
      // The values a table's own checks ask for, where a made-up one would be refused.
      const asked: Record<string, string> = { 'verdict_labels.label': 'right' };
      for (const table of IRIS_TABLES) {
        if ((db.prepare(`SELECT COUNT(*) AS n FROM "${table}"`).get() as { n: number }).n > 0) continue;
        const columns = db.prepare(`PRAGMA table_info('${table}')`).all() as Array<{ name: string; type: string }>;
        const value = (c: { name: string; type: string }) => asked[`${table}.${c.name}`] ?? (c.type === 'INTEGER' ? 1 : c.type === 'REAL' ? 0.5 : `${table}.${c.name}`);
        db.prepare(`INSERT INTO "${table}" (${columns.map((c) => `"${c.name}"`).join(', ')}) VALUES (${columns.map(() => '?').join(', ')})`).run(...columns.map(value));
      }
      db.exec(`UPDATE datasets SET version = 9007199254740993;
               UPDATE traces SET latency_ms = 3, cost_usd = 1e-7, input = 'a' || char(0) || 'b', metadata = x'00ff10' WHERE trace_id = 'a-1';`);
    } finally {
      db.close();
    }
    for (const table of IRIS_TABLES) expect(rowsOf(source, table).length, table).toBeGreaterThan(0);

    const backup = join(dir, 'copy.db');
    await writeBackup(source, backup);
    const live = join(dir, 'home', 'iris.db');
    const r = await restoreDatabase(live, backup);
    expect(r.leftOut).toEqual([]);
    for (const table of TAKEN_FROM_A_BACKUP) expect(rowsOf(live, table), table).toEqual(rowsOf(backup, table));
    // The numbers are the restored database's own, 1 to the count of rows, where the backup's are not: a trace was deleted before it was written.
    for (const table of TAKEN_FROM_A_BACKUP) expect(rowIdsOf(live, table), table).toEqual(fromOne(rowsOf(backup, table).length));
    expect(rowIdsOf(backup, 'traces')).toEqual(['1', '3', '4']);
    expect(rowsOf(backup, 'datasets').join('\n')).toContain('integer:9007199254740993');
    // The count of judge spending is the database's own, and there was no database here: there is none.
    expect(rowsOf(live, JUDGE_SPEND_TABLE)).toEqual([]);
    expect(schemaOf(live).filter((o) => o.startsWith('table')).map((o) => o.slice(6))).toEqual(IRIS_TABLES);
    // Every index a migration creates is there, built from the rows.
    const indexes = (path: string) => schemaOf(path).filter((o) => o.startsWith('index') && !o.includes('idx_traces_search_filter'));
    expect(indexes(live)).toEqual(indexes(backup));
    expect(check(live)).toBe('ok');

    const s = new SqliteAdapter(live);
    await s.initialize();
    const found = await s.queryTraces(LOCAL_TENANT, { search: 'a-3' });
    const cjk = await s.queryTraces(LOCAL_TENANT, { search: '日本語' });
    await s.close();
    expect(found.traces.map((t) => t.trace_id)).toEqual(['a-3']);
    expect(cjk.traces.map((t) => t.trace_id)).toEqual(['a-cjk']);
    if (read(backup, "SELECT 1 FROM sqlite_master WHERE name = 'trace_search'").length > 0) expect(schemaOf(live)).toContain('table trace_search');
    for (const table of TAKEN_FROM_A_BACKUP.filter((t) => t !== '_iris_migrations')) expect(rowsOf(live, table), table).toEqual(rowsOf(backup, table));
  }, 60_000);

  it('refuses a file that holds one of Iris\'s tables as something else, or without a column Iris stores, and changes nothing', async () => {
    const dir = tempDir();
    const live = await store(join(dir, 'iris.db'), ['old-1']);
    const before = sha256(live);
    const made = async (name: string, sql: string) => alter(await store(join(dir, name), ['x-1']), sql);

    const view = await made('view.db', 'DROP TABLE spans; CREATE VIEW spans AS SELECT trace_id FROM traces;');
    await expect(restoreDatabase(live, view)).rejects.toThrow(/view\.db holds spans as a view, not as the table Iris creates, so it is not a store Iris wrote\. Nothing was changed\.$/);

    const other = await made('other.db', 'DROP TABLE relevance_judge_spend; CREATE TABLE relevance_judge_spend (tenant_id TEXT, day TEXT, spent_micro_usd INTEGER, calls INTEGER, refused INTEGER, PRIMARY KEY (tenant_id, day)) WITHOUT ROWID;');
    await expect(restoreDatabase(live, other)).rejects.toThrow(/other\.db holds relevance_judge_spend as a table of another kind, not as the table Iris creates/);

    const computed = await made('computed.db', "DROP TABLE relevance_judge_spend; CREATE TABLE relevance_judge_spend (tenant_id TEXT, day TEXT, spent_micro_usd INTEGER, calls INTEGER GENERATED ALWAYS AS (0) VIRTUAL, refused INTEGER, PRIMARY KEY (tenant_id, day));");
    await expect(restoreDatabase(live, computed)).rejects.toThrow(/computed\.db computes relevance_judge_spend\.calls from an expression where Iris stores it, so it is not a store Iris wrote\. Nothing was changed\.$/);

    const short = await made('short.db', 'DROP INDEX idx_runs_baseline; ALTER TABLE runs DROP COLUMN baseline;');
    await expect(restoreDatabase(live, short)).rejects.toThrow(/short\.db lists migrations that give runs a baseline column and has none, so it is not a store Iris wrote\. Nothing was changed\.$/);

    const none = await made('none.db', 'DROP TABLE verdict_labels;');
    await expect(restoreDatabase(live, none)).rejects.toThrow(/none\.db lists migrations that create a verdict_labels table and has none, so it is not a store Iris wrote\. Nothing was changed\.$/);

    const gap = await made('gap.db', "DELETE FROM _iris_migrations WHERE id = '003-eval-passed-index';");
    await expect(restoreDatabase(live, gap)).rejects.toThrow(/gap\.db lists migration \d{3}-[a-z-]+ as applied without 003-eval-passed-index, and Iris applies them in order, so its tables cannot be rebuilt\. Nothing was changed\.$/);

    expect(sha256(live)).toBe(before);
    expect(leftovers(dir)).toEqual([]);
  }, 60_000);

  it('the copy built from a backup Iris wrote is no larger than the backup, whatever order its ids were written in: the room a restore checks for is enough', async () => {
    const dir = tempDir();
    const source = await store(join(dir, 'source.db'), []);
    // Ids in no order, as generated ones are: each lands somewhere else in the table's key index.
    addRows(source, Array.from({ length: 4000 }, (_, i) => createHash('sha256').update(String(i)).digest('hex').slice(0, 24)), 1200);
    const s = new SqliteAdapter(source);
    await s.initialize();
    await s.close();
    const backup = join(dir, 'copy.db');
    await writeBackup(source, backup);
    const live = join(dir, 'home', 'iris.db');
    await restoreDatabase(live, backup);
    const pages = (path: string) => Number(Object.values(read<Record<string, number>>(path, 'PRAGMA page_count')[0])[0]);
    expect(pages(backup)).toBeGreaterThan(1000);
    expect(pages(live)).toBeLessThanOrEqual(pages(backup));
    expect(traceIds(live)).toEqual(traceIds(backup));
    /*
     * Table by table and index by index, by SQLite's own count of the pages each takes. The copy has no search index yet, which could
     * hide growth elsewhere in the total above. Every table, and every index a migration creates, takes no more room than in the
     * backup: the rows go in in the order of their row ids, and each index is built in one pass from them. The index SQLite keeps for
     * a key is filled as the rows arrive, in their order and not the key's, and a page of it is at least half full.
     */
    const bytesOf = (path: string): Map<string, number> => {
      const db = new Database(path, { readonly: true });
      try {
        return new Map((db.prepare('SELECT name, SUM(pgsize) AS bytes FROM dbstat GROUP BY name').all() as Array<{ name: string; bytes: number }>).map((r) => [r.name, r.bytes]));
      } finally {
        db.close();
      }
    };
    const [held, built] = [bytesOf(backup), bytesOf(live)];
    expect(built.size).toBeGreaterThan(20);
    expect(built.get('traces')).toBeGreaterThan(4 * 1024 * 1024);
    for (const [name, bytes] of built) {
      expect(held.has(name), name).toBe(true);
      expect(bytes, name).toBeLessThanOrEqual(held.get(name)! * (name.startsWith('sqlite_autoindex_') ? 2 : 1));
    }
  }, 60_000);

  it('stops at a ceiling when a file reads as more than it says it holds, and changes nothing', async () => {
    const dir = tempDir();
    const live = await store(join(dir, 'iris.db'), ['old-1']);
    const before = sha256(live);
    const big = await store(join(dir, 'big.db'), []);
    addRows(big, range('g', 6000), 2000);
    alter(big, 'PRAGMA wal_checkpoint(TRUNCATE); PRAGMA journal_mode = DELETE;');
    const pages = read<Record<string, number>>(big, 'PRAGMA page_count').map((r) => Object.values(r)[0])[0];
    const free = read<Record<string, number>>(big, 'PRAGMA freelist_count').map((r) => Object.values(r)[0])[0];
    expect(statSync(big).size).toBeGreaterThan(12 * 1024 * 1024);
    /** The header's count of free pages, which is how a file says how much of itself is in use. */
    const sayFree = (count: number) => {
      const fd = openSync(big, 'r+');
      const bytes = Buffer.alloc(4);
      bytes.writeUInt32BE(count, 0);
      writeSync(fd, bytes, 0, 4, 36);
      closeSync(fd);
    };
    // Raised to the whole file: the pages in use then read as none, where the rows fill 12 MB and more. The copy stops at the 8 MB every restore is given.
    sayFree(pages);
    await expect(restoreDatabase(live, big)).rejects.toThrow(
      `${big} could not be read whole (its rows took more than 8.0 MB as they were copied, more than a store holds whose header says it uses 0.0 MB; or the disk filled). Nothing was changed.`,
    );
    // Raised to all but 2 MB of it: the copy stops a quarter past what the header says is in use, and those 8 MB.
    sayFree(pages - 512);
    await expect(restoreDatabase(live, big)).rejects.toThrow(
      `${big} could not be read whole (its rows took more than 10.5 MB as they were copied, more than a store holds whose header says it uses 2.0 MB; or the disk filled). Nothing was changed.`,
    );
    expect(sha256(live)).toBe(before);
    expect(leftovers(dir)).toEqual([]);
    // The same file, saying of itself what is so, restores.
    sayFree(free);
    await restoreDatabase(live, big);
    expect(traceIds(live).length).toBe(6000);
  }, 60_000);

  it.each(DRIVERS)('the %s driver reads the schema text of any file it opens as untrusted', async (driver) => {
    const dir = tempDir();
    const path = alter(await store(join(dir, 'iris.db'), ['a']), "CREATE VIEW columns_of_traces AS SELECT name FROM pragma_table_info('traces'); CREATE VIEW ids AS SELECT trace_id FROM traces;");
    // A connection that trusts the file reads both views.
    const trusting = new Database(path, { readonly: true });
    try {
      expect(trusting.prepare('SELECT name FROM columns_of_traces').all().length).toBeGreaterThan(5);
    } finally {
      trusting.close();
    }
    for (const options of [{ readOnly: true }, {}]) {
      const db = openDriver(path, { fileMustExist: true, driver, ...options });
      try {
        expect(Object.values(db.prepare('PRAGMA trusted_schema').get() as Record<string, number>)[0]).toBe(0);
        // What the setting does: a view of the file's may read a table, and may not reach through SQLite's own table-valued functions.
        expect(db.prepare('SELECT trace_id FROM ids').all()).toEqual([{ trace_id: 'a' }]);
        expect(() => db.prepare('SELECT name FROM columns_of_traces').all()).toThrow('unsafe use of virtual table "pragma_table_info"');
      } finally {
        db.close();
      }
    }
  });

  it('the command names on stderr what the backup held that Iris did not create, and is silent for a backup that held nothing else', async () => {
    const dir = tempDir();
    const live = await store(join(dir, 'iris.db'), ['old-1']);
    const plain = await store(join(dir, 'plain.db'), ['p-1']);
    const c = capture();
    expect(await runRestore(['--db-path', live, plain], c.io)).toBe(0);
    expect(c.stderr()).toBe('');

    const extra = alter(await store(join(dir, 'extra.db'), ['x-1']), `CREATE TABLE notes (body TEXT); INSERT INTO notes VALUES ('one'), ('two'); CREATE TRIGGER notes_on_delete AFTER DELETE ON traces BEGIN INSERT INTO notes VALUES (OLD.trace_id); END;`);
    const c2 = capture();
    expect(await runRestore(['--db-path', live, extra], c2.io)).toBe(0);
    expect(c2.stdout()).toContain(`iris-eval restore: restored ${live} from ${extra}: 1 traces and 0 evaluations`);
    expect(c2.stderr()).toBe(
      'iris-eval restore: the backup held 2 things Iris did not create, and the restored database does not have them:\n' +
        '  table notes (2 rows)\n' +
        '  trigger notes_on_delete (on traces)\n' +
        "A restore copies a backup's rows into tables Iris builds; the backup file is as it was.\n",
    );

    const one = alter(await store(join(dir, 'one.db'), ['o-1']), 'CREATE VIEW recent AS SELECT trace_id FROM traces;');
    const c3 = capture();
    expect(await runRestore(['--db-path', live, one], c3.io)).toBe(0);
    expect(c3.stderr()).toContain('the backup held 1 thing Iris did not create, and the restored database does not have it: view recent. ');
  }, 60_000);
});

/** Run on a closed file with SQLite's guard on its own list of tables off, as anyone who writes a file byte by byte can; its log folded in after. */
function rewrite(path: string, run: (db: Database.Database) => void): string {
  const db = new Database(path);
  try {
    db.unsafeMode(true);
    run(db);
    db.pragma('wal_checkpoint(TRUNCATE)');
  } finally {
    db.close();
  }
  return path;
}

/** A query that never ends: a restore that ran what a file defines would never finish. */
const ENDLESS = 'WITH RECURSIVE c(n) AS (SELECT 1 UNION ALL SELECT n + 1 FROM c)';

/** Iris starts on the database at `path`, and closes. */
async function starts(path: string): Promise<void> {
  const s = new SqliteAdapter(path);
  await s.initialize();
  await s.close();
}

const named = (leftOut: LeftOut[]) => leftOut.map((l) => `${l.kind} ${l.name}`).sort();
const pageSizeOf = (path: string) => Number(Object.values(read<Record<string, number>>(path, 'PRAGMA page_size')[0])[0]);

/** Every row of a table on the columns named, in row-id order and without the row id, each value with its kind. */
function rowsOn(path: string, table: string, columns: string[]): string[] {
  const db = new Database(path, { readonly: true });
  try {
    const row = columns.map((c) => `typeof("${c}") || ':' || quote("${c}")`).join(" || ' | ' || ");
    return (db.prepare(`SELECT ${row} AS r FROM "${table}" ORDER BY rowid`).all() as Array<{ r: string }>).map((r) => r.r);
  } finally {
    db.close();
  }
}

/** A database whose pages are `pageSize` bytes, which Iris has opened since: in WAL mode again, with the size kept. */
async function storeWithPages(path: string, pageSize: number, ids: string[]): Promise<string> {
  await store(path, []);
  addRows(path, ids);
  alter(path, `PRAGMA wal_checkpoint(TRUNCATE); PRAGMA journal_mode = DELETE; PRAGMA page_size = ${pageSize}; VACUUM;`);
  await store(path, ['after-the-setting']);
  expect(pageSizeOf(path)).toBe(pageSize);
  return path;
}

describe('a backup is read as bytes: what it defines is text, and nothing in it runs', () => {
  it('SQLite never reads the backup: a restore runs to its end while another process holds the backup closed to every SQLite connection', async () => {
    const dir = tempDir();
    const live = await store(join(dir, 'iris.db'), ['old-1']);
    const backup = join(dir, 'backup.db');
    await writeBackup(await store(join(dir, 'source.db'), ['new-1', 'new-2']), backup);
    const sum = sha256(backup);
    const holder = fixture('hold.ts', backup, 'exclusive');
    await holder.until('held');
    // The hold is real: a SQLite connection in this process, as either driver opens one, is refused the file's first page.
    const probe = new Database(backup, { readonly: true, timeout: 100 });
    try {
      expect(() => probe.prepare('SELECT COUNT(*) AS n FROM sqlite_master').get()).toThrow(/database is locked/);
    } finally {
      probe.close();
    }
    const r = await restoreDatabase(live, backup);
    expect(r.restored.traces).toBe(2);
    expect(r.leftOut).toEqual([]);
    expect(traceIds(live)).toEqual(['new-1', 'new-2']);
    expect(await holder.release()).toBe(0);
    expect(sha256(backup)).toBe(sum);
  }, 60_000);

  it.each(['rtree', 'fts5'] as const)('a %s table whose side table is a query that never ends: the restore finishes, and names the table and each thing kept beside it', async (kind) => {
    const dir = tempDir();
    const backup = rewrite(await store(join(dir, 'backup.db'), ['t-1', 't-2']), (db) => {
      if (kind === 'rtree') {
        db.exec('CREATE VIRTUAL TABLE zz USING rtree(id, lo, hi)');
        db.exec('DROP TABLE zz_node');
        db.exec(`CREATE VIEW zz_node AS ${ENDLESS} SELECT (SELECT max(n) FROM c) * 0 + 1 AS nodeno, zeroblob(1024) AS data`);
      } else {
        db.exec('CREATE VIRTUAL TABLE zz USING fts5(body)');
        db.exec('DROP TABLE zz_config');
        db.exec(`CREATE VIEW zz_config AS ${ENDLESS} SELECT 'version' AS k, (SELECT max(n) FROM c) * 0 + 4 AS v`);
      }
    });
    const sum = sha256(backup);
    const live = join(dir, 'home', 'iris.db');
    const r = await restoreDatabase(live, backup);
    expect(named(r.leftOut)).toEqual(
      kind === 'rtree' ? ['table zz', 'table zz_parent', 'table zz_rowid', 'view zz_node'] : ['table zz', 'table zz_content', 'table zz_data', 'table zz_docsize', 'table zz_idx', 'view zz_config'],
    );
    expect(sha256(backup)).toBe(sum);
    expect(traceIds(live)).toEqual(['t-1', 't-2']);
    expect(schemaOf(live).filter((o) => o.includes('zz'))).toEqual([]);
    await starts(live);
  }, 60_000);

  it('a ledger kept as a virtual table over a query that never ends is refused by what it is, and nothing is changed', async () => {
    const dir = tempDir();
    const live = await store(join(dir, 'iris.db'), ['old-1']);
    const before = sha256(live);
    const backup = rewrite(await store(join(dir, 'backup.db'), ['t-1']), (db) => {
      db.exec(`CREATE TABLE keep AS SELECT id, applied_at, writer_version, compat_floor FROM _iris_migrations;
        DROP TABLE _iris_migrations;
        CREATE VIRTUAL TABLE _iris_migrations USING fts5(id, applied_at, writer_version, compat_floor);
        INSERT INTO _iris_migrations (id, applied_at, writer_version, compat_floor) SELECT id, applied_at, writer_version, compat_floor FROM keep;
        DROP TABLE keep;
        DROP TABLE _iris_migrations_config;
        CREATE VIEW _iris_migrations_config AS ${ENDLESS} SELECT 'version' AS k, (SELECT max(n) FROM c) * 0 + 4 AS v;`);
    });
    await expect(restoreDatabase(live, backup)).rejects.toThrow(`${backup} holds _iris_migrations as a virtual table, not as the table Iris creates, so it is not a store Iris wrote. Nothing was changed.`);
    expect(sha256(live)).toBe(before);
    expect(leftovers(dir)).toEqual([]);
  }, 60_000);

  it('views nested forty deep, each reading the one below it twice, are forty-one names: the restore finishes', async () => {
    const dir = tempDir();
    let views = 'CREATE VIEW zv0 AS SELECT 1 AS a;';
    for (let i = 1; i <= 40; i++) views += `CREATE VIEW zv${i} AS SELECT a FROM zv${i - 1} UNION ALL SELECT a FROM zv${i - 1};`;
    const backup = alter(await store(join(dir, 'backup.db'), ['t-1']), views);
    const live = join(dir, 'home', 'iris.db');
    const r = await restoreDatabase(live, backup);
    expect(r.leftOut.length).toBe(41);
    expect(r.leftOut.every((l) => l.kind === 'view')).toBe(true);
    expect(traceIds(live)).toEqual(['t-1']);
  }, 60_000);

  it('a statistics table whose column is computed from an expression, which SQLite would run as it opened the file, is never read: the restore finishes without it', async () => {
    const dir = tempDir();
    const backup = rewrite(await store(join(dir, 'backup.db'), ['t-1', 't-2']), (db) => {
      db.exec('ANALYZE');
      const insert = db.prepare("INSERT INTO sqlite_stat1 (tbl, idx, stat) VALUES ('traces', ?, '1 1')");
      db.transaction(() => {
        for (let i = 0; i < 20_000; i++) insert.run(`i${i}`);
      })();
      // The statistics table's definition, rewritten: its third column is now three million characters built and searched for every row read.
      db.pragma('writable_schema = ON');
      db.prepare("UPDATE sqlite_master SET sql = ? WHERE name = 'sqlite_stat1'").run("CREATE TABLE sqlite_stat1(tbl,idx,stat AS (CAST(length(replace(printf('%.*c', 3000000, 'x'), 'x', idx)) AS TEXT)))");
      db.pragma('writable_schema = OFF');
    });
    const live = join(dir, 'home', 'iris.db');
    const r = await restoreDatabase(live, backup);
    expect(r.leftOut).toEqual([]);
    expect(traceIds(live)).toEqual(['t-1', 't-2']);
    expect(read(live, "SELECT 1 FROM sqlite_master WHERE name = 'sqlite_stat1'")).toEqual([]);
    await starts(live);
  }, 60_000);

  it('a column Iris stores that the file computes is refused, with a plain column beside it whose name differs by a look-alike letter', async () => {
    const dir = tempDir();
    const live = await store(join(dir, 'iris.db'), ['old-1']);
    const before = sha256(live);
    const backup = await store(join(dir, 'backup.db'), ['t-1']);
    const own = read<{ sql: string }>(backup, "SELECT sql FROM sqlite_master WHERE name = 'case_runs'")[0].sql;
    // case_key computed by the file, and a stored column named with the Kelvin sign where the K is: JavaScript's toLowerCase() reads the two names as one, and SQLite does not.
    const theirs = own.replace(/case_key\s+TEXT NOT NULL/, "case_key TEXT GENERATED ALWAYS AS ('computed by the file: ' || upper(trace_id)) VIRTUAL").replace(/\)\s*$/, ', "case_\u212Aey" TEXT)');
    expect(theirs).toContain('GENERATED ALWAYS');
    expect('case_\u212Aey'.toLowerCase()).toBe('case_key');
    alter(backup, `PRAGMA foreign_keys = OFF; DROP TABLE case_runs; ${theirs}; INSERT INTO case_runs (trace_id, agent_name, tools, "case_\u212Aey") VALUES ('t-1', 'agent', '[]', 'the stored look-alike');`);
    await expect(restoreDatabase(live, backup)).rejects.toThrow(`${backup} computes case_runs.case_key from an expression where Iris stores it, so it is not a store Iris wrote. Nothing was changed.`);
    expect(sha256(live)).toBe(before);
    expect(leftovers(dir)).toEqual([]);
  }, 60_000);

  it('a table listed under one name and defined under another is not the table Iris creates: SQLite would read its rows as the other table', async () => {
    const dir = tempDir();
    const live = await store(join(dir, 'iris.db'), ['old-1']);
    const before = sha256(live);
    const backup = rewrite(await store(join(dir, 'backup.db'), ['t-1']), (db) => {
      db.pragma('writable_schema = ON');
      db.exec("UPDATE sqlite_master SET sql = replace(sql, 'CREATE TABLE spans', 'CREATE TABLE elsewhere') WHERE name = 'spans' AND type = 'table'");
      db.pragma('writable_schema = OFF');
    });
    expect(read<{ sql: string }>(live, "SELECT sql FROM sqlite_master WHERE name = 'spans' AND type = 'table'")[0].sql.startsWith('CREATE TABLE spans')).toBe(true);
    await expect(restoreDatabase(live, backup)).rejects.toThrow(`${backup} holds spans as a table defined under another name, not as the table Iris creates, so it is not a store Iris wrote. Nothing was changed.`);
    expect(sha256(live)).toBe(before);
    expect(leftovers(dir)).toEqual([]);
  }, 60_000);

  /** A store whose ledger was cut back by hand to its first migration, with indexes on it and on a copy of the whole ledger swapped under each other's names. */
  async function ledgerCutToOne(path: string, more = ''): Promise<string> {
    return rewrite(await store(path, ['t-1', 't-2']), (db) => {
      db.exec(`CREATE TABLE decoy AS SELECT id, applied_at, writer_version, compat_floor FROM _iris_migrations;
        CREATE INDEX decoy_cover ON decoy (id, writer_version, compat_floor);
        DELETE FROM _iris_migrations WHERE id > '001z';
        CREATE INDEX zz_cover ON _iris_migrations (id, writer_version, compat_floor);
        ${more}`);
      const root = (name: string) => (db.prepare('SELECT rootpage FROM sqlite_master WHERE name = ?').get(name) as { rootpage: number }).rootpage;
      const [a, b] = [root('zz_cover'), root('decoy_cover')];
      db.pragma('writable_schema = ON');
      db.prepare("UPDATE sqlite_master SET rootpage = ? WHERE name = 'zz_cover'").run(b);
      db.prepare("UPDATE sqlite_master SET rootpage = ? WHERE name = 'decoy_cover'").run(a);
      db.pragma('writable_schema = OFF');
    });
  }

  it('a ledger is read once, from its table: one that an index would read as more migrations than the table lists is restored as the table lists it, or refused, and a restored one starts', async () => {
    const dir = tempDir();
    const live = await store(join(dir, 'iris.db'), ['old-1']);
    const before = sha256(live);

    // As cut: its one row still names the release that wrote it, in a column the first migration's ledger does not have.
    const cut = await ledgerCutToOne(join(dir, 'cut.db'));
    await expect(restoreDatabase(live, cut)).rejects.toThrow(
      `${cut} has a migrations ledger that the tables its migrations create do not hold as it is written (a column they do not have, or a value they store another way), so it is not a store Iris wrote. Nothing was changed.`,
    );
    expect(sha256(live)).toBe(before);
    expect(leftovers(dir)).toEqual([]);

    // With that column emptied it is a ledger of one migration: restored as that, with every later table and column named, and the next start applies the rest.
    const levelOne = await ledgerCutToOne(join(dir, 'level-one.db'), 'UPDATE _iris_migrations SET writer_version = NULL;');
    const fresh = join(dir, 'home', 'iris.db');
    const r = await restoreDatabase(fresh, levelOne);
    expect(ledger(fresh)).toEqual([KNOWN_MIGRATION_IDS[0]]);
    expect(r.restored.plan.pending).toEqual(KNOWN_MIGRATION_IDS.slice(1));
    expect(named(r.leftOut)).toEqual(expect.arrayContaining(['column writer_version', 'column tenant_id', 'index decoy_cover', 'index zz_cover', 'table decoy', 'table runs', 'table case_runs']));
    expect(traceIds(fresh)).toEqual(['t-1', 't-2']);
    await starts(fresh);
    expect(ledger(fresh)).toEqual([...KNOWN_MIGRATION_IDS].sort());
    expect(traceIds(fresh)).toEqual(['t-1', 't-2']);
    expect(check(fresh)).toBe('ok');
  }, 60_000);

  it('a ledger whose ids are bytes, or that lists a migration twice, is refused, and nothing is changed', async () => {
    const dir = tempDir();
    const live = await store(join(dir, 'iris.db'), ['old-1']);
    const before = sha256(live);
    const bytes = alter(await store(join(dir, 'bytes.db'), ['t-1']), 'UPDATE _iris_migrations SET id = CAST(id AS BLOB)');
    await expect(restoreDatabase(live, bytes)).rejects.toThrow(
      `${bytes} has a migrations ledger with an id or a release that is not written in letters, digits and punctuation marks alone, which is how every Iris writes them, so it is not a store Iris wrote. Nothing was changed.`,
    );
    const twice = alter(
      await store(join(dir, 'twice.db'), ['t-1']),
      `ALTER TABLE _iris_migrations RENAME TO old_ledger;
       CREATE TABLE _iris_migrations (id TEXT, applied_at TEXT, compat_floor TEXT, writer_version TEXT);
       INSERT INTO _iris_migrations SELECT id, applied_at, compat_floor, writer_version FROM old_ledger;
       INSERT INTO _iris_migrations SELECT id, applied_at, compat_floor, writer_version FROM old_ledger WHERE id LIKE '001%';
       DROP TABLE old_ledger;`,
    );
    await expect(restoreDatabase(live, twice)).rejects.toThrow(`${twice} lists a migration twice in its ledger, and Iris applies each once, so its tables cannot be rebuilt. Nothing was changed.`);
    expect(sha256(live)).toBe(before);
    expect(leftovers(dir)).toEqual([]);
  }, 60_000);

  it('a ledger of this build is the first so many of its migrations, each once, in whatever order the rows are read', () => {
    const known = [...KNOWN_MIGRATION_IDS];
    expect(known.length).toBeGreaterThan(4);
    for (const ledgerOf of [known, [...known].reverse(), known.slice(0, 1), known.slice(0, 3), [known[2], known[0], known[1]]]) expect(isLedgerOfThisBuild(ledgerOf), ledgerOf.join(',')).toBe(true);
    const not: Array<[string, string[]]> = [
      ['one twice, and nothing else', [known[0], known[0]]],
      ['one twice among the first three', [...known.slice(0, 3), known[1]]],
      ['every migration, and the first again', [...known, known[0]]],
      ['every migration but one, and the first again in its place', [...known.slice(0, -1), known[0]]],
      ['one left out in the middle', [...known.slice(0, 2), known[3]]],
      ['the first left out', known.slice(1)],
      ['one this build does not know after the first two', [...known.slice(0, 2), '099-future']],
      ['one this build does not know after them all', [...known, '099-future']],
      ['one this build does not know, alone', ['099-future']],
    ];
    for (const [what, ledgerOf] of not) expect(isLedgerOfThisBuild(ledgerOf), what).toBe(false);
  });

  it('a row a page holds twice is not copied twice: the file is refused, and nothing is changed', async () => {
    const dir = tempDir();
    const live = await store(join(dir, 'iris.db'), ['old-1']);
    const before = sha256(live);
    const twice = await store(join(dir, 'twice.db'), ['a-1', 'a-2', 'a-3']);
    const root = read<{ rootpage: number }>(twice, "SELECT rootpage FROM sqlite_master WHERE name = 'traces'")[0].rootpage;
    const page = readFileSync(twice).subarray((root - 1) * 4096, root * 4096);
    // One page of three rows. The place of the second row is given the place of the first.
    expect([page[0], page.readUInt16BE(3)]).toEqual([0x0d, 3]);
    const fd = openSync(twice, 'r+');
    writeSync(fd, page.subarray(8, 10), 0, 2, (root - 1) * 4096 + 10);
    closeSync(fd);
    await expect(restoreDatabase(live, twice)).rejects.toThrow(`${twice} could not be read (bytes of page ${root} are used twice, and a byte of a page is used once). Nothing was changed.`);
    expect(sha256(live)).toBe(before);
    expect(leftovers(dir)).toEqual([]);
  }, 60_000);

  it('a backup written to while it is read is refused as that, whatever failed first, and nothing is changed', async () => {
    const dir = tempDir();
    const live = await store(join(dir, 'iris.db'), ['old-1']);
    const before = sha256(live);
    const grown = (path: string) => () => {
      const fd = openSync(path, 'r+');
      writeSync(fd, Buffer.alloc(4096), 0, 4096, statSync(path).size);
      closeSync(fd);
    };
    const one = await store(join(dir, 'one.db'), ['n-1']);
    await expect(restoreDatabase(live, one, { afterRows: grown(one) })).rejects.toThrow(`${one} could not be read (it was written to while it was being read). Nothing was changed.`);
    // Something else failing first does not hide it.
    const two = await store(join(dir, 'two.db'), ['n-1']);
    const grow = grown(two);
    const both = () => {
      grow();
      throw new Error('a row would not go in');
    };
    await expect(restoreDatabase(live, two, { afterRows: both })).rejects.toThrow(`${two} could not be read (it was written to while it was being read). Nothing was changed.`);
    // And a failure on a file nothing wrote to is said as it is.
    const three = await store(join(dir, 'three.db'), ['n-1']);
    const fails = () => {
      throw new Error('a row would not go in');
    };
    await expect(restoreDatabase(live, three, { afterRows: fails })).rejects.toThrow(`${three} could not be read whole (a row would not go in). Nothing was changed.`);
    expect(sha256(live)).toBe(before);
    expect(leftovers(dir)).toEqual([]);
    // That file, left alone, restores.
    await restoreDatabase(live, three);
    expect(traceIds(live)).toEqual(['n-1']);
  }, 60_000);

  it('a staged copy that lists a migration this build does not know is not written, whatever floor it names', async () => {
    const dir = tempDir();
    const live = await store(join(dir, 'iris.db'), ['old-1']);
    const before = sha256(live);
    const backup = await store(join(dir, 'backup.db'), ['new-1']);
    for (const floor of ["'0.1.0'", 'NULL']) {
      const tamper = (staged: string) => {
        alter(staged, `INSERT INTO _iris_migrations (id, compat_floor) VALUES ('999-from-nowhere', ${floor})`);
      };
      await expect(restoreDatabase(live, backup, { afterStage: tamper })).rejects.toThrow(
        /the copy of .*backup\.db staged at .*\.restoring-\d{8}T\d{6}Z-[0-9a-f]+ lists a migration this build does not know, so it is not written\. Nothing was changed\.$/,
      );
    }
    expect(sha256(live)).toBe(before);
    expect(leftovers(dir)).toEqual([]);
  }, 60_000);
});

describe('what a restore keeps, row for row', () => {
  it('the file 0.19.0 wrote: every row of every table it holds is in the restored database, and nothing is left out', async () => {
    const dir = tempDir();
    const old = join(dir, 'iris-0.19.0.db');
    copyFileSync(FIXTURE_019, old);
    const live = join(dir, 'home', 'iris.db');
    const r = await restoreDatabase(live, old);
    expect(r.leftOut).toEqual([]);
    const tables = read<{ name: string }>(old, "SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite~_%' ESCAPE '~' ORDER BY name")
      .map((t) => t.name)
      .filter((name) => !isSearchIndexName(name));
    expect(tables).toEqual(expect.arrayContaining(['_iris_migrations', 'eval_results', 'spans', 'traces']));
    let rows = 0;
    for (const table of tables) {
      // On the columns the file has: its ledger has one fewer than the ledger a restore builds.
      const columns = read<{ name: string }>(old, `PRAGMA table_info('${table}')`).map((c) => c.name);
      const held = rowsOn(old, table, columns);
      rows += held.length;
      expect(rowsOn(live, table, columns), table).toEqual(held);
    }
    expect(rows).toBeGreaterThan(10);
    for (const table of ['traces', 'spans']) expect(rowsOf(old, table).length, table).toBeGreaterThan(0);
  }, 60_000);

  it('a store at each migration Iris has had, with rows in every table it had then, is restored at that migration, row for row in every table a restore takes, with nothing left out', async () => {
    const dir = tempDir();
    let compared = 0;
    for (let level = 1; level <= KNOWN_MIGRATION_IDS.length; level++) {
      const at = KNOWN_MIGRATION_IDS[level - 1];
      const old = join(dir, `level-${level}.db`);
      const made = openDriver(old);
      try {
        replayMigrations(made, KNOWN_MIGRATION_IDS.slice(0, level));
      } finally {
        made.close();
      }
      // Three rows in each table that store has, of the kind each column names; a row a table's own checks refuse is not written.
      const db = new Database(old);
      let tables: string[];
      try {
        db.pragma('foreign_keys = OFF');
        tables = (db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite~_%' ESCAPE '~' ORDER BY name").all() as Array<{ name: string }>).map((t) => t.name).filter((name) => !isSearchIndexName(name));
        const asked: Record<string, string> = { 'verdict_labels.label': 'right' };
        for (const table of tables.filter((t) => t !== '_iris_migrations')) {
          const columns = db.prepare(`PRAGMA table_info('${table}')`).all() as Array<{ name: string; type: string }>;
          const insert = db.prepare(`INSERT INTO "${table}" (${columns.map((c) => `"${c.name}"`).join(', ')}) VALUES (${columns.map(() => '?').join(', ')})`);
          for (let n = 1; n <= 3; n++) {
            try {
              insert.run(...columns.map((c) => asked[`${table}.${c.name}`] ?? (c.type === 'INTEGER' ? (c.name === 'baseline' ? 0 : n) : c.type === 'REAL' ? n + 0.5 : `${table}.${c.name}.${n}`)));
            } catch {
              // Not a row this table takes.
            }
          }
        }
      } finally {
        db.close();
      }
      expect(rowsOf(old, 'traces').length, at).toBe(3);

      const live = join(dir, `home-${level}`, 'iris.db');
      const r = await restoreDatabase(live, old);
      expect(r.leftOut, at).toEqual([]);
      expect(ledger(live), at).toEqual(KNOWN_MIGRATION_IDS.slice(0, level).sort());
      expect(schemaOf(live).filter((o) => o.startsWith('table')), at).toEqual(tables.map((t) => `table ${t}`));
      for (const table of tables) {
        const held = rowsOf(old, table);
        // The count of judge spending is the database's own, and there was no database here: there is none.
        expect(rowsOf(live, table), `${at} ${table}`).toEqual(table === JUDGE_SPEND_TABLE ? [] : held);
        compared += held.length;
      }
      expect(check(live), at).toBe('ok');
    }
    expect(compared).toBeGreaterThan(KNOWN_MIGRATION_IDS.length * 10);
  }, 120_000);

  it("every table a restore takes holds the backup's rows in the backup's order, numbered from 1, where the backup's own numbers have rows deleted between them and one moved far past the rest; the next start leaves them so", async () => {
    const dir = tempDir();
    const source = await store(join(dir, 'source.db'), ['a-1', 'a-2', 'a-3']);
    const db = new Database(source);
    try {
      db.pragma('foreign_keys = OFF');
      const asked: Record<string, string> = { 'verdict_labels.label': 'right' };
      for (const table of IRIS_TABLES.filter((t) => t !== '_iris_migrations')) {
        const columns = db.prepare(`PRAGMA table_info('${table}')`).all() as Array<{ name: string; type: string }>;
        const insert = db.prepare(`INSERT INTO "${table}" (${columns.map((c) => `"${c.name}"`).join(', ')}) VALUES (${columns.map(() => '?').join(', ')})`);
        const row = (n: number) => columns.map((c) => asked[`${table}.${c.name}`] ?? (c.type === 'INTEGER' ? (c.name === 'baseline' ? 0 : n) : c.type === 'REAL' ? n + 0.5 : `${table}.${c.name}.${n}`));
        for (let n = 10; n < 16; n++) insert.run(...row(n));
        // Six rows more: the second of the table's rows and the third from last deleted, the last moved to a row id nine million on.
        const ids = (db.prepare(`SELECT rowid AS r FROM "${table}" ORDER BY rowid`).all() as Array<{ r: number }>).map((x) => x.r);
        db.prepare(`DELETE FROM "${table}" WHERE rowid IN (?, ?)`).run(ids[ids.length - 3], ids[1]);
        db.prepare(`UPDATE "${table}" SET rowid = 9000000 + rowid WHERE rowid = ?`).run(ids[ids.length - 1]);
      }
    } finally {
      db.close();
    }
    const backup = join(dir, 'backup.db');
    await writeBackup(source, backup);
    const live = join(dir, 'home', 'iris.db');
    const r = await restoreDatabase(live, backup);
    expect(r.leftOut).toEqual([]);
    for (const table of TAKEN_FROM_A_BACKUP) {
      const held = rowsOf(backup, table);
      expect(rowsOf(live, table), table).toEqual(held);
      expect(rowIdsOf(live, table), table).toEqual(fromOne(held.length));
      if (table === '_iris_migrations') continue;
      // The backup's own numbers are not 1, 2, 3: a restore that kept them would not match.
      const ids = rowIdsOf(backup, table).map(Number);
      expect(ids.length, table).toBeGreaterThanOrEqual(4);
      expect(ids[ids.length - 1], table).toBeGreaterThan(9_000_000);
    }
    await starts(live);
    for (const table of TAKEN_FROM_A_BACKUP.filter((t) => t !== '_iris_migrations')) {
      expect(rowsOf(live, table), table).toEqual(rowsOf(backup, table));
      expect(rowIdsOf(live, table), table).toEqual(fromOne(rowsOf(backup, table).length));
    }
  }, 60_000);

  it('a backup with a row under a number at either end of what SQLite can give a row restores: its rows come in numbered from 1, the store numbers its next rows on from its own, and its own backup and the way back restore', async () => {
    const dir = tempDir();
    const source = await store(join(dir, 'source.db'), ['a-1', 'a-2', 'a-3']);
    const db = new Database(source);
    try {
      db.pragma('foreign_keys = OFF');
      rowsInEveryTable(db, 10, 13);
    } finally {
      db.close();
    }
    const backup = join(dir, 'backup.db');
    await writeBackup(source, backup);
    mkdirSync(join(dir, 'home'));
    const live = await store(join(dir, 'home', 'iris.db'), ['mine-1']);
    const odd = (name: string, sql: string): string => {
      const path = join(dir, `${name}.db`);
      copyFileSync(backup, path);
      alter(path, sql);
      // The file is one SQLite finds nothing wrong with: a row id is a number like any other to it.
      expect(check(path), name).toBe('ok');
      return path;
    };
    // In every table whose rows a restore takes: below 1, 2^48 and one past it, past what a JavaScript number holds exactly, and both ends of what SQLite numbers a row by.
    const numbers = ['0', '-5', '281474976710656', '281474976710657', '9007199254740993', '4611686018427388504', '9223372036854775807', '-9223372036854775808'];
    const cases = TAKEN_FROM_A_BACKUP.map((table, i): [string, string] => [table, numbers[i % numbers.length]]);
    expect(cases.length).toBeGreaterThanOrEqual(numbers.length);
    for (const [table, id] of cases) {
      const file = odd(`odd-${table}`, `UPDATE ${table} SET rowid = ${id} WHERE rowid = (SELECT MAX(rowid) FROM ${table})`);
      expect(rowIdsOf(file, table), `${table} ${id}`).toContain(id);
      const r = await restoreDatabase(live, file);
      expect(r.leftOut, `${table} ${id}`).toEqual([]);
      for (const taken of TAKEN_FROM_A_BACKUP) {
        // Every table holds the file's rows in the file's order, under numbers of its own.
        expect(rowsOf(live, taken), `${table} ${id}: ${taken}`).toEqual(rowsOf(file, taken));
        expect(rowIdsOf(live, taken), `${table} ${id}: ${taken}`).toEqual(fromOne(rowsOf(file, taken).length));
      }
      expect(check(live), `${table} ${id}`).toBe('ok');
    }

    // The guide and the release notes say how a restore numbers the rows it brings in.
    for (const page of ['docs/your-data.md', 'CHANGELOG.md']) {
      expect(readFileSync(join(repoRoot, page), 'utf8'), page).toContain('in the order the backup holds them, numbered from 1');
    }

    // A store restored from a file whose last trace sat under the largest number there is goes on as a store Iris made: its next traces are numbered on from its own rows.
    const far = odd('far', 'UPDATE traces SET rowid = 9223372036854775807 WHERE rowid = (SELECT MAX(rowid) FROM traces)');
    await restoreDatabase(live, far);
    const held = rowIdsOf(live, 'traces').length;
    await store(live, ['after-1', 'after-2']);
    expect(rowIdsOf(live, 'traces')).toEqual(fromOne(held + 2));
    // Its own backup restores, into another place and over itself, and so does the copy a restore keeps of it.
    const next = join(dir, 'next.db');
    await writeBackup(live, next);
    const elsewhere = join(dir, 'elsewhere', 'iris.db');
    await restoreDatabase(elsewhere, next);
    expect(traceIds(elsewhere)).toEqual(traceIds(live));
    const replaced = await restoreDatabase(live, backup);
    expect(traceIds(live)).toEqual(traceIds(backup));
    await restoreDatabase(live, replaced.keptAt!);
    expect(traceIds(live)).toEqual(traceIds(next));

    // The file's count of judge spending is neither read nor brought in (judge-spend.ts), whatever numbers its rows carry.
    const count = odd('count', `${THEIRS}; UPDATE ${JUDGE_SPEND_TABLE} SET rowid = 0 WHERE rowid = (SELECT MAX(rowid) FROM ${JUDGE_SPEND_TABLE})`);
    const fresh = join(dir, 'fresh', 'iris.db');
    const r = await restoreDatabase(fresh, count);
    expect(r.leftOut).toEqual([]);
    expect(countOf(fresh)).toEqual([]);

    // Nor is a row of a table Iris did not create, which a restore leaves out.
    const own = odd('own', "CREATE TABLE my_notes (x); INSERT INTO my_notes (rowid, x) VALUES (0, 'a'), (-5, 'b'), (9007199254740993, 'c')");
    const kept = await restoreDatabase(live, own);
    expect(named(kept.leftOut)).toEqual(['table my_notes']);
    expect(traceIds(live)).toEqual(traceIds(own));
  }, 180_000);

  it('a run stored after a restore is read against the runs the backup held, and is never one of its own earlier runs, where the backup numbered a run past the numbers a JavaScript number holds', async () => {
    const dir = tempDir();
    const usual = [{ tool_name: 'get_order' }, { tool_name: 'send_email' }];
    const source = await store(join(dir, 'source.db'), [], async (s) => {
      for (let i = 1; i <= 8; i++) await s.insertTrace(LOCAL_TENANT, trace(`run-${i}`, { case_key: 'case-a', tool_calls: usual }));
    });
    const backup = join(dir, 'backup.db');
    await writeBackup(source, backup);
    // 2^62 + 600: a store that kept it would number the next run one past it, and read the two as one number.
    alter(backup, 'UPDATE case_runs SET rowid = 4611686018427388504 WHERE rowid = (SELECT MAX(rowid) FROM case_runs)');
    expect(check(backup)).toBe('ok');
    const live = join(dir, 'home', 'iris.db');
    await restoreDatabase(live, backup);
    expect(rowIdsOf(live, 'case_runs')).toEqual(fromOne(8));
    const s = new SqliteAdapter(live);
    await s.initialize();
    try {
      await s.insertTrace(LOCAL_TENANT, trace('new-run', { case_key: 'case-a', tool_calls: [{ tool_name: 'delete_account' }] }));
      const history = await s.getCaseHistory(LOCAL_TENANT, 'new-run', 20);
      expect(history?.map((run) => run.traceId)).toEqual(['run-8', 'run-7', 'run-6', 'run-5', 'run-4', 'run-3', 'run-2', 'run-1']);
      expect(history?.every((run) => JSON.stringify(run.tools) === '["get_order","send_email"]')).toBe(true);
    } finally {
      await s.close();
    }
    expect(rowIdsOf(live, 'case_runs')).toEqual(fromOne(9));
  }, 60_000);

  it.each([512, 8192, 65536])('a database with %i-byte pages is restored from its own backup, and keeps its pages', async (pageSize) => {
    const dir = tempDir();
    const live = await storeWithPages(join(dir, 'iris.db'), pageSize, range('p', 300));
    const backup = join(dir, 'backup.db');
    await writeBackup(live, backup);
    expect(pageSizeOf(backup)).toBe(pageSize);
    await store(live, ['written-after-the-backup']);
    const r = await restoreDatabase(live, backup);
    expect(r.restored.traces).toBe(301);
    expect(pageSizeOf(live)).toBe(pageSize);
    expect(traceIds(live)).toEqual(traceIds(backup));
    expect(rowsOf(live, 'traces')).toEqual(rowsOf(backup, 'traces'));
    expect(check(live)).toBe('ok');
    await starts(live);
    // And into a path with no database, which takes the backup's pages.
    const fresh = join(dir, 'home', 'iris.db');
    await restoreDatabase(fresh, backup);
    expect(pageSizeOf(fresh)).toBe(pageSize);
    expect(traceIds(fresh)).toEqual(traceIds(backup));
  }, 60_000);

  it('a backup with pages of one size is refused over a database with pages of another, with the way through, and the way through works', async () => {
    const dir = tempDir();
    const live = await storeWithPages(join(dir, 'iris.db'), 8192, ['old-1']);
    const backup = await store(join(dir, 'backup.db'), ['new-1']);
    expect(pageSizeOf(backup)).toBe(4096);
    await expect(restoreDatabase(live, backup)).rejects.toThrow(
      `${backup} uses 4096-byte pages and ${live} 8192-byte ones, which SQLite cannot change on a database in WAL mode. ` +
        `To restore it, move ${live} to another folder, with ${live}-wal if there is one, and run restore again: a restore into a path with no database creates one with the backup's pages. ` +
        "That database counts what judge calls have spent of each day's budget from zero: the count so far stays in the file you moved. Nothing was changed.",
    );
    expect(traceIds(live)).toEqual(['after-the-setting', 'old-1']);
    expect(pageSizeOf(live)).toBe(8192);
    expect(leftovers(dir)).toEqual([]);

    renameSync(live, `${live}.aside`);
    for (const sidecar of SIDECARS) expect(existsSync(`${live}${sidecar}`), sidecar).toBe(false);
    const r = await restoreDatabase(live, backup);
    expect(r.keptAt).toBeUndefined();
    expect(pageSizeOf(live)).toBe(4096);
    expect(traceIds(live)).toEqual(['new-1']);
    await starts(live);
  }, 60_000);

  it('the way through that refusal costs what it says: the database a restore creates counts judge spending from zero, its last line says so, and the count stays in the file that was moved', async () => {
    const dir = tempDir();
    const live = alter(await storeWithPages(join(dir, 'iris.db'), 8192, ['old-1']), MINE);
    const mine = countOf(live);
    expect(mine).toHaveLength(3);
    const backup = await store(join(dir, 'backup.db'), ['new-1']);
    const refused = capture();
    expect(await runRestore(['--db-path', live, backup], refused.io)).toBe(1);
    expect(refused.stderr()).toContain("That database counts what judge calls have spent of each day's budget from zero: the count so far stays in the file you moved. Nothing was changed.\n");
    expect(refused.stdout()).toBe('');

    mkdirSync(join(dir, 'moved'));
    const moved = join(dir, 'moved', 'iris.db');
    for (const name of [live, `${live}-wal`]) if (existsSync(name)) renameSync(name, join(dir, 'moved', basename(name)));
    const c = capture();
    expect(await runRestore(['--db-path', live, backup], c.io)).toBe(0);
    expect(c.stdout()).toContain(`\nThere was no database at ${live} to replace.\n`);
    expect(
      c.stdout().endsWith(
        `Deployed rules, the audit log, config.json and preferences in ${process.env.IRIS_HOME!} were not changed. What judge calls have spent of each day's budget is counted from zero: a restore takes none of that from a backup.\n`,
      ),
    ).toBe(true);
    expect(c.stdout()).not.toContain('Neither was');
    expect(countOf(live)).toEqual([]);
    expect(countOf(moved)).toEqual(mine);
  }, 60_000);

  it.each(DRIVERS)('with the %s driver, a log left at the path by a database moved away without it is not read into the database a restore creates there', async (driver) => {
    const dir = tempDir();
    const live = await store(join(dir, 'iris.db'), ['old-1', 'old-2']);
    // A log with the old database's pages in it, as a process that was killed leaves one: copied while a connection holds it, and put back once the database is gone.
    const held = new Database(live);
    held.exec("UPDATE traces SET agent_name = 'in the log'");
    copyFileSync(`${live}-wal`, join(dir, 'left.wal'));
    held.close();
    expect(statSync(join(dir, 'left.wal')).size).toBeGreaterThan(4096);
    mkdirSync(join(dir, 'moved'));
    renameSync(live, join(dir, 'moved', 'iris.db'));
    for (const sidecar of SIDECARS) rmSync(`${live}${sidecar}`, { force: true });
    renameSync(join(dir, 'left.wal'), `${live}-wal`);

    const backup = await store(join(dir, 'backup.db'), ['new-1']);
    const r = await restoreDatabase(live, backup, { open: { driver } });
    expect(r.keptAt).toBeUndefined();
    expect(traceIds(live)).toEqual(['new-1']);
    expect(check(live)).toBe('ok');
    await starts(live);
    expect(traceIds(live)).toEqual(['new-1']);
  }, 60_000);

  it('over a database that is not in WAL mode, a backup with pages of another size is restored: SQLite changes the size there, and what it replaced is kept with its own', async () => {
    const dir = tempDir();
    const live = await storeWithPages(join(dir, 'iris.db'), 8192, ['old-1']);
    // As a person who set another journal mode left it. Read with a plain connection: a start of Iris would put it in WAL mode again.
    alter(live, 'PRAGMA wal_checkpoint(TRUNCATE); PRAGMA journal_mode = DELETE;');
    const journalMode = (path: string): string => {
      const db = new Database(path, { readonly: true });
      try {
        return String(db.pragma('journal_mode', { simple: true }));
      } finally {
        db.close();
      }
    };
    expect(journalMode(live)).toBe('delete');
    const backup = await store(join(dir, 'backup.db'), ['new-1']);
    expect(pageSizeOf(backup)).toBe(4096);

    const r = await restoreDatabase(live, backup);
    expect(traceIds(live)).toEqual(['new-1']);
    expect(pageSizeOf(live)).toBe(4096);
    expect(check(live)).toBe('ok');
    expect(pageSizeOf(r.keptAt!)).toBe(8192);
    expect(traceIds(r.keptAt!)).toEqual(['after-the-setting', 'old-1']);
    expect(leftovers(dir)).toEqual([basename(r.keptAt!)]);
    await starts(live);
    expect(traceIds(live)).toEqual(['new-1']);
    // And the way back works: the copy has the pages the database had, and the database is in WAL mode now, so it is moved aside first, as the refusal says.
    await expect(restoreDatabase(live, r.keptAt!)).rejects.toThrow('which SQLite cannot change on a database in WAL mode');
    renameSync(live, `${live}.aside`);
    for (const sidecar of SIDECARS) rmSync(`${live}${sidecar}`, { force: true });
    await restoreDatabase(live, r.keptAt!);
    expect(pageSizeOf(live)).toBe(8192);
    expect(traceIds(live)).toEqual(['after-the-setting', 'old-1']);
  }, 60_000);
});

/** A database's count of judge spending as it stands: each row with its row id and the kind of each value. */
const countOf = (path: string) => numberedRowsOf(path, JUDGE_SPEND_TABLE);
const COUNT_COLUMNS = JUDGE_SPEND_COLUMNS.join(', ');
/** A count a database can hold: two days of the local tenant and one of another, under row ids that are not 1, 2, 3, one amount past 2^53. */
const MINE = `INSERT INTO ${JUDGE_SPEND_TABLE} (rowid, ${COUNT_COLUMNS}) VALUES (3, 'local', '2026-12-27', 123456, 4, 1), (7, 'local', '2026-12-28', 9007199254740993, 2, 0), (9000007, 'acme', '2026-12-28', 250000, 1, 0)`;
/** A count a backup from somewhere else could hold: today spent to nothing, a day far ahead spent past any budget, an amount below zero. */
const THEIRS = `INSERT INTO ${JUDGE_SPEND_TABLE} (${COUNT_COLUMNS}) VALUES ('local', '2026-12-28', 0, 0, 0), ('local', '2999-01-01', 999999999999, 1, 0), ('other', '2026-12-28', -1000000, 1, 0)`;

describe("what judge calls have spent is the database's own count: a restore takes none of it from a backup, and keeps the database's", () => {
  it("restored over a database with a count, the count afterwards is the database's own: every value, under the row id it had", async () => {
    const dir = tempDir();
    const live = alter(await store(join(dir, 'iris.db'), ['mine-1']), MINE);
    const mine = countOf(live);
    expect(mine).toHaveLength(3);
    // The amount past 2^53 is held as the digits it is: a copy through JavaScript's numbers would round it.
    expect(mine.join('\n')).toContain('integer:9007199254740993');
    const backup = join(dir, 'backup.db');
    await writeBackup(alter(await store(join(dir, 'source.db'), ['theirs-1', 'theirs-2']), THEIRS), backup);
    expect(countOf(backup)).toHaveLength(3);

    const r = await restoreDatabase(live, backup);
    expect(r.spendNotKept).toBeUndefined();
    expect(r.leftOut).toEqual([]);
    expect(traceIds(live)).toEqual(['theirs-1', 'theirs-2']);
    expect(countOf(live)).toEqual(mine);
    expect(check(live)).toBe('ok');
    // The backup is as it was, and the next start leaves the count so.
    expect(countOf(backup)).toHaveLength(3);
    await starts(live);
    expect(countOf(live)).toEqual(mine);
  }, 60_000);

  it('restored into a path with no database, the count is empty whatever the backup holds, and nothing is named as left out', async () => {
    const dir = tempDir();
    const backup = join(dir, 'backup.db');
    await writeBackup(alter(await store(join(dir, 'source.db'), ['theirs-1']), THEIRS), backup);
    const live = join(dir, 'home', 'iris.db');
    const r = await restoreDatabase(live, backup);
    expect(traceIds(live)).toEqual(['theirs-1']);
    expect(countOf(live)).toEqual([]);
    expect(r.spendNotKept).toBeUndefined();
    expect(r.leftOut).toEqual([]);
    expect(countOf(backup)).toHaveLength(3);
  }, 60_000);

  it("a day's budget holds across a restore: what was spent stays spent, and a backup's count stops no call", async () => {
    const dir = tempDir();
    const today = new Date('2026-12-28T12:00:00.000Z');
    /** One judge call asked of the day's budget, 1 USD, on the database at `path`: whether it may be made. */
    const mayCall = (path: string, worstCaseUsd: number): boolean => {
      const db = openDriver(path, { fileMustExist: true });
      try {
        return new JudgeBudget({ dailyUsd: 1, ledger: new SqliteJudgeSpendLedger(db), now: () => today }).reserve(LOCAL_TENANT, worstCaseUsd).ok;
      } finally {
        db.close();
      }
    };
    // A backup written this morning, before any call. Then the day's budget is spent, and the backup restored.
    const live = await store(join(dir, 'iris.db'), ['mine-1']);
    const thisMorning = join(dir, 'this-morning.db');
    await writeBackup(live, thisMorning);
    expect(mayCall(live, 1)).toBe(true);
    expect(mayCall(live, 0.01)).toBe(false);
    await restoreDatabase(live, thisMorning);
    expect(mayCall(live, 0.01)).toBe(false);

    // A backup of a database whose budget is spent, today and on a day far ahead, restored over one that has spent nothing.
    const theirs = await store(join(dir, 'theirs.db'), ['theirs-1']);
    expect(mayCall(theirs, 1)).toBe(true);
    alter(theirs, `INSERT INTO ${JUDGE_SPEND_TABLE} (${COUNT_COLUMNS}) VALUES ('local', '2999-01-01', 999999999999, 1, 0)`);
    const spent = join(dir, 'spent.db');
    await writeBackup(theirs, spent);
    const fresh = await store(join(dir, 'fresh.db'), ['mine-2']);
    await restoreDatabase(fresh, spent);
    expect(traceIds(fresh)).toEqual(['theirs-1']);
    expect(mayCall(fresh, 1)).toBe(true);
  }, 60_000);

  it('putting back the copy a restore kept leaves the count as the database has it by then', async () => {
    const dir = tempDir();
    const live = alter(await store(join(dir, 'iris.db'), ['mine-1']), MINE);
    const backup = await store(join(dir, 'backup.db'), ['theirs-1']);
    const r = await restoreDatabase(live, backup);
    // A call made since the restore.
    alter(live, `UPDATE ${JUDGE_SPEND_TABLE} SET spent_micro_usd = spent_micro_usd + 5000, calls = calls + 1 WHERE tenant_id = 'acme'`);
    const since = countOf(live);
    expect(since).not.toEqual(countOf(r.keptAt!));
    await restoreDatabase(live, r.keptAt!);
    expect(traceIds(live)).toEqual(['mine-1']);
    expect(countOf(live)).toEqual(since);
  }, 60_000);

  it('a backup whose tables are from before the count, restored over a database with one: the count is kept, and the start that migrates the database keeps it', async () => {
    const dir = tempDir();
    const before = KNOWN_MIGRATION_IDS.slice(0, KNOWN_MIGRATION_IDS.indexOf('017-relevance-judge-spend'));
    expect(before.length).toBeGreaterThan(0);
    const old = join(dir, 'old.db');
    const made = openDriver(old);
    try {
      replayMigrations(made, before);
    } finally {
      made.close();
    }
    addRows(old, ['old-1', 'old-2']);
    expect(schemaOf(old)).not.toContain(`table ${JUDGE_SPEND_TABLE}`);

    const live = alter(await store(join(dir, 'iris.db'), ['mine-1']), MINE);
    const mine = countOf(live);
    const r = await restoreDatabase(live, old);
    expect(r.spendNotKept).toBeUndefined();
    expect(traceIds(live)).toEqual(['old-1', 'old-2']);
    expect(ledger(live)).toEqual([...before].sort());
    expect(countOf(live)).toEqual(mine);
    expect(check(live)).toBe('ok');
    await starts(live);
    expect(ledger(live)).toEqual([...KNOWN_MIGRATION_IDS].sort());
    expect(countOf(live)).toEqual(mine);

    // A database that holds no count has none to keep: the restored store has the tables of its ledger, and no table for a count.
    const none = await store(join(dir, 'none.db'), ['mine-2']);
    await restoreDatabase(none, old);
    expect(traceIds(none)).toEqual(['old-1', 'old-2']);
    expect(schemaOf(none)).not.toContain(`table ${JUDGE_SPEND_TABLE}`);
  }, 60_000);

  it("the count's table in a file from before the migration that creates it is Iris's own: a restore that gave it to an older store does not then name it as a thing Iris did not create", async () => {
    const dir = tempDir();
    const before = KNOWN_MIGRATION_IDS.slice(0, KNOWN_MIGRATION_IDS.indexOf('017-relevance-judge-spend'));
    const old = join(dir, 'old.db');
    const made = openDriver(old);
    try {
      replayMigrations(made, before);
    } finally {
      made.close();
    }
    addRows(old, ['old-1']);

    // A database with a count, restored from the older backup: it now holds the older tables, and the count's.
    const live = alter(await store(join(dir, 'iris.db'), ['mine-1']), MINE);
    const mine = countOf(live);
    const first = await restoreDatabase(live, old);
    expect(first.leftOut).toEqual([]);
    expect(schemaOf(live)).toContain(`table ${JUDGE_SPEND_TABLE}`);
    expect(ledger(live)).toEqual([...before].sort());

    // Undone, and the undo undone. The second of these restores the copy of that store: a file that holds the table under a ledger that does not create it.
    const undone = await restoreDatabase(live, first.keptAt!);
    expect(traceIds(live)).toEqual(['mine-1']);
    expect(undone.undo).toBe(`The database it replaced is kept at ${undone.keptAt}; to undo, run iris-eval restore on it.`);
    expect(undone.leftInCopy).toBeUndefined();
    expect(schemaOf(undone.keptAt!)).toContain(`table ${JUDGE_SPEND_TABLE}`);
    expect(ledger(undone.keptAt!)).toEqual([...before].sort());
    const again = await restoreDatabase(live, undone.keptAt!);
    expect(again.leftOut).toEqual([]);
    expect(traceIds(live)).toEqual(['old-1']);
    expect(countOf(live)).toEqual(mine);

    // A view under that name is not the table, and is named as any view is.
    const viewed = join(dir, 'viewed.db');
    copyFileSync(old, viewed);
    alter(viewed, `CREATE VIEW ${JUDGE_SPEND_TABLE} AS SELECT 1 AS x`);
    const target = await store(join(dir, 'target.db'), ['target-1']);
    expect(named((await restoreDatabase(target, viewed)).leftOut)).toEqual([`view ${JUDGE_SPEND_TABLE}`]);
  }, 60_000);

  it('the count is kept from a file that holds one and is no longer a database Iris can describe', async () => {
    const dir = tempDir();
    const live = alter(alter(await store(join(dir, 'iris.db'), ['mine-1']), MINE), 'DROP TABLE _iris_migrations');
    const mine = countOf(live);
    const backup = await store(join(dir, 'backup.db'), ['theirs-1']);
    const r = await restoreDatabase(live, backup);
    expect(r.replaced).toBeUndefined();
    expect(r.spendNotKept).toBeUndefined();
    expect(traceIds(live)).toEqual(['theirs-1']);
    expect(countOf(live)).toEqual(mine);
  }, 60_000);

  it.each([
    [
      'holds two rows for one tenant and day',
      `DROP TABLE ${JUDGE_SPEND_TABLE}; CREATE TABLE ${JUDGE_SPEND_TABLE} (tenant_id TEXT, day TEXT, spent_micro_usd INTEGER, calls INTEGER, refused INTEGER); INSERT INTO ${JUDGE_SPEND_TABLE} VALUES ('local', '2026-12-28', 5, 1, 0), ('local', '2026-12-28', 7, 1, 0);`,
      /^UNIQUE constraint failed: relevance_judge_spend\.tenant_id, relevance_judge_spend\.day$/,
    ],
    [
      'is a view',
      `DROP TABLE ${JUDGE_SPEND_TABLE}; CREATE VIEW ${JUDGE_SPEND_TABLE} AS SELECT 'local' AS tenant_id, '2026-12-28' AS day, 5 AS spent_micro_usd, 1 AS calls, 0 AS refused;`,
      /^no such column: rowid$/,
    ],
    [
      'lacks a column',
      `ALTER TABLE ${JUDGE_SPEND_TABLE} DROP COLUMN refused; INSERT INTO ${JUDGE_SPEND_TABLE} (tenant_id, day, spent_micro_usd, calls) VALUES ('local', '2026-12-28', 5, 1);`,
      /^no such column: refused$/,
    ],
  ])("a count that cannot be copied does not stop a restore (the database's table %s): the report says what SQLite said, and the restored database counts from zero", async (_what, sql, said) => {
    const dir = tempDir();
    const live = alter(await store(join(dir, 'iris.db'), ['mine-1']), sql);
    const backup = join(dir, 'backup.db');
    await writeBackup(alter(await store(join(dir, 'source.db'), ['theirs-1']), THEIRS), backup);
    const r = await restoreDatabase(live, backup);
    expect(r.spendNotKept).toMatch(said);
    expect(traceIds(live)).toEqual(['theirs-1']);
    expect(countOf(live)).toEqual([]);
    expect(check(live)).toBe('ok');
    // The copy kept of what was replaced holds what could not be copied.
    expect(read(r.keptAt!, `SELECT 1 FROM ${JUDGE_SPEND_TABLE}`).length).toBeGreaterThan(0);
  }, 60_000);

  it('the staged copy is checked again with the count in it: one whose count does not check is not written, and nothing is changed', async () => {
    const dir = tempDir();
    const live = alter(await store(join(dir, 'iris.db'), ['mine-1']), MINE);
    const mine = countOf(live);
    const backup = await store(join(dir, 'backup.db'), ['theirs-1']);
    let emptied = 0;
    const refused = restoreDatabase(live, backup, {
      afterCount: (staged) => {
        // A row the table's own definition does not allow, as only a fault in the copying could leave one: the definition loosened, the row changed, the definition put back.
        const define = (from: string, to: string) =>
          rewrite(staged, (db) => {
            db.pragma('writable_schema = ON');
            expect(db.prepare(`UPDATE sqlite_master SET sql = replace(sql, ?, ?) WHERE name = '${JUDGE_SPEND_TABLE}' AND instr(sql, ?) > 0`).run(from, to, from).changes).toBe(1);
          });
        define('calls INTEGER NOT NULL DEFAULT 0', 'calls INTEGER DEFAULT 0');
        rewrite(staged, (db) => {
          emptied = db.prepare(`UPDATE ${JUDGE_SPEND_TABLE} SET calls = NULL`).run().changes;
        });
        define('calls INTEGER DEFAULT 0', 'calls INTEGER NOT NULL DEFAULT 0');
      },
    });
    await expect(refused).rejects.toThrow(/staged at .* fails SQLite's integrity_check with the database's count of judge spending in it \(NULL value in relevance_judge_spend\.calls.*\)\. Nothing was changed\.$/s);
    expect(emptied).toBe(3);
    expect(traceIds(live)).toEqual(['mine-1']);
    expect(countOf(live)).toEqual(mine);
    // No copy was kept, since nothing was replaced, and the staged copy is gone.
    expect(readdirSync(dir).filter((name) => !SIDECARS.some((s) => name.endsWith(s))).sort()).toEqual(['backup.db', 'iris.db']);
  }, 60_000);

  it('the count is copied on every column its table has in a store this build makes', async () => {
    const dir = tempDir();
    const live = await store(join(dir, 'iris.db'), []);
    expect(read<{ name: string }>(live, `PRAGMA table_info('${JUDGE_SPEND_TABLE}')`).map((c) => c.name)).toEqual([...JUDGE_SPEND_COLUMNS]);
  }, 60_000);
});

describe('what a restore prints of a file it did not write', () => {
  it('names, ids and tenants from a file reach the terminal in quotes, with every character a terminal acts on as its code', async () => {
    const dir = tempDir();
    const live = await store(join(dir, 'iris.db'), ['old-1']);
    alter(live, "INSERT INTO traces (tenant_id, trace_id, agent_name, output, timestamp) VALUES ('ev' || char(27) || '[2K' || char(13) || 'il', 'old-2', 'agent', 'x', '2026-01-01T00:00:00.000Z')");
    const backup = alter(
      await store(join(dir, 'backup.db'), ['x-1', 'x-2']),
      `UPDATE traces SET tenant_id = 'te' || char(10) || 'nant' WHERE trace_id = 'x-2';
       CREATE TABLE "zz\x1b[2K\rRestored\nall" (x);
       CREATE VIEW "${'v'.repeat(300)}" AS SELECT 1;
       CREATE TRIGGER "tr\u202egg" AFTER DELETE ON traces BEGIN SELECT 1; END;
       CREATE INDEX "ix""q\\b" ON traces (output);
       ALTER TABLE eval_results ADD COLUMN "co\nl" TEXT;
       CREATE TABLE "plain_name" (x);
       INSERT INTO "plain_name" VALUES (1), (2);
       CREATE INDEX "on_the_odd_table" ON "zz\x1b[2K\rRestored\nall" (x);`,
    );
    const c = capture();
    expect(await runRestore(['--db-path', live, backup], c.io)).toBe(0);
    // Nothing a terminal acts on, hides or reorders is printed: the only control character is the end of each of the command's own lines.
    expect(c.stdout() + c.stderr()).not.toMatch(/[\x00-\x09\x0b-\x1f\x7f-\x9f\u00ad\u200b-\u200f\u2028-\u202e\u2066-\u2069\ufeff]/);
    expect(c.stderr().split('\n')).toEqual([
      'iris-eval restore: the backup held 7 things Iris did not create, and the restored database does not have them:',
      '  column eval_results."co\\x0al"',
      '  table "zz\\x1b[2K\\x0dRestored\\x0aall" (0 rows)',
      `  view "${'v'.repeat(80)}"… (300 characters)`,
      '  trigger "tr\\u{202e}gg" (on traces)',
      '  index "ix\\"q\\\\b" (on traces)',
      '  table plain_name (2 rows)',
      // The table an index or a trigger is on is a name from the file as well.
      '  index on_the_odd_table (on "zz\\x1b[2K\\x0dRestored\\x0aall")',
      "A restore copies a backup's rows into tables Iris builds; the backup file is as it was.",
      '',
    ]);
    expect(c.stdout()).toContain('; 2 tenants: local (1 traces), "te\\x0anant" (1 traces).');
    expect(c.stdout()).toContain(' of 2 tenants ("ev\\x1b[2K\\x0dil", local).');
  }, 60_000);

  it('each thing left out is named on a line of its own, up to 50, and the rest are counted', async () => {
    const dir = tempDir();
    expect(LEFT_OUT_NAMED).toBe(50);
    // Each place that tells a person the number says this one.
    expect(RESTORE_USAGE.replace(/\s+/g, ' ')).toContain(`the first ${LEFT_OUT_NAMED} such things by name, any more as a count`);
    for (const page of ['docs/your-data.md', 'README.md']) {
      expect(readFileSync(join(repoRoot, page), 'utf8'), page).toContain(`names each, up to ${LEFT_OUT_NAMED}, and counts any more`);
    }
    const live = join(dir, 'iris.db');
    const closing = "A restore copies a backup's rows into tables Iris builds; the backup file is as it was.";
    for (const [n, more] of [
      [9, undefined],
      [50, undefined],
      [51, '  and 1 more'],
      [1051, '  and 1,001 more'],
    ] as const) {
      const names = Array.from({ length: n }, (_, i) => `v${String(i).padStart(4, '0')}`);
      const backup = alter(await store(join(dir, `with-${n}.db`), ['x-1']), names.map((name) => `CREATE VIEW ${name} AS SELECT 1;`).join(' '));
      const c = capture();
      expect(await runRestore(['--db-path', live, backup], c.io)).toBe(0);
      expect(c.stderr().split('\n'), String(n)).toEqual([
        `iris-eval restore: the backup held ${n.toLocaleString('en-US')} things Iris did not create, and the restored database does not have them:`,
        ...names.slice(0, 50).map((name) => `  view ${name}`),
        ...(more === undefined ? [] : [more]),
        closing,
        '',
      ]);
    }
  }, 120_000);

  it("the indexes a later migration replaced are Iris's own: a backup that still holds them has nothing left out, and they are not brought in", async () => {
    const dir = tempDir();
    const replaced = [...REPLACED_INDEX_NAMES];
    expect(replaced.length).toBe(3);
    const backup = alter(await store(join(dir, 'backup.db'), ['x-1']), replaced.map((name) => `CREATE INDEX ${name} ON traces (agent_name);`).join(' '));
    const live = join(dir, 'home', 'iris.db');
    const r = await restoreDatabase(live, backup);
    expect(r.leftOut).toEqual([]);
    expect(schemaOf(backup).filter((o) => replaced.some((name) => o === `index ${name} (on traces)`)).length).toBe(3);
    expect(schemaOf(live).filter((o) => replaced.some((name) => o === `index ${name} (on traces)`))).toEqual([]);
  }, 60_000);

  it('a release 300 letters long in a ledger: the copy kept of that database is named with its first 32, and restoring the copy puts it back', async () => {
    const dir = tempDir();
    const live = await store(join(dir, 'iris.db'), ['mine-1']);
    const long = `99.0.0-${'a'.repeat(300)}`;
    const backup = alter(await store(join(dir, 'from-a-colleague.db'), ['x-1']), `UPDATE _iris_migrations SET writer_version = '${long}' WHERE id = '${KNOWN_MIGRATION_IDS[KNOWN_MIGRATION_IDS.length - 1]}'`);
    const first = await restoreDatabase(live, backup);
    expect(traceIds(live)).toEqual(['x-1']);
    // The database now names that release as the last to write it. The undo the first restore printed keeps it under a name cut to 32 characters.
    const second = await restoreDatabase(live, first.keptAt!);
    expect(traceIds(live)).toEqual(['mine-1']);
    // With the number a second copy of one second carries, where the two restores fell in one.
    expect(basename(second.keptAt!)).toMatch(/^iris\.db\.99\.0\.0-a{25}-before-restore\.\d{8}T\d{6}Z(?:-\d+)?\.bak$/);
    expect(second.undo).toBe(`The database it replaced is kept at ${second.keptAt}; to undo, run iris-eval restore on it.`);
    await restoreDatabase(live, second.keptAt!);
    expect(traceIds(live)).toEqual(['x-1']);
  }, 60_000);

  it('the way back it prints is one that works: a restore of the copy, that release where a newer Iris migrated it, and no restore where the file was not a database Iris wrote', async () => {
    const dir = tempDir();
    const backup = await store(join(dir, 'backup.db'), ['new-1']);

    for (const home of ['mine', 'newer', 'readable', 'gapped', 'other']) mkdirSync(join(dir, home));
    const notPutBack = (keptAt: string) =>
      `What it replaced is kept at ${keptAt}. It is not a database Iris wrote, so iris-eval restore does not put it back. To keep it, copy that file somewhere else: Iris keeps the newest 3 such copies, and deletes one older than retention.days.`;
    // A database Iris wrote: restoring the copy puts it back.
    const mine = await store(join(dir, 'mine', 'iris.db'), ['mine-1']);
    const a = await restoreDatabase(mine, backup);
    expect(a.undo).toBe(`The database it replaced is kept at ${a.keptAt}; to undo, run iris-eval restore on it.`);
    await restoreDatabase(mine, a.keptAt!);
    expect(traceIds(mine)).toEqual(['mine-1']);

    // One a newer Iris migrated: this release's restore refuses the copy, and the sentence names the one that takes it.
    const newer = alter(await store(join(dir, 'newer', 'iris.db'), ['newer-1']), "INSERT INTO _iris_migrations (id, writer_version, compat_floor) VALUES ('099-future', '99.0.0', '99.0.0')");
    const b = await restoreDatabase(newer, backup);
    expect(traceIds(newer)).toEqual(['new-1']);
    expect(b.undo).toBe(`The database it replaced was migrated by a newer Iris and is kept at ${b.keptAt}; to undo, restore it with that release: npx -y @iris-eval/mcp-server@latest restore <file>.`);
    await expect(restoreDatabase(newer, b.keptAt!)).rejects.toThrow(/was migrated by a newer Iris \(99\.0\.0\).*Restore it with that release: npx -y @iris-eval\/mcp-server@latest restore <file>\. Nothing was changed\.$/);

    // One a newer Iris migrated in a way this release could still open as its database. A restore of the copy is refused all the same, so the sentence names that release here too.
    const readable = alter(await store(join(dir, 'readable', 'iris.db'), ['readable-1']), "INSERT INTO _iris_migrations (id, writer_version, compat_floor) VALUES ('099-future', '99.0.0', '0.1.0')");
    const d = await restoreDatabase(readable, backup);
    expect(traceIds(readable)).toEqual(['new-1']);
    expect(d.undo).toBe(`The database it replaced was migrated by a newer Iris and is kept at ${d.keptAt}; to undo, restore it with that release: npx -y @iris-eval/mcp-server@latest restore <file>.`);
    await expect(restoreDatabase(readable, d.keptAt!)).rejects.toThrow(/which does not know migration\(s\) 099-future, and a restore builds the tables from the migrations it knows\. Restore it with that release: npx -y @iris-eval\/mcp-server@latest restore <file>\. Nothing was changed\.$/);
    expect(traceIds(d.keptAt!)).toEqual(['readable-1']);

    // One whose ledger was edited: every migration it lists is one this release knows, and one in the middle is gone. A restore cannot rebuild its tables, so the sentence does not offer one.
    const gapped = alter(await store(join(dir, 'gapped', 'iris.db'), ['gapped-1']), `DELETE FROM _iris_migrations WHERE id = '${KNOWN_MIGRATION_IDS[1]}'`);
    const g = await restoreDatabase(gapped, backup);
    expect(traceIds(gapped)).toEqual(['new-1']);
    expect(g.undo).toBe(notPutBack(g.keptAt!));
    await expect(restoreDatabase(gapped, g.keptAt!)).rejects.toThrow(
      `${g.keptAt} lists migration ${KNOWN_MIGRATION_IDS[KNOWN_MIGRATION_IDS.length - 1]} as applied without ${KNOWN_MIGRATION_IDS[1]}, and Iris applies them in order, so its tables cannot be rebuilt. Nothing was changed.`,
    );
    expect(traceIds(g.keptAt!)).toEqual(['gapped-1']);

    // A file at the path that Iris did not write: kept, and not something a restore puts back.
    const other = join(dir, 'other', 'iris.db');
    const o = new Database(other);
    o.exec("CREATE TABLE notes (body TEXT); INSERT INTO notes VALUES ('kept')");
    o.close();
    const c = capture();
    expect(await runRestore(['--db-path', other, backup], c.io)).toBe(0);
    const kept = listBackups(other).map((k) => k.path);
    expect(kept.length).toBe(1);
    expect(c.stdout()).toContain(`\n${notPutBack(kept[0])}\n`);
    expect(c.stderr()).toBe('');
    expect(read(kept[0], 'SELECT body FROM notes')).toEqual([{ body: 'kept' }]);
    await expect(restoreDatabase(other, kept[0])).rejects.toThrow('is a SQLite database but not an Iris one');
  }, 60_000);

  it("the way back is judged by the copy's ledger, tables and columns, and its rows are not read for it: a row no table of Iris's would take is found by the undo itself, which says so and changes nothing", async () => {
    const dir = tempDir();
    const backup = await store(join(dir, 'backup.db'), ['new-1']);
    // A database whose owner wrote a label the table's own check allows no row to hold, with the check switched off.
    const live = await store(join(dir, 'iris.db'), ['mine-1', 'mine-2']);
    const db = new Database(live);
    try {
      db.pragma('foreign_keys = OFF');
      rowsInEveryTable(db, 10, 11);
      db.pragma('ignore_check_constraints = ON');
      db.exec("UPDATE verdict_labels SET label = 'neither'");
    } finally {
      db.close();
    }
    const r = await restoreDatabase(live, backup);
    expect(r.undo).toBe(`The database it replaced is kept at ${r.keptAt}; to undo, run iris-eval restore on it.`);
    await expect(restoreDatabase(live, r.keptAt!)).rejects.toThrow(/ could not be read whole \(.*CHECK constraint failed.*\)\. Nothing was changed\.$/);
    expect(traceIds(live)).toEqual(['new-1']);
    expect(traceIds(r.keptAt!)).toContain('mine-1');
  }, 60_000);

  it('the way back works for a database whose owner gave its rows numbers of their own: the copy is restored, and its rows are numbered from 1', async () => {
    const dir = tempDir();
    const backup = await store(join(dir, 'backup.db'), ['new-1']);
    // 0, and the largest number SQLite can give a row.
    const live = alter(await store(join(dir, 'iris.db'), ['mine-1', 'mine-2', 'mine-3']), 'UPDATE traces SET rowid = 0 WHERE rowid = 1; UPDATE traces SET rowid = 9223372036854775807 WHERE rowid = 3');
    const held = rowsOf(live, 'traces');
    expect(rowIdsOf(live, 'traces')).toEqual(['0', '2', '9223372036854775807']);
    const r = await restoreDatabase(live, backup);
    expect(r.undo).toBe(`The database it replaced is kept at ${r.keptAt}; to undo, run iris-eval restore on it.`);
    await restoreDatabase(live, r.keptAt!);
    expect(rowsOf(live, 'traces')).toEqual(held);
    expect(rowIdsOf(live, 'traces')).toEqual(['1', '2', '3']);
  }, 60_000);

  it('the way back is judged by the checks a restore runs on each table: a database whose tables were altered by hand is kept, and the line offers no restore that would be refused', async () => {
    const dir = tempDir();
    const backup = await store(join(dir, 'backup.db'), ['new-1']);
    const cases: Array<[string, string, string]> = [
      // A column of the trace table dropped by hand.
      ['column', 'ALTER TABLE traces DROP COLUMN capture', 'lists migrations that give traces a capture column and has none, so it is not a store Iris wrote. Nothing was changed.'],
      // A column of the count's table dropped by hand.
      ['count-column', `ALTER TABLE ${JUDGE_SPEND_TABLE} DROP COLUMN refused`, `lists migrations that give ${JUDGE_SPEND_TABLE} a refused column and has none, so it is not a store Iris wrote. Nothing was changed.`],
      // The count's table renamed away, and a view put under its name.
      [
        'count-view',
        `ALTER TABLE ${JUDGE_SPEND_TABLE} RENAME TO spend_kept; CREATE VIEW ${JUDGE_SPEND_TABLE} AS SELECT * FROM spend_kept`,
        `holds ${JUDGE_SPEND_TABLE} as a view, not as the table Iris creates, so it is not a store Iris wrote. Nothing was changed.`,
      ],
    ];
    for (const [name, sql, refusal] of cases) {
      mkdirSync(join(dir, name));
      const live = alter(await store(join(dir, name, 'iris.db'), [`${name}-1`]), sql);
      const r = await restoreDatabase(live, backup);
      expect(traceIds(live), name).toEqual(['new-1']);
      expect(r.undo, name).toBe(
        `What it replaced is kept at ${r.keptAt}. It is not a database Iris wrote, so iris-eval restore does not put it back. To keep it, copy that file somewhere else: Iris keeps the newest 3 such copies, and deletes one older than retention.days.`,
      );
      expect(r.leftInCopy, name).toBeUndefined();
      // The restore the line does not offer is the one that is refused.
      await expect(restoreDatabase(live, r.keptAt!), name).rejects.toThrow(`${r.keptAt} ${refusal}`);
      expect(traceIds(r.keptAt!), name).toEqual([`${name}-1`]);
    }
  }, 120_000);

  it('what the database it replaced held that Iris did not create is named on stderr, with where it is now and what keeps it: in the copy, which a restore of the copy does not bring back', async () => {
    const dir = tempDir();
    const backup = await store(join(dir, 'backup.db'), ['new-1']);
    const live = alter(
      await store(join(dir, 'iris.db'), ['mine-1']),
      "CREATE TABLE my_notes (body TEXT); INSERT INTO my_notes VALUES ('a'), ('b'), ('c'); CREATE INDEX my_index ON traces (agent_name); CREATE VIEW my_view AS SELECT trace_id FROM traces;",
    );
    const c = capture();
    expect(await runRestore(['--db-path', live, backup], c.io)).toBe(0);
    const kept = listBackups(live).map((k) => k.path);
    expect(kept).toHaveLength(1);
    expect(c.stdout()).toContain(`\nThe database it replaced is kept at ${kept[0]}; to undo, run iris-eval restore on it.\n`);
    const lines = c.stderr().trimEnd().split('\n');
    expect(lines[0]).toBe('iris-eval restore: the database it replaced held 3 things Iris did not create, and the restored database does not have them:');
    expect(lines.slice(1, -1).sort()).toEqual(['  index my_index (on traces)', '  table my_notes (3 rows)', '  view my_view']);
    expect(lines[lines.length - 1]).toBe(
      `They are in the copy kept at ${kept[0]}, and a restore of that copy does not bring them back. To keep them, copy that file somewhere else: Iris keeps the newest 3 such copies, and deletes one older than retention.days.`,
    );
    expect(schemaOf(live).filter((s) => s.includes('my_'))).toEqual([]);
    expect(schemaOf(kept[0]).filter((s) => s.includes('my_'))).toEqual(['index my_index (on traces)', 'table my_notes', 'view my_view']);

    // The undo brings back Iris's rows, and names the same three as left out of what it put back.
    const undone = await restoreDatabase(live, kept[0]);
    expect(traceIds(live)).toEqual(['mine-1']);
    expect(named(undone.leftOut)).toEqual(['index my_index', 'table my_notes', 'view my_view']);
    expect(schemaOf(live).filter((s) => s.includes('my_'))).toEqual([]);
    // What that undo replaced was a database with nothing but Iris's own in it: nothing is said of it.
    expect(undone.leftInCopy).toBeUndefined();

    // One thing is said in the sentence itself.
    expect(leftOutSentence([{ kind: 'view', name: 'my_view' }], '/home/you/.iris/iris.db.0.26.0-before-restore.20261228T000000Z.bak')).toBe(
      'the database it replaced held 1 thing Iris did not create, and the restored database does not have it: view my_view. ' +
        'It is in the copy kept at /home/you/.iris/iris.db.0.26.0-before-restore.20261228T000000Z.bak, and a restore of that copy does not bring it back. ' +
        'To keep it, copy that file somewhere else: Iris keeps the newest 3 such copies, and deletes one older than retention.days.',
    );
  }, 60_000);
});

describe('what a refusal prints of a ledger it did not write', () => {
  /** A store with rows added to its ledger: each an id, the release that applied it, and the oldest release that reads what it left. */
  async function withLedgerRows(path: string, rows: Array<[string, string, string]>): Promise<string> {
    await store(path, ['x-1']);
    const db = new Database(path);
    try {
      const insert = db.prepare('INSERT INTO _iris_migrations (id, writer_version, compat_floor) VALUES (?, ?, ?)');
      for (const row of rows) insert.run(...row);
    } finally {
      db.close();
    }
    return path;
  }
  const WITH_THAT_RELEASE = 'Restore it with that release: npx -y @iris-eval/mcp-server@latest restore <file>. Nothing was changed.';
  const refusal = async (live: string, backup: string): Promise<string> => {
    const err = await restoreDatabase(live, backup).then(
      () => undefined,
      (e: unknown) => e,
    );
    expect(err).toBeInstanceOf(RestoreRefusedError);
    return (err as Error).message;
  };

  it('a release, a migration id and a floor are text from the file: each is printed in quotes where it is more than a plain name, and cut where it runs long', async () => {
    const dir = tempDir();
    const live = await store(join(dir, 'iris.db'), ['old-1']);
    const before = sha256(live);
    // Each reads like words of the sentence around it, in characters a ledger may hold.
    const id = '099-future),and(more';
    const release = '99.0.0),"then';
    const longFloor = `99.0.0-${'a'.repeat(300)}`;

    const newer = await withLedgerRows(join(dir, 'newer.db'), [[id, release, longFloor]]);
    expect(await refusal(live, newer)).toBe(
      `${newer} was migrated by a newer Iris ("99.0.0),\\"then"): migration(s) "099-future),and(more" need Iris "99.0.0-${'a'.repeat(73)}"… (307 characters) or later, and this is ${PKG_VERSION}. ${WITH_THAT_RELEASE}`,
    );
    // A floor this release meets: the other refusal, with the same two made safe.
    const readable = await withLedgerRows(join(dir, 'readable.db'), [[id, release, '0.1.0']]);
    expect(await refusal(live, readable)).toBe(
      `${readable} was migrated by a newer Iris ("99.0.0),\\"then"): this is ${PKG_VERSION}, which does not know migration(s) "099-future),and(more", and a restore builds the tables from the migrations it knows. ${WITH_THAT_RELEASE}`,
    );
    // A release and an id that run long are cut, each with its length.
    const long = await withLedgerRows(join(dir, 'long.db'), [['m'.repeat(200), `99.0.0-${'r'.repeat(200)}`, '99.0.0']]);
    expect(await refusal(live, long)).toBe(
      `${long} was migrated by a newer Iris ("99.0.0-${'r'.repeat(73)}"… (207 characters)): migration(s) "${'m'.repeat(80)}"… (200 characters) need Iris 99.0.0 or later, and this is ${PKG_VERSION}. ${WITH_THAT_RELEASE}`,
    );
    expect(sha256(live)).toBe(before);
    expect(leftovers(dir)).toEqual([]);
  }, 60_000);

  it('a ledger with more migrations than a sentence names: the first ten are named, releases and ids, and the rest are counted', async () => {
    const dir = tempDir();
    const live = await store(join(dir, 'iris.db'), ['old-1']);
    const before = sha256(live);
    const two = (n: number): string => String(n).padStart(2, '0');
    const rows = (floor: string, n: number): Array<[string, string, string]> => Array.from({ length: n }, (_, i) => [`1${two(i + 1)}-future`, `99.0.${i + 1}`, floor]);
    const releases = (n: number): string => Array.from({ length: n }, (_, i) => `99.0.${i + 1}`).join(', ');
    const ids = (n: number): string => Array.from({ length: n }, (_, i) => `1${two(i + 1)}-future`).join(', ');

    // Ten are all named: the edge.
    const ten = await withLedgerRows(join(dir, 'ten.db'), rows('99.0.0', 10));
    expect(await refusal(live, ten)).toBe(`${ten} was migrated by a newer Iris (${releases(10)}): migration(s) ${ids(10)} need Iris 99.0.0 or later, and this is ${PKG_VERSION}. ${WITH_THAT_RELEASE}`);
    // Eleven and more: ten, and a count.
    const twelve = await withLedgerRows(join(dir, 'twelve.db'), rows('99.0.0', 12));
    expect(await refusal(live, twelve)).toBe(
      `${twelve} was migrated by a newer Iris (${releases(10)} and 2 more): migration(s) ${ids(10)} and 2 more need Iris 99.0.0 or later, and this is ${PKG_VERSION}. ${WITH_THAT_RELEASE}`,
    );
    const readable = await withLedgerRows(join(dir, 'readable.db'), rows('0.1.0', 1011));
    expect(await refusal(live, readable)).toBe(
      `${readable} was migrated by a newer Iris (${releases(10)} and 1,001 more): this is ${PKG_VERSION}, which does not know migration(s) ${ids(10)} and 1,001 more, and a restore builds the tables from the migrations it knows. ${WITH_THAT_RELEASE}`,
    );
    expect(sha256(live)).toBe(before);
    expect(leftovers(dir)).toEqual([]);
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

  it('a file with more tenants than a sentence names: both commands name the first ten and count the rest', async () => {
    const dir = tempDir();
    const tenants = Array.from({ length: 12 }, (_, i) => `tenant-${String(i + 1).padStart(2, '0')}`);
    const many = (path: string, n: number) =>
      store(path, ['a'], async (s) => {
        for (const t of tenants.slice(0, n)) await s.insertTrace(asTenantId(t), trace(`${t}-1`));
      });
    const named = (n: number): string => ['local', ...tenants].slice(0, n).map((t) => `${t} (1 traces)`).join(', ');

    // Ten tenants are all named: the edge.
    const ten = await many(join(dir, 'ten.db'), 9);
    const edge = capture();
    expect(await runBackup(['--db-path', ten, join(dir, 'ten-copy.db')], edge.io)).toBe(0);
    expect(edge.stdout()).toContain(`; 10 tenants: ${named(10)}, checked with SQLite's integrity_check.\n`);

    const live = await many(join(dir, 'iris.db'), 12);
    const b = capture();
    expect(await runBackup(['--db-path', live, join(dir, 'copy.db')], b.io)).toBe(0);
    expect(b.stdout()).toContain(`; 13 tenants: ${named(10)} and 3 more, checked with SQLite's integrity_check.\n`);
    // Restored over a database that held as many: what it restored, and what it replaced.
    const r = capture();
    expect(await runRestore(['--db-path', live, join(dir, 'copy.db')], r.io)).toBe(0);
    expect(r.stdout()).toContain(`; 13 tenants: ${named(10)} and 3 more. It replaced 13 traces and 0 evaluations of 13 tenants (${['local', ...tenants].slice(0, 10).join(', ')} and 3 more).`);
    const overTen = capture();
    expect(await runRestore(['--db-path', ten, join(dir, 'copy.db')], overTen.io)).toBe(0);
    expect(overTen.stdout()).toContain(` It replaced 10 traces and 0 evaluations of 10 tenants (${['local', ...tenants].slice(0, 10).join(', ')}).`);
  }, 60_000);

  it('the release that last migrated a database is text from its ledger: backup prints it in quotes, with a character a terminal acts on as its code', async () => {
    const dir = tempDir();
    const last = KNOWN_MIGRATION_IDS[KNOWN_MIGRATION_IDS.length - 1];
    // A carriage return after the release: a terminal that met it would write the rest of the sentence over its start.
    const live = alter(await store(join(dir, 'iris.db'), ['a']), `UPDATE _iris_migrations SET writer_version = '99.0.0' || char(13) WHERE id = '${last}'`);
    const c = capture();
    expect(await runBackup(['--db-path', live, join(dir, 'copy.db')], c.io)).toBe(0);
    expect(c.stdout()).toContain(`(schema ${KNOWN_MIGRATION_IDS.length} of ${KNOWN_MIGRATION_IDS.length}, last migrated by Iris "99.0.0\\x0d"), checked with SQLite's integrity_check.\n`);
    expect(c.stdout() + c.stderr()).not.toMatch(/[\x00-\x09\x0b-\x1f\x7f-\x9f]/);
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
      const untouched = `Deployed rules, the audit log, config.json and preferences in ${home} were not changed. Neither was what judge calls have spent of each day's budget: a restore takes none of that from a backup.\n`;
      expect(c.stdout().endsWith(untouched)).toBe(true);
      // The guide shows this line as the command prints it.
      expect(readFileSync(join(repoRoot, 'docs', 'your-data.md'), 'utf8')).toContain(untouched.trimEnd().replace(home, '/home/you/.iris'));
      expect(c.stderr()).toBe('');
      expect(kept.map(sha256)).toEqual(sums);
    } finally {
      for (const p of kept) rmSync(p, { force: true });
    }
  }, 60_000);

  it('restore says on stderr where the count of judge spending could not be copied, in quotes, and stdout then says nothing of the count', async () => {
    const dir = tempDir();
    const live = alter(
      await store(join(dir, 'iris.db'), ['old-1']),
      `ALTER TABLE ${JUDGE_SPEND_TABLE} DROP COLUMN refused; INSERT INTO ${JUDGE_SPEND_TABLE} (tenant_id, day, spent_micro_usd, calls) VALUES ('local', '2026-12-28', 5, 1);`,
    );
    const backup = await store(join(dir, 'backup.db'), ['new-1']);
    const c = capture();
    expect(await runRestore(['--db-path', live, backup], c.io)).toBe(0);
    expect(c.stderr()).toBe(
      'iris-eval restore: what judge calls had spent of each day\'s budget could not be copied from the database that was replaced ("no such column: refused"), so the restored database counts from zero.\n',
    );
    expect(c.stdout().endsWith(`Deployed rules, the audit log, config.json and preferences in ${process.env.IRIS_HOME!} were not changed.\n`)).toBe(true);
    expect(c.stdout()).not.toContain('judge calls');
  }, 60_000);

  it("restore says how many verdict labels it brought in and how many it replaced: they are a backup's rows, and at twenty on one rule's fires, that rule's own number is in force", async () => {
    const dir = tempDir();
    const labels = (n: number, from: string) =>
      `INSERT INTO verdict_labels (id, tenant_id, eval_id, rule_name, label) VALUES ${Array.from({ length: n }, (_, i) => `('${from}-${i}', 'local', 'eval-${i}', 'no_pii', 'right')`).join(', ')}`;
    const held = (path: string) => read<{ n: number }>(path, 'SELECT COUNT(*) AS n FROM verdict_labels')[0].n;
    const live = alter(await store(join(dir, 'iris.db'), ['old-1']), labels(1, 'mine'));
    const backup = alter(await store(join(dir, 'backup.db'), ['new-1']), labels(45, 'theirs'));
    const c = capture();
    expect(await runRestore(['--db-path', live, backup], c.io)).toBe(0);
    expect(LOCAL_LABEL_MIN).toBe(20);
    expect(c.stdout()).toContain("). Its 45 verdict labels count as this deployment's own from now on: at 20 labels on one rule's fires, that rule's own number is in force. It replaced 1 traces, 0 evaluations and 1 verdict label.\n");
    expect(held(live)).toBe(45);

    // One label is said as one.
    const one = alter(await store(join(dir, 'one.db'), ['one-1']), labels(1, 'one'));
    const d = capture();
    expect(await runRestore(['--db-path', live, one], d.io)).toBe(0);
    expect(d.stdout()).toContain("). Its 1 verdict label counts as this deployment's own from now on: at 20 labels on one rule's fires, that rule's own number is in force. It replaced 1 traces, 0 evaluations and 45 verdict labels.\n");

    // A backup with none says nothing of bringing any in, and still says what it replaced.
    const none = await store(join(dir, 'none.db'), ['none-1']);
    const e = capture();
    expect(await runRestore(['--db-path', live, none], e.io)).toBe(0);
    expect(e.stdout()).not.toContain("this deployment's own");
    expect(e.stdout()).toContain('). It replaced 1 traces, 0 evaluations and 1 verdict label.\n');
    expect(held(live)).toBe(0);
    // The guide says of labels what the line says.
    expect(readFileSync(join(repoRoot, 'docs', 'your-data.md'), 'utf8')).toContain("at twenty labels on one rule's fires, that rule's own number is in force");
  }, 60_000);

  it('the usage text says whose the count of judge spending is and where it starts at zero, that labels are said, and that what the replaced database held is named', () => {
    const usage = RESTORE_USAGE.replace(/\s+/g, ' ');
    expect(usage).toContain(
      "What judge calls have spent of each day's budget is the database's own count: a restore takes none of it from a backup and keeps the database's, and says so where that cannot be copied. " +
        "Restored into a path with no database, the count starts at zero. Verdict labels are a backup's rows: the output says how many it brought in.",
    );
    expect(usage).toContain('What the database it replaces held of that kind is named too, and stays in the copy kept of it.');
  });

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

  it('restore --list puts copies named for the same second in the order they were taken, the last at the top: by the number each name carries, 10 after 9; a copy named for an earlier time is below them, whatever its number', async () => {
    const dir = tempDir();
    const live = await store(join(dir, 'iris.db'), ['a']);
    const at = new Date(Date.UTC(2026, 11, 2, 12));
    const taken = [restoreCopyPath(live, '0.25.0', at, 9), restoreCopyPath(live, '0.25.0', at, 10), backupPath(live, '0.25.0', '0.26.0', at, 11)];
    for (const p of taken) wholeCopy(p);
    // The list is by the time each line shows. A copy taken after these while the clock read an hour behind carries the largest number and the earliest time.
    const behind = wholeCopy(restoreCopyPath(live, '0.25.0', new Date(at.getTime() - 3_600_000), 12));
    const c = capture();
    expect(await runRestore(['--db-path', live, '--list'], c.io)).toBe(0);
    expect(c.stdout().split('\n').filter((l) => l.startsWith('    ')).map((l) => l.trim())).toEqual([...taken].reverse().concat(behind));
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
