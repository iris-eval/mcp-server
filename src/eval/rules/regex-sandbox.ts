import { Worker } from 'node:worker_threads';
import { StartWaits } from '../start-waits.js';

/*
 * Hard-deadline execution for user-supplied regex patterns.
 *
 * Every prior guard on this path tried to PREDICT backtracking and lost:
 * safe-regex2 is star-height-only (judges `(a|a)*$` safe; it is exponential),
 * and the empirical deploy-time probe both ran the untrusted pattern on the
 * main thread — a single synchronous `.test()` measured at 43,380ms against a
 * 50ms budget, because `Date.now()` checks after a blocking call cannot
 * interrupt it — and depended on guessing an igniting payload, which is not
 * possible in general. A pattern that slipped past the probe hung the whole
 * server for every concurrent client on a 34-character input.
 *
 * This module stops predicting and makes overrun physically impossible: the
 * match runs in a worker thread while the calling thread blocks in
 * `Atomics.wait` with a timeout. On breach the worker is terminated
 * mid-backtrack and a fresh one is spawned for the next call. The API stays
 * synchronous, which is what the eval engine requires.
 *
 * The worker is a singleton, spawned lazily on the first custom-regex
 * evaluation and reused across calls (spawn costs ~20ms; a warm round-trip is
 * sub-millisecond). Calls are strictly sequential — the caller blocks — so
 * there is never more than one match in flight. `unref()` keeps the idle
 * worker from holding the process open.
 *
 * The worker source is embedded as a string (`eval: true`) so the same code
 * works from TS test context and from the built dist without bundler
 * path gymnastics. It is CommonJS, which is what eval-mode workers run.
 */

/** Wall-clock ceiling for a single `.test()` of a user pattern. Linear
 * patterns stay in the low milliseconds even on megabyte inputs; only a
 * superlinear pattern×input combination can approach this. */
export const REGEX_MATCH_BUDGET_MS = 100;

/**
 * A match given longer than this has the process's CPU time read across it,
 * so that a stop of it says how much of it the match can have run: the
 * probe's matches (regex-budget.ts), which judge a stop by that. A rule's
 * match at evaluation is given no longer, and nothing reads its stop; the
 * read costs about 2 µs a match on Windows, a tenth of a warm round trip.
 */
const STOP_READ_PAST_MS = REGEX_MATCH_BUDGET_MS;

/**
 * The step kept where a worker's clock did not move in the whole of its
 * spin: Windows' tick of 15.625 ms, the coarsest step measured (CI's Linux
 * runners read moves of about 1 ms). A thread's CPU clock stands still while
 * the host does not run the thread, so a spin that read no move in 250 ms
 * says the host gave the worker under a tick of CPU then, not that its clock
 * moves in steps of 250 ms. Allowed for as a step of the spin's length, a
 * probe would accept matches reading about 114 ms each, 2.3 s in all, and
 * pass a*a*a*a*b; with this, a probe there allows what it does on a clock
 * measured to move in Windows' ticks.
 */
const STILL_CLOCK_STEP_MS = 15.625;

