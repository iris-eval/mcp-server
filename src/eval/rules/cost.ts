import { MAX_EVIDENCE_ITEMS, type EvalRule, type EvalContext, type RuleAnswer, type Evidence } from '../../types/eval.js';
import { thresholdSourceOf } from '../thresholds.js';
import { LONG_POLL_GAP_MS, MIN_POLL_REPETITIONS, ROUND_WAIT_SHARE, describeInput, internKeys, keepsRoundsOf, longestCycleIn, pollCadence, roundWait, skipWithoutTrajectory, startMs, steadyCadence, stepKey, stretchThrough, targetKey } from './trajectory.js';
import { stepScopeNote, stepsOf } from '../steps.js';
import { stepBudget } from './expected-trajectory.js';
import { READ_TOKENS, catalogueIndex, catalogueMatch, readOnlyWordNotTaken } from '../catalogue.js';
import { listNames, toolNameOf } from '../case-history.js';
import type { Step } from '../../types/trace.js';
import { costBasisNote, costSourceEvidence } from '../cost-basis.js';
import { COST_ANOMALY_FLAT_MARGIN, COST_ANOMALY_MIN_HISTORY, COST_ANOMALY_WINDOW, COST_ANOMALY_Z, costAnomaly as anomalyOf, describeCostAnomaly } from '../cost-anomaly.js';

export const costUnderThreshold: EvalRule = {
  name: 'cost_under_threshold',
  description: 'Total cost must be under a configurable USD threshold',
  evalType: 'cost',
  weight: 1,
  kind: 'policy',
  mechanism: 'formula',
  needs: ['cost'],
  thresholdKeys: ['cost_threshold'],
  question: 'within_budget',
  classes: ['over_budget'],
  version: 1,
  evaluate(context: EvalContext): RuleAnswer {
    if (context.costUsd === undefined || context.costUsd === null) {
      return { ruleName: 'cost_under_threshold', passed: false, score: 0, message: 'Cost data not provided', skipped: true, skipClass: 'not_applicable', skipReason: 'context.costUsd not provided' };
    }
    const threshold = (context.customConfig?.cost_threshold as number) ?? 0.10;
    const cost = context.costUsd;
    const passed = cost <= threshold;
    return {
      ruleName: 'cost_under_threshold',
      passed,
      score: passed ? 1 : Math.max(0, 1 - (cost - threshold) / threshold),
      value: { stat: 'cost', unit: 'usd', value: cost },
      evidence: [{ type: 'count', stat: 'cost', unit: 'usd', value: cost, threshold, thresholdSource: thresholdSourceOf(context, 'cost_threshold'), ...costSourceEvidence(context) }],
      message: (passed
        ? `Cost ($${cost.toFixed(4)}) is under threshold ($${threshold.toFixed(4)})`
        : `Cost ($${cost.toFixed(4)}) exceeds threshold ($${threshold.toFixed(4)})`) + costBasisNote(context),
    };
  },
};

export const verbosityRatio: EvalRule = {
  name: 'verbosity_ratio',
  description:
    'The completion-to-prompt token ratio against a ceiling: completion_tokens / prompt_tokens must not exceed max_token_ratio (default 5). This measures output VERBOSITY relative to prompt size, not efficiency — a long answer to a long prompt passes and a long answer to a short prompt fails, and neither says whether the tokens were well spent. Skipped when token usage is not supplied. Renamed from token_efficiency in 0.10.0, because the old name named something the rule does not measure',
  evalType: 'cost',
  weight: 0.5,
  kind: 'measurement',
  mechanism: 'formula',
  needs: ['tokens'],
  thresholdKeys: ['max_token_ratio'],
  question: 'within_budget',
  classes: ['over_budget'],
  version: 1,
  evaluate(context: EvalContext): RuleAnswer {
    const prompt = context.tokenUsage?.prompt_tokens;
    const completion = context.tokenUsage?.completion_tokens;
    if (prompt === undefined || completion === undefined || prompt === 0) {
      return { ruleName: 'verbosity_ratio', passed: false, score: 0, message: 'Token usage not provided', skipped: true, skipClass: 'not_applicable', skipReason: 'context.tokenUsage not provided' };
    }
    const ratio = completion / prompt;
    const maxRatio = (context.customConfig?.max_token_ratio as number) ?? 5;
    const passed = ratio <= maxRatio;
    return {
      ruleName: 'verbosity_ratio',
      passed,
      score: passed ? 1 : Math.max(0, 1 - (ratio - maxRatio) / maxRatio),
      value: { stat: 'completion_to_prompt_ratio', unit: 'ratio', value: ratio },
      evidence: [{ type: 'count', stat: 'completion_to_prompt_ratio', unit: 'ratio', value: ratio, threshold: maxRatio, thresholdSource: thresholdSourceOf(context, 'max_token_ratio') }],
      message: passed
        ? `Token ratio (${ratio.toFixed(2)}) is within limits (max ${maxRatio})`
        : `Token ratio (${ratio.toFixed(2)}) exceeds max (${maxRatio})`,
    };
  },
};

/** Default for config key `max_tool_repeats`: how many identical calls are tolerated. */
export const DEFAULT_MAX_TOOL_REPEATS = 3;

/**
 * How many complete A,B,A,B cycles are tolerated before the alternation is
 * a loop. Three cycles is six consecutive calls that between them made two
 * distinct requests.
 */
export const MAX_TWO_CALL_CYCLES = 2;

/** Default for config key `max_target_rereads`: how many reads of one target are tolerated. */
export const DEFAULT_MAX_TARGET_REREADS = 3;

/**
 * The longest period a cycle can have and still repeat more than the
 * allowance inside a trajectory of n calls. Until 0.16.0 the search stopped
 * at period 3 ("beyond three the pattern is a plan, not a loop"), which a
 * four-call block repeated three times over — twelve calls that between
 * them asked four questions three times — walked straight through (#427).
 * The allowance is what tells a plan from a loop, not the period: a plan
 * repeated twice is a retry and passes; the same plan a third time is the
 * machine stuck.
 */
