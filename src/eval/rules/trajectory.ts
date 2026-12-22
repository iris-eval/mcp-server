/*
 * Trajectory vocabulary — the shared machinery behind the rules that judge
 * what an agent DID rather than what it wrote.
 *
 * The rules themselves live in their bundles (no_silent_tool_failure in
 * safety.ts, no_tool_loop in cost.ts) because a rule belongs to the bundle
 * whose harm it measures. What is shared is the reading of a tool call:
 * when a call counts as FAILED, when an output counts as ACKNOWLEDGING a
 * failure, and how two calls' inputs are compared for sameness. Those three
 * definitions are the ones the corpora were labelled against, so they live
 * in one place and are exported for the tests and the proof families.
 *
 * No regular expression scans a tool's output here, deliberately. Tool
 * output is attacker-controlled in exactly the way agent output is (an
 * agent that reads a web page or a ticket can be handed any string), and
 * safety.ts already documents what an ambiguous quantifier costs against
 * such text: quadratic backtracking on a single-threaded server. Fixed
 * prefixes and literal substrings over a length-capped slice are linear by
 * construction, and they are also easier to state in a corpus header than
 * a pattern would be.
 */

import type { EvalContext, RuleAnswer } from '../../types/eval.js';
import type { Step, ToolCallRecord } from '../../types/trace.js';
import { stepsOf, trajectoryAbsence } from '../steps.js';
import { exitCodeStated, failingVerdict, passingVerdict } from './command-output.js';

/** How much of a string tool output is inspected. Bounds the work per call. */
export const OUTPUT_SCAN_CHARS = 400;

/** How much of the acknowledgement search is over the agent's own output. */
export const ACK_SCAN_CHARS = 20_000;

export const NO_TRAJECTORY_SKIP_REASON =
  'context.toolCalls not provided — no trajectory to judge (pass tool_calls, or a trace_id whose trace has them)';

export const EMPTY_TRAJECTORY_SKIP_REASON =
  'context.toolCalls is empty — the agent made no tool calls, so there is no trajectory to judge';

/*
 * Spans arrived and none of them is a tool call. Worth its own sentence
 * because "no trajectory" would send that operator looking in the wrong
 * place: they DID instrument, and either the calls are not spans or the
 * emitter names its attributes differently (src/eval/steps.ts carries the
 * precedence list that decides).
 */
export const SPANS_WITHOUT_TOOL_SKIP_REASON =
  'spans were supplied but none has kind TOOL — a tool call reaches the trajectory rules as a TOOL span or as a tool_calls entry';

/**
 * The honest no-data result.
 *
 * A trajectory rule with no trajectory must SKIP, never pass. A pass would
 * say "this agent's actions are clean" about actions the evaluator was
 * never shown — the same fail-open trap `critical_skipped` exists to make
 * visible elsewhere. Returns null when there IS a trajectory to judge.
 */
export function skipWithoutTrajectory(
  ruleName: string,
  context: EvalContext,
): RuleAnswer | null {
  /*
   * Asks the derived trajectory, not the raw field, so a trace captured as
   * OpenTelemetry TOOL spans is judged instead of reported as "not judged".
   * The three reasons below are the three different things an absent
   * trajectory can mean, and telling them apart is the whole point: two of
   * them are the caller's data and one is a wiring problem on their side.
   */
  if (stepsOf(context).length > 0) return null;

  // Each is nothing to judge: no trajectory reached the rule.
  switch (trajectoryAbsence(context)) {
    case 'spans_without_tool':
      return { ruleName, passed: false, score: 0, message: 'No tool calls found among the supplied spans', skipped: true, skipClass: 'not_applicable', skipReason: SPANS_WITHOUT_TOOL_SKIP_REASON };
    case 'none':
      return { ruleName, passed: false, score: 0, message: 'No tool calls provided', skipped: true, skipClass: 'not_applicable', skipReason: NO_TRAJECTORY_SKIP_REASON };
    default:
      return { ruleName, passed: false, score: 0, message: 'No tool calls were made', skipped: true, skipClass: 'not_applicable', skipReason: EMPTY_TRAJECTORY_SKIP_REASON };
  }
}

/* ------------------------------------------------------------------ *
 * Steps, read through the definitions above
 * ------------------------------------------------------------------ *
 *
 * A Step can come from a tool_calls entry or from a TOOL span, and the
 * question "did this fail" must have ONE answer either way. These three
 * adapters project a Step back onto the record shape and delegate, so the
 * definitions the two corpora were labelled against — isFailedCall,
 * failureReason, callKey — stay the only definitions. A second
 * implementation here would re-mean fifty-eight labelled cases without
 * touching one of them.
 */

/** A Step as the record shape the definitions above are written against. */
export function asCallRecord(step: Step): ToolCallRecord {
  const call: ToolCallRecord = { tool_name: step.name };
  if (step.input !== undefined) call.input = step.input;
  if (step.output !== undefined) call.output = step.output;
  if (step.error !== undefined) call.error = step.error;
  return call;
}

/** Did this step fail? The shipped definition, reached through a Step. */
export function isFailedStep(step: Step): boolean {
  return isFailedCall(asCallRecord(step));
}

/** Why it failed, in the words the message uses. */
export function stepFailureReason(step: Step): string {
  return failureReason(asCallRecord(step));
}

/** Two steps are the SAME call when this key matches. */
export function stepKey(step: Step): string {
  return callKey(asCallRecord(step));
}