const WORKER_SOURCE = `
const { parentPort, workerData } = require('worker_threads');
// DIAGNOSTIC, removed by the next commit: wall-clock stamps (ms since the epoch) of one start and one match.
const T = workerData.timeline ? new Float64Array(workerData.timeline) : null;
const mark = (i) => { if (T) T[i] = performance.timeOrigin + performance.now(); };
mark(0);
// The CPU time this thread has run, in microseconds: on its own clock where
// Node has one (22.19 and later), else on the process's, which can only
// overstate it.
const cpuUs = typeof process.threadCpuUsage === 'function'
  ? () => { const used = process.threadCpuUsage(); return used.user + used.system; }
  : () => { const used = process.cpuUsage(); return used.user + used.system; };
parentPort.on('message', ({ flag, pattern, flags, input, startDelayMs, heldMs, chargedUs }) => {
  const view = new Int32Array(flag);
  mark(5);
  // Test hook only: stands in for a host too busy to schedule this thread.
  if (startDelayMs > 0) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, startDelayMs);
  // Slot 2: the match has started. The caller's budget clock starts here,
  // not when it posted the message (#677).
  Atomics.store(view, 2, 1);
  Atomics.notify(view, 2);
  mark(6);
  let status;
  const started = performance.now();
  const cpuAtStart = cpuUs();
  // Test hook only: stands in for a host that takes the CPU from this thread
  // in the middle of the match. The wall clock runs on; the match does no work.
  if (heldMs > 0) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, heldMs);
  mark(7);
  try {
    status = new RegExp(pattern, flags).test(input) ? 1 : 2;
  } catch {
    status = 3;
  }
  mark(8);
  if (T) { T[10] = cpuAtStart / 1000; T[11] = cpuUs() / 1000; }
  // Slot 1: how long the match took from its start, on the wall clock inside
  // the worker, in microseconds: what a caller charges for the time it was
  // held. A host slow to schedule the thread to start it does not add to it.
  const ranUs = Math.ceil((performance.now() - started) * 1000);
  Atomics.store(view, 1, ranUs);
  // Slot 3: the CPU time the match ran, in microseconds, as this thread's
  // clock read it. A host that takes the CPU from the thread in the middle
  // of the match adds to slot 1 and not to this, so a pattern is judged by
  // this (regex-budget.ts). Test hook only: chargedUs stands in for a clock
  // that charged the match time it did not run.
  Atomics.store(view, 3, cpuUs() - cpuAtStart + chargedUs);
  Atomics.store(view, 0, status);
  Atomics.notify(view, 0);
  mark(9);
});
// Warm the path a match takes before signalling ready, so a fresh worker's
// first match does not pay inside the caller's budget for code the isolate
// has not run yet. On a loaded host, first matches on fresh workers were
// still killed after the start signal alone; with the warm-up, none were
// (#677).
{
  const warm = new Int32Array(new SharedArrayBuffer(12));
  const t = performance.now();
  for (let i = 0; i < 50; i++) new RegExp('(?:a|b)+c[0-9]{1,3}', 'i').test('ababab c12 ' + i);
  cpuUs();
  Atomics.store(warm, 1, Math.ceil(performance.now() - t));
  Atomics.store(warm, 0, 1);
  Atomics.notify(warm, 0);
  mark(1);
}
// The step this thread's CPU clock moves in, once a process: a spin on the
// clock until it moves three times, or for 250 ms, and the mean of the
// moves. Each move is one step, as Node reads it: on Windows a tick of
// 15.625 ms, read as 15 or 16, so the mean is the tick and the smallest
// move reads it short.
// A worker started after one that measured it is given it. In the ready
// cell: slot 1 the step in microseconds, slot 2 how long the spin took in
// microseconds, slot 3 how many moves it saw (0: the clock did not move),
// and from slot 4 each move in microseconds. It runs before the ready
// handshake, so it is part of the worker's start: a caller waits for it
// within its start waits (getWorker), and a match's deadline and its CPU
// reading both start when the match does, after it.
const ready = new Int32Array(workerData.ready);
if (workerData.stepUs > 0) {
  Atomics.store(ready, 1, workerData.stepUs);
} else {
  mark(2);
  const t = performance.now();
  const from = cpuUs();
  let last = from;
  let moves = 0;
  while (moves < 3) {
    const spun = performance.now() - t;
    if (spun >= 250) break;
    // Test hook only: stillMs reads the clock as still for that long, as a thread the host does not run reads it.
    const now = spun < workerData.stillMs ? last : cpuUs();
    if (now !== last) {
      Atomics.store(ready, 4 + moves, now - last);
      moves += 1;
      last = now;
    }
  }
  const spunUs = Math.ceil((performance.now() - t) * 1000);
  // A clock that did not move in the whole spin: the host did not give this
  // thread a tick of CPU in that time (STILL_CLOCK_STEP_MS).
  Atomics.store(ready, 1, moves > 0 ? Math.round((last - from) / moves) : ${Math.round(STILL_CLOCK_STEP_MS * 1000)});
  Atomics.store(ready, 2, spunUs);
  Atomics.store(ready, 3, moves);
  mark(3);
}
// Ready handshake LAST: by the time the spawner unblocks, the message
// listener above is installed and the first real match can be processed.
mark(4);
Atomics.store(ready, 0, 1);
Atomics.notify(ready, 0);
`;