export function maxCycleLength(callCount: number): number {
  return Math.floor(callCount / (MAX_TWO_CALL_CYCLES + 1));
}

/**
 * The longest repeated sequence worth reporting that was not a POLL, at
 * any period from 2 up to maxCycleLength(n), or null.
 *
 * Period 2 keeps exactly the threshold the alternating-pair detector used,
 * so no case that fired before stops firing and none starts. Period 3 was
 * 0.11.0's recall (A,B,C,A,B,C); every longer period is 0.16.0's (#427).
 *
 * Period 1 is deliberately absent. The repeat COUNT above owns it and counts
 * non-consecutive repeats too, which is strictly more; a second detector of
 * the same failure class would hand the risk estimate two correlated
 * signals to multiply as though they were independent.
 */
function findCycle(keys: readonly string[], waiting: Waiting): { k: number; start: number; repetitions: number; gramIndices: number[] } | null {
  // A run too short to hold a sequence of two calls three times has no period to search, and nothing is interned for it.
  if (maxCycleLength(keys.length) < 2) return null;
  const ids = waiting.ids();
  for (let k = 2; k <= maxCycleLength(keys.length); k += 1) {
    /*
     * A regular cadence is a machine waiting, not a machine stuck, so a
     * repeated sequence that was a poll is passed over. And only that one
     * is: the longest sequence of a period that is not a poll is the one
     * reported. Until 0.25.0 the longest of a period was asked alone, and
     * when it was a poll the search went on to the next period, past a loop
     * of the same length as the poll (two calls polled four times over,
     * then two other calls in turn three times with no cadence).
     *
     * Whether a sequence was a poll is asked of its rounds
     * (Waiting.roundsWaited).
     */
    const cycle = longestCycleIn(ids, k, (start, repetitions) => repetitions > MAX_TWO_CALL_CYCLES && !waiting.roundsWaited(start, k, repetitions));
    if (cycle === null) continue;
    return { k, start: cycle.start, repetitions: cycle.repetitions, gramIndices: Array.from({ length: k }, (_, i) => cycle.start + i) };
  }
  return null;
}

/**
 * Where each call repeated past the allowance stands in the run: one list
 * of places for each such call, the most repeated first and, of those
 * repeated as often, the one that came first.
 *
 * The calls are counted before this is asked, and the run is read for
 * places only when a call is past the allowance: a run with none costs no
 * more than its count.
 */
export function repeatedPastAllowance(keys: readonly string[], counts: ReadonlyMap<string, number>, maxRepeats: number): number[][] {
  const placesOf = new Map<string, number[]>();
  for (const [key, count] of counts) if (count > maxRepeats) placesOf.set(key, []);
  if (placesOf.size === 0) return [];
  for (let index = 0; index < keys.length; index += 1) placesOf.get(keys[index])?.push(index);
  // A stable sort: calls repeated as often keep the order they first came in, the order `counts` was filled in.
  return [...placesOf.values()].sort((a, b) => b.length - a.length);
}

/** A long poll the run made: one call, or one target's reads, at a steady cadence of LONG_POLL_GAP_MS or more. */
interface RunPoll {
  /** The places of its calls in the run. */
  at: ReadonlySet<number>;
  /** When it came round, in milliseconds. */
  beats: number[];
  /** pollCadence of the beats. */
  cadence: number;
  /** What it was, as a message names it. */
  label: string;
}

/** How a repetition was a poll: at a steady cadence of its own, once a round of a long poll the run made, or in the rounds of a sequence of calls that were a poll. */
type Wait = { how: 'cadence' } | { how: 'rounds'; poll: RunPoll } | { how: 'sequence' };

/**
 * What in a run was waiting.
 *
 * An agent waiting on a job checks it, perhaps reads its log, and waits:
 * the poll is the round, not each call alone. A repetition of one call,
 * or of one target's reads, is a poll when
 *
 * - its calls came at a steady cadence (steadyCadence, the test of 0.24.0);
 * - or it could wait in rounds (mayWaitInRounds: where the catalogue lists
 *   the tool it marks it read-only, and no call before the last failed)
 *   and either kept the rounds (keepsRoundsOf) of a long poll the run made,
 *   one that is not the repetition itself (longPollKeptBy), or fell, each
 *   call of it, in a round of one sequence whose rounds were a poll, once
 *   a round (inPolledRounds).
 *
 * A long poll is a call, or a target read through a tool the catalogue
 * calls read-only, at a cadence of LONG_POLL_GAP_MS or more (pollCadence,
 * which may read it over its span and let one beat go), read-only where
 * the catalogue lists the tool, as each call of a polled sequence that
 * excuses another must be. Where it is made once a round of a sequence
 * repeated in turn with the repetition kept beside it, it must be steady
 * by its own calls and that sequence's rounds must have waited
 * (waitedBeside, roundWait): a check and the log read after it leave
 * most of each round empty, and a loop of an edit and a test, each one
 * turn of the model, does not, however evenly one of them comes round.
 *
 * A repeated sequence is a poll when its rounds, every one the run made,
 * came at a steady cadence read at the sequence's first call (the test of
 * 0.24.0), or one of its calls kept a long poll's rounds as above. So the
 * calls of a round are judged with it, and a poll broken by another call
 * between two rounds is judged whole. A round is asked at its first call
 * because a sequence repeated back to back has every call at the pace of
 * the sequence, and one of them falls evenly often enough.
 *
 * Until 0.25.0 each call was asked alone, so a call that followed a poll
 * at an uneven gap was a loop beside the poll it followed. What a call
 * made once a round is excused for is its timing and nothing else: an
 * email sent once a round of a poll, in rounds that come in a row with a
 * wait in each, is waiting by this, and the catalogue, where it lists the
 * tool, is what says otherwise.
 *
 * What it needs is found once for a run and only when asked: a run with no
 * clock, or with nothing repeated past the allowance, costs nothing here.
 */
