/*
 * A verdict reached with checks left undone for want of time.
 *
 * What the evaluations of one request may spend on schemas and patterns, and
 * what they may wait for a busy host, is held to a total (schema-validator.ts,
 * schemaTimeForRequest; start-waits.ts). A trace scored once that is spent is
 * stored not checked, or checked in part, under the ruleset in force: a
 * verdict like any other by its ruleset hash, and one that making the checks
 * it left would complete. So the engine marks each row of it whose rule left
 * checks undone, on what is stored, whichever door scored the trace; and
 * evaluate_runs finishes the verdicts that carry the mark
 * (src/tools/evaluate-runs.ts), and no other.
 *
 * To finish a verdict is to run the rules of its marked rows, and nothing
 * else (engine.ts, finish). A check that was made is never made again: what
 * answered it may answer otherwise a second time (a judge), or have read what
 * only the first call had (what the caller expected, the runs before this
 * one). So every other row stays as it is stored, and the verdict is composed
 * again from the rows together. A marked row gives way only to one that leaves
 * less undone, and never the row of a rule that failed to anything but a
 * failure (rowAfter, below).
 *
 * Every repeat has to come nearer to an end. One that had the whole time to
 * itself, and would start no further on the next time, leaves the same checks
 * undone each time: the verdict is then FINAL. It stands as the ruleset's
 * verdict on the trace, and takes no later request's time. Two things keep a
 * verdict from that. The host's doing is not the trace's: one that waited for
 * a busy host as long as a request may is never final, even where its own
 * matches took part of the time. That covers every wait its time can have paid
 * for: a match is charged what it ran, and the one wait charged is that of a
 * match given up unstarted, after which nothing is left to wait
 * (StartWaits.gaveUp). And two kinds are final only the second time, once a
 * repeat with all its time leaves no row with fewer undone than before it. An
 * evaluation whose time went on work that a repeat does not do again starts
 * further on the next time: a rule that answered is not run again, and a
 * compiled schema is kept, unless every request is a new process. And a
 * pattern stopped at the time one match may take (rules/custom.ts,
 * REGEX_MATCH_BUDGET_MS) is most often one that backtracks, and can be an
 * honest one whose thread a busy host took off its core for that long: the
 * clock cannot tell the two, and running it again does.
 *
 * Nor may one trace keep the others from theirs. A schema's patterns are each
 * tried on some twenty texts before it is used, all or nothing, so on a host
 * slow enough one schema needs more starts than a request waits for, and the
 * trace that brings it uses up the waits of every call it comes first in. The
 * mark says so (heldUp), and evaluate_runs tries such a trace after the
 * others. It is on what is stored, so it holds from one process to the next.
 */
import type { EvalRuleResult, Unfinished } from '../types/eval.js';
import type { TimeAllowance } from './deadline.js';
import type { StartWaits } from './start-waits.js';
import { RUN_CHECKING_BUDGET_MS } from './schema-validator.js';

/** How the mark begins in the JSON a row is stored as. A quote inside a string is escaped there, so no text a row carries can look like it. */
export const UNFINISHED_AS_STORED = '"unfinished":{';

/** Less than this of the time gone on work that a repeat does not do again, and to have it back would not finish what the whole of it did not. */
const FURTHER_ON_MS = 100;

/** Whether an evaluation about to run its rules has the whole time one request may spend on checks still to spend. */
export function hasTheWholeTime(time: TimeAllowance): boolean {
  return time.countedLeftMs >= RUN_CHECKING_BUDGET_MS;
}

/** What an evaluation had for its checks, once every rule has run. */
export interface HadForChecks {
  time: TimeAllowance;
  /** What hasTheWholeTime said before the first rule. */
  whole: boolean;
  /** Of what it left undone, the patterns stopped at the time one match may take, and those not run after them. */
  stopped: number;
  /** How much of the time went on what a repeat does not do again: the rules that answered, and the schemas compiled for the others. */
  keptMs: number;
  /** It finishes a verdict that had all its time too, and no row of it leaves fewer undone. */
  noFurther: boolean;
  /** Whether its own matches take all that one request may wait for a busy host (usesUpTheWaits). */
  heldUp: boolean;
}

/**
 * Whether the matches of one evaluation take, on the host as it is, all that a
 * request may wait for matches to start. Told only by one that began with all
 * of it (`untouched`), and not where no match came to start, which says how the
 * host is and nothing of the trace; `known` is what an earlier one told.
 */