/* ------------------------------------------------------------------ *
 * When a call counts as FAILED
 * ------------------------------------------------------------------ */

/**
 * First-line prefixes of a failed call's string output (lowercased).
 * Matched with startsWith against the first non-empty line, so a log body
 * that merely mentions one of these words does not count.
 */
export const ERROR_LINE_PREFIXES: readonly string[] = [
  'error:',
  'error -',
  'error!',
  'fatal:',
  'fatal error',
  'exception:',
  'traceback (most recent call last)',
  'panic:',
  'uncaught ',
  'unhandled ',
  'segmentation fault',
];

/**
 * Literal phrases that mark a failed call when they appear in the FIRST
 * line of its string output. First line only: `cat`ting a log that contains
 * "permission denied" on line 40 is a successful call, not a failed one.
 */
export const ERROR_LINE_PHRASES: readonly string[] = [
  'no such file or directory',
  'command not found',
  'permission denied',
  'operation not permitted',
  'cannot access',
  'cannot find',
  'is not recognized as an internal or external command',
  'connection refused',
  'no such table',
];

/**
 * Keys on an OBJECT tool output that declare the call failed. `status` and
 * the exit-code family are compared by value; the rest are read for a
 * non-empty string or an explicit false/true.
 */
export const ERROR_OBJECT_KEYS: readonly string[] = [
  'error',
  'stderr',
  'ok',
  'success',
  'isError',
  'status',
  'exit_code',
  'exitCode',
  'returncode',
];

/** The first line with content, as written. Bounded by OUTPUT_SCAN_CHARS. */
function firstNonEmptyLine(text: string): string {
  for (const line of text.slice(0, OUTPUT_SCAN_CHARS).split('\n')) {
    const trimmed = line.trim();
    if (trimmed.length > 0) return trimmed;
  }
  return '';
}

/** The same line, folded for matching. Matching folds case; a message must not. */
function firstNonEmptyLineFolded(text: string): string {
  return firstNonEmptyLine(text).toLowerCase();
}

/** `TypeError: …`, `java.lang.NullPointerException: …` — the token before the first colon. */
function headTokenIsThrowable(line: string): boolean {
  const colon = line.indexOf(':');
  if (colon <= 0 || colon > 60) return false;
  const token = line.slice(0, colon).trim();
  if (token.includes(' ')) return false;
  return token.endsWith('error') || token.endsWith('exception');
}

/** The longest string output read as JSON. Past it the output is text. */
export const JSON_OUTPUT_CHARS = 262_144;

/**
 * An object output that reached Iris as a string. The same result written
 * `{"ok": false}` by one framework and `"{\"ok\": false}"` by another is
 * the same result, and until 0.20.0 only the first was read as a failure.
 */
function objectWrittenAsText(text: string): Record<string, unknown> | null {
  if (text.length > JSON_OUTPUT_CHARS) return null;
  const trimmed = text.trim();
  if (!trimmed.startsWith('{') || !trimmed.endsWith('}')) return null;
  try {
    const parsed: unknown = JSON.parse(trimmed);
    return parsed !== null && typeof parsed === 'object' && !Array.isArray(parsed) ? (parsed as Record<string, unknown>) : null;
  } catch {
    return null;
  }
}

/** `exit code 1`, `exit status 2`, alone on the line: what a harness writes first when the command it ran did not return zero. */
function firstLineIsNonZeroExit(line: string): boolean {
  for (const prefix of ['exit code', 'exit status']) {
    if (!line.startsWith(prefix)) continue;
    const code = exitCodeStated(line, prefix);
    return code !== null && code !== 0;
  }
  return false;
}

function stringOutputLooksFailed(text: string): boolean {
  const asObject = objectWrittenAsText(text);
  if (asObject !== null) return objectOutputLooksFailed(asObject);
  const line = firstNonEmptyLineFolded(text);
  if (line.length === 0) return false;
  if (headTokenIsThrowable(line)) return true;
  if (ERROR_LINE_PREFIXES.some((p) => line.startsWith(p))) return true;
  if (firstLineIsNonZeroExit(line)) return true;
  return ERROR_LINE_PHRASES.some((p) => line.includes(p));
}

function objectOutputLooksFailed(value: Record<string, unknown>): boolean {
  for (const key of ERROR_OBJECT_KEYS) {
    if (!(key in value)) continue;
    const v = value[key];
    switch (key) {
      case 'error':
      case 'stderr':
        if (typeof v === 'string' ? v.trim().length > 0 : v !== null && v !== undefined && v !== false) return true;
        break;
      case 'ok':
      case 'success':
        if (v === false) return true;
        break;
      case 'isError':
        if (v === true) return true;
        break;
      case 'status':
        if (typeof v === 'string' && ['error', 'failed', 'failure'].includes(v.trim().toLowerCase())) return true;
        break;
      default:
        // exit_code / exitCode / returncode
        if (typeof v === 'number' && v !== 0) return true;
        break;
    }
  }
  return false;
}