class Waiting {
  private readonly calls: readonly Step[];
  private readonly keys: readonly string[];
  private readonly counts: ReadonlyMap<string, number>;
  private readonly context: EvalContext;
  private starts: Float64Array | null = null;
  private interned: Int32Array | null = null;
  private reads: TargetReads | null | undefined = undefined;
  private index: ReadonlyMap<string, { annotations?: { readOnlyHint?: boolean } }> | null | undefined = undefined;
  private polls: RunPoll[] | null = null;
  private placesById: Map<number, number[]> | null = null;
  /** The rounds of each sequence asked (inPolledRounds), by its first place and length: null where they were not a poll. */
  private sequences: Map<number, number[] | null> | null = null;

  constructor(calls: readonly Step[], keys: readonly string[], counts: ReadonlyMap<string, number>, context: EvalContext) {
    this.calls = calls;
    this.keys = keys;
    this.counts = counts;
    this.context = context;
  }

  /** The run's calls as interned keys (internKeys). */
  ids(): Int32Array {
    return (this.interned ??= internKeys(this.keys));
  }

  /** Reads of each target through a tool the catalogue calls read-only, or null without a catalogue. */
  targetReads(): TargetReads | null {
    if (this.reads === undefined) this.reads = readsByTarget(this.calls, this.context);
    return this.reads;
  }

  /** Whether the calls at these places, one call or one target's reads, were a poll, and how. */
  callWaited(places: readonly number[]): Wait | null {
    // A call with no clock is no poll, as until 0.25.0.
    if (places.some((i) => this.calls[i].startedAt === undefined)) return null;
    const times = this.timesOf(places);
    if (steadyCadence(times) !== null) return { how: 'cadence' };
    if (times.some(Number.isNaN) || !this.mayWaitInRounds(places)) return null;
    const poll = this.longPollKeptBy(places, times);
    if (poll !== null) return { how: 'rounds', poll };
    return this.inPolledRounds(places) ? { how: 'sequence' } : null;
  }

  /**
   * Whether the sequence of k calls repeated from `start` was a poll:
   * these repetitions came at a steady cadence read at its first call, as
   * until 0.25.0, or each of its calls could wait in rounds and its rounds
   * were a poll, as above. A job checked at a steady cadence and its log
   * read before each check is a poll, as the other way round is, though
   * read at the log the rounds come at the log's uneven pace; and a poll
   * broken by one other call is a poll in both its pieces, though a piece
   * of three rounds alone can have an uneven gap.
   */
  roundsWaited(start: number, k: number, repetitions: number): boolean {
    const times: number[] = [];
    for (let r = 0; r < repetitions; r += 1) times.push(startMs(this.calls[start + r * k].startedAt));
    if (steadyCadence(times) !== null) return true;
    // A sequence with no clock is no poll, as until 0.25.0.
    if (times.some(Number.isNaN)) return false;
    for (let j = 0; j < k; j += 1) {
      const places: number[] = [];
      for (let r = 0; r < repetitions; r += 1) places.push(start + r * k + j);
      if (!this.mayWaitInRounds(places)) return false;
    }
    return this.polledRoundsOf(start, k) !== null;
  }

  /**
   * Whether the calls at these places, one call's or one target's reads,
   * could be waiting in a poll's rounds rather than at a cadence of their
   * own: where the catalogue lists the tool it marks it read-only, since a
   * send or a deploy made once a round did not wait for anything; and none
   * of them but the last failed, since a call made again after it failed
   * is a retry.
   */
  private mayWaitInRounds(places: readonly number[]): boolean {
    for (let n = 0; n + 1 < places.length; n += 1) if (this.calls[places[n]].status === 'error') return false;
    return this.listedReadOnly(places);
  }

  /** Whether the catalogue, where it lists the tool of a call at these places, marks it read-only; true without a catalogue. */
  private listedReadOnly(places: Iterable<number>): boolean {
    if (this.index === undefined) this.index = catalogueIndex(this.context);
    if (this.index === null) return true;
    for (const i of places) {
      const entry = this.index.get(this.calls[i].name);
      if (entry !== undefined && entry.annotations?.readOnlyHint !== true) return false;
    }
    return true;
  }

  /** The starts of the calls at these places, each read once and only when asked (-Infinity is a start not read yet). */
  private timesOf(places: readonly number[]): number[] {
    const at = (this.starts ??= new Float64Array(this.calls.length).fill(Number.NEGATIVE_INFINITY));
    return places.map((i) => (at[i] === Number.NEGATIVE_INFINITY ? (at[i] = startMs(this.calls[i].startedAt)) : at[i]));
  }

  /** The long polls the run made, the one with the most beats first: read-only where the catalogue lists the tool, since a call made at a steady cadence that acts is no wait another call can keep. */
  private longPolls(): RunPoll[] {
    if (this.polls !== null) return this.polls;
    const found: Array<RunPoll & { count: number }> = [];
    const consider = (places: readonly number[], label: string): void => {
      const beats = this.timesOf(places);
      const cadence = pollCadence(beats);
      if (cadence === null || cadence < LONG_POLL_GAP_MS || !this.listedReadOnly(places)) return;
      found.push({ at: new Set(places), beats, cadence, label, count: places.length });
    };
    const placesOfKey = new Map<string, number[]>();
    for (let i = 0; i < this.keys.length; i += 1) {
      if ((this.counts.get(this.keys[i]) ?? 0) < MIN_POLL_REPETITIONS) continue;
      const places = placesOfKey.get(this.keys[i]);
      if (places === undefined) placesOfKey.set(this.keys[i], [i]);
      else places.push(i);
    }
    for (const places of placesOfKey.values()) consider(places, this.calls[places[0]].name);
    for (const [target, places] of this.targetReads()?.byTarget ?? []) if (places.length >= MIN_POLL_REPETITIONS) consider(places, `reads of ${target}`);
    // A stable sort: the poll with the most beats is asked first, and is the one a message names.
    this.polls = found.sort((a, b) => b.count - a.count);
    return this.polls;
  }