export function usesUpTheWaits(untouched: boolean, waits: StartWaits, known: boolean): boolean {
  if (!untouched || (waits.spent && !waits.spentOnStarts)) return known;
  return waits.spent;
}

/** Says on each marked row whether running its rule again can finish it. */
export function settleUnfinished(rows: readonly EvalRuleResult[], { time, whole, stopped, keptMs, noFurther, heldUp }: HadForChecks): void {
  const marked = rows.flatMap((row) => (row.unfinished === undefined ? [] : [row.unfinished]));
  if (marked.length === 0) return;
  const undone = marked.reduce((sum, mark) => sum + mark.undone, 0);
  // Where every one was a pattern stopped, each had the time a match may have, whatever the rest of the request spent.
  const hadItsTime = undone === stopped || (whole && !time.startWaits.spent);
  const final = hadItsTime && (noFurther || (stopped === 0 && keptMs < FURTHER_ON_MS));
  for (const mark of marked) {
    mark.whole = hadItsTime;
    mark.final = final;
    if (heldUp) mark.heldUp = true;
  }
}

/** Whether a stored row has checks left that running its rule again can make. */
export function isLeft(row: Pick<EvalRuleResult, 'unfinished'>): boolean {
  return row.unfinished !== undefined && !row.unfinished.final;
}

const failed = (row: EvalRuleResult): boolean => row.skipped !== true && !row.passed;

/** What a marked row is, once its rule has been run again. */
export interface RowAfter {
  row: EvalRuleResult;
  /** Less is undone in it than there was. */
  lessLeft: boolean;
  /** It says what is worth storing: less is undone, or its mark tells more of what a repeat can do. A row in other words alone does not, or a run would grow with each repeat on a busy host. */
  further: boolean;
}

/**
 * A marked row stands against what its rule answered when it was run again,
 * unless less is undone now. And whatever is: a failure gives way to a failure
 * only, and an answer to an answer. A call whose arguments were rejected may
 * be one the agent retried, and the retry one of the calls there was no time
 * for: scored at once with all its time, that run passes. The verdict that
 * said it failed has been read by then, and a repeat may add to what it says
 * and take nothing back.
 *
 * With as much undone and no answer either time, it says why there is none as
 * the later run found it: a pattern the host was too busy to start, and which
 * was then run and stopped, was stopped (`stoppedBy: 'pattern'`).
 *
 * The mark is the one it had, with what the later run tells: where that one
 * left nothing and is still not to be taken, no later run can finish the row.
 */
export function rowAfter(row: EvalRuleResult, again: EvalRuleResult): RowAfter {
  const [mark, then] = [row.unfinished!, again.unfinished];
  if ((then?.undone ?? 0) < mark.undone && (failed(row) ? failed(again) : row.skipped === true || again.skipped !== true)) return { row: again, lessLeft: true, further: true };
  const now: Unfinished = { undone: mark.undone, whole: mark.whole || then === undefined || then.whole, final: then === undefined || then.final, ...(then?.heldUp ? { heldUp: true } : {}) };
  const unanswered = row.skipped === true && again.skipped === true && then?.undone === mark.undone;
  return { row: { ...(unanswered ? again : row), unfinished: now }, lessLeft: false, further: now.whole !== mark.whole || now.final !== mark.final || now.heldUp !== mark.heldUp };
}

/** The same row, with nothing left in it that a repeat can make. */
export function withNothingLeft(row: EvalRuleResult): EvalRuleResult {
  return row.unfinished === undefined ? row : { ...row, unfinished: { ...row.unfinished, whole: true, final: true } };
}

/** What a verdict left undone for want of time, over all its rows; undefined when it left nothing, and for one stored before the mark existed. */
export function unfinishedOf(rows: ReadonlyArray<Pick<EvalRuleResult, 'unfinished'>>): Unfinished | undefined {
  const marked = rows.flatMap((row) => (row.unfinished === undefined ? [] : [row.unfinished]));
  if (marked.length === 0) return undefined;
  return {
    undone: marked.reduce((sum, mark) => sum + mark.undone, 0),
    whole: marked.every((mark) => mark.whole),
    final: marked.every((mark) => mark.final),
    ...(marked.some((mark) => mark.heldUp) ? { heldUp: true as const } : {}),
  };
}