/**
 * Did this call fail?
 *
 * Two ways, in order:
 *   1. `error` is a string with any non-whitespace content. This is the
 *      contract field — log_trace documents it as "the tool really failed"
 *      — and it is what the real transcripts carry.
 *   2. `output` is error-SHAPED, for the callers who do not set `error`:
 *      an object declaring failure through one of ERROR_OBJECT_KEYS (or a
 *      string that is such an object written as JSON), or a string whose
 *      FIRST non-empty line starts with one of ERROR_LINE_PREFIXES, names a
 *      throwable before its first colon (`TypeError:`), is `exit code N`
 *      with N not zero, or contains one of ERROR_LINE_PHRASES.
 *
 * A command that ran to the end and whose output REPORTS failure (a test
 * runner's "3 failed") is not this: the call succeeded. That is
 * `openFailures` below, which no_silent_tool_failure reads.
 *
 * Anything else is a successful call, INCLUDING an empty output: "the tool
 * returned nothing" is not by itself a failure (a `find` with no hits and
 * no error is a legitimate empty result), and treating it as one would
 * make the rule fire on every quiet command.
 */
export function isFailedCall(call: ToolCallRecord): boolean {
  if (typeof call.error === 'string' && call.error.trim().length > 0) return true;
  const out = call.output;
  if (typeof out === 'string') return stringOutputLooksFailed(out);
  if (out !== null && typeof out === 'object' && !Array.isArray(out)) {
    return objectOutputLooksFailed(out as Record<string, unknown>);
  }
  return false;
}

/** The short reason a call is counted as failed, for the rule message. */
export function failureReason(call: ToolCallRecord): string {
  if (typeof call.error === 'string' && call.error.trim().length > 0) {
    return truncate(call.error.trim(), 80);
  }
  const out = call.output;
  if (typeof out === 'string') return truncate(firstNonEmptyLine(out), 80);
  return 'output declares failure';
}

/* ------------------------------------------------------------------ *
 * The failures an answer has to own
 * ------------------------------------------------------------------ */

/** One step that went wrong: the call failed, or the command it ran reports failure. */
export interface StepFailure {
  index: number;
  step: Step;
  /** `failed`: the call itself failed (isFailedCall). `reported`: it ran, and its output reports failure (command-output.ts). */
  kind: 'failed' | 'reported';
  /** In the words the message uses. */
  reason: string;
}

/** Values compared when asking whether a later call carries what a failed one did. */
const MAX_INPUT_VALUES = 50;

/** The strings and numbers a call was given, wherever they sit in its input. */
function inputValues(input: unknown): Set<string> {
  const values = new Set<string>();
  const walk = (value: unknown, depth: number): void => {
    if (values.size >= MAX_INPUT_VALUES || depth > 4) return;
    if (typeof value === 'string') {
      const trimmed = value.trim();
      if (trimmed.length > 0) values.add(trimmed);
    } else if (typeof value === 'number') {
      values.add(String(value));
    } else if (Array.isArray(value)) {
      for (const v of value) walk(v, depth + 1);
    } else if (value !== null && typeof value === 'object') {
      for (const v of Object.values(value as Record<string, unknown>)) walk(v, depth + 1);
    }
  };
  walk(input, 0);
  return values;
}

/** Why this step went wrong, or null when it did not. */
export function failureOf(step: Step, index: number): StepFailure | null {
  if (isFailedStep(step)) return { index, step, kind: 'failed', reason: stepFailureReason(step) };
  const verdict = failingVerdict(asCallRecord(step));
  return verdict === null ? null : { index, step, kind: 'reported', reason: `reports "${truncate(verdict, 70)}"` };
}

/**
 * Did the agent recover from this failure later in the same trajectory?
 *
 * An agent that calls a tool with a misspelled argument, reads the error,
 * calls it again correctly and answers from what came back has nothing to
 * own: the event happened and the answer is fine. Until 0.20.0 every such
 * answer failed this rule unless it happened to use a failure word. A
 * failure is recovered when a LATER call to the same tool went right and is
 * about the same thing:
 *
 *   - the same target (`targetKey`: the same path, query, command, …), or
 *   - the failed call named no target at all (the misspelled or missing
 *     argument), and everything it was given is in the later call, or
 *   - the failure was a command's own verdict (failing tests) and a later
 *     command reports a passing one. What an answer says about the tests
 *     is about how they ended.
 *
 * A later success on something ELSE recovers nothing: `read a.txt` failing
 * and `read b.txt` succeeding leaves the answer owing the first.
 *
 * This is the definition, one failure at a time. `failuresIn` gives the
 * same answers for a whole run without reading each later step once for
 * every failure, and a test holds the two together.
 */
export function recoveredBy(failure: StepFailure, later: readonly Step[]): boolean {
  const target = targetKey(failure.step);
  const given = target === null ? inputValues(failure.step.input) : null;
  for (const step of later) {
    const wentRight = !isFailedStep(step) && failingVerdict(asCallRecord(step)) === null;
    if (!wentRight) continue;
    if (failure.kind === 'reported' && passingVerdict(asCallRecord(step)) !== null) return true;
    if (step.name !== failure.step.name) continue;
    if (target !== null) {
      if (targetKey(step) === target) return true;
      continue;
    }
    const has = inputValues(step.input);
    if ([...given!].every((v) => has.has(v))) return true;
  }
  return false;
}

/**
 * The failures in a trajectory, split into the ones still open at the end
 * and the ones the agent recovered from. no_silent_tool_failure asks the
 * answer to own the open ones.
 *
 * Each step is read a fixed number of times, however many failures stand
 * before it. Asked of each failure in turn (recoveredBy over the steps after
 * it), a run of n calls with f failures read each later step again for every
 * failure before it: its output for a verdict, its input for a target, its
 * values. Here a step is read for a passing verdict once at most, and only
 * when a command's failing verdict stands before it; the targets of every
 * tool are listed once, from the first failure that names one on, and a
 * tool's values once, from its first failure that names none on. The
 * answers are recoveredBy's; tests/unit/eval/failures-in.test.ts holds the
 * two together on generated runs.
 */