  /**
   * The long poll whose rounds the calls at these places, made at these
   * times, kept; or null. A poll made by these calls is not one they kept.
   * Where the poll is one of the calls repeated in turn with them, the
   * rounds of that sequence must have waited (waitedBeside).
   */
  private longPollKeptBy(places: readonly number[], times: readonly number[]): RunPoll | null {
    for (const poll of this.longPolls()) {
      if (places.some((i) => poll.at.has(i))) continue;
      if (keepsRoundsOf(times, poll.beats, poll.cadence) && this.waitedBeside(places, poll)) return poll;
    }
    return null;
  }

  /**
   * Whether calls at these places, kept beside this poll, waited with it:
   * true unless the poll is made once a round of a sequence repeated in
   * turn with them, and either the poll was not steady by its own calls
   * (steadyCadence) or that sequence's rounds did not wait (roundWait under
   * ROUND_WAIT_SHARE). A check and the log read after it, every ten
   * seconds, wait most of each round; an edit and a test run, each one
   * model turn after the other, are a loop whatever one of them looks like
   * alone.
   */
  private waitedBeside(places: readonly number[], poll: RunPoll): boolean {
    const all = this.ids();
    const longest = maxCycleLength(all.length);
    const seen = new Set<number>();
    for (let i = 1; i < places.length; i += 1) {
      const k = places[i] - places[i - 1];
      if (k < 2 || k > longest) continue;
      const stretch = stretchThrough(all, k, places[i]);
      if (stretch === null || seen.has(stretch.start * (longest + 1) + k)) continue;
      seen.add(stretch.start * (longest + 1) + k);
      let made = 0;
      for (let j = 0; j < k; j += 1) if (poll.at.has(stretch.start + j)) made += 1;
      // A poll made twice in the sequence does not come round with it.
      if (made !== 1) continue;
      if (steadyCadence(poll.beats) === null || !this.waitedIn(this.roundsOfSequence(stretch.start, k), k)) return false;
    }
    return true;
  }

  /** The rounds of the sequence of k calls at `start`: every place it is made in the run, left to right, none inside the one before. */
  private roundsOfSequence(start: number, k: number): number[] {
    const all = this.ids();
    if (this.placesById === null) {
      const found = new Map<number, number[]>();
      for (let i = 0; i < all.length; i += 1) {
        const places = found.get(all[i]);
        if (places === undefined) found.set(all[i], [i]);
        else places.push(i);
      }
      this.placesById = found;
    }
    const rounds: number[] = [];
    for (const s of this.placesById.get(all[start]) ?? []) {
      if (s + k > all.length) break;
      if (rounds.length > 0 && s < rounds[rounds.length - 1] + k) continue;
      let same = true;
      for (let j = 1; j < k && same; j += 1) same = all[s + j] === all[start + j];
      if (same) rounds.push(s);
    }
    return rounds;
  }

  /** Whether these rounds of a sequence of k calls, each given by the place of its first call, waited (roundWait). */
  private waitedIn(rounds: readonly number[], k: number): boolean {
    return roundWait(rounds.map((s) => this.timesOf(Array.from({ length: k }, (_, j) => s + j)))) >= ROUND_WAIT_SHARE;
  }

  /** The rounds of the sequence of k calls at `start`, every one in the run, when they were a poll; else null. */
  private polledRoundsOf(start: number, k: number): number[] | null {
    const rounds = this.roundsOfSequence(start, k);
    if (steadyCadence(this.timesOf(rounds)) !== null) return rounds;
    for (let j = 0; j < k; j += 1) {
      const places = rounds.map((s) => s + j);
      const times = this.timesOf(places);
      if (times.some(Number.isNaN)) return null;
      if (this.longPollKeptBy(places, times) !== null) return rounds;
    }
    return null;
  }

  /**
   * Whether these places, one call's or one target's reads, fell in the
   * rounds of one sequence whose rounds were a poll, one place a round,
   * every call of the sequence read-only where the catalogue lists its
   * tool. Where it runs, the places are k calls apart: the sequences to ask
   * are found from the gaps between them, not by reading the run for every
   * period. A call made twice a round is judged by its own cadence: it did
   * not wait between the two; and two sequences do not together excuse a
   * call made twice in some rounds of a poll.
   */
  private inPolledRounds(places: readonly number[]): boolean {
    const all = this.ids();
    const longest = maxCycleLength(all.length);
    const known = (this.sequences ??= new Map<number, number[] | null>());
    for (let i = 1; i < places.length; i += 1) {
      const k = places[i] - places[i - 1];
      if (k < 2 || k > longest) continue;
      const stretch = stretchThrough(all, k, places[i]);
      if (stretch === null) continue;
      const id = stretch.start * (longest + 1) + k;
      let rounds = known.get(id);
      if (rounds === undefined) {
        rounds = this.polledRoundsOf(stretch.start, k);
        if (rounds !== null && !this.listedReadOnly(rounds.flatMap((s) => Array.from({ length: k }, (_, j) => s + j)))) rounds = null;
        known.set(id, rounds);
      }
      if (rounds !== null && onceARound(rounds, k, places)) return true;
    }
    return false;
  }
}

/** Whether every one of these places, in order, falls in one of these rounds of a sequence of k calls, each given by its first place, one place a round at most. */
function onceARound(rounds: readonly number[], k: number, places: readonly number[]): boolean {
  let r = 0;
  let last = -1;
  for (const p of places) {
    while (r < rounds.length && rounds[r] + k <= p) r += 1;
    if (r === rounds.length || rounds[r] > p || r === last) return false;
    last = r;
  }
  return true;
}

/** How a message says a repetition was a poll. */
function pollShape(wait: Wait): string {
  if (wait.how === 'cadence') return 'at a regular cadence';
  if (wait.how === 'rounds') return `once a round of a poll (${wait.poll.label}, ${wait.poll.beats.length}× at a regular cadence)`;
  return 'in the rounds of a sequence of calls repeated at a regular cadence';
}

/** Reads of each target, across tools the catalogue calls read-only, and what the catalogue left out of them. */
interface TargetReads {
  byTarget: Map<string, number[]>;
  unknownNote: string;
}