export type SandboxedRegexResult =
  /**
   * `ranMs` is how long the match took in the worker from its start: what a
   * caller charges for the time it was held. `cpuMs` is the CPU time it ran,
   * as the worker's clock read it: on a clock that moves in steps
   * (cpuClockStepMs), on average what it ran, and any one reading up to a
   * step from it, past `ranMs` included. What the pattern did, which a host
   * that takes the CPU from the worker in the middle of the match does not
   * add to.
   */
  | { kind: 'match'; matched: boolean; ranMs: number; cpuMs: number }
  /**
   * Still running at the deadline, and stopped. `cpuMs` is no less than the
   * CPU time it ran: the process's, from the post to the stop, and never more
   * than that wall time; for a match given no longer than
   * REGEX_MATCH_BUDGET_MS, that wall time (STOP_READ_PAST_MS).
   */
  | { kind: 'timeout'; cpuMs: number }
  /** The worker did not start the match in the time it might wait: none of it ran. */
  | { kind: 'not_started' }
  /** The match threw in the worker, `ranMs` after it started. */
  | { kind: 'error'; ranMs: number };

let worker: Worker | null = null;

/** Test hook: how long the worker waits before starting each match. */
let startDelayMs = 0;

/** Test hook: how long the worker is held, doing nothing, once each match has started. */
let heldMs = 0;

/** Test hook: how long a worker measuring its clock's step reads the clock as still (__setSandboxClockSpinForTests). */
let spinStillMs = 0;

/** DIAGNOSTIC, removed by the next commit: a timeline of one start and one match, on the wall clock. */
let timeline: SharedArrayBuffer | undefined;
export function __setSandboxTimelineForTests(on: boolean): void {
  timeline = on ? new SharedArrayBuffer(8 * 32) : undefined;
}
export function __sandboxTimelineForTests(): number[] | undefined {
  return timeline === undefined ? undefined : Array.from(new Float64Array(timeline));
}
const markHere = (i: number, value?: number): void => {
  if (timeline !== undefined) new Float64Array(timeline)[i] = value ?? performance.timeOrigin + performance.now();
};

/**
 * The step this process's CPU clock moves in, as the sandbox's first worker
 * measured it when it started: the mean of the first three moves of a spin
 * on the clock, cut off at 250 ms. Windows charges a thread a whole
 * clock tick when the tick falls while the thread runs, and Node reads that
 * clock in whole milliseconds, so there it moves in steps of 15 or 16 ms
 * (Node 24), and a match of a few microseconds can read a step: under 18
 * busy processes on 20 cores, 173 of 20,000 probe matches of ^[a-z]+$ held
 * 5 ms did, up to 3 in one probe. CI's Linux runners read moves of about
 * 1 ms. Where the clock did not move in the whole spin, the host did not run
 * the worker, and the step kept is STILL_CLOCK_STEP_MS. Undefined until a
 * worker has measured it.
 */
let measured: { stepMs: number; tookMs: number; movesMs: number[] } | undefined;

/** Test hook: the clock a match's CPU time is read on (__setSandboxCpuClockForTests); a step of undefined is the one measured. */
let clock: { stepMs: number | undefined; chargedMs: number | (() => number) } = { stepMs: undefined, chargedMs: 0 };