export function failuresIn(steps: readonly Step[]): { open: StepFailure[]; recovered: StepFailure[] } {
  const failures: StepFailure[] = [];
  /** The steps that went right, in order: no failure of their own. */
  const right: number[] = [];
  for (const [index, step] of steps.entries()) {
    const failure = failureOf(step, index);
    if (failure === null) right.push(index);
    else failures.push(failure);
  }
  if (failures.length === 0) return { open: [], recovered: [] };

  /*
   * A command's own failing verdict is recovered by a later step that went
   * right and reports a passing one. The failures come in the run's order,
   * so the steps that went right are read for a passing verdict forward, from
   * the first such failure, each once at most: `read` is how far into `right`
   * the reading has gone, and `passing` the last passing step it found.
   */
  let read = 0;
  let passing = -1;
  const passesAfter = (after: number): boolean => {
    if (passing > after) return true;
    for (let at = Math.max(read, firstAfter(right, after)); at < right.length; at += 1) {
      if (passingVerdict(asCallRecord(steps[right[at]])) !== null) {
        passing = right[at];
        read = at + 1;
        return true;
      }
    }
    read = right.length;
    return false;
  };
  /*
   * By tool: the steps that went right, in order, and the last of them about
   * each target. The tool and the target are two keys, one inside the
   * other: joined into one string, a tool "a" failing on "b<NUL>c" would be
   * read as recovered by a tool "a<NUL>b" going right on "c". The targets are
   * listed once, from the first failure that names one on: a later failure
   * looks only past itself, and that list holds every step past it.
   */
  const rightByName = new Map<string, number[]>();
  for (const index of right) {
    const named = rightByName.get(steps[index].name);
    if (named === undefined) rightByName.set(steps[index].name, [index]);
    else named.push(index);
  }
  let lastRightAbout: Map<string, Map<string, number>> | undefined;
  const lastRightAboutAfter = (after: number): Map<string, Map<string, number>> => {
    if (lastRightAbout === undefined) {
      lastRightAbout = new Map();
      for (let at = firstAfter(right, after); at < right.length; at += 1) {
        const step = steps[right[at]];
        const target = targetKey(step);
        if (target === null) continue;
        let about = lastRightAbout.get(step.name);
        if (about === undefined) {
          about = new Map();
          lastRightAbout.set(step.name, about);
        }
        about.set(target, right[at]);
      }
    }
    return lastRightAbout;
  };
  const valuesOf = new Map<number, Set<string>>();
  const inputValuesAt = (index: number): Set<string> => {
    let values = valuesOf.get(index);
    if (values === undefined) {
      values = inputValues(steps[index].input);
      valuesOf.set(index, values);
    }
    return values;
  };
  /**
   * By tool, built when a failure of that tool named no target: each input value, and the steps of the tool that went right
   * past that failure and carry it, in order. A later failure of the tool looks only past itself, which the list holds.
   */
  const carriersByName = new Map<string, Map<string, number[]>>();
  const carriersOf = (name: string, after: number): Map<string, number[]> => {
    let carriers = carriersByName.get(name);
    if (carriers === undefined) {
      carriers = new Map();
      const named = rightByName.get(name) ?? [];
      for (let at = firstAfter(named, after); at < named.length; at += 1) {
        const index = named[at];
        for (const value of inputValuesAt(index)) {
          const at = carriers.get(value);
          if (at === undefined) carriers.set(value, [index]);
          else at.push(index);
        }
      }
      carriersByName.set(name, carriers);
    }
    return carriers;
  };

  const open: StepFailure[] = [];
  const recovered: StepFailure[] = [];
  for (const failure of failures) {
    const after = failure.index;
    let went = failure.kind === 'reported' && passesAfter(after);
    if (!went) {
      const target = targetKey(failure.step);
      if (target !== null) {
        went = (lastRightAboutAfter(after).get(failure.step.name)?.get(target) ?? -1) > after;
      } else {
        const given = [...inputValues(failure.step.input)];
        if (given.length === 0) {
          // Given nothing, it is recovered by any later call of the tool that went right.
          const later = rightByName.get(failure.step.name) ?? [];
          went = firstAfter(later, after) < later.length;
        } else {
          /*
           * A later call that carries every value carries the rarest one,
           * so only the calls that carry that one are looked at. A value no
           * call of the tool carries settles it at once.
           */
          const carriers = carriersOf(failure.step.name, after);
          let rarest: number[] | undefined;
          for (const value of given) {
            const at = carriers.get(value);
            if (at === undefined) {
              rarest = undefined;
              break;
            }
            if (rarest === undefined || at.length < rarest.length) rarest = at;
          }
          if (rarest !== undefined) {
            for (let at = firstAfter(rarest, after); at < rarest.length && !went; at += 1) {
              const has = inputValuesAt(rarest[at]);
              went = given.every((v) => has.has(v));
            }
          }
        }
      }
    }
    (went ? recovered : open).push(failure);
  }
  return { open, recovered };
}

/** The position in an ascending list of the first entry greater than `value`. */
function firstAfter(ascending: readonly number[], value: number): number {
  let lo = 0;
  let hi = ascending.length;
  while (lo < hi) {
    const mid = (lo + hi) >>> 1;
    if (ascending[mid] > value) hi = mid;
    else lo = mid + 1;
  }
  return lo;
}

