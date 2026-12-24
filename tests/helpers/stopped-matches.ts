/*
 * The matches the real sandbox stopped at their whole 100 ms in a test: what
 * each read on the CPU, and the answer that reading is owed (custom.ts,
 * runSandboxed).
 *
 * A rule's match stopped at its 100 ms is read by the CPU time the process
 * ran across it. Under half of the 100 ms, the host held it up: it is not
 * judged and not a breach, it carries `stoppedBy: 'host'` beside the
 * `budgetExceeded` every stop at the deadline carries, and the request's
 * later patterns are not run, carrying both. From half, the pattern
 * backtracked: `stoppedBy: 'pattern'`. A pattern that
 * backtracks meets either: on a loaded 2-core runner one read 46 and 48 ms of
 * its 100, and on Windows a reading moves in steps of 15.625 ms, so half a
 * core reads three steps (46.875) or four (62.5). A test that runs such a
 * pattern on the real sandbox records each stop and holds its answer to what
 * the stop read. A test of what follows a pattern that backtracks, over
 * several stops and calls, reads its stops as a host that runs the match
 * does: `pinStopsAt(REGEX_MATCH_BUDGET_MS)`. match-held-up-cpu.test.ts pins
 * the reading on either side of half.
 *
 *   vi.mock('../../src/eval/rules/regex-sandbox.js', async (original) => recordingStops(await original()));
 *
 * This module does not import the sandbox: the mock above is built from it.
 */
import { expect } from 'vitest';
import type * as Sandbox from '../../src/eval/rules/regex-sandbox.js';

/** One match stopped at its whole 100 ms, and the CPU it read. */
export interface Stop {
  cpuMs: number;
}

/** The stops so far, in the order they were stopped. */
export const stops: Stop[] = [];

let pinnedMs: number | readonly number[] | undefined;
let pinnedAt = 0;
let budgetMs = 100;

/**
 * Reads each later stop as this many ms of CPU, in place of what it read;
 * given several, the next stops read them in turn, and those after them
 * what they really read. Undefined for what each really read.
 */
export function pinStopsAt(cpuMs: number | readonly number[] | undefined): void {
  pinnedMs = cpuMs;
  pinnedAt = 0;
}

function pinned(): number | undefined {
  if (typeof pinnedMs === 'number' || pinnedMs === undefined) return pinnedMs;
  return pinnedMs[pinnedAt++];
}

/** No stops recorded, and none pinned: for an afterEach. */
export function clearStops(): void {
  stops.length = 0;
  pinnedMs = undefined;
}

export function recordingStops(real: typeof Sandbox): typeof Sandbox {
  budgetMs = real.REGEX_MATCH_BUDGET_MS;
  return {
    ...real,
    sandboxedRegexTest: (...args: Parameters<typeof real.sandboxedRegexTest>): ReturnType<typeof real.sandboxedRegexTest> => {
      const outcome = real.sandboxedRegexTest(...args);
      // Only a match given its whole budget is read by its CPU; one given less says the time was spent, and a deploy's probe is given 1,000 ms and reads its own way (regex-budget.ts).
      if (outcome.kind !== 'timeout' || (args[3] ?? budgetMs) !== budgetMs) return outcome;
      const pin = pinned();
      const read = pin === undefined ? outcome : { ...outcome, cpuMs: pin };
      stops.push({ cpuMs: read.cpuMs });
      return read;
    },
  };
}

/** The host held this stop up: it read under half of the 100 ms. */
export const heldUp = (stop: Stop): boolean => stop.cpuMs < budgetMs / 2;

/** What a gate that fails closed is told, at the end of every answer a limit other than its pattern's own cost left unjudged. */
export const FAIL_CLOSED = 'The rule did not judge this output; a gate that must fail closed should treat budgetExceeded skips as failures.';

/** Why a stop the host held up was not judged, naming what it read. */
export const heldUpReason = (stop: Stop): string =>
  `Regex evaluation stopped: the host was too busy to run the match, which ran no more than ${Math.ceil(stop.cpuMs)} ms of the ${budgetMs} ms it may take, so the pattern was not judged. ${FAIL_CLOSED}`;

/** Why a pattern after a stop the host held up, in the same request, was not run. */
export const NOT_RUN_AFTER_A_HELD_STOP = `Regex evaluation skipped: a match before it in this request was stopped at its deadline, held up by a busy host, so the pattern was not run. ${FAIL_CLOSED}`;

/** A pattern not run after a stop the host held up: skipped, with the fail-closed signal and the host named as the cause. */
export function expectNotRunAfterAHeldStop(answer: Answer | undefined): void {
  expect(answer).toMatchObject({ passed: false, score: 0, skipped: true, skipClass: 'defeated', budgetExceeded: true, stoppedBy: 'host', skipReason: NOT_RUN_AFTER_A_HELD_STOP });
}

interface Answer {
  passed: boolean;
  score: number;
  skipped?: boolean;
  skipClass?: string;
  skipReason?: string;
  budgetExceeded?: boolean;
  stoppedBy?: string;
}

/**
 * Holds the answer of a rule whose match was stopped at its 100 ms to what
 * the stop read: held up (`stoppedBy: 'host'`, its reason naming a reading
 * under half), or backtracked (`stoppedBy: 'pattern'`, at the matching
 * budget). A skip with `budgetExceeded` either way. Says which, for what the test holds
 * after it.
 */
export function expectAnsweredAsRead(answer: Answer | undefined, stop: Stop | undefined): 'held up' | 'backtracked' {
  expect(stop, 'the match was stopped at its 100 ms').toBeDefined();
  expect(answer).toMatchObject({ passed: false, score: 0, skipped: true, skipClass: 'defeated', budgetExceeded: true });
  if (heldUp(stop!)) {
    expect(answer!.stoppedBy).toBe('host');
    expect(answer!.skipReason).toBe(heldUpReason(stop!));
    return 'held up';
  }
  expect(answer!.stoppedBy).toBe('pattern');
  expect(answer!.skipReason).toMatch(/^Regex evaluation terminated: pattern exceeded the \d+ms matching budget on this output \(superlinear backtracking\)/);
  return 'backtracked';
}
