/*
 * A store's background write steps (the index build, an erase, a sweep)
 * share the write lock with another process on the same file
 * (sqlite-adapter.ts, LOCK_SHARE_MS). Each step holds the lock for about
 * STEP_TARGET_MS, and another process waits for it in SQLite's busy
 * handler, which sleeps between tries, asking for 100 ms at most. With a
 * turn of the event loop between steps and nothing more, the lock would be
 * free for well under a millisecond at a time, and that process's write
 * could wait out its time beside a long build. The store rests for
 * LOCK_REST_MS after each LOCK_SHARE_MS of steps, so the write goes through
 * at a rest.
 *
 * Here an index is built over TRACES traces of 150 words each from a shared
 * vocabulary, for some seconds. A connection in another process looks for
 * the lock free while it runs, and another process stores a trace, or
 * starts a store, beside it.
 */
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { spawn } from 'node:child_process';
import { copyFileSync, mkdtempSync, rmSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { LOCK_REST_MS, LOCK_SHARE_MS, SqliteAdapter } from '../../../src/storage/sqlite-adapter.js';
import type { Driver } from '../../../src/storage/driver.js';
import { LOCAL_TENANT } from '../../../src/types/tenant.js';
import { SEARCH_DRIVER } from './fts5-here.js';

// A build of some seconds, and a process started beside it; the file they copy takes some seconds to fill on a loaded runner.
vi.setConfig({ testTimeout: 120_000, hookTimeout: 120_000 });

/** The traces in the file whose index is built after the start: some seconds of steps, about 5 s on a fast Linux runner. */
const TRACES = 50_000;
/**
 * How long the other process may wait for the lock: two shares of it, one
 * for the share it began in and one for steps that run long on a loaded
 * machine. Inside the 5 s it waits (BUSY_TIMEOUT_MS, by SQLite's count), so
 * a write through by this time was let in by a rest, not by its wait's end.
 */
const WAITS_AT_MOST_MS = 2 * LOCK_SHARE_MS;

const dirs: string[] = [];
const open: SqliteAdapter[] = [];
/** Each watcher's process: a test that failed before it stopped one leaves it with the file open, and it is stopped here. */
const watching: Array<{ end: () => void; exited: Promise<unknown> }> = [];
afterEach(async () => {
  for (const s of open.splice(0)) await s.close().catch(() => undefined);
});
afterAll(async () => {
  for (const w of watching.splice(0)) {
    w.end();
    await w.exited.catch(() => undefined);
  }
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
});

/** One clock for this process, the watcher's and the fixture's: the wall clock, to the fraction of a millisecond. */
const now = () => performance.timeOrigin + performance.now();
const dbOf = (s: SqliteAdapter) => (s as unknown as { db: Driver }).db;

function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'iris-lock-shared-'));
  dirs.push(dir);
  return dir;
}

/** The file every test copies: TRACES traces and no search index, so a start with FTS5 builds one in steps after it. */
let seeded = '';
beforeAll(async () => {
  seeded = join(tempDir(), 'iris.db');
  const s = new SqliteAdapter(seeded, { driver: SEARCH_DRIVER, fts5: false, backup: false });
  await s.initialize();
  dbOf(s).exec('CREATE TEMP TABLE w (j INTEGER PRIMARY KEY); WITH RECURSIVE r(j) AS (SELECT 1 UNION ALL SELECT j + 1 FROM r WHERE j < 150) INSERT INTO w SELECT j FROM r');
  dbOf(s).exec(`
    WITH RECURSIVE i(k) AS (SELECT 1 UNION ALL SELECT k + 1 FROM i WHERE k < ${TRACES})
    INSERT INTO traces (trace_id, agent_name, output, timestamp)
    SELECT 't' || k, 'bot', 'refund ticket ' || k || ' approved ' || (SELECT group_concat('voc' || ((k * 7919 + j * 104729 + j * j * 31) % 60000), ' ') FROM w), '2026-12-01T00:00:00.000Z' FROM i
  `);
  await s.close();
});

function copyOfTheFile(): { dir: string; path: string } {
  const dir = tempDir();
  const path = join(dir, 'iris.db');
  copyFileSync(seeded, path);
  return { dir, path };
}

/** A store started on the file, building its index after the start and under way; when its steps were seen under way, and when the build was done. */
async function building(path: string): Promise<{ store: SqliteAdapter; began: number; stepping: number; built: Promise<number> }> {
  const began = now();
  const store = new SqliteAdapter(path, { driver: SEARCH_DRIVER, backup: false });
  open.push(store);
  await store.initialize();
  const built = store.whenSearchIndexReady().then(() => now());
  for (let status = await store.searchStatus(); (status.indexed ?? 0) === 0; status = await store.searchStatus()) {
    expect(status.state).toBe('building');
    await new Promise((r) => setTimeout(r, 10));
  }
  return { store, began, stepping: now(), built };
}

