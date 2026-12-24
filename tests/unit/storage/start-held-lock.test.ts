/*
 * A start on a file whose write lock another connection holds for longer
 * than a statement waits for it (BUSY_TIMEOUT_MS): another program's long
 * write, say, or an Iris process of an earlier release building its search
 * index. The start's migrations and the search index's reconcile are tried
 * again until START_LOCK_WAIT_MS has passed, and the log says the start is
 * waiting. A start held for all of that wait stops with DatabaseHeldError,
 * whose message names the file, why, and what to do. The upgrade a
 * server runs after its start, on the checkpoint worker's connection,
 * waits the same way, and applies each migration once; held for all of
 * its wait, it says the upgrade did not run, in words that name no file,
 * since health gives them to every caller.
 *
 * The lock is held by another process, as the writers it stands for hold
 * it: this thread waits in SQLite's busy handler, so it could not let go of
 * a lock it held itself. It is held until the start has been refused, not
 * for a set time. One statement's wait is BUSY_TIMEOUT_MS of the busy
 * handler's sleeps, and where those sleeps run long it lasts longer: on a
 * macOS runner it outlasted a 7 s hold, so the start came up inside it.
 * No time here is compared with a fixed number: the start's time after the
 * lock was let go is compared with the wait it sat out before it.
 */
