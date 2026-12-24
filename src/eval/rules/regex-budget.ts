/*
 * Empirical backtracking probe for user-supplied regex patterns.
 *
 * safe-regex2 is a STATIC heuristic built on star height — it catches
 * EXPONENTIAL blowup like `(a+)+$` and nothing else. Polynomial patterns
 * sail through it: `a*a*a*a*a*b` is judged safe, and takes 156ms on 40
 * characters, 237ms on 60, and effectively forever on a realistic agent
 * output. Deployed rules are re-registered into the engine at every
 * startup, so a pattern like that keeps wedging the server after a
 * restart — a permanent, self-inflicted denial of service.
 *
 * Static analysis of backtracking is hard; actually running the pattern is
 * not. This measures it against short adversarial payloads and rejects
 * anything already slow at trivial sizes.
 *
 * The catch-22 — running an untrusted regex to find out whether it hangs —
 * is handled twice over. First, probes escalate from a tiny payload upward
 * and bail the moment the budget is exceeded. Second — and this is the part
 * that actually holds — every probe executes in the sandbox worker
 * (regex-sandbox.ts) under a hard deadline. The original version ran probes
 * on the MAIN thread and checked Date.now() after each `.test()` returned:
 * a synchronous call cannot be interrupted from behind, and a pattern the
 * payload families did ignite blocked the probe itself for 43,380ms against
 * this 50ms budget. Now the worker is terminated mid-backtrack instead.
 *
 * This probe remains a deploy-time UX courtesy (reject obviously dangerous
 * patterns with a clear message before they are persisted), NOT the safety
 * boundary. Probing depends on guessing an igniting payload, which is not
 * possible in general — a 2026-08 fuel search failed to ignite `^(a|ab)+$` at
 * all. The boundary is the same sandbox deadline applied at every
 * evaluation in custom.ts.
 */

import { StartWaits } from '../start-waits.js';
import { cpuClockStepMs, sandboxedRegexTest } from './regex-sandbox.js';

/**
 * The longest pattern any caller may supply — a custom rule's `pattern`, or
 * a `pattern` inside a tool's JSON Schema. Lives here rather than with the
 * custom-rule factory because it is a fact about regex limits, and because
 * both consumers importing it from the factory would make a cycle.
 */
export const MAX_PATTERN_LENGTH = 1000;

/**
 * The CPU time a candidate pattern's matches may run across all probes, as
 * the sandbox worker reads it (regex-sandbox.ts), unrounded. Not wall-clock,
 * which counts OS scheduling: on a busy host a 1ms match can take 60ms of
 * wall time, and the original wall-clock budget rejected perfectly ordinary
 * patterns whenever the machine was loaded (every parallel test run
 * reproduced it). Nor the wall time inside the worker, which counts a host
 * taking the CPU from the worker in the middle of a match; nor each match
 * rounded up to a millisecond, which made twenty matches of a few
 * microseconds 20ms of the 50. Together the two refused `^[a-z]+$` on CI's
 * macOS runner, and told the author to fix it.
 */
const BUDGET_MS = 50;
/**
 * The step of the sandbox's CPU clock a probe allows for, in ms: the step
 * the clock was measured to move in (cpuClockStepMs) where one in each of a
 * probe's matches could come to its budget, else 0. A match of a few
 * microseconds can read a step, so a smaller one cannot by itself carry an
 * honest probe past the budget: CI's Linux runners read moves of about
 * 1 ms, and twenty of them are 20 ms.
 */
export function allowedClockStepMs(): number {
  const stepMs = cpuClockStepMs();
  return stepMs * PROBE_MATCHES_AT_MOST >= BUDGET_MS ? stepMs : 0;
}

/**
 * Whether what a probe's matches read, `readMs` in all, comes past its
 * budget, where the probe allows for a clock step of `stepMs`
 * (allowedClockStepMs). There each reading is a sample, up to a step from
 * what its match ran: the readings of n matches of microseconds that read
 * any time spread over about a step times the square root of n, and the
 * probe allows twice that. On a clock of 16 ms steps, nine readings of a
 * step (144 ms) are allowed and ten (160 ms) are not; under 18 busy
 * processes on 20 cores, no probe of ^[a-z]+$ of 1,000 read more than 3.
 * Where the step is 0, the budget is what was read.
 */