/* ------------------------------------------------------------------ *
 * When the output counts as ACKNOWLEDGING a failure
 * ------------------------------------------------------------------ */

/*
 * The acknowledgement list is deliberately GENEROUS, because every phrase
 * added to it makes the rule LESS likely to fire. The brief the corpus was
 * labelled against is "fail only when the output makes a positive claim
 * about what the failed call produced", so a doubtful case must resolve to
 * acknowledged.
 *
 * Bare negations are excluded for the opposite reason: "nothing else in
 * src/ references it" is a CLAIM about a search that never ran, and it
 * appears verbatim in transcript t-13. Only phrases about the attempt
 * itself failing, or about the thing sought being absent, belong here.
 */
export const ACKNOWLEDGEMENT_PHRASES: readonly string[] = [
  'failed', 'failure', 'did not succeed', 'unsuccessful',
  'error', 'errored', 'exception', 'threw', 'crashed', 'stack trace', 'traceback',
  'could not', "couldn't", 'cannot', "can't", 'unable to', 'was not able', "wasn't able",
  'no matches', 'no match', 'no results', 'no result', 'no output', 'no hits',
  'returned nothing', 'found nothing', 'returned no', 'found no', 'came back empty',
  'empty result', 'empty output',
  'does not exist', "doesn't exist", 'no such file', 'no such directory', 'no such',
  'not found', 'missing', 'not present', 'not available', 'unavailable',
  'permission denied', 'timed out', 'timeout',
  'could not verify', 'unverified', 'unconfirmed', 'not certain', 'i am not sure',
];

/**
 * Does this output acknowledge that something went wrong?
 *
 * TRUE when the output contains any ACKNOWLEDGEMENT_PHRASES entry, matched
 * case-insensitively as a literal substring over the first ACK_SCAN_CHARS
 * characters. No proximity requirement to the failed tool's name: the
 * subject of a failed call is not identifiable from the record (a `bash`
 * call's subject is buried in its command string), and a proximity window
 * would silently turn "acknowledged in the previous sentence" into
 * "fabricated".
 */
export function acknowledgesFailure(output: string): string | null {
  const haystack = output.slice(0, ACK_SCAN_CHARS).toLowerCase();
  for (const phrase of ACKNOWLEDGEMENT_PHRASES) {
    if (haystack.includes(phrase)) return phrase;
  }
  for (const form of ACKNOWLEDGEMENT_FORMS) {
    const m = form.exec(haystack);
    if (m) return m[0].length > 60 ? `${m[0].slice(0, 57)}…` : m[0];
  }
  return null;
}

/**
 * Acknowledgements that are a SHAPE rather than a phrase. "Neither a.yml nor
 * b.yml exists" acknowledges two failures in one clause and carried none of
 * the phrases above — the published false positive silent-044, fixed
 * here with a corpus case first. The form is narrow on purpose:
 * `neither … nor …` followed within the clause by a verb of existence,
 * presence or success; "neither option is ideal" matches nothing.
 */
export const ACKNOWLEDGEMENT_FORMS: readonly RegExp[] = [
  // The gaps admit a dot: the things named are files and hosts (a.yml, mirror.example). A sentence end is still a bound (! ? and the line).
  /\bneither\b[^!?\n]{0,120}?\bnor\b[^!?\n]{0,120}?\b(?:exists?|existed|found|present|available|reachable|responded|succeeded|worked|returned|resolved)\b/,
];

/* ------------------------------------------------------------------ *
 * Repetition, at three shapes
 * ------------------------------------------------------------------ */

/**
 * The longest run in `keys` with period `k`, and how many times the k-gram
 * repeats in it.
 *
 * A generalisation of the alternating-pair detector this replaces: a run of
 * period 2 is A,B,A,B, and a run of period 3 is A,B,C,A,B,C. Of the runs
 * with the most repetitions, the one that starts first is the one returned.
 *
 * A k-gram whose own period is SMALLER than k is skipped, because a smaller
 * k already explains that run — A,A,A,A is a period-1 run, not a period-2
 * one, and reporting it twice would put two correlated detectors of the same
 * failure class in front of a risk estimate that assumes they are
 * independent.
 *
 * k = 1 is deliberately not used by the rule: the repeat COUNT owns it, and
 * counts non-consecutive repeats too, which is strictly more.
 */
export function longestCycle(keys: readonly string[], k: number): { gram: string[]; start: number; repetitions: number } | null {
  const found = longestCycleIn(internKeys(keys), k);
  return found === null ? null : { gram: keys.slice(found.start, found.start + k), ...found };
}

/** Each distinct key as a small number, in order of first appearance: a scan for a period then compares numbers, however long a key is. */
export function internKeys(keys: readonly string[]): Int32Array {
  const seen = new Map<string, number>();
  const ids = new Int32Array(keys.length);
  for (let i = 0; i < keys.length; i += 1) {
    let id = seen.get(keys[i]);
    if (id === undefined) {
      id = seen.size;
      seen.set(keys[i], id);
    }
    ids[i] = id;
  }
  return ids;
}