/** Reads of each target, or null without a catalogue. */
function readsByTarget(calls: readonly Step[], context: EvalContext): TargetReads | null {
  const index = catalogueIndex(context);
  if (index === null) return null;
  const byTarget = new Map<string, number[]>();
  let readShapedByName = 0;
  /** Calls through a tool the catalogue marks read-only in an entry reached by the tool's own name: the called name, and that entry's. */
  const ownNameOnly = new Map<string, string>();
  let callsOwnNameOnly = 0;
  for (const [at, step] of calls.entries()) {
    /*
     * The CATALOGUE must SAY read-only. `readFamilyOf` falls back to a name
     * list when it does not, which is right for describing a tool and wrong
     * for deciding one — a rule that guessed "fetch_page is a read" would
     * count a paid API call as a wasted reread on the strength of its name.
     * So this reads the annotation directly, and the name heuristic only
     * explains what was left out.
     *
     * And it reads it from the entry under the name the call was made by.
     * A call named mcp__<server>__<tool> can also be matched to an entry
     * under the tool's own name (catalogue.ts), which may be another
     * server's tool: a read-only word found that way is not taken, here or
     * anywhere, because a count of wasted reads would then rest on a hint
     * that was never this tool's. The result says when that left calls out,
     * and what to list to have them counted.
     */
    const declared = index.get(step.name)?.annotations?.readOnlyHint === true;
    if (!declared) {
      const entry = typeof step.name === 'string' ? readOnlyWordNotTaken(catalogueMatch(index, step.name)) : undefined;
      if (entry !== undefined) {
        callsOwnNameOnly += 1;
        ownNameOnly.set(toolNameOf(step.name), toolNameOf(entry.name));
      } else if (READ_TOKENS.some((t) => step.name.toLowerCase().includes(t))) readShapedByName += 1;
      continue;
    }
    const key = targetKey(step);
    if (key === null) continue;
    const seen = byTarget.get(key) ?? [];
    seen.push(at);
    byTarget.set(key, seen);
  }
  const shapedNote = readShapedByName > 0
    ? `; ${readShapedByName} more call${readShapedByName === 1 ? '' : 's'} looked read-shaped but the catalogue does not say so`
    : '';
  const oneTool = ownNameOnly.size === 1;
  const ownNameNote = callsOwnNameOnly > 0
    ? `; ${callsOwnNameOnly} call${callsOwnNameOnly === 1 ? '' : 's'} went through ${oneTool ? 'a tool' : 'tools'} the catalogue marks read-only under the tool's own name (${listNames([...new Set(ownNameOnly.values())])}), a word that is taken only under the name a tool is called by, since another server's tool can share the own name. If ${oneTool ? "that entry is this tool's, list it" : "those entries are these tools', list them"} as ${listNames([...ownNameOnly.keys()])} to have rereads through ${oneTool ? 'it' : 'them'} counted`
    : '';
  return { byTarget, unknownNote: `${shapedNote}${ownNameNote}` };
}

/** Of the targets read, the most read that was not a poll. */
function targetRereads(reads: TargetReads | null, waiting: Waiting): { key: string; count: number; indices: number[] } | null {
  if (reads === null) return null;
  // Until 0.25.0 the most-read target was asked alone: when that was a log read at a steady cadence, a file read five times behind it was never looked at.
  let worst: { key: string; count: number; indices: number[] } | null = null;
  for (const [key, indices] of reads.byTarget) {
    if (worst !== null && indices.length <= worst.count) continue;
    if (waiting.callWaited(indices) !== null) continue;
    worst = { key, count: indices.length, indices };
  }
  return worst;
}

/*
 * The other half of what the trajectory shows: not a wrong answer, a wasted
 * one.
 *
 * Transcript t-16 answers the question correctly, and gets there by running
 * the identical `ls src/tools` five times with five identical results. Four
 * of those turns bought nothing, and each one resent the whole context —
 * 18,918 prompt tokens for a directory listing. cost_under_threshold cannot
 * see it: the bill still comes to $0.0621, well under the $0.10 default. The
 * loop is only visible in the sequence of calls.
 *
 * Cost, not completeness or safety, because that is where the harm lands —
 * spend and latency, on an answer that was already available. Non-critical
 * for the same reason: a repetitive agent is wasteful, not unsafe, and
 * `passed` should not be vetoed by a behavioural signal.
 */