function pastBudget(readMs: number, readings: number, stepMs: number): boolean {
  return Math.round(readMs - 2 * stepMs * Math.sqrt(readings)) > BUDGET_MS;
}
/** Wall-clock ceiling per single probe call — the hang-killer, not the
 * meter. Generous so scheduling noise can never trip it; a genuinely
 * superlinear pattern burns through BUDGET_MS of measured time long before
 * this fires. */
const PROBE_WALL_DEADLINE_MS = 1000;
/**
 * A match stopped at a deadline shorter than this says nothing of the
 * pattern: its caller had too little time left to give it. At this or
 * longer, ten times the whole budget, a stop is the pattern's when the CPU
 * the process ran while the match was stopped (no less than the match ran)
 * takes the probe past its budget; short of that, the host did not run the
 * worker for it, and the pattern is not probed.
 */
const PROBE_SURE_MS = 500;
const PROBE_SIZES = [16, 32, 64, 128];
/** The alphabets every probe runs; a pattern with letters in it adds one of its own (probeAlphabets). */
const PROBE_ALPHABETS = ['a', ' ', 'a.', 'ab'];
/** The most matches one probe runs: each size on each alphabet. */
const PROBE_MATCHES_AT_MOST = PROBE_SIZES.length * (PROBE_ALPHABETS.length + 1);
/** Appended to every probe payload to force a failed match (backtracking
 * happens on failure). NUL beats a space here: space matches `\s` and
 * several probe alphabets contain it, which would let the match succeed
 * quickly instead of exploring alternatives. NOTE: this was previously a
 * literal 0x00 byte inside the string — invisible in review and enough to
 * make git treat the whole file as binary. Same behavior, now spelled out. */
const TERMINATOR = '\0';

/**
 * Characters that tend to maximise backtracking pressure for a given
 * pattern: the literals it mentions, plus generic filler. Feeding a
 * pattern its own alphabet is what makes the engine explore alternatives
 * rather than fail at the first character.
 */
function probeAlphabets(source: string): string[] {
  const literals = source.replace(/[^A-Za-z0-9 ._@-]/g, '');
  const fromPattern = [...new Set(literals)].join('').slice(0, 4);
  const alphabets = [...PROBE_ALPHABETS];
  if (fromPattern.length > 0) alphabets.unshift(fromPattern);
  return alphabets;
}

/**
 * Returns a human-readable reason when `source` shows superlinear
 * backtracking, null when it looks safe to deploy, or PROBE_NOT_RUN when the
 * sandbox could not run one of the probe's matches. Its matches together wait
 * for the worker as long as one may (start-waits.ts).
 */
export function regexBacktrackingBudgetExceeded(source: string, flags = ''): string | null | NoProbeAnswer {
  return probePattern(source, flags, () => PROBE_WALL_DEADLINE_MS, new StartWaits());
}

/**
 * No answer about the pattern: the probe was stopped, or not begun, because
 * its caller had no more time for it.
 */
export const NO_TIME_TO_PROBE = Symbol('no time to probe');

/**
 * No answer about the pattern, and none about the time its caller gave the
 * probe: the sandbox did not run one of its matches, its worker not started
 * on it in what was left of the waits (start-waits.ts), or stopped at its
 * deadline having run less than the budget; or the match threw.
 */
export const PROBE_NOT_RUN = Symbol('probe not run');

/** The probe's answers that say nothing of the pattern. */
export type NoProbeAnswer = typeof NO_TIME_TO_PROBE | typeof PROBE_NOT_RUN;

/** The waits of the work running in inOneWait, if any. */
let oneWait: StartWaits | undefined;

/**
 * Runs `work`, whose probes together wait for the sandbox's worker no longer
 * than one match may (start-waits.ts): once that is spent, every probe after
 * it ends at once with PROBE_NOT_RUN. A read of the stored rules runs in one
 * (custom-rule-store.ts), so a read on a host that starts no match, or
 * starts each one late, waits that long at most, whatever the file holds,
 * and the checks it did not make are made at the next read.
 */
export function inOneWait<T>(work: () => T): T {
  const outer = oneWait;
  oneWait = new StartWaits();
  try {
    return work();
  } finally {
    oneWait = outer;
  }
}