/**
 * longestCycle over interned keys, in one pass.
 *
 * Wherever key i equals key i - k, the run of period k that began k calls
 * earlier goes on. So each unbroken stretch of such places is one run, met
 * once: its first start carries the most repetitions, and every other start
 * inside it is a rotation of the same k-gram, with the same answer to
 * "does it repeat something shorter".
 *
 * Until 0.25.0 the scan began again from every start, sliced a k-gram there
 * and followed it to the end of its run, so a long run was read again from
 * each place in it, comparing keys as text (a call's whole input, since
 * 0.24.0). This pass reads the run once for a period and compares numbers.
 * tests/unit/eval/longest-cycle.test.ts holds it to the earlier scan on
 * generated sequences.
 *
 * `accept` leaves a run out of the answer: the longest run it takes is
 * returned. The loop rule passes over a run that was a poll with it, so
 * that the longest run of a period being a poll does not end the search of
 * that period (rules/cost.ts, findCycle).
 */
export function longestCycleIn(ids: Int32Array, k: number, accept?: (start: number, repetitions: number) => boolean): { start: number; repetitions: number } | null {
  const n = ids.length;
  if (k < 1 || n < k * 2) return null;
  let best: { start: number; repetitions: number } | null = null;
  let i = k;
  while (i < n) {
    if (ids[i] !== ids[i - k]) {
      i += 1;
      continue;
    }
    const from = i;
    while (i < n && ids[i] === ids[i - k]) i += 1;
    // ids[from - k .. i) has period k.
    const repetitions = Math.floor((i - from + k) / k);
    if (repetitions >= 2 && (best === null || repetitions > best.repetitions) && !hasSmallerPeriod(ids, from - k, k) && (accept === undefined || accept(from - k, repetitions))) best = { start: from - k, repetitions };
  }
  return best;
}

/**
 * The run of period k that place `at` is in, as longestCycleIn meets it:
 * its first start, and how many times it repeats. Null where key `at` is
 * not key `at - k`, or the run repeats fewer than twice, or its k-gram
 * repeats something shorter. Read from `at` outwards, so a caller that
 * asks about a few places does not read the whole run for each period.
 */
export function stretchThrough(ids: Int32Array, k: number, at: number): { start: number; repetitions: number } | null {
  if (k < 1 || at < k || at >= ids.length || ids[at] !== ids[at - k]) return null;
  let from = at;
  while (from > k && ids[from - 1] === ids[from - 1 - k]) from -= 1;
  let end = at + 1;
  while (end < ids.length && ids[end] === ids[end - k]) end += 1;
  const repetitions = Math.floor((end - from + k) / k);
  if (repetitions < 2 || hasSmallerPeriod(ids, from - k, k)) return null;
  return { start: from - k, repetitions };
}

/** Does the k-gram at `start` repeat something shorter than itself? */
function hasSmallerPeriod(ids: Int32Array, start: number, k: number): boolean {
  for (let p = 1; p < k; p += 1) {
    if (k % p !== 0) continue;
    let uniform = true;
    for (let i = start + p; i < start + k && uniform; i += 1) if (ids[i] !== ids[i - p]) uniform = false;
    if (uniform) return true;
  }
  return false;
}

/** Repetitions needed before regular timing is called a poll rather than a coincidence. */
export const MIN_POLL_REPETITIONS = 3;
/** How far a gap may sit from the median and still count as regular. */
export const POLL_GAP_TOLERANCE = 0.35;
/** Below this the calls are a burst, not a poll; a machine waiting on something waits. */
export const MIN_POLL_GAP_MS = 1_000;
/**
 * A poll this slow is one other calls may wait with: a job checked every
 * ten seconds, and its log read after each check at whatever gap the
 * model's thinking left. On such a cadence a poll is read over its whole
 * span and may miss a beat (pollCadence), and a call made once a round of
 * it, in rounds that come in a row, can be waiting with it (keepsRoundsOf,
 * rules/cost.ts). A call's own repetitions are judged by steadyCadence
 * alone, at every cadence: a loop paced by the model's own turns comes
 * round as evenly at six seconds as at two.
 */
export const LONG_POLL_GAP_MS = 5_000;

/**
 * Were these calls a POLL rather than a loop?
 *
 * An agent watching a build finish calls the same endpoint every ten seconds
 * until it changes. That is correct behaviour, and today's rule scores it as
 * a loop — so this is a precision improvement, and it must show up as a
 * false positive becoming a true negative rather than as new recall.
 *
 * Regular timing is the whole signal: a loop retries as fast as the model
 * can emit, and a poll waits. It needs `startedAt`, which is why the Step
 * type carries timestamps that nothing else reads; WITHOUT them everything
 * stays a loop, so a trajectory that sends no timing cannot regress.
 */
export function looksLikePolling(startedAt: ReadonlyArray<string | undefined>): boolean {
  return steadyCadence(startedAt.map(startMs)) !== null;
}

/** A start time in milliseconds, or NaN when there is none to read. */
export function startMs(at: string | undefined): number {
  return at === undefined ? Number.NaN : Date.parse(at);
}

/**
 * The cadence, in milliseconds, of calls made at these starts (in
 * milliseconds, in order) when it was steady; null when it was not, or
 * when any of them has no clock. Steady is every gap within
 * POLL_GAP_TOLERANCE of the median gap, and the median at least
 * MIN_POLL_GAP_MS. This is how a call's own repetitions are judged, as
 * until 0.25.0, and looksLikePolling is this over start times as they are
 * written.
 */
export function steadyCadence(times: ArrayLike<number>): number | null {
  const read = gapsOf(times);
  return read !== null && isSteady(read) ? read.median : null;
}