/**
 * A connection in another process that tries the write lock without
 * waiting, every few milliseconds, until stopped: each try's time and
 * whether the lock was free. A process, as the inserting and starting
 * processes beside it are, so it sees the lock as another process's write
 * does.
 */
async function lockWatcher(path: string): Promise<{ stop: () => Promise<Array<[number, boolean]>> }> {
  const script = `
    const [path, driver, betterSqlite3] = process.argv.slice(1);
    const db = driver === 'native' ? new (require(betterSqlite3))(path, { timeout: 0 }) : new (require('node:sqlite').DatabaseSync)(path, { timeout: 0 });
    const tries = [];
    let stopped = false;
    process.stdin.on('data', () => (stopped = true));
    process.stdin.on('end', () => (stopped = true));
    const tick = () => {
      if (stopped) {
        db.close();
        process.stdout.write(JSON.stringify(tries) + '\\n');
        return;
      }
      let free = false;
      try { db.exec('BEGIN IMMEDIATE'); free = true; db.exec('ROLLBACK'); } catch {}
      tries.push([performance.timeOrigin + performance.now(), free]);
      setTimeout(tick, 2);
    };
    process.stdout.write('up\\n');
    tick();
  `;
  const betterSqlite3 = createRequire(import.meta.url).resolve('better-sqlite3');
  const child = spawn(process.execPath, ['--no-warnings', '-e', script, path, SEARCH_DRIVER, betterSqlite3], { stdio: ['pipe', 'pipe', 'inherit'], env: { ...process.env, IRIS_NO_AUTO_LAUNCH: '1' } });
  let out = '';
  child.stdout.on('data', (chunk: Buffer) => (out += chunk.toString()));
  const exited = new Promise<number | null>((done, fail) => {
    child.once('exit', done);
    child.once('error', fail);
  });
  watching.push({ end: () => child.stdin.end(), exited });
  for (const began = Date.now(); !out.startsWith('up\n'); ) {
    if (child.exitCode !== null) throw new Error(`the watcher exited ${child.exitCode}: ${out}`);
    if (Date.now() - began > 30_000) throw new Error(`the watcher did not start: ${out}`);
    await new Promise((r) => setTimeout(r, 5));
  }
  return {
    stop: async () => {
      child.stdin.end('stop\n');
      const code = await exited;
      if (code !== 0) throw new Error(`the watcher exited ${code}: ${out.slice(0, 200)}`);
      return JSON.parse(out.slice('up\n'.length)) as Array<[number, boolean]>;
    },
  };
}

type Beside = { began: number; through: number | null; error: string | null };

/**
 * The fixture in a process of its own, loaded and waiting: `go` sets it
 * off, and `result` is when it began and when it was through.
 */
async function beside(mode: 'insert' | 'start', dir: string, path: string): Promise<{ go: () => void; result: Promise<Beside> }> {
  const fixture = resolve(import.meta.dirname, '../../fixtures/beside-the-steps.ts');
  const child = spawn(process.execPath, ['--import', 'tsx', fixture, mode, path, SEARCH_DRIVER], {
    stdio: ['pipe', 'pipe', 'inherit'],
    env: { ...process.env, IRIS_HOME: dir, IRIS_DB_PATH: path, IRIS_NO_AUTO_LAUNCH: '1' },
  });
  let out = '';
  const loaded = new Promise<void>((ready, fail) => {
    child.stdout.on('data', (chunk: Buffer) => {
      out += chunk.toString();
      if (out.startsWith('ready\n')) ready();
    });
    child.on('error', fail);
    child.on('exit', (code) => fail(new Error(`the fixture exited ${code} before it was ready: ${out}`)));
  });
  const result = new Promise<Beside>((done, fail) => {
    child.on('error', fail);
    child.on('exit', (code) => (code === 0 ? done(JSON.parse(out.trim().split('\n').pop() ?? '{}') as Beside) : fail(new Error(`the fixture exited ${code}: ${out}`))));
  });
  await loaded;
  return { go: () => void child.stdin.end('go\n'), result };
}

/** What a failed assertion reports: the build's time, and the other process's from the build's start. */
const timings = (began: number, builtAt: number, other: Beside): string =>
  JSON.stringify({ buildMs: Math.round(builtAt - began), otherBeganAt: Math.round(other.began - began), otherWaitedMs: other.through === null ? null : Math.round(other.through - other.began), error: other.error });