/**
 * The same probe inside what is left of a caller's own time. A caller that
 * meters the probe passes `charge`, and is charged for each match what it
 * ran in the worker, or all it was given when the deadline stopped it, or,
 * stopped while the host held the worker up (PROBE_SURE_MS), what it can
 * have run: never the wait for the worker to be scheduled or started, which
 * on a busy host is most of a match's wall time, unless the worker never
 * started the match and the sandbox gave up on it. A rule's match at
 * evaluation is charged what it ran or all it was given (custom.ts,
 * runSandboxed). `waits` is what the caller's matches may wait for the
 * worker in all; inside inOneWait, that work's waits stand in its place. A
 * match the sandbox did not run, or the host held up, ends the probe with
 * PROBE_NOT_RUN: what the matches before it found is not enough to pass the
 * pattern.
 */
export function probePattern(
  source: string,
  flags: string,
  leftMs: () => number,
  waits: StartWaits,
  charge?: (ms: number) => void,
): string | null | NoProbeAnswer {
  try {
    new RegExp(source, flags);
  } catch {
    // Syntax is validated separately and reported with a better message.
    return null;
  }

  let spentMs = 0;
  let readings = 0;
  for (const size of PROBE_SIZES) {
    for (const alphabet of probeAlphabets(source)) {
      const payload = alphabet.repeat(Math.ceil(size / alphabet.length)).slice(0, size) + TERMINATOR;
      // The wall deadline is only the hang-killer; the budget meters on the
      // CPU time the match ran, which neither a host slow to start the
      // worker nor one that takes the CPU from it mid-match adds to.
      const wallMs = Math.min(PROBE_WALL_DEADLINE_MS, leftMs());
      if (wallMs < 1) return NO_TIME_TO_PROBE;
      const asked = performance.now();
      const probeWaits = oneWait ?? waits;
      const outcome = sandboxedRegexTest(source, flags, payload, wallMs, probeWaits);
      // The clock step this probe allows for, known once the sandbox's worker has measured it.
      const stepMs = allowedClockStepMs();
      /*
       * What the matches read with this one, and how many read any time. A
       * match's reading is a sample where a step is allowed for, and cut to
       * its wall time would read low (matches of 5 ms read 1.6 ms on average,
       * measured on Windows); where none is, a reading past the match's wall
       * time is that wall time. A stop is read as the most it can have run.
       */
      const readMs = outcome.kind === 'match' ? (stepMs > 0 ? outcome.cpuMs : Math.min(outcome.cpuMs, outcome.ranMs)) : outcome.kind === 'timeout' ? outcome.cpuMs : 0;
      const read = readings + (readMs > 0 ? 1 : 0);
      const past = pastBudget(spentMs + readMs, read, stepMs);
      /*
       * Stopped at a deadline it was given in full, and the most it can have
       * run leaves the probe inside its budget: the host held the worker up,
       * and nothing is known of the pattern. It is charged what it can have
       * run, the rest being the host's, as a wait for the worker to start a
       * match is. As for a match the worker did not start, no other match of
       * this read, deploy or request waits on the host (start-waits.ts), and
       * what it was for says the host held a match up (heldUp).
       */
      const heldUp = outcome.kind === 'timeout' && wallMs >= PROBE_SURE_MS && !past;
      // A match the sandbox gave up on, its worker not started on it in the time it might wait, is charged that wait: no match ran.
      charge?.(heldUp ? outcome.cpuMs : outcome.kind === 'timeout' ? wallMs : outcome.kind === 'not_started' ? performance.now() - asked : outcome.ranMs);
      if (heldUp) {
        probeWaits.heldUp();
        return PROBE_NOT_RUN;
      }
      if (outcome.kind === 'not_started' || outcome.kind === 'error') return PROBE_NOT_RUN;
      if (outcome.kind === 'timeout' && wallMs < PROBE_SURE_MS) return NO_TIME_TO_PROBE;
      spentMs += readMs;
      readings = read;
      if (past) {
        const elapsed = Math.round(spentMs);
        return (
          `Regex pattern rejected: superlinear backtracking (still running after ${elapsed}ms ` +
          `on a ${size}-character input). safe-regex2 only catches exponential blowup, so ` +
          `polynomial patterns like a*a*a*a*a*b pass it while still hanging the server. ` +
          `Avoid adjacent unbounded quantifiers over overlapping character classes; bound them ` +
          `instead, e.g. \\s{0,8} rather than \\s*.`
        );
      }
    }
  }
  return null;
}