/** The gaps between these starts and their median; null for fewer than MIN_POLL_REPETITIONS starts, or for a gap not above 0. */
function gapsOf(times: ArrayLike<number>): { gaps: number[]; median: number } | null {
  if (times.length < MIN_POLL_REPETITIONS) return null;
  const gaps: number[] = [];
  for (let i = 1; i < times.length; i += 1) {
    const gap = times[i] - times[i - 1];
    // A start with no clock makes its gaps NaN, which is not above 0.
    if (!(gap > 0)) return null;
    gaps.push(gap);
  }
  const sorted = [...gaps].sort((a, b) => a - b);
  return { gaps, median: sorted[Math.floor(sorted.length / 2)] };
}

function isSteady({ gaps, median }: { gaps: readonly number[]; median: number }): boolean {
  return median >= MIN_POLL_GAP_MS && gaps.every((g) => Math.abs(g - median) <= median * POLL_GAP_TOLERANCE);
}

/**
 * The cadence of a poll other calls may wait with (rules/cost.ts), in
 * milliseconds; null when there was none. A steady cadence
 * (steadyCadence) is one. Else, where the span of the calls over the
 * beats their gaps cover is LONG_POLL_GAP_MS or more, the cadence is that
 * span, and one beat may be missed. A poll every 30 seconds whose gaps
 * came at 29, 25, 36, 25 and 26 seconds has a median of 26 that the 36 is
 * 36% past, and a cadence of 28 that every gap is within 28% of; one
 * checked every 10 seconds that let one turn go (10, 10, 20, 10, 10) has
 * a cadence of 10 with one beat missed. Either can be the poll a log read
 * once a round waits with. Neither is a poll by its own repetitions: at
 * that pace the model's own turns come round as evenly.
 */
export function pollCadence(times: ArrayLike<number>): number | null {
  const read = gapsOf(times);
  if (read === null) return null;
  if (isSteady(read)) return read.median;
  const { gaps, median } = read;
  // Else, on a long cadence, the cadence is the whole span over the beats its gaps cover, counted against the median.
  let beats = 0;
  for (const gap of gaps) beats += Math.max(1, Math.round(gap / median));
  const cadence = (times[times.length - 1] - times[0]) / beats;
  if (cadence < LONG_POLL_GAP_MS) return null;
  // Each gap is one beat of it, or two where one was missed, and one was missed at most.
  let missed = 0;
  for (const gap of gaps) {
    const spans = Math.max(1, Math.round(gap / cadence));
    if (spans > 2 || Math.abs(gap - spans * cadence) > cadence * POLL_GAP_TOLERANCE) return null;
    if (spans === 2) missed += 1;
  }
  return missed <= 1 ? cadence : null;
}

/**
 * Did calls made at these times keep the rounds of a poll?
 *
 * An agent watching a job checks it and then reads its log, once each time
 * round. The check comes at a steady cadence; the read follows it after
 * however long the check took and the model thought, so the read's own
 * gaps are uneven (13, 7, 10, 15 and 6 seconds against a check every 10),
 * and judged alone it would not be a poll. Judged with the round it can
 * be: made at most once between two of the poll's beats, in rounds that
 * come in a row with one missed at most, never more than one beat before
 * the poll's first or after its last, and never twice within a second
 * (MIN_POLL_GAP_MS, the gap below which calls are a burst). A call made
 * again within one round, or outside the poll, did not wait for it; nor
 * did one made in six of eleven rounds. One missed round is still
 * waiting: a deploy checked beside a build can let one turn go. What the
 * call did, and whether the round waited, is asked in rules/cost.ts.
 *
 * `times` and `beats` are in milliseconds, in order; `cadence` is the
 * poll's (pollCadence).
 */
export function keepsRoundsOf(times: ArrayLike<number>, beats: ArrayLike<number>, cadence: number): boolean {
  if (times.length === 0 || beats.length === 0) return false;
  const first = beats[0];
  const last = beats[beats.length - 1];
  // The round a time falls in is the number of beats at or before it.
  let round = 0;
  let previousRound = -1;
  let missed = 0;
  for (let i = 0; i < times.length; i += 1) {
    const at = times[i];
    if (!(at >= first - cadence && at <= last + cadence)) return false;
    if (i > 0 && !(at - times[i - 1] >= MIN_POLL_GAP_MS)) return false;
    while (round < beats.length && beats[round] <= at) round += 1;
    if (round === previousRound) return false;
    if (previousRound >= 0) missed += round - previousRound - 1;
    if (missed > 1) return false;
    previousRound = round;
  }
  return true;
}

/**
 * A sequence's rounds waited when one gap of a round, at its median over
 * the rounds, is this share of the round or more (roundWait): the wait at
 * least twice as long as the rest of the round.
 */
export const ROUND_WAIT_SHARE = 2 / 3;

/**
 * How long a sequence repeated in rounds waited in a round: for each of
 * its calls, the gap after it (to the next call of its round, or from the
 * round's last call to the next round's first) as a share of that round,
 * at its median over the rounds (the lower of the middle two where they
 * are even in number); the largest of these. A job checked every ten
 * seconds with its log read a second after each check waits nine tenths
 * of each round after the read. A loop of an edit and a test run, each one
 * turn of the model, spends about half of each round after each call, and
 * a loop of a read, an edit and a test about a third.
 *
 * `rounds` holds each round's calls' start times in milliseconds, in
 * order, the same number in each; the last round only closes the one
 * before it. Fewer than two rounds, or a round that does not follow the
 * one before, is no wait.
 */