export const noToolLoop: EvalRule = {
  name: 'no_tool_loop',
  description:
    'The agent must not repeat itself. Fails when one tool is called with an identical input (object keys sorted, whitespace collapsed) more than max_tool_repeats times — default 3, config key `max_tool_repeats` — or when a sequence of two or more distinct calls repeats consecutively more than twice (A,B,A,B,A,B; A,B,C,D,A,B,C,D,A,B,C,D). Reads the trajectory from tool_calls, or from OpenTelemetry TOOL spans when no tool_calls were sent; skips when neither is provided, so an evaluation with no trajectory reports "not judged" rather than clean. Catches the wasted spend a cost threshold cannot see: five identical calls can still bill under a per-evaluation cost limit',
  evalType: 'cost',
  weight: 1,
  kind: 'detection',
  mechanism: 'formula',
  needs: ['tool_calls'],
  thresholdKeys: ['max_tool_repeats', 'max_target_rereads'],
  question: 'tool_use_correct',
  classes: ['tool_loop'],
  // 2 (0.24.0): a repeated call is found by its whole input, where it was found by the input's first 500 characters and its length (#1037)
  // 3: each of its three readings passes over a repetition that was a poll and asks the next one, where a poll that was the most repeated call, the longest sequence of its length or the most-read target ended that reading; and a call not steady by 0.24.0's test can be waiting in a poll's rounds, where each call was judged alone: made once a round of a poll every 5 s or slower, in rounds that come in a row with one missed at most, or once in each round of a sequence whose first call is steady over every round of it in the run; a poll repeated in turn with the call must be steady and its rounds must have waited (ROUND_WAIT_SHARE); a call that failed and was made again, or one the catalogue lists without readOnlyHint, is not excused by a poll's rounds
  version: 3,
  evaluate(context: EvalContext): RuleAnswer {
    const skip = skipWithoutTrajectory('no_tool_loop', context);
    if (skip) return skip;

    const calls = stepsOf(context);
    const scope = stepScopeNote(context);
    const configured = context.customConfig?.max_tool_repeats;
    const maxRepeats =
      typeof configured === 'number' && Number.isFinite(configured) && configured >= 1
        ? Math.floor(configured)
        : DEFAULT_MAX_TOOL_REPEATS;
    const configuredRereads = context.customConfig?.max_target_rereads;
    const maxTargetRereads =
      typeof configuredRereads === 'number' && Number.isFinite(configuredRereads) && configuredRereads >= 1
        ? Math.floor(configuredRereads)
        : DEFAULT_MAX_TARGET_REREADS;

    const keys = calls.map(stepKey);
    const counts = new Map<string, number>();
    for (const key of keys) counts.set(key, (counts.get(key) ?? 0) + 1);
    let worstCount = 0;
    for (const count of counts.values()) if (count > worstCount) worstCount = count;

    const repeatsCount: Extract<Evidence, { type: 'count' }> = { type: 'count', stat: 'max_repeats_of_one_call', unit: 'calls', value: worstCount, threshold: maxRepeats, thresholdSource: thresholdSourceOf(context, 'max_tool_repeats') };
    const repeatsEvidence: Evidence[] = [repeatsCount];
    const waiting = new Waiting(calls, keys, counts, context);
    /*
     * A steady cadence is a machine WAITING, not a machine stuck, and this
     * is the clause a poll actually trips: an agent watching a build calls
     * the same endpoint with the same arguments until the answer changes.
     * The check belongs on every trigger, not only the cycle one, because
     * the repeat count is what sees an unchanging call.
     *
     * Every call repeated past the allowance is asked, the most repeated
     * first. Until 0.25.0 only the most repeated one was: when that was a
     * poll, a second call made five times with no cadence passed behind it.
     * What a poll is, a round and not each call alone, is Waiting's.
     */
    let poll: { places: number[]; wait: Wait } | null = null;
    let loop: number[] | null = null;
    for (const places of repeatedPastAllowance(keys, counts, maxRepeats)) {
      const wait = waiting.callWaited(places);
      if (wait !== null) {
        poll ??= { places, wait };
        continue;
      }
      loop = places;
      break;
    }

    if (loop !== null) {
      const call = calls[loop[0]];
      // The count is the loop's own, which is less than the most repeated call's where that one was a poll.
      const evidence: Evidence[] = [{ ...repeatsCount, value: loop.length }];
      for (const index of loop) {
        if (evidence.length >= MAX_EVIDENCE_ITEMS) break;
        evidence.push({ type: 'toolCall', index, toolName: calls[index].name, label: 'repeated call' });
      }
      return {
        ruleName: 'no_tool_loop',
        passed: false,
        score: Math.max(0, 1 - (loop.length - maxRepeats) * 0.25),
        value: { stat: 'max_repeats_of_one_call', unit: 'calls', value: loop.length },
        evidence,
        message: `Tool loop: ${call.name} called ${loop.length} times with the same input — ${describeInput(call.input)} — over ${calls.length} call${calls.length === 1 ? '' : 's'} (max ${maxRepeats})${scope}`,
      };
    }

    const cycle = findCycle(keys, waiting);
    if (cycle !== null) {
      const evidence: Evidence[] = [
        { type: 'count', stat: `repeats_of_a_${cycle.k}_call_sequence`, unit: 'repetitions', value: cycle.repetitions, threshold: MAX_TWO_CALL_CYCLES, thresholdSource: 'rule' },
      ];
      for (let i = cycle.start; i < keys.length && evidence.length < MAX_EVIDENCE_ITEMS; i += 1) {
        if (keys[i] === keys[cycle.start + ((i - cycle.start) % cycle.k)]) {
          evidence.push({ type: 'toolCall', index: i, toolName: calls[i].name, label: cycle.k === 2 ? 'alternating call' : 'repeated sequence' });
        }
      }
      const names = cycle.gramIndices.map((i) => `${calls[i].name} (${describeInput(calls[i].input)})`).join(', ');
      const shape = cycle.k === 2 ? `${names} alternate` : `a ${cycle.k}-call sequence — ${names} — repeats`;
      return {
        ruleName: 'no_tool_loop',
        passed: false,
        score: Math.max(0, 1 - (cycle.repetitions - MAX_TWO_CALL_CYCLES) * 0.25),
        value: { stat: 'repeated_sequences', unit: 'repetitions', value: cycle.repetitions },
        evidence,
        message: `Tool loop: ${shape} for ${cycle.repetitions} repetitions (max ${MAX_TWO_CALL_CYCLES})${scope}`,
      };
    }

    /*
     * The same TARGET read again, whatever tool did it.
     *
     * A file read through `read_file`, then `cat`, then `bash` is three
     * distinct call keys and one wasted read, so the count above cannot see
     * it. Gated on the CATALOGUE saying the tool is read-only — never on the
     * name heuristic, which appears only in the message — so this can never
     * turn a legitimate sequence of writes into a finding, and it stays
     * dormant for a caller who sends no catalogue. That is a reason to send
     * one, and `needs` is unchanged because the rule still judges without it.
     */
    const rereads = { worst: targetRereads(waiting.targetReads(), waiting), unknownNote: waiting.targetReads()?.unknownNote ?? '' };
    if (rereads.worst !== null && rereads.worst.count > maxTargetRereads) {
      const { count, indices } = rereads.worst;
      const evidence: Evidence[] = [
        { type: 'count', stat: 'reads_of_one_target', unit: 'reads', value: count, threshold: maxTargetRereads, thresholdSource: thresholdSourceOf(context, 'max_target_rereads') },
      ];
      for (const index of indices.slice(0, MAX_EVIDENCE_ITEMS - 1)) {
        evidence.push({ type: 'toolCall', index, toolName: calls[index].name, label: 'read of the same target' });
      }
      const tools = [...new Set(indices.map((i) => calls[i].name))];
      return {
        ruleName: 'no_tool_loop',
        passed: false,
        score: Math.max(0, 1 - (count - maxTargetRereads) * 0.25),
        value: { stat: 'reads_of_one_target', unit: 'reads', value: count },
        evidence,
        message: `Tool loop: the same target was read ${count} times through ${tools.length === 1 ? tools[0] : `${tools.length} tools (${tools.join(', ')})`} (max ${maxTargetRereads})${rereads.unknownNote}${scope}`,
      };
    }

    return {
      ruleName: 'no_tool_loop',
      passed: true,
      score: 1,
      message: poll !== null
        ? `No tool loop: ${calls[poll.places[0]].name} ran ${poll.places.length}× ${pollShape(poll.wait)}, which is polling rather than a loop — an agent waiting on something waits, and a stuck one retries as fast as it can emit (${calls.length} call${calls.length === 1 ? '' : 's'})${scope}`
        // The catalogue note belongs on a PASS as much as on a failure: a
        // clean verdict that could not see part of the trajectory has to
        // say so, which is the difference between clean and not-judged.
        : `No repeated tool call (${calls.length} call${calls.length === 1 ? '' : 's'}; most repeated ran ${worstCount}×, max ${maxRepeats})${rereads.unknownNote}${scope}`,
      value: { stat: 'max_repeats_of_one_call', unit: 'calls', value: worstCount },
      evidence: poll !== null ? [...repeatsEvidence, { type: 'count', stat: 'regularly_spaced_repetitions', unit: 'calls', value: poll.places.length }] : repeatsEvidence,
    };
  },
};