/** The worker, started if there is none; undefined where it was not ready in what is left of `waits`, and it is stopped. */
function getWorker(waits: StartWaits): Worker | undefined {
  if (worker === null) {
    /*
     * Spawn, then BLOCK until the worker signals ready. Without this, the
     * ~20-60ms thread-boot cost lands inside the first caller's match
     * budget: the deploy probe's 50ms allowance expired during boot, the
     * still-booting worker was terminated as "backtracking", and the next
     * call paid spawn again — every ordinary pattern got rejected in a
     * spawn-kill loop. Boot happens once, outside any match budget, and so
     * does the first worker's measurement of its CPU clock's step: up to
     * 250 ms, out of the start waits, never a match's deadline or reading.
     */
    const ready = new SharedArrayBuffer(32);
    markHere(16);
    const spawned = new Worker(WORKER_SOURCE, { eval: true, workerData: { ready, stepUs: measured === undefined ? 0 : Math.round(measured.stepMs * 1000), stillMs: spinStillMs, timeline } });
    // A crashed worker must not poison every later call: drop the handle so
    // the next call respawns. 'exit' also fires after our own terminate().
    spawned.on('error', () => {
      if (worker === spawned) worker = null;
    });
    spawned.on('exit', () => {
      if (worker === spawned) worker = null;
    });
    spawned.unref();
    const spawnedAt = performance.now();
    const booted = Atomics.wait(new Int32Array(ready), 0, 0, waits.leftMs) !== 'timed-out';
    markHere(17);
    waits.waited(performance.now() - spawnedAt);
    if (!booted) {
      waits.gaveUp();
      void spawned.terminate();
      return undefined;
    }
    const cell = new Int32Array(ready);
    const moves = Atomics.load(cell, 3);
    if (measured === undefined) measured = { stepMs: Atomics.load(cell, 1) / 1000, tookMs: Atomics.load(cell, 2) / 1000, movesMs: Array.from({ length: moves }, (_, i) => Atomics.load(cell, 4 + i) / 1000) };
    worker = spawned;
  }
  return worker;
}

/**
 * Runs `new RegExp(pattern, flags).test(input)` in the sandbox worker,
 * blocking the calling thread for at most `budgetMs` of matching.
 *
 * The budget is counted from the moment the worker STARTS the match, not
 * from the moment the match was posted. Until 0.20.0 it ran from the post,
 * so on a busy host the wait for the worker thread to be scheduled was
 * charged to the pattern: a trivial `forbidden` on a 40-character output
 * was killed as backtracking, a critical custom rule came back skipped,
 * and the verdict became unknown exactly when the server was busiest.
 *
 * `timeout` means the match was still running `budgetMs` after it started,
 * and the worker was killed mid-match: the pattern is superlinear on this
 * input, or the host did not give the worker the CPU to finish it. Its
 * `cpuMs` is the most the match can have run, which tells a caller the one
 * from the other where it is small (regex-budget.ts). `error` means the
 * pattern failed to compile in the worker (callers pre-validate syntax, so
 * this is unexpected). `not_started` means the worker
 * had not started the match, booting included, in what was left of `waits`:
 * START_WAIT_MS for a match on its own, and for all the matches of one read,
 * one deploy or one request together (start-waits.ts). That is the host's
 * scheduling and not the pattern's work, so it is neither the match budget
 * (#677) nor backtracking. With nothing left to wait, the worker is not asked;
 * and after a `not_started` there is nothing left, whichever way it came.
 */
export function sandboxedRegexTest(
  pattern: string,
  flags: string,
  input: string,
  budgetMs: number = REGEX_MATCH_BUDGET_MS,
  waits: StartWaits = new StartWaits(),
): SandboxedRegexResult {
  if (waits.spent) return { kind: 'not_started' };
  // Fresh signal cells per call (slot 0 = status, slot 1 = worker-measured
  // duration, slot 2 = started, slot 3 = the match's CPU time): a terminated
  // worker can never write into a later call's cells.
  const flag = new SharedArrayBuffer(16);
  const view = new Int32Array(flag);

  const w = getWorker(waits);
  if (w === undefined) return { kind: 'not_started' };
  // What the process runs from here is no less than what the worker runs of
  // the match: all that can be read of a match stopped before it answers.
  const cpuAtPost = budgetMs > STOP_READ_PAST_MS ? process.cpuUsage() : undefined;
  markHere(18);
  w.postMessage({ flag, pattern, flags, input, startDelayMs, heldMs, chargedUs: Math.round((typeof clock.chargedMs === 'function' ? clock.chargedMs() : clock.chargedMs) * 1000) });

  // Phase 1: the worker picks the match up. Scheduling, not matching.
  const posted = performance.now();
  const started = Atomics.wait(view, 2, 0, waits.leftMs) !== 'timed-out';
  markHere(19);
  waits.waited(performance.now() - posted, started);
  if (!started) {
    waits.gaveUp();
    void w.terminate();
    worker = null;
    return { kind: 'not_started' };
  }

  // Phase 2: the match itself, held to the budget. 'not-equal' means it
  // already finished; the checks below read the result either way.
  const outcome = Atomics.wait(view, 0, 0, budgetMs);
  markHere(20);
  markHere(21, outcome === 'timed-out' ? 1 : 0);
  if (outcome === 'timed-out' && timeline !== undefined) {
    // DIAGNOSTIC only: how much later the match the deadline stopped did end.
    markHere(23, Atomics.wait(view, 0, 0, 3_000) === 'timed-out' ? 1 : 0);
    markHere(22);
  }
  if (outcome === 'timed-out') {
    // Unread, the most the match can have run is all the time since the post.
    const sincePost = performance.now() - posted;
    const used = cpuAtPost === undefined ? undefined : process.cpuUsage(cpuAtPost);
    const cpuMs = used === undefined ? sincePost : Math.min((used.user + used.system) / 1000, sincePost);
    // Still 0 → the worker is wedged inside .test(). Kill it mid-backtrack;
    // the 'exit' handler clears the singleton so the next call respawns.
    void w.terminate();
    worker = null;
    return { kind: 'timeout', cpuMs };
  }

  // 'ok' (notified) or 'not-equal' (worker finished before we waited).
  const status = Atomics.load(view, 0);
  const ranMs = Atomics.load(view, 1) / 1000;
  // Reported as read: what a caller makes of it on a clock that moves in
  // steps is the caller's (regex-budget.ts).
  const cpuMs = Atomics.load(view, 3) / 1000;
  if (status === 1) return { kind: 'match', matched: true, ranMs, cpuMs };
  if (status === 2) return { kind: 'match', matched: false, ranMs, cpuMs };
  return { kind: 'error', ranMs };
}

