/*
 * A start on a file whose write lock another connection holds for longer
 * than a statement waits for it (BUSY_TIMEOUT_MS): another Iris process's
 * background step, or another program's long write. The start's
 * migrations and the search index's reconcile are tried again until
 * START_LOCK_WAIT_MS has passed, and the log says the start is waiting. A
 * start held for all of that wait stops with DatabaseHeldError, whose
 * message names the file, why, and what to do. A start held past one
 * statement's wait stopped with a bare "database is locked".
 *
 * The lock is held by another process: this thread waits in SQLite's busy
 * handler, so it could not let go of a lock it held itself.
 */
import { afterAll, describe, expect, it, vi } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawn } from 'node:child_process';
import { BUSY_TIMEOUT_MS, DatabaseHeldError, SqliteAdapter, START_LOCK_WAIT_MS } from '../../../src/storage/sqlite-adapter.js';
import { isBusyError } from '../../../src/storage/driver.js';
import { fatalLine } from '../../../src/cli/upgrade-notice.js';
import { COMMAND } from '../../../src/identity.js';
import { LOCAL_TENANT } from '../../../src/types/tenant.js';

// Each start waits out at least one statement's 5 s.
vi.setConfig({ testTimeout: 60_000 });

const dirs: string[] = [];
/** Each process holding a lock, until it exits: a test that failed early leaves one holding the file. */
const holding: Array<Promise<unknown>> = [];
afterAll(async () => {
  await Promise.allSettled(holding.splice(0));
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
 * The write lock taken by another process and held for `ms`; resolves once
 * it is held, with when it was let go. A process, not a thread: on macOS a
 * thread's connection here did not hold the store's connection back.
 */
async function holdTheLock(path: string, driver: 'native' | 'node', ms: number): Promise<{ letGo: Promise<number> }> {
  const script = `
    const [path, driver, ms, betterSqlite3] = process.argv.slice(1);
    const db = driver === 'native' ? new (require(betterSqlite3))(path, { timeout: 0 }) : new (require('node:sqlite').DatabaseSync)(path, { timeout: 0 });
    db.exec('BEGIN IMMEDIATE');
    process.stdout.write('held\\n');
    setTimeout(() => {
      const at = performance.timeOrigin + performance.now();
      db.exec('ROLLBACK');
      db.close();
      process.stdout.write('let go ' + at + '\\n');
    }, Number(ms));
  `;
  const betterSqlite3 = createRequire(import.meta.url).resolve('better-sqlite3');
  const child = spawn(process.execPath, ['--no-warnings', '-e', script, path, driver, String(ms), betterSqlite3], { stdio: ['ignore', 'pipe', 'inherit'], env: { ...process.env, IRIS_NO_AUTO_LAUNCH: '1' } });
  let out = '';
  const exited = new Promise<number | null>((resolve) => child.once('exit', resolve));
  holding.push(exited);
  const held = new Promise<void>((resolve, reject) => {
    child.stdout.on('data', (chunk: Buffer) => {
      out += chunk.toString();
      if (out.startsWith('held\n')) resolve();
    });
    child.once('error', reject);
    void exited.then((code) => reject(new Error(`the holder exited ${code} before it held the lock: ${out}`)));
  });
  const letGo = exited.then((code) => {
    const at = /^let go (\d+(?:\.\d+)?)$/m.exec(out);
    if (code !== 0 || at === null) throw new Error(`the holder exited ${code}: ${out}`);
    return Number(at[1]);
  });
  // A failed test that stops waiting on it does not leave the rejection unhandled.
  letGo.catch(() => undefined);
  await held;
  return { letGo };
}

const now = () => performance.timeOrigin + performance.now();

describe('a start on a file whose write lock another connection holds', () => {
  it('waits for the lock past one statement\'s wait, says so in the log, and comes up once it is let go', async () => {
    const { path, driver } = await storeFile();
    const holdMs = BUSY_TIMEOUT_MS + 1_500;
    const { letGo } = await holdTheLock(path, driver, holdMs);
    const lines: string[] = [];
    const store = new SqliteAdapter(path, { backup: false, log: (level, line) => lines.push(`${level}: ${line}`) });
    const began = now();
    try {
      await store.initialize();
      const up = now();
      const released = await letGo;
      expect(lines.filter((l) => l.includes('is locked by another connection'))).toEqual([
        `warn: ${path} is locked by another connection writing it; the start waits for it, at most ${START_LOCK_WAIT_MS / 1000} s.`,
      ]);
      // Up after the lock was let go, and within a pause and a statement of it.
      expect(up).toBeGreaterThanOrEqual(released);
      expect(up - began).toBeLessThan(holdMs + 3_000);
      await store.insertTrace(LOCAL_TENANT, { trace_id: 'after', agent_name: 'bot', output: 'stored once the lock was let go', timestamp: '2026-12-24T00:00:00.000Z' });
      expect((await store.getTrace(LOCAL_TENANT, 'after'))?.trace_id).toBe('after');
    } finally {
      await store.close();
    }
  });

  it('held for all of its wait, stops with a message that names the file, the cause and what to do, still a busy answer', async () => {
    const { path, driver } = await storeFile();
    const { letGo } = await holdTheLock(path, driver, BUSY_TIMEOUT_MS + 2_000);
    // A wait shorter than one statement's: one refusal ends it.
    const store = new SqliteAdapter(path, { backup: false, startLockWaitMs: 1 });
    const err = await store.initialize().then(
      () => undefined,
      (e: unknown) => e,
    );
    expect(err).toBeInstanceOf(DatabaseHeldError);
    expect(isBusyError(err)).toBe(true);
    const line = fatalLine(err);
    expect(line.startsWith(`${COMMAND}: ${path} stayed locked by another connection writing it (another Iris process, or another program with the file open) for `)).toBe(true);
    expect(line).toMatch(/ for \d+ s, so this process did not start \(database is locked\)\. /);
    expect(line).toContain('Start it again once that writer is done, or stop the writer.');
    expect(isBusyError((err as Error).cause)).toBe(true);
    // The handle was let go: once the lock is, a start on the file comes up.
    await letGo;
    const again = new SqliteAdapter(path, { backup: false });
    await again.initialize();
    await again.close();
  });
});
