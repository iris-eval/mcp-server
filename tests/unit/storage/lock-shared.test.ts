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
 * vocabulary. A connection in another process looks for the lock free while
 * it runs, and another process stores a trace, or starts a store, beside it.
 *
 * Nothing here compares a time with a fixed number. A build needs steps
 * enough to be judged (two cycles of a share and a rest past the moment
 * judged from); a build too short for that, on a fast machine, is built
 * again from a file with twice the traces, up to TRACES_AT_MOST, and the
 * measurement is skipped, with its numbers, if that is still too short.
 * The checks compare what was measured in the run: the rests seen against
 * the steps' length, and the longest stretch without a rest against a share
 * and the longest step the store took.
 */
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import type { TestContext } from 'vitest';
import { spawn } from 'node:child_process';
import { copyFileSync, mkdtempSync, rmSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { LOCK_REST_MS, LOCK_SHARE_MS, SqliteAdapter } from '../../../src/storage/sqlite-adapter.js';
import type { Driver } from '../../../src/storage/driver.js';
import { LOCAL_TENANT } from '../../../src/types/tenant.js';
import { SEARCH_DRIVER } from './fts5-here.js';

// Builds of some seconds, made again on a fast machine, and a process started beside each.
vi.setConfig({ testTimeout: 180_000 });
/** The seeding hook's own time: the file takes some seconds to fill on a loaded runner, and more than a hook's default 10 s on one. */
const SEED_TIMEOUT_MS = 120_000;

/** The traces in the file the tests copy, and the most a build too short to judge grows it to (doubling). */
const TRACES = 50_000;
const TRACES_AT_MOST = 200_000;
/** A share of the lock and a rest. */
const CYCLE_MS = LOCK_SHARE_MS + LOCK_REST_MS;
/** The steps a measurement needs past the moment it is judged from: two cycles, so a rest falls due and ends inside them. */
const JUDGED_OVER_MS = 2 * CYCLE_MS;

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

/** Traces `from` to `to`, each of 150 words from a shared vocabulary of 60,000. */
function fill(db: Driver, from: number, to: number): void {
  db.exec('CREATE TEMP TABLE IF NOT EXISTS w (j INTEGER PRIMARY KEY); INSERT OR IGNORE INTO w WITH RECURSIVE r(j) AS (SELECT 1 UNION ALL SELECT j + 1 FROM r WHERE j < 150) SELECT j FROM r');
  db.exec(`
    WITH RECURSIVE i(k) AS (SELECT ${from} UNION ALL SELECT k + 1 FROM i WHERE k < ${to})
    INSERT INTO traces (trace_id, agent_name, output, timestamp)
    SELECT 't' || k, 'bot', 'refund ticket ' || k || ' approved ' || (SELECT group_concat('voc' || ((k * 7919 + j * 104729 + j * j * 31) % 60000), ' ') FROM w), '2026-12-01T00:00:00.000Z' FROM i
  `);
}

/** The file every test copies: TRACES traces and no search index, so a start with FTS5 builds one in steps after it. */
let seeded = '';
beforeAll(async () => {
  seeded = join(tempDir(), 'iris.db');
  const s = new SqliteAdapter(seeded, { driver: SEARCH_DRIVER, fts5: false, backup: false });
  await s.initialize();
  fill(dbOf(s), 1, TRACES);
  await s.close();
}, SEED_TIMEOUT_MS);

/** A copy of the file with `traces` traces and no search index. */
async function copyOfTheFile(traces: number): Promise<{ dir: string; path: string }> {
  const dir = tempDir();
  const path = join(dir, 'iris.db');
  copyFileSync(seeded, path);
  if (traces > TRACES) {
    const s = new SqliteAdapter(path, { driver: SEARCH_DRIVER, fts5: false, backup: false });
    await s.initialize();
    fill(dbOf(s), TRACES + 1, traces);
    await s.close();
  }
  return { dir, path };
}

/** One call of the store's beforeWriteStep: when it was entered and returned, and whether it rested. The step it lets run follows its return. */
type StepCall = { entered: number; returned: number; rested: boolean };

/**
 * The store's beforeWriteStep calls, as the store takes them. A rest sets
 * the store's sharedSince as it ends (sqlite-adapter.ts, beforeWriteStep),
 * LOCK_REST_MS or more after the call was entered; nothing else does.
 */
function stepsOf(store: SqliteAdapter): StepCall[] {
  const calls: StepCall[] = [];
  const inner = store as unknown as { beforeWriteStep: () => Promise<void>; sharedSince: number };
  const original = inner.beforeWriteStep.bind(store);
  inner.beforeWriteStep = async () => {
    const entered = now();
    const enteredHere = performance.now();
    await original();
    calls.push({ entered, returned: now(), rested: inner.sharedSince - enteredHere >= LOCK_REST_MS });
  };
  return calls;
}

/** A store started on the file, building its index after the start and under way; when its steps were seen under way, and when the build was done. */
async function building(path: string): Promise<{ store: SqliteAdapter; began: number; stepping: number; built: Promise<number>; calls: StepCall[] }> {
  const began = now();
  const store = new SqliteAdapter(path, { driver: SEARCH_DRIVER, backup: false });
  open.push(store);
  const calls = stepsOf(store);
  await store.initialize();
  const built = store.whenSearchIndexReady().then(() => now());
  for (let status = await store.searchStatus(); (status.indexed ?? 0) === 0; status = await store.searchStatus()) {
    expect(status.state).toBe('building');
    await new Promise((r) => setTimeout(r, 10));
  }
  return { store, began, stepping: now(), built, calls };
}

/**
 * Runs `attempt` on a file of TRACES traces, and again on twice as many
 * while it reports a build too short to judge, up to TRACES_AT_MOST; then
 * skips the test with each attempt's numbers. An attempt judges, and
 * returns true, or returns its numbers.
 */
async function judgedOrSkipped(ctx: TestContext, attempt: (traces: number) => Promise<true | Record<string, unknown>>): Promise<void> {
  const tooShort: Array<Record<string, unknown>> = [];
  for (let traces = TRACES; traces <= TRACES_AT_MOST; traces *= 2) {
    const result = await attempt(traces);
    if (result === true) return;
    tooShort.push({ traces, ...result });
    for (const s of open.splice(0)) await s.close().catch(() => undefined);
  }
  ctx.skip(`not judged: no build here ran ${JUDGED_OVER_MS} ms of steps past the moment judged from, up to ${TRACES_AT_MOST} traces: ${JSON.stringify(tooShort)}`);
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

/** The other process's run against the build and the store's rests, for a failed assertion and a skip. */
function besideNumbers(began: number, builtAt: number, other: Beside, calls: StepCall[]): Record<string, unknown> {
  return {
    buildMs: Math.round(builtAt - began),
    otherBeganAt: Math.round(other.began - began),
    otherThroughAt: other.through === null ? null : Math.round(other.through - began),
    stepsAfterItBeganMs: Math.round(builtAt - other.began),
    restsAt: calls.filter((c) => c.rested).map((c) => [Math.round(c.entered - began), Math.round(c.returned - began)]),
    error: other.error,
  };
}

describe('background steps share the write lock with another process', () => {
  it('the lock is free for LOCK_REST_MS after each LOCK_SHARE_MS of steps', async (ctx) => {
    await judgedOrSkipped(ctx, async (traces) => {
      const { path } = await copyOfTheFile(traces);
      const watcher = await lockWatcher(path);
      const { store, began, stepping, built, calls } = await building(path);
      const builtAt = await built;
      // From the steps under way: the lock is free, too, between the start's own writes and the build's opening step, and that is no rest.
      const tries = (await watcher.stop()).filter(([at]) => at >= stepping && at <= builtAt);
      const stepsMs = builtAt - stepping;
      if (stepsMs < JUDGED_OVER_MS) return { buildMs: Math.round(builtAt - began), stepsMs: Math.round(stepsMs) };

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
       * watcher whose tries a loaded machine spaces out, to twice it. A
       * longer window is not counted as one: the lock is also free, now
       * and then, where a loaded machine holds back the store's next step.
       */
      const rests = free.filter((w) => w.to - w.from >= LOCK_REST_MS / 2 && w.to - w.from <= 2 * LOCK_REST_MS);
      // The stretches of the build without the lock free for half a rest or more: a waiting process gets in at any such window.
      const stretches: number[] = [];
      let since = stepping;
      let freeMs = 0;
      for (const w of free.filter((x) => x.to - x.from >= LOCK_REST_MS / 2)) {
        stretches.push(w.from - since);
        since = w.to;
        freeMs += w.to - w.from;
      }
      stretches.push(builtAt - since);
      const longest = Math.max(...stretches);
      /*
       * What a stretch can run past a share, as this run measured it: the
       * longest the store took from one step's start to the next (a step
       * runs to its end before a rest, and runs long on a loaded machine),
       * and twice the longest gap between the watcher's tries, by which it
       * can see a window open late and close early.
       */
      const done = calls.filter((c) => c.entered <= builtAt);
      let longestStepMs = 0;
      for (let i = 0; i + 1 < done.length; i++) longestStepMs = Math.max(longestStepMs, done[i + 1].entered - (done[i].rested ? done[i].returned : done[i].entered));
      let longestTryGapMs = 0;
      for (let i = 0; i + 1 < tries.length; i++) longestTryGapMs = Math.max(longestTryGapMs, tries[i + 1][0] - tries[i][0]);
      const seen = JSON.stringify({
        traces,
        buildMs: Math.round(builtAt - began),
        stepsMs: Math.round(stepsMs),
        freeMs: Math.round(freeMs),
        tries: tries.length,
        rests: rests.length,
        storeRests: done.filter((c) => c.rested).length,
        longestWithoutRestMs: Math.round(longest),
        longestStepMs: Math.round(longestStepMs),
        longestTryGapMs: Math.round(longestTryGapMs),
        freeWindowsOver100Ms: free.map((w) => Math.round(w.to - w.from)).filter((ms) => ms >= 100),
      });
      /*
       * A rest after each LOCK_SHARE_MS of steps: at least one, and one in
       * each one and a half shares of the time the lock was not free. The
       * time it was free is no step's: on a machine whose disk stalled, the
       * lock was free for 36 s of a build of 44 s, and a rest was asked for
       * in every 3.5 s of all 44.
       */
      expect(rests.length, seen).toBeGreaterThanOrEqual(Math.max(1, Math.floor((stepsMs - freeMs) / (1.5 * LOCK_SHARE_MS))));
      // No stretch without the lock free runs longer than a share and what this run's steps and tries add to it.
      expect(longest, seen).toBeLessThanOrEqual(LOCK_SHARE_MS + longestStepMs + 2 * longestTryGapMs);
      expect((await store.searchStatus()).state).toBe('ready');
      expect((await store.queryTraces(LOCAL_TENANT, { search: 'approved', limit: 1 })).total).toBe(traces);
      return true;
    });
  });

  it("another process's insert goes through at the store's next rest, and the build goes on", async (ctx) => {
    await judgedOrSkipped(ctx, async (traces) => {
      const { dir, path } = await copyOfTheFile(traces);
      const other = await beside('insert', dir, path);
      const { store, began, built, calls } = await building(path);
      other.go();
      const result = await other.result;
      const builtAt = await built;
      const numbers = besideNumbers(began, builtAt, result, calls);
      const seen = JSON.stringify(numbers);
      expect(result.error, seen).toBeNull();
      if (builtAt - result.began < JUDGED_OVER_MS) return numbers;
      // The store's rests that ended after the insert began: the insert is through by the earliest of them, before the next one starts.
      const rests = calls.filter((c) => c.rested && c.returned > result.began && c.returned <= builtAt);
      expect(rests.length, seen).toBeGreaterThanOrEqual(1);
      expect(result.through!, seen).toBeLessThan(rests.length > 1 ? rests[1].entered : builtAt);
      expect(result.through!, seen).toBeLessThan(builtAt);
      expect((await store.searchStatus()).state).toBe('ready');
      // The trace it stored is in the store and in the index the build went on to finish.
      expect((await store.queryTraces(LOCAL_TENANT, { search: 'beside the steps', limit: 5 })).traces.map((t) => t.trace_id)).toEqual(['beside']);
      return true;
    });
  });

  it("another process's start goes through while the index is built", async (ctx) => {
    await judgedOrSkipped(ctx, async (traces) => {
      const { dir, path } = await copyOfTheFile(traces);
      const other = await beside('start', dir, path);
      const { began, built, calls } = await building(path);
      other.go();
      const result = await other.result;
      const builtAt = await built;
      const numbers = besideNumbers(began, builtAt, result, calls);
      const seen = JSON.stringify(numbers);
      expect(result.error, seen).toBeNull();
      if (builtAt - result.began < JUDGED_OVER_MS) return numbers;
      // Up before the build was done, with two cycles of steps left after it began: it did not wait for the build's end.
      expect(result.through!, seen).toBeLessThan(builtAt);
      return true;
    });
  });
});