/**
 * Whether the worker is running, so that a match now does not first start
 * one: about 26 ms on Windows, measured, which the caller is held for.
 */
export function regexSandboxRunning(): boolean {
  return worker !== null;
}

/**
 * Test hook: makes the worker wait `ms` before it starts each match, the way
 * a thread waits on a host too busy to schedule it. 0 turns it off.
 */
export function __setSandboxStartDelayForTests(ms: number): void {
  startDelayMs = ms;
}

/**
 * Test hook: holds the worker `ms`, doing nothing, once each match has
 * started, the way a busy host holds a thread it has taken the CPU from in
 * the middle of its work. 0 turns it off.
 */
export function __setSandboxHeldMidMatchForTests(ms: number): void {
  heldMs = ms;
}

/**
 * How far a match's CPU reading can be from what it ran, in ms: the step the
 * sandbox's worker measured its clock moving in, or the one a test set; 0
 * before any worker has measured it.
 */
export function cpuClockStepMs(): number {
  return clock.stepMs ?? measured?.stepMs ?? 0;
}

/** The step of this process's CPU clock as the sandbox's first worker measured it, how long that took, and the moves it saw; undefined until then. */
export function cpuClockStep(): { stepMs: number; tookMs: number; movesMs: number[] } | undefined {
  return measured;
}

/**
 * Test hook: reads each match's CPU time on a clock that moves in steps of
 * `stepMs`, as Windows' does, and that charges a match
 * `chargedMs` it did not run (or what `chargedMs()` answers, asked once for
 * each match), the way that clock charges a thread a step when its tick
 * falls while the thread runs. With no arguments, this platform's clock,
 * as measured, again.
 */
export function __setSandboxCpuClockForTests(stepMs?: number, chargedMs: number | (() => number) = 0): void {
  clock = { stepMs, chargedMs };
}

/**
 * Test hook: makes the next worker that measures its CPU clock's step read
 * the clock as still for its first `stillMs` of the spin, as a thread the
 * host does not run for that long would read it, and forgets the step
 * measured so far, as a process that has not measured it. At 250 ms or more
 * the spin runs its whole time, sees no move, and keeps STILL_CLOCK_STEP_MS.
 * 0 reads the clock as it moves.
 */
export function __setSandboxClockSpinForTests(stillMs: number): void {
  spinStillMs = stillMs;
  measured = undefined;
}

/** Test hook: kills the singleton so suites can assert respawn behavior and
 * leave nothing running. Safe to call at any time. */
export function shutdownRegexSandbox(): void {
  if (worker !== null) {
    void worker.terminate();
    worker = null;
  }
}