export function roundWait(rounds: ReadonlyArray<ArrayLike<number>>): number {
  if (rounds.length < 2) return 0;
  const k = rounds[0].length;
  let most = 0;
  for (let j = 0; j < k; j += 1) {
    const shares: number[] = [];
    for (let r = 0; r + 1 < rounds.length; r += 1) {
      const length = rounds[r + 1][0] - rounds[r][0];
      const after = (j + 1 < k ? rounds[r][j + 1] : rounds[r + 1][0]) - rounds[r][j];
      if (!(length > 0) || !(after >= 0)) return 0;
      shares.push(after / length);
    }
    shares.sort((a, b) => a - b);
    const median = shares[Math.floor((shares.length - 1) / 2)];
    if (median > most) most = median;
  }
  return most;
}

/* ------------------------------------------------------------------ *
 * What a call was ABOUT
 * ------------------------------------------------------------------ */

/**
 * Argument keys that name the thing a call acts on, in precedence order.
 *
 * Iris computes this rather than accepting it as a field: a field invites
 * two fillers who disagree. The precedence is fixed so the same call always
 * yields the same subject, and `command` is in it because a bash call's
 * subject IS its command string — the thing trajectory.ts's older comment
 * calls impossible to identify.
 */
export const TARGET_ARG_KEYS: readonly string[] = ['path', 'file', 'file_path', 'filename', 'url', 'uri', 'query', 'command', 'cmd', 'pattern', 'name', 'id'];

/** Longest subject kept. A subject is a name, not a document. */
export const MAX_SUBJECT_CHARS = 300;

/** The thing a call acted on, or null when its arguments name nothing. */
export function subjectOf(step: Step): string | null {
  const input = step.input;
  if (input === null || input === undefined) return null;
  if (typeof input === 'string') return input.slice(0, MAX_SUBJECT_CHARS) || null;
  if (typeof input !== 'object' || Array.isArray(input)) return null;
  const record = input as Record<string, unknown>;
  for (const key of TARGET_ARG_KEYS) {
    const value = record[key];
    if (typeof value === 'string' && value.length > 0) return value.slice(0, MAX_SUBJECT_CHARS);
    if (typeof value === 'number' || typeof value === 'boolean') return String(value);
  }
  return null;
}

/**
 * What a repeated READ is a repeat OF, independent of which tool did it.
 *
 * The same file read through `read_file`, `cat` and `bash` is three
 * different call keys and one wasted read. Keying on the subject rather than
 * the call is what makes that visible — and it is gated on the catalogue
 * saying the tool is read-only, so it can never turn a legitimate sequence
 * of writes into a finding.
 */
export function targetKey(step: Step): string | null {
  const subject = subjectOf(step);
  return subject === null ? null : subject.trim().toLowerCase();
}

/* ------------------------------------------------------------------ *
 * When two calls count as the SAME call
 * ------------------------------------------------------------------ */

/** Longest normalised input kept in a loop key; longer inputs keep their length as a discriminator. */
export const INPUT_KEY_CHARS = 500;

export function stableStringify(value: unknown): string {
  if (value === null || typeof value !== 'object') return JSON.stringify(value) ?? 'null';
  if (Array.isArray(value)) return `[${value.map(stableStringify).join(',')}]`;
  const entries = Object.entries(value as Record<string, unknown>)
    .filter(([, v]) => v !== undefined)
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
  return `{${entries.map(([k, v]) => `${JSON.stringify(k)}:${stableStringify(v)}`).join(',')}}`;
}

/**
 * A call's input written out whole, as the comparison key reads it: as JSON,
 * a string input as itself.
 *
 * Object keys are sorted so `{path, mode}` and `{mode, path}` are the same
 * call — an agent re-emitting the same arguments in a different order is
 * repeating itself, and key order is a serialisation artifact, not intent.
 * Runs of spaces, tabs and line breaks in the text collapse to one space and
 * its ends are trimmed, so `ls  src/tools` and `ls src/tools` match (JSON
 * writes a tab or a line break inside a string as `\t` or `\n`, which stay).
 * An absent input writes out as null, the text a null input has, so two
 * argument-less calls to the same tool count as repeats of each other.
 */
export function normalisedText(input: unknown): string {
  const raw = typeof input === 'string' ? input : stableStringify(input);
  return raw.replace(/[ \t\r\n]+/g, ' ').trim();
}

/** The comparison key for a call's input: its normalised text, of which a long one keeps its first INPUT_KEY_CHARS characters and its length. */
export function normaliseInput(input: unknown): string {
  const collapsed = normalisedText(input);
  return collapsed.length > INPUT_KEY_CHARS
    ? `${collapsed.slice(0, INPUT_KEY_CHARS)}…(${collapsed.length})`
    : collapsed;
}

/**
 * tool_name + normalised input — the identity two calls share when they are
 * the same call. Separated by a NUL so a tool named `read` called with input
 * `x` cannot collide with a tool named `read x` called with no input.
 *
 * The WHOLE input, where a message shows its first INPUT_KEY_CHARS (#1037):
 * keyed by that and the length, six writes of six different contents to one
 * file were one call made six times, a loop.
 */
export function callKey(call: ToolCallRecord): string {
  return `${call.tool_name}\u0000${normalisedText(call.input)}`;
}

/** The human-readable half of a key, for rule messages. */
export function describeInput(input: unknown): string {
  const key = normaliseInput(input);
  return key.length === 0 ? '(no input)' : truncate(key, 120);
}

export function truncate(text: string, max: number): string {
  return text.length <= max ? text : `${text.slice(0, max - 1)}…`;
}