import { afterAll, describe, expect, it, vi } from 'vitest';
import { copyFileSync, mkdtempSync, rmSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { spawn } from 'node:child_process';
import Database from 'better-sqlite3';
import { DatabaseHeldError, SqliteAdapter, START_LOCK_WAIT_MS } from '../../../src/storage/sqlite-adapter.js';
import { Checkpointer } from '../../../src/storage/checkpointer.js';
import { storeGate } from '../../../src/storage/ready.js';
import { KNOWN_MIGRATION_IDS } from '../../../src/storage/migrations/index.js';
import { isBusyError } from '../../../src/storage/driver.js';
import { CELL_DRIVER } from './fts5-here.js';
import { fatalLine } from '../../../src/cli/upgrade-notice.js';
import { COMMAND } from '../../../src/identity.js';
import { LOCAL_TENANT } from '../../../src/types/tenant.js';

// Each start waits out at least one statement's 5 s, longer where the machine's sleeps run over.
vi.setConfig({ testTimeout: 60_000 });

const dirs: string[] = [];
/** Each process holding a lock: a test that failed before it let one go leaves it holding the file, and it is let go here. */
const holding: Array<{ letGo: () => void; exited: Promise<unknown> }> = [];
/** How long a holder holds the lock if nothing lets it go sooner. */
const LONGEST_HOLD_MS = 45_000;
afterAll(async () => {
  for (const h of holding.splice(0)) {
    h.letGo();
    await h.exited;
  }
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
});

/** A file a store has created and closed, and the driver it was opened with. */
async function storeFile(): Promise<{ path: string; driver: 'native' | 'node' }> {
  const dir = mkdtempSync(join(tmpdir(), 'iris-start-held-'));
  dirs.push(dir);
  const path = join(dir, 'iris.db');
  const s = new SqliteAdapter(path, { backup: false });
  await s.initialize();
  const driver = s.driver === 'node' ? 'node' : 'native';
  await s.close();
  return { path, driver };
}

/**
 * The write lock taken by another process and held until `letGo()` (or,
 * as a backstop, LONGEST_HOLD_MS); resolves once it is held. `released` is
 * the moment just before it let go.
 */
async function holdTheLock(path: string, driver: 'native' | 'node'): Promise<{ letGo: () => void; released: Promise<number> }> {
  const script = `
    const [path, driver, longest, betterSqlite3] = process.argv.slice(1);
    const db = driver === 'native' ? new (require(betterSqlite3))(path, { timeout: 0 }) : new (require('node:sqlite').DatabaseSync)(path, { timeout: 0 });
    db.exec('BEGIN IMMEDIATE');
    process.stdout.write('held\\n');
    const letGo = () => {
      const at = performance.timeOrigin + performance.now();
      db.exec('ROLLBACK');
      db.close();
      process.stdout.write('let go ' + at + '\\n');
      process.exit(0);
    };
    process.stdin.once('data', letGo);
    setTimeout(letGo, Number(longest));
  `;
  const betterSqlite3 = createRequire(import.meta.url).resolve('better-sqlite3');
  const child = spawn(process.execPath, ['--no-warnings', '-e', script, path, driver, String(LONGEST_HOLD_MS), betterSqlite3], { stdio: ['pipe', 'pipe', 'inherit'], env: { ...process.env, IRIS_NO_AUTO_LAUNCH: '1' } });
  let out = '';
  const exited = new Promise<number | null>((resolve) => child.once('exit', resolve));
  const letGo = (): void => {
    if (child.exitCode === null && !child.stdin.writableEnded) child.stdin.end('go\n');
  };
  holding.push({ letGo, exited });
  const held = new Promise<void>((resolve, reject) => {
    child.stdout.on('data', (chunk: Buffer) => {
      out += chunk.toString();
      if (out.startsWith('held\n')) resolve();
    });
    child.once('error', reject);
    void exited.then((code) => reject(new Error(`the holder exited ${code} before it held the lock: ${out}`)));
  });
  const released = exited.then((code) => {
    const at = /^let go (\d+(?:\.\d+)?)$/m.exec(out);
    if (code !== 0 || at === null) throw new Error(`the holder exited ${code}: ${out}`);
    return Number(at[1]);
  });
  // A failed test that stops waiting on it does not leave the rejection unhandled.
  released.catch(() => undefined);
  await held;
  return { letGo, released };
}

const now = () => performance.timeOrigin + performance.now();

describe('a start on a file whose write lock another connection holds', () => {
  it('waits for the lock past one statement\'s wait, says so in the log, and comes up once it is let go', async () => {
    const { path, driver } = await storeFile();
    const holder = await holdTheLock(path, driver);
    const lines: string[] = [];
    // The lock is let go once the start says it is waiting: after a refusal, however long the busy handler took to give one.
    const store = new SqliteAdapter(path, {
      backup: false,
      log: (level, line) => {
        lines.push(`${level}: ${line}`);
        if (line.includes('is locked by another connection')) holder.letGo();
      },
    });
    const began = now();
    try {
      await store.initialize();
      const up = now();
      const released = await holder.released;
      expect(lines.filter((l) => l.includes('is locked by another connection'))).toEqual([
        `warn: ${path} is locked by another connection writing it; the start tries again for ${START_LOCK_WAIT_MS / 1000} s.`,
      ]);
      // Refused once (its one log line), and up after the lock was let go: a pause and a try after it, less than the statement's wait it sat out before it.
      expect(up).toBeGreaterThanOrEqual(released);
      expect(up - released).toBeLessThan(released - began);
      await store.insertTrace(LOCAL_TENANT, { trace_id: 'after', agent_name: 'bot', output: 'stored once the lock was let go', timestamp: '2026-12-24T00:00:00.000Z' });
      expect((await store.getTrace(LOCAL_TENANT, 'after'))?.trace_id).toBe('after');
    } finally {
      holder.letGo();
      await store.close();
    }
  });

  it('held for all of its wait, stops with a message that names the file, the cause and what to do, still a busy answer', async () => {
    const { path, driver } = await storeFile();
    const holder = await holdTheLock(path, driver);
    // A wait shorter than one statement's: one refusal ends it. The lock is held until the start has stopped.
    const store = new SqliteAdapter(path, { backup: false, startLockWaitMs: 1 });
    const err = await store.initialize().then(
      () => undefined,
      (e: unknown) => e,
    );
    holder.letGo();
    await holder.released;
    expect(err).toBeInstanceOf(DatabaseHeldError);
    expect(isBusyError(err)).toBe(true);
    const line = fatalLine(err);
    expect(line.startsWith(`${COMMAND}: ${path} stayed locked by another connection writing it (another Iris process, or another program with the file open) for `)).toBe(true);
    expect(line).toMatch(/ for \d+ s, so this process did not start \(database is locked\)\. /);
    expect(line).toContain('Start it again once that writer is done, or stop the writer.');
    expect(isBusyError((err as Error).cause)).toBe(true);
    // The handle was let go: with the lock free, a start on the file comes up.
    const again = new SqliteAdapter(path, { backup: false });
    await again.initialize();
    await again.close();
  });

  it("a server's upgrade on the checkpoint worker waits for it as the start does, and applies each migration once", async () => {
    const path = fileFrom019();
    const holder = await holdTheLock(path, CELL_DRIVER);
    // The adapter's upgrade line goes to stderr; quiet it.
    vi.spyOn(process.stderr, 'write').mockImplementation((() => true) as typeof process.stderr.write);
    const migrate = vi.spyOn(Checkpointer.prototype, 'migrate');
    const lines: string[] = [];
    const store = new SqliteAdapter(path, {
      driver: CELL_DRIVER,
      upgradeAfterStart: true,
      log: (level, line) => {
        lines.push(`${level}: ${line}`);
        if (line.includes('is locked by another connection')) holder.letGo();
      },
    });
    try {
      // Up at once, the upgrade behind it; it serves once the lock was let go and the migrations ran.
      await store.initialize();
      await store.whenReady();
      const released = await holder.released;
      expect(released).toBeGreaterThan(0);
      expect(lines.filter((l) => l.includes('is locked by another connection'))).toEqual([
        `warn: ${path} is locked by another connection writing it; the start tries again for ${START_LOCK_WAIT_MS / 1000} s.`,
      ]);
      // Refused on the worker, and tried again there.
      expect(migrate.mock.calls.length).toBeGreaterThanOrEqual(2);
      expect((await store.getTrace(LOCAL_TENANT, 't-1'))?.output).toBe('kept through the upgrade');
    } finally {
      holder.letGo();
      await store.close();
      vi.restoreAllMocks();
    }
    const after = new Database(path, { readonly: true });
    try {
      const ids = (after.prepare('SELECT id FROM _iris_migrations ORDER BY id').all() as Array<{ id: string }>).map((r) => r.id);
      expect(ids).toEqual([...KNOWN_MIGRATION_IDS].sort());
    } finally {
      after.close();
    }
  });

  it("a server's upgrade held for all of its wait says the upgrade did not run, on health and to every request, in words that name no file", async () => {
    const path = fileFrom019();
    const holder = await holdTheLock(path, CELL_DRIVER);
    vi.spyOn(process.stderr, 'write').mockImplementation((() => true) as typeof process.stderr.write);
    // A wait shorter than one statement's: one refusal on the worker ends it. The lock is held until the upgrade has stopped.
    const store = new SqliteAdapter(path, { driver: CELL_DRIVER, upgradeAfterStart: true, startLockWaitMs: 1, log: () => undefined });
    try {
      await store.initialize();
      const gate = storeGate(store);
      const err = await store.whenReady().then(
        () => undefined,
        (e: unknown) => e,
      );
      const refused = await gate.wait().then(
        () => undefined,
        (e: unknown) => e,
      );
      holder.letGo();
      await holder.released;
      expect(err).toBeInstanceOf(DatabaseHeldError);
      expect(isBusyError(err)).toBe(true);
      expect((err as Error).message).toMatch(
        /^The database stayed locked by another connection writing it \(another Iris process, or another program with the file open\) for \d+ s, so the upgrade did not run \(database is locked\)\. Restart the server once that writer is done, or stop the writer\.$/,
      );
      // What health gives every caller as the upgrade's reason, and what a request is refused with: neither names the file or its folders.
      const reason = store.readiness().detail ?? '';
      expect(store.readiness().state).toBe('failed');
      expect(reason).toBe((err as Error).message);
      expect(refused).toBeInstanceOf(Error);
      for (const said of [reason, (refused as Error).message]) {
        expect(said).toContain('so the upgrade did not run');
        for (const part of [path, dirname(path), tmpdir()]) expect(said).not.toContain(part);
      }
    } finally {
      holder.letGo();
      await store.close();
      vi.restoreAllMocks();
    }
  });
});

/** A file the released 0.19.0 served, with one trace: in WAL mode, as every Iris store keeps its file (the fixture was saved out of it). */
function fileFrom019(): string {
  const dir = mkdtempSync(join(tmpdir(), 'iris-start-held-'));
  dirs.push(dir);
  const path = join(dir, 'iris.db');
  copyFileSync(resolve(import.meta.dirname, '../../fixtures/db/iris-0.19.0.db'), path);
  const before = new Database(path);
  before.pragma('journal_mode = WAL');
  before.prepare("INSERT INTO traces (tenant_id, trace_id, agent_name, output, timestamp) VALUES ('local', 't-1', 'a', 'kept through the upgrade', ?)").run(new Date().toISOString());
  before.close();
  return path;
}