describe('background steps share the write lock with another process', () => {
  it('the lock is free for LOCK_REST_MS after each LOCK_SHARE_MS of steps', async () => {
    const { path } = copyOfTheFile();
    const watcher = await lockWatcher(path);
    const { store, began, stepping, built } = await building(path);
    const builtAt = await built;
    // From the steps under way: the lock is free, too, between the start's own writes and the build's opening step, and that is no rest.
    const tries = (await watcher.stop()).filter(([at]) => at >= stepping && at <= builtAt);
    // Runs of tries that found the lock free: the free windows, each at least as long as from the try that opened it to the one that closed it.
    const free: Array<{ from: number; to: number }> = [];
    let run: { from: number; to: number } | null = null;
    for (const [at, ok] of tries) {
      if (ok) run = run === null ? { from: at, to: at } : { from: run.from, to: at };
      else if (run !== null) {
        free.push(run);
        run = null;
      }
    }
    if (run !== null) free.push(run);
    /*
     * A rest is a window about LOCK_REST_MS long: from half of it, for a
     * watcher whose tries a loaded machine spaces out, to twice it. A window
     * of another length is not counted: the lock is also free, now and then,
     * where a loaded machine holds back the store's next step.
     */
    const rests = free.filter((w) => w.to - w.from >= LOCK_REST_MS / 2 && w.to - w.from <= 2 * LOCK_REST_MS);
    // The stretches of the build between them.
    const stretches: number[] = [];
    let since = stepping;
    for (const w of rests) {
      stretches.push(w.from - since);
      since = w.to;
    }
    stretches.push(builtAt - since);
    const middle = [...stretches].sort((a, b) => a - b)[Math.floor(stretches.length / 2)];
    const buildMs = builtAt - began;
    const stepsMs = builtAt - stepping;
    const cycle = LOCK_SHARE_MS + LOCK_REST_MS;
    const seen = JSON.stringify({
      buildMs: Math.round(buildMs),
      stepsMs: Math.round(stepsMs),
      tries: tries.length,
      rests: rests.length,
      medianWithoutRestMs: Math.round(middle),
      longestWithoutRestMs: Math.round(Math.max(...stretches)),
      freeWindowsOver100Ms: free.map((w) => Math.round(w.to - w.from)).filter((ms) => ms >= 100),
    });
    // Long enough to need a rest, and steps after it: a share of the lock, a rest, and half a share more.
    expect(stepsMs, seen).toBeGreaterThan(cycle + LOCK_SHARE_MS / 2);
    /*
     * A rest after each LOCK_SHARE_MS of steps: one in at least every one and
     * a half cycles of a share and a rest, so as many as the steps seen had
     * room for, and in the middle stretch less than two cycles without one.
     * A step runs to its end before a rest, so on a loaded machine, whose
     * steps can run long, one stretch can be longer: this bounds the rests'
     * number and the usual stretch, not the longest.
     */
    expect(rests.length, seen).toBeGreaterThanOrEqual(Math.max(1, Math.floor(stepsMs / (1.5 * cycle))));
    expect(middle, seen).toBeLessThan(2 * cycle);
    expect((await store.searchStatus()).state).toBe('ready');
    expect((await store.queryTraces(LOCAL_TENANT, { search: 'approved', limit: 1 })).total).toBe(TRACES);
  });

  it("another process's insert goes through while the index is built, and the build goes on", async () => {
    const { dir, path } = copyOfTheFile();
    const other = await beside('insert', dir, path);
    const { store, began, built } = await building(path);
    other.go();
    const result = await other.result;
    const builtAt = await built;
    const seen = timings(began, builtAt, result);
    expect(result.error, seen).toBeNull();
    // Through within a rest, and before the build was done: it did not wait for the build's end.
    expect(result.through! - result.began, seen).toBeLessThan(WAITS_AT_MOST_MS);
    expect(result.through!, seen).toBeLessThan(builtAt);
    expect((await store.searchStatus()).state).toBe('ready');
    // The trace it stored is in the store and in the index the build went on to finish.
    expect((await store.queryTraces(LOCAL_TENANT, { search: 'beside the steps', limit: 5 })).traces.map((t) => t.trace_id)).toEqual(['beside']);
  });

  it("another process's start goes through while the index is built", async () => {
    const { dir, path } = copyOfTheFile();
    const other = await beside('start', dir, path);
    const { began, built } = await building(path);
    other.go();
    const result = await other.result;
    const builtAt = await built;
    const seen = timings(began, builtAt, result);
    expect(result.error, seen).toBeNull();
    expect(result.through! - result.began, seen).toBeLessThan(WAITS_AT_MOST_MS);
    expect(result.through!, seen).toBeLessThan(builtAt);
  });
});