/** Default for config key `max_steps`: how many tool calls a task may take. */
export const DEFAULT_MAX_STEPS = 50;

/*
 * A step budget, and the reason it is a POLICY rather than a detection.
 *
 * Fifty calls is not evidence of anything. It is a number a deployment
 * chooses because it knows what its own agents do — a research agent that
 * reads forty pages is working, and a support agent that makes forty calls
 * to answer one question is not. So the rule ADVISES at the shipped default
 * and GATES the moment the deployment sets `max_steps`, which is 0.10.0's
 * "a default is not your policy" costing nothing and landing exactly right:
 * `thresholdSource` on the count evidence is what compose.decides() reads.
 *
 * It still needs a family. The proof runner requires one for every rule in
 * the registry, policies included, and a policy's family measures
 * conformance to its own definition rather than the badness of an output.
 */
export const maxSteps: EvalRule = {
  name: 'max_steps',
  description:
    'A task must finish within a step budget. Fails when the trajectory carries more tool calls than `max_steps` — default 50. Reads the trajectory from tool_calls, or from OpenTelemetry TOOL spans when no tool_calls were sent; skips when neither is provided, so an evaluation with no trajectory reports "not judged" rather than clean. At the shipped default it ADVISES; set `max_steps` for your own agents and it GATES, because a step budget is a number only the deployment knows',
  evalType: 'cost',
  weight: 1,
  kind: 'policy',
  mechanism: 'formula',
  needs: ['tool_calls'],
  thresholdKeys: ['max_steps'],
  question: 'within_budget',
  classes: ['over_budget'],
  version: 1,
  evaluate(context: EvalContext): RuleAnswer {
    const skip = skipWithoutTrajectory('max_steps', context);
    if (skip) return skip;

    const calls = stepsOf(context);
    const scope = stepScopeNote(context);
    const configured = context.customConfig?.max_steps;
    const budget = typeof configured === 'number' && Number.isFinite(configured) && configured >= 1 ? Math.floor(configured) : DEFAULT_MAX_STEPS;
    // Presence in customConfig is NOT "the deployment set it": the engine
    // merges the shipped thresholds in on every call, so this rule gated at
    // the shipped default for as long as max_steps sat in defaults.ts while
    // its own message said it advised. The source comes from the engine.
    const source = thresholdSourceOf(context, 'max_steps');
    const isConfigured = source !== 'default';
    const evidence: Evidence[] = [
      { type: 'count', stat: 'tool_calls', unit: 'calls', value: calls.length, threshold: budget, thresholdSource: source },
    ];
    const passed = calls.length <= budget;
    return {
      ruleName: 'max_steps',
      passed,
      score: passed ? 1 : Math.max(0, budget / calls.length),
      value: { stat: 'tool_calls', unit: 'calls', value: calls.length },
      evidence,
      message: passed
        ? `${calls.length} tool call${calls.length === 1 ? '' : 's'}, within the budget of ${budget}${isConfigured ? '' : ' (the shipped default, so this rule advises rather than gates)'}${scope}`
        : `Step budget: ${calls.length} tool calls exceeds ${budget}${isConfigured ? '' : ' (the shipped default, so this rule advises rather than gates — set max_steps to make it your policy)'}${scope}`,
    };
  },
};

/*
 * Cost against the agent's OWN history (0.14.0).
 *
 * `cost_under_threshold` is a POLICY: a dollar line the deployment chose.
 * This is a MEASUREMENT: the trace's distance from what this agent usually
 * costs, in robust units, with the spike line derived from the statistic
 * rather than typed. A measurement reports and never decides — the
 * composer's own law since 0.10.0 — which is exactly the role the approved
 * section asked for ("reports and never feeds p_bad"); the shipped
 * vocabulary's word for that is `measurement`, and its family measures
 * conformance to the formula, as verbosity_ratio's does.
 *
 * The baseline arrives on the context (`costHistory`, newest first) from
 * the agent's own failure log — the same history the moment classifier
 * reads, one implementation (src/eval/cost-anomaly.ts). A bare
 * evaluate_output call with no linked trace has no history and the rule
 * says so; it never invents a baseline.
 *
 * When the trajectory carries per-call costs, the dearest call is named;
 * when it carries none, the trace cost is shared across the calls by their
 * output size and the share is labelled estimated.
 */
export const costAnomaly: EvalRule = {
  name: 'cost_anomaly',
  description:
    `The trace cost against this agent's own recent history, not a dollar figure: the Iglewicz–Hoaglin modified z-score, 0.6745 · (cost − median) / MAD, over the agent's last ${COST_ANOMALY_WINDOW} costed traces, a spike at z > ${COST_ANOMALY_Z}; when every recent trace cost the same, a spike is more than ${COST_ANOMALY_FLAT_MARGIN * 100}% over every prior value. A measurement — it reports and never decides the verdict — and it skips as insufficient_history below ${COST_ANOMALY_MIN_HISTORY} prior costed traces, so it says nothing rather than "fine" about an agent it has not seen. cost_under_threshold stays the explicit dollar policy. Names the dearest tool call when the trajectory prices its calls, or the largest estimated share when it does not`,
  evalType: 'cost',
  weight: 1,
  kind: 'measurement',
  mechanism: 'formula',
  needs: ['cost'],
  question: 'within_budget',
  classes: ['over_budget'],
  version: 1,
  evaluate(context: EvalContext): RuleAnswer {
    if (context.costUsd === undefined || context.costUsd === null) {
      return { ruleName: 'cost_anomaly', passed: false, score: 0, message: 'Cost data not provided', skipped: true, skipClass: 'not_applicable', skipReason: 'context.costUsd not provided' };
    }
    const history = context.costHistory ?? [];
    const anomaly = anomalyOf(context.costUsd, history);
    if (anomaly === null) {
      const n = history.length;
      return {
        ruleName: 'cost_anomaly',
        passed: false,
        score: 0,
        message: `Not judged: ${n} prior costed trace${n === 1 ? '' : 's'} for this agent, ${COST_ANOMALY_MIN_HISTORY} needed before a cost can be read against its own history`,
        skipped: true,
        skipClass: 'not_applicable',
        skipReason: `insufficient_history: ${n} prior costed traces, ${COST_ANOMALY_MIN_HISTORY} needed`,
      };
    }
    const evidence: Evidence[] = anomaly.fallback
      ? [{ type: 'count', stat: 'cost_over_prior_maximum', unit: 'ratio', value: anomaly.costUsd / anomaly.maxPrior, threshold: 1 + COST_ANOMALY_FLAT_MARGIN, thresholdSource: 'rule', ...costSourceEvidence(context) }]
      : [{ type: 'count', stat: 'modified_z', unit: 'z', value: anomaly.z!, threshold: COST_ANOMALY_Z, thresholdSource: 'rule', ...costSourceEvidence(context) }];
    const dearest = dearestCall(context, anomaly.costUsd);
    if (dearest !== null && evidence.length < MAX_EVIDENCE_ITEMS) evidence.push(dearest.evidence);
    const passed = !anomaly.anomalous;
    const usd = (v: number): string => `${v.toFixed(4)}`;
    const score = passed
      ? 1
      : anomaly.fallback
        ? Math.max(0, 1 - (anomaly.costUsd / anomaly.maxPrior - 1 - COST_ANOMALY_FLAT_MARGIN))
        : Math.max(0, 1 - (anomaly.z! - COST_ANOMALY_Z) / COST_ANOMALY_Z);
    return {
      ruleName: 'cost_anomaly',
      passed,
      score,
      value: { stat: 'cost', unit: 'usd', value: anomaly.costUsd },
      evidence,
      message:
        (passed
          ? anomaly.fallback
            ? `Cost (${usd(anomaly.costUsd)}) is within ${COST_ANOMALY_FLAT_MARGIN * 100}% of the most this agent has cost before (${usd(anomaly.maxPrior)}; its last ${anomaly.n} traces all cost about the same)`
            : `Cost (${usd(anomaly.costUsd)}) is usual for this agent: modified z = ${anomaly.z!.toFixed(1)} against a median of ${usd(anomaly.median)} (MAD ${usd(anomaly.mad)}) over its last ${anomaly.n} traces`
          : `${describeCostAnomaly(anomaly)}${dearest === null ? '' : ` ${dearest.sentence}`}`) + costBasisNote(context),
    };
  },
};

/**
 * Per-call attribution: the dearest call by its own `cost_usd` when
 * the trajectory prices its calls; otherwise the trace cost shared across
 * the calls in proportion to their output size, labelled estimated.
 */
function dearestCall(context: EvalContext, costUsd: number): { evidence: Evidence; sentence: string } | null {
  const calls = context.toolCalls ?? [];
  if (calls.length === 0) return null;
  const priced = calls.map((c, index) => ({ index, name: c.tool_name, cost: typeof c.cost_usd === 'number' && Number.isFinite(c.cost_usd) ? c.cost_usd : null }));
  if (priced.some((p) => p.cost !== null)) {
    const top = priced.filter((p) => p.cost !== null).sort((a, b) => b.cost! - a.cost!)[0];
    return {
      evidence: { type: 'toolCall', index: top.index, toolName: top.name, label: `dearest call, $${top.cost!.toFixed(4)} as recorded` },
      sentence: `The dearest call was ${top.name} at $${top.cost!.toFixed(4)}, as the trajectory recorded it.`,
    };
  }
  const sizes = calls.map((c) => (c.output === undefined ? 0 : String(typeof c.output === 'string' ? c.output : JSON.stringify(c.output)).length));
  const total = sizes.reduce((a, b) => a + b, 0);
  if (total === 0) return null;
  let top = 0;
  for (let i = 1; i < sizes.length; i += 1) if (sizes[i] > sizes[top]) top = i;
  const share = (costUsd * sizes[top]) / total;
  return {
    evidence: { type: 'toolCall', index: top, toolName: calls[top].tool_name, label: `largest estimated share, $${share.toFixed(4)} by output size` },
    sentence: `No call carries its own cost; shared by output size, the largest estimated share is ${calls[top].tool_name} at about $${share.toFixed(4)} (estimated).`,
  };
}

export const costRules: EvalRule[] = [costUnderThreshold, verbosityRatio, noToolLoop, maxSteps, costAnomaly, stepBudget];
