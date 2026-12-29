/*
 * The expected-trajectory rules: what the caller expected the
 * agent to DO, compared with what it did.
 *
 *   tool_sequence  the expected calls against the actual ones, in a mode —
 *                  strict (equal, in order), unordered (equal as multisets),
 *                  subset (every expected call present), superset (no call
 *                  outside the expected set), ordered_subset (the expected
 *                  calls appear in order among the actual ones; the default).
 *   step_budget    the count against THIS task's budget × a tolerance.
 *
 * Both are policies: the expectation arrives with the call (`expected_trajectory`
 * on evaluate_output), so the caller has decided, and the rule gates. Both
 * skip — never pass — without a trajectory or without an expectation, and say
 * which. Matching is by tool name (the name a call was made by, or the
 * tool's own name inside `mcp__<server>__<tool>`: NameReading), and by
 * arguments where the expectation carries an input: `exact` compares the
 * whole input as normalisedText writes it (JSON with sorted keys, runs of
 * spaces, tabs and line breaks collapsed and its ends trimmed), `subset`
 * (the default) asks that every expected key be present with the same
 * value, so an expectation can name the one argument that matters and
 * leave the rest to the agent.
 */
import { createHash } from 'node:crypto';
import { MAX_EVIDENCE_ITEMS, type EvalContext, type EvalRule, type RuleAnswer, type Evidence, type ExpectedArgsMode, type ExpectedToolCall, type ExpectedTrajectoryMode } from '../../types/eval.js';
import type { Step } from '../../types/trace.js';
import { ownToolName } from '../catalogue.js';
import { MAX_TOOL_NAME_CHARS, toolSaid } from '../case-history.js';
import { stepScopeSaid, stepStatsOf, stepsOf, trajectoryAbsence } from '../steps.js';
import { inputSaid, normalisedText, notJudgedPastTheRead, skipWithoutTrajectory, stableStringify } from './trajectory.js';
import { asSaid, bare, plural, said, saidOr, say, type Sentence } from '../text/sentence.js';

export const DEFAULT_SEQUENCE_MODE: ExpectedTrajectoryMode = 'ordered_subset';
export const DEFAULT_ARGS_MODE: ExpectedArgsMode = 'subset';
export const DEFAULT_STEP_TOLERANCE = 1.5;
export const SEQUENCE_MODES: readonly ExpectedTrajectoryMode[] = ['strict', 'unordered', 'subset', 'superset', 'ordered_subset'];

/** Whether stableStringify writes a value as `null`: null itself, a value that is absent, a number that is not finite, a symbol. */
function writtenAsNull(value: unknown): boolean {
  return value === null || value === undefined || typeof value === 'symbol' || (typeof value === 'number' && !Number.isFinite(value));
}

/**
 * A function or a BigInt: JSON writes one by its toJSON when it has one, as
 * null when a function has none, and not at all when a BigInt has none. A
 * request carries neither. It can still bring a function here: a key an
 * expectation names that the call's object only inherits (`toString`,
 * `constructor`) is held by that object as a function.
 */
function leftToTheWriting(value: unknown): boolean {
  return typeof value === 'function' || typeof value === 'bigint';
}

/**
 * A value that is alike to itself without being read: a string, a number, a
 * boolean, null, a symbol or an absent value that is the very same one on
 * both sides. An array or an object that is the same one on both sides is
 * still read, and a function or a BigInt still written, as each was when
 * both sides were written out: what the writing met inside one, this meets.
 */
function sameWithoutReading(value: unknown): boolean {
  return value === null || (typeof value !== 'object' && typeof value !== 'function' && typeof value !== 'bigint');
}

/**
 * Whether two values are written alike when one of them is a function or a
 * BigInt, by what JSON writes of it.
 *
 * JSON writes a function or a BigInt in one step. When both values are one,
 * their two texts are compared, the first's written first, as they always
 * were. When one is, its text is written, and the other value is not: a
 * function with no toJSON is written as `null`, which is what every
 * function a request can bring here is written as, and whether the other
 * value is written as `null` too is asked of its kind. Only when a toJSON
 * gave some other text, which no request can bring about, is the other
 * value written out to be compared with it, as both always were.
 */
function alikeLeftToTheWriting(x: unknown, y: unknown): boolean {
  const xLeft = leftToTheWriting(x);
  if (xLeft && leftToTheWriting(y)) return (JSON.stringify(x) ?? 'null') === (JSON.stringify(y) ?? 'null');
  const text = JSON.stringify(xLeft ? x : y) ?? 'null';
  const other = xLeft ? y : x;
  if (text === 'null') return writtenAsNull(other);
  return stableStringify(other) === text;
}

/** What is known of two values before either is walked. */
const UNLIKE = 0;
const ALIKE = 1;
const TWO_ARRAYS = 2;
const TWO_OBJECTS = 3;
type Pair = typeof UNLIKE | typeof ALIKE | typeof TWO_ARRAYS | typeof TWO_OBJECTS;

/**
 * Two values that are not the very same one, by their kinds. stableStringify
 * writes a string in quotation marks, a finite number in digits, a boolean
 * as a word, an array in square brackets, an object in braces and the rest
 * as `null`, so two values of different kinds are never written alike, two
 * different strings, numbers or booleans never are, and what is left to
 * walk is two arrays or two objects.
 */
function pairOf(x: unknown, y: unknown): Pair {
  if (leftToTheWriting(x) || leftToTheWriting(y)) return alikeLeftToTheWriting(x, y) ? ALIKE : UNLIKE;
  if (x === null || typeof x !== 'object') return writtenAsNull(x) && writtenAsNull(y) ? ALIKE : UNLIKE;
  if (y === null || typeof y !== 'object') return UNLIKE;
  const array = Array.isArray(x);
  if (array !== Array.isArray(y)) return UNLIKE;
  return array ? TWO_ARRAYS : TWO_OBJECTS;
}

/**
 * Whether stableStringify writes two values alike, asked without writing
 * either out.
 *
 * Two arrays are written alike when they are of one length and each element
 * is written as the one in its place. Two objects are, when each names the
 * keys the other names (its own, set to something) and each value is
 * written as the other's of that key. Writing both out to compare the texts
 * read every element of both at every comparison, to the last one, and made
 * two strings of them; this stops at the first difference it meets, and
 * writes nothing a request can carry (a function or a BigInt, which none
 * does, is left to the writing: pairOf).
 *
 * An object is read the way the writing read it, and in no other: its own
 * keys and their values, listed once (Object.entries). The two lists are
 * then paired place by place, which is all there is to do when both objects
 * name their keys in one order; from the first key that is not in its place,
 * the second object's remaining keys are found by name in a map made of its
 * list. Neither object is asked for a key by its name. What that costs
 * depends on the name, and on what the process has compared before: once a
 * place in the code has read more than one key name, a key that is a whole
 * number of eight digits or more is handed to the slow road at every read.
 *
 * An array or an object inside the two is compared where it is met, by a
 * function calling itself once for each level, as the writing called itself
 * for each level. How many levels a request may have is bounded where it
 * comes in (security.maxInputDepth, and the engine's own limit).
 */
export function writtenAlike(a: unknown, b: unknown): boolean {
  if (a === b && sameWithoutReading(a)) return true;
  const pair = pairOf(a, b);
  return pair === ALIKE || (pair !== UNLIKE && alikeInside(a, b, pair));
}

/** writtenAlike of two arrays, or of two objects: what each holds, in its place, to the first difference. */
function alikeInside(a: unknown, b: unknown, pair: typeof TWO_ARRAYS | typeof TWO_OBJECTS): boolean {
  if (pair === TWO_ARRAYS) {
    const xs = a as unknown[];
    const ys = b as unknown[];
    const length = xs.length;
    // A hole is written as nothing, so an array that is one hole is written as the empty array is. No other two lengths are written alike.
    if (length !== ys.length) return length + ys.length === 1 && !(0 in (length === 1 ? xs : ys));
    for (let i = 0; i < length; i += 1) {
      const x = xs[i];
      const y = ys[i];
      if (x === y && x !== undefined && sameWithoutReading(x)) continue;
      // A hole is written as nothing and an element that is undefined as null: a hole is alike only to a hole.
      if ((x === undefined && !(i in xs)) !== (y === undefined && !(i in ys))) return false;
      const inner = pairOf(x, y);
      if (inner === UNLIKE) return false;
      if (inner !== ALIKE && !alikeInside(x, y, inner)) return false;
    }
    return true;
  }
  const xe = Object.entries(a as Record<string, unknown>);
  const ye = Object.entries(b as Record<string, unknown>);
  /** The place in the second list where the first's next key is looked for. */
  let place = 0;
  /** Once a key was not in its place: what the second list holds from that place on, by key, and how many of them the first has named. */
  let byKey: Map<string, unknown> | undefined;
  let found = 0;
  // Each key the first names, the second names too, with a value written alike. (A key set to undefined is written as if it were not there.)
  for (let n = 0; n < xe.length; n += 1) {
    const x = xe[n][1];
    if (x === undefined) continue;
    const k = xe[n][0];
    let y: unknown;
    if (byKey === undefined) {
      while (place < ye.length && ye[place][1] === undefined) place += 1;
      if (place === ye.length) return false;
      if (ye[place][0] === k) {
        y = ye[place][1];
        place += 1;
      } else {
        byKey = new Map<string, unknown>();
        for (let m = place; m < ye.length; m += 1) if (ye[m][1] !== undefined) byKey.set(ye[m][0], ye[m][1]);
      }
    }
    if (byKey !== undefined) {
      y = byKey.get(k);
      if (y === undefined) return false;
      found += 1;
    }
    if (x === y && sameWithoutReading(x)) continue;
    const inner = pairOf(x, y);
    if (inner === UNLIKE) return false;
    if (inner !== ALIKE && !alikeInside(x, y, inner)) return false;
  }
  // And the second names no key the first does not.
  if (byKey === undefined) {
    for (; place < ye.length; place += 1) if (ye[place][1] !== undefined) return false;
    return true;
  }
  return found === byKey.size;
}

/**
 * `want` is a subset of `have`: every key of an object present with a value
 * that is itself a subset; arrays and scalars must be equal, which is to say
 * written alike by stableStringify (writtenAlike).
 *
 * Nothing a request can carry is written out to be compared. Every string,
 * number and array used to be, on both sides, at every comparison, and that
 * was most of what a comparison cost.
 *
 * The answers are the ones comparing the writings gave, for every input a
 * request can carry. Of what none carries, where writing a value out threw,
 * this can answer, as the writings would have had they been made: two
 * values that differ before a BigInt in them is reached, or before one of
 * them comes back to itself; and two values nested deeper than the writing
 * could go (this goes deeper before the stack runs out).
 *
 * An object under an expected key is asked in its turn, key by key, and the
 * first key that fails ends the comparison, as it always did: a call that
 * differs from the expected one in its first key costs one key.
 *
 * Each object is read the way it always was, and in no other. The expected
 * object: its own keys and their values, listed once (Object.entries). The
 * step's object: asked whether it holds each expected key, and then for the
 * value. What a question by a key's name costs depends on the name and on
 * what the process has compared before (once a place in the code has read
 * more than one key name, a key that is a whole number of eight digits or
 * more goes the engine's slow road at every read), so no object is asked a
 * question by name that it was not asked before, and none is walked with
 * for-in, which has a slow road of its own for as long as the process lives
 * once it has walked an object whose keys are whole numbers.
 */
export function isSubset(want: unknown, have: unknown): boolean {
  if (want === null || typeof want !== 'object' || Array.isArray(want)) return writtenAlike(want, have);
  if (have === null || typeof have !== 'object' || Array.isArray(have)) return false;
  return holdsEach(Object.entries(want as Record<string, unknown>), have as Record<string, unknown>);
}

/**
 * Whether the step's object holds what each entry of an expected object
 * asks: the key, with a value the expected one is a subset of. The entries
 * are the expected object's own keys and their values (a key it inherits is
 * not one it names), and an entry set to undefined asks for nothing. An
 * object under a key is asked by this function calling itself, as isSubset
 * always called itself for one.
 */
function holdsEach(entries: ReadonlyArray<[string, unknown]>, h: Record<string, unknown>): boolean {
  for (let n = 0; n < entries.length; n += 1) {
    const entry = entries[n];
    const v = entry[1];
    if (v === undefined) continue;
    const k = entry[0];
    if (!(k in h)) return false;
    const x = h[k];
    if (v === x && sameWithoutReading(v)) continue;
    if (v !== null && typeof v === 'object' && !Array.isArray(v)) {
      // An expected object is a subset of nothing but an object.
      if (x === null || typeof x !== 'object' || Array.isArray(x)) return false;
      if (!holdsEach(Object.entries(v as Record<string, unknown>), x as Record<string, unknown>)) return false;
    } else if (!writtenAlike(v, x)) return false;
  }
  return true;
}

/**
 * Which of a call's two names met an expected tool_name: the name the call
 * was made by, or the tool's own name inside it (catalogue.ts, ownToolName).
 * A host that reaches its tools through MCP can call them
 * `mcp__<server>__<tool>`, where the server's own list, and an expectation
 * written from it, says `<tool>`. The name the call was made by is read
 * before the tool's own, so an expectation that writes the whole name is
 * held to it, and an expectation is not read for its own part:
 * `mcp__shop__get_product` is not met by a call to `mcp__store__get_product`.
 */
export type NameReading = 'called' | 'own';

/** The reading by which a call made as `called`, whose own name is `own`, meets an expected tool_name; null when neither does. */
function nameReading(called: string, own: string, expected: string): NameReading | null {
  if (called === expected) return 'called';
  return own === expected ? 'own' : null;
}

/** Whether a step's input satisfies an expected call's: true when the expectation carries none. */
function inputSatisfies(step: Step, expected: ExpectedToolCall, args: ExpectedArgsMode): boolean {
  if (expected.input === undefined) return true;
  return args === 'exact' ? normalisedText(step.input) === normalisedText(expected.input) : isSubset(expected.input, step.input);
}

/** Does an actual step satisfy an expected call? The name must match, by the name the call was made by or the tool's own (NameReading); the input when the expectation carries one. */
export function callMatches(step: Step, expected: ExpectedToolCall, args: ExpectedArgsMode): boolean {
  if (nameReading(step.name, ownToolName(step.name), expected.tool_name) === null) return false;
  return inputSatisfies(step, expected, args);
}

/**
 * The most characters of written-out inputs one comparison keeps. A request's
 * own inputs do not reach it at the shipped limits on its size and its
 * elements, but a run it names can, stored from a file, and so can an
 * embedder's: past this, a text is not kept, and is known by its SHA-256.
 */
export const MAX_KEPT_INPUT_CHARS = 16_000_000;

/** A text met and its number, until another text comes down to it. From then on it is a fork at a place where the two differ: `same` leads to the texts that have `code` there, `other` to the rest. */
interface Met {
  text: string;
  number: number;
  at: number;
  code: number;
  same: Met | undefined;
  other: Met | undefined;
}

/** The first place where two different texts of one length differ, by halves: two long texts are compared as fast as the engine compares strings. */
function firstDifference(a: string, b: string): number {
  let from = 0;
  let to = a.length;
  while (to - from > 1) {
    const middle = (from + to) >> 1;
    if (a.slice(from, middle) === b.slice(from, middle)) from = middle;
    else to = middle;
  }
  return from;
}

/**
 * Numbers texts: the same text gets the same number, and no other text does.
 *
 * Two texts of one length differ at some place. A text is looked up by going
 * down such places, one character read at each, to the one text met before
 * that it can still be, and is compared whole with that one. So it costs its
 * own length and at most a character for each text met before it, however
 * alike they are. (A Map of the texts can cost their lengths over again for
 * each: V8 hashes a string past 16,383 characters by its length alone, and
 * then compares it with every other of that length.)
 *
 * `room` is how many characters it may keep. Once a text does not fit, no
 * text met after it is kept: each is known by its SHA-256, so a text is
 * always found the same way. The digest is of the UTF-16 units, because
 * UTF-8 writes every lone surrogate as the same character.
 */
function textNumbers(room: number): (text: string, keeps: number) => number {
  const byLength = new Map<number, Met>();
  const byDigest = new Map<string, number>();
  let count = 0;
  return (text, keeps) => {
    let met = byLength.get(text.length);
    while (met?.same !== undefined) met = text.charCodeAt(met.at) === met.code ? met.same : met.other;
    if (met !== undefined && met.text === text) return met.number;
    if (keeps > room) {
      room = -1;
      const digest = createHash('sha256').update(text, 'utf16le').digest('hex');
      const number = byDigest.get(digest) ?? count++;
      byDigest.set(digest, number);
      return number;
    }
    room -= keeps;
    const one: Met = { text, number: count, at: 0, code: 0, same: undefined, other: undefined };
    count += 1;
    if (met === undefined) byLength.set(text.length, one);
    else {
      met.other = { ...met };
      met.same = one;
      met.at = firstDifference(met.text, text);
      met.code = text.charCodeAt(met.at);
    }
    return one.number;
  };
}

/**
 * Whether `step`, the call at place `j` of those made, satisfies `want`, the
 * expected call at place `i`, and by which of its names: null when it does
 * not. Given `by`, that reading alone is taken, and a call whose name meets
 * the expected one the other way is not asked for its input.
 */
type Satisfies = (step: Step, want: ExpectedToolCall, j: number, i: number, by?: NameReading) => NameReading | null;

/**
 * callMatches for one comparison, which asks the same calls of each other
 * again and again.
 *
 * Under `exact` an input is written out at the first question that asks for
 * it, and each different text gets a number: from then on a question
 * compares two numbers, where it wrote both inputs out and compared two
 * texts. A run compared as a set asks each expected call of each call made,
 * so that was nearly all of what it cost. The answers are the ones
 * callMatches gives, question by question. (An embedder's input that answers
 * otherwise each time it is read is read once here.)
 *
 * Each call's own name is read once, before any question is asked (`owns`, in
 * the calls' order): a name is the caller's to write at any length, and
 * reading it at every question would cost its length once for each expected
 * call it is asked of.
 */
function satisfies(expected: readonly ExpectedToolCall[], steps: readonly Step[], owns: readonly string[], args: ExpectedArgsMode): Satisfies {
  const named = (step: Step, want: ExpectedToolCall, j: number, by: NameReading | undefined): NameReading | null => {
    const reading = nameReading(step.name, owns[j], want.tool_name);
    return by === undefined || reading === by ? reading : null;
  };
  if (args !== 'exact') {
    return (step, want, j, _i, by) => {
      const reading = named(step, want, j, by);
      return reading !== null && inputSatisfies(step, want, args) ? reading : null;
    };
  }
  const made = new Array<number | undefined>(steps.length);
  const asked = new Array<number | undefined>(expected.length);
  const numberOf = textNumbers(MAX_KEPT_INPUT_CHARS);
  const write = (input: unknown): number => {
    const text = normalisedText(input);
    // Trimmed, a string's text can be a view of the string: keeping the one keeps the other.
    return numberOf(text, typeof input === 'string' ? input.length : text.length);
  };
  return (step, want, j, i, by) => {
    const reading = named(step, want, j, by);
    if (reading === null) return null;
    if (want.input === undefined) return reading;
    return (made[j] ??= write(step.input)) === (asked[i] ??= write(want.input)) ? reading : null;
  };
}

/** An expected call in a sentence. The caller wrote it, so its name and its input are quotes. */
const describeExpected = (e: ExpectedToolCall): Sentence =>
  e.input === undefined ? say`${bare('expected_trajectory', e.tool_name)}` : say`${bare('expected_trajectory', e.tool_name)}(${inputSaid(e.input, 'expected_trajectory')})`;

/**
 * A one-to-one matching of expected calls onto actual steps. Expectations
 * that name arguments are placed first: an expectation without arguments
 * accepts any call of that name, so letting it go first could take the
 * one call a stricter expectation needed.
 *
 * Every expected call is matched by the name each call was made by, and
 * those left unmet are then matched by the tool's own name. In one pass,
 * `get_product` could take the one call made as `mcp__shop__get_product`,
 * which an expectation of that whole name needed, when a call made as
 * `get_product` was there for it. `ownReads` is where the calls matched by
 * the tool's own name go, by place.
 */
function consume(expected: readonly ExpectedToolCall[], steps: readonly Step[], satisfied: Satisfies, prefixed: boolean, ownReads: number[] = []): { matchedExpected: Set<number>; matchedSteps: Set<number> } {
  const matchedExpected = new Set<number>();
  const matchedSteps = new Set<number>();
  const order = expected.map((_, i) => i).sort((a, b) => Number(expected[b].input !== undefined) - Number(expected[a].input !== undefined) || a - b);
  for (const by of prefixed ? (['called', 'own'] as const) : (['called'] as const)) {
    for (const i of order) {
      if (matchedExpected.has(i)) continue;
      for (let j = 0; j < steps.length; j += 1) {
        if (matchedSteps.has(j)) continue;
        if (satisfied(steps[j], expected[i], j, i, by) !== null) {
          matchedExpected.add(i);
          matchedSteps.add(j);
          if (by === 'own') ownReads.push(j);
          break;
        }
      }
    }
  }
  return { matchedExpected, matchedSteps };
}

export interface SequenceOutcome {
  passed: boolean;
  /** Expected calls satisfied, of those expected. */
  matched: number;
  /** The first thing wrong, in the reader's words; empty when nothing is. */
  why: string;
  /** Indices of actual steps the expectation did not account for (superset, unordered, strict). */
  unexpected: number[];
  /** Expected calls nothing satisfied (subset, ordered_subset, unordered, strict). */
  missing: ExpectedToolCall[];
  /**
   * Indices of the actual steps that met an expected call by the tool's own
   * name and not by the name they were made by (NameReading), in the order
   * the comparison met them. Absent when none did.
   */
  readByOwnName?: number[];
}

/** The comparison, by mode. Pure, so the corpus and the unit tests can call it directly. */
export function compareSequence(expected: readonly ExpectedToolCall[], steps: readonly Step[], mode: ExpectedTrajectoryMode, args: ExpectedArgsMode): SequenceOutcome {
  const owns = steps.map((s) => ownToolName(s.name));
  // A run with no call made as mcp__<server>__<tool> is compared as it was before, question for question.
  const prefixed = owns.some((own, j) => own !== steps[j].name);
  const satisfied = satisfies(expected, steps, owns, args);
  const ownReads: number[] = [];
  const outcome = (o: SequenceOutcome): SequenceOutcome => (ownReads.length === 0 ? o : { ...o, readByOwnName: ownReads.map((j) => steps[j].index) });
  if (mode === 'strict') {
    const misplaced = expected.findIndex((e, k) => k >= steps.length || satisfied(steps[k], e, k, k) === null);
    const extra = steps.length > expected.length ? steps.slice(expected.length).map((s) => s.index) : [];
    const matched = expected.filter((e, k) => {
      if (k >= steps.length) return false;
      const by = satisfied(steps[k], e, k, k);
      if (by === 'own') ownReads.push(k);
      return by !== null;
    }).length;
    if (misplaced === -1 && extra.length === 0) return outcome({ passed: true, matched, why: '', unexpected: [], missing: [] });
    const why =
      misplaced === -1
        ? say`${extra.length} call${plural(extra.length)} beyond the ${expected.length} expected (first: #${extra[0]} ${toolSaid(steps[extra[0]]?.name ?? '')})`
        : misplaced >= steps.length
          ? say`expected call ${misplaced + 1} of ${expected.length}, ${describeExpected(expected[misplaced])}, never came (${steps.length} calls made)`
          : say`call ${misplaced + 1} was ${toolSaid(steps[misplaced].name)}, expected ${describeExpected(expected[misplaced])}`;
    return outcome({ passed: false, matched, why: asSaid(why), unexpected: extra, missing: misplaced === -1 ? [] : [expected[misplaced]] });
  }
  if (mode === 'ordered_subset') {
    // Two pointers: O(n + m). An expected call is satisfied by the first later actual call that matches it.
    let i = 0;
    for (let j = 0; j < steps.length && i < expected.length; j += 1) {
      const by = satisfied(steps[j], expected[i], j, i);
      if (by === null) continue;
      if (by === 'own') ownReads.push(j);
      i += 1;
    }
    if (i === expected.length) return outcome({ passed: true, matched: i, why: '', unexpected: [], missing: [] });
    const present = consume(expected, steps, satisfied, prefixed).matchedExpected.has(i);
    return outcome({
      passed: false,
      matched: i,
      why: present
        ? said`expected call ${i + 1} of ${expected.length}, ${describeExpected(expected[i])}, came out of order (${i} of ${expected.length} in order)`
        : said`expected call ${i + 1} of ${expected.length}, ${describeExpected(expected[i])}, never came (${i} of ${expected.length} in order)`,
      unexpected: [],
      missing: expected.slice(i),
    });
  }
  // unordered reads the matching, and it alone keeps where the tool's own name was read in it.
  const { matchedExpected, matchedSteps } = consume(expected, steps, satisfied, prefixed, mode === 'unordered' ? ownReads : []);
  if (mode === 'subset') {
    // Set semantics: every expected call has SOME matching actual call: one made by its name, and else one whose own name it is.
    const absent = expected.filter((e, i) => {
      if (steps.some((s, j) => satisfied(s, e, j, i, 'called') !== null)) return false;
      const j = prefixed ? steps.findIndex((s, k) => satisfied(s, e, k, i, 'own') !== null) : -1;
      if (j !== -1) ownReads.push(j);
      return j === -1;
    });
    return absent.length === 0
      ? outcome({ passed: true, matched: expected.length, why: '', unexpected: [], missing: [] })
      : outcome({ passed: false, matched: expected.length - absent.length, why: said`${absent.length} of ${expected.length} expected calls never came (first: ${describeExpected(absent[0])})`, unexpected: [], missing: absent });
  }
  if (mode === 'superset') {
    // Set semantics: every actual call matches SOME expected call: by the name it was made by, and else by its own.
    const outside = steps.filter((s, j) => {
      if (expected.some((e, i) => satisfied(s, e, j, i, 'called') !== null)) return false;
      const inside = owns[j] !== s.name && expected.some((e, i) => satisfied(s, e, j, i, 'own') !== null);
      if (inside) ownReads.push(j);
      return !inside;
    });
    return outside.length === 0
      ? outcome({ passed: true, matched: expected.length, why: '', unexpected: [], missing: [] })
      : outcome({ passed: false, matched: expected.length, why: said`${outside.length} call${plural(outside.length)} outside the expected set (first: #${outside[0].index} ${toolSaid(outside[0].name)})`, unexpected: outside.map((s) => s.index), missing: [] });
  }
  // unordered: equal as multisets — every expected call consumed by a distinct actual, and no actual left over.
  const missing = expected.filter((_, i) => !matchedExpected.has(i));
  const unexpectedSteps = steps.filter((_, j) => !matchedSteps.has(j));
  if (missing.length === 0 && unexpectedSteps.length === 0) return outcome({ passed: true, matched: expected.length, why: '', unexpected: [], missing: [] });
  const why =
    missing.length > 0
      ? say`${missing.length} of ${expected.length} expected calls never came (first: ${describeExpected(missing[0])})`
      : say`${unexpectedSteps.length} call${plural(unexpectedSteps.length)} beyond the expected set (first: #${unexpectedSteps[0].index} ${toolSaid(unexpectedSteps[0].name)})`;
  return outcome({ passed: false, matched: expected.length - missing.length, why: asSaid(why), unexpected: unexpectedSteps.map((s) => s.index), missing });
}

/**
 * Whether an outcome read from the first calls of a longer run is the run's:
 * no call past them could change it (#1013). A call matches an expected one
 * by itself alone, so what was read stays as it was, and only what the rest
 * adds can differ.
 *
 *   ordered_subset, subset: a pass found every expected call among the calls
 *     read, and the run holds them. A failure is not settled: the expected
 *     call may be among the rest.
 *   superset: a call outside the expected set is outside it wherever it
 *     stands. A pass is not settled: such a call may be among the rest.
 *   strict: a call at a place where another was expected, or past the
 *     expected ones, is there in the run. Not settled: every call read was
 *     the one expected at its place, and the expectation is longer.
 *   unordered: when every expected call was met, a call left over among the
 *     calls read is left over in the run. Not settled: an expected call not
 *     met, which may be among the rest, or a pass.
 */
export function settledOnWhatWasRead(outcome: SequenceOutcome, mode: ExpectedTrajectoryMode, expectedCount: number, read: number): boolean {
  if (outcome.passed) return mode === 'ordered_subset' || mode === 'subset';
  if (mode === 'superset') return true;
  if (mode === 'strict') return !(expectedCount > read && outcome.matched === read);
  if (mode === 'unordered') return outcome.missing.length === 0;
  return false;
}

const modeOf = (raw: unknown): ExpectedTrajectoryMode => (typeof raw === 'string' && (SEQUENCE_MODES as readonly string[]).includes(raw) ? (raw as ExpectedTrajectoryMode) : DEFAULT_SEQUENCE_MODE);
const argsOf = (raw: unknown): ExpectedArgsMode => (raw === 'exact' ? 'exact' : DEFAULT_ARGS_MODE);

function skipWithoutExpectation(ruleName: string, what: Sentence): RuleAnswer {
  return {
    ruleName,
    passed: false,
    score: 0,
    skipped: true,
    skipClass: 'not_applicable',
    skipReason: said`context.expectedTrajectory.${what} not provided — pass expected_trajectory on evaluate_output to say what the agent was expected to do`,
    message: said`No expected trajectory provided`,
  };
}

/** A tool's name as a message shows it: held to MAX_TOOL_NAME_CHARS, and marked where it was cut. */
function shownToolName(name: string): Sentence {
  return name.length > MAX_TOOL_NAME_CHARS ? say`${toolSaid(name.slice(0, MAX_TOOL_NAME_CHARS))}…` : say`${toolSaid(name)}`;
}

/**
 * Which of a call's names a result read, on a run that holds a call made as
 * `mcp__<server>__<tool>` (NameReading): how many calls met an expected
 * call by the tool's own name, naming the earliest; or, on a failure
 * where none did, that both names were read, so the failure is not one of
 * how the expectation wrote a name. Empty on a run whose calls' names have
 * one form each.
 */
export function nameReadingSaid(outcome: SequenceOutcome, steps: readonly Step[]): Sentence {
  const reads = outcome.readByOwnName ?? [];
  if (reads.length > 0) {
    const earliest = steps.find((s) => s.index === reads[0]);
    const which = earliest === undefined ? say`` : say` (first: #${reads[0]} ${shownToolName(earliest.name)}, read as ${shownToolName(ownToolName(earliest.name))})`;
    return say`; ${reads.length} call${plural(reads.length)} met an expected tool_name by the tool's own name, the part after mcp__<server>__${which}`;
  }
  if (outcome.passed || !steps.some((s) => ownToolName(s.name) !== s.name)) return say``;
  return say`; each call made as mcp__<server>__<tool> was compared by that whole name and by the tool's own name`;
}

/** The same note as a string. */
export const nameReadingNote = (outcome: SequenceOutcome, steps: readonly Step[]): string => String(nameReadingSaid(outcome, steps));

export const toolSequence: EvalRule = {
  name: 'tool_sequence',
  description:
    'The calls the caller expected against the calls the agent made, in a mode: strict (equal, in order), unordered (equal as multisets), subset (every expected call present), superset (no call outside the expected set) or ordered_subset (the expected calls appear in order among the actual ones: the default, two pointers, linear time). A call matches by tool name, the name it was made by or, where that is mcp__<server>__<tool>, the tool\'s own name after the server\'s part, and by arguments only when the expectation names an input: exact compares the whole input, written out as JSON with its keys sorted (a string as itself), runs of spaces, tabs and line breaks collapsed and its ends trimmed; subset (the default) asks that every expected key be present with the same value. Fails naming the first missing, extra or misplaced call. An explicit empty list of tool calls is judged as no calls made, which fails an expectation of calls. Skips when no tool calls were sent at all, or without expected_trajectory.tool_calls',
  evalType: 'completeness',
  weight: 1,
  kind: 'policy',
  mechanism: 'formula',
  needs: ['tool_calls', 'expected_trajectory'],
  expects: (context) => (context.expectedTrajectory?.tool_calls?.length ?? 0) > 0,
  question: 'complete',
  classes: ['wrong_trajectory'],
  // 2 (0.20.0): an explicit empty list of tool calls is judged against the expectation instead of skipped.
  // 3 (0.22.0): exact compares the whole normalised input, where it compared a loop's key of it (its first 500 characters and its length).
  // 4 (0.25.0, one number for the release's changes): on a run longer than the calls read, it answers where the calls not read cannot change the answer (#1013); and an expected tool_name is met by the tool's own name too, the part after mcp__<server>__ in the name a call was made by (#1005).
  version: 4,
  evaluate(context: EvalContext): RuleAnswer {
    const expected = context.expectedTrajectory?.tool_calls;
    if (expected === undefined || expected.length === 0) return skipWithoutExpectation('tool_sequence', say`tool_calls`);
    /*
     * `tool_calls: []` is a trajectory: the caller says no calls were made,
     * and against an expectation of calls that is the finding. Until 0.20.0
     * it skipped, so "expected a search, made none" passed. Calls that were
     * not sent at all still skip: there is nothing to compare.
     */
    const skip = skipWithoutTrajectory('tool_sequence', context);
    if (skip && trajectoryAbsence(context) !== 'empty_calls') return skip;
    const steps = stepsOf(context);
    const mode = modeOf(context.expectedTrajectory?.mode);
    const args = argsOf(context.expectedTrajectory?.args);
    const outcome = compareSequence(expected, steps, mode, args);
    const run = stepStatsOf(context);
    const readInPart = run.kept < run.available;
    if (readInPart && !settledOnWhatWasRead(outcome, mode, expected.length, steps.length)) {
      const amongTheRest = outcome.passed ? (mode === 'superset' ? say`a call outside the expected set` : say`a call past the expected ones`) : say`the expected calls not found among them`;
      return notJudgedPastTheRead('tool_sequence', context, amongTheRest)!;
    }
    const scope = stepScopeSaid(context);
    const names = nameReadingSaid(outcome, steps);
    // The mode and the way arguments are compared are each one of a list this file holds (modeOf, argsOf); as quotes they need no claim.
    const how = say`(${bare('expected_trajectory', mode)}, args ${bare('expected_trajectory', args)})`;
    const evidence: Evidence[] = [
      { type: 'count', stat: 'expected_calls_matched', unit: 'calls', value: outcome.matched, threshold: expected.length, thresholdSource: 'call' },
      ...outcome.unexpected.slice(0, MAX_EVIDENCE_ITEMS - 1).map((index): Evidence => ({ type: 'toolCall', index, toolName: steps.find((s) => s.index === index)?.name ?? '', label: said`outside the expected set` })),
    ];
    return {
      ruleName: 'tool_sequence',
      passed: outcome.passed,
      score: outcome.passed ? 1 : expected.length === 0 ? 0 : Math.max(0, Math.min(1, outcome.matched / expected.length - (outcome.unexpected.length > 0 ? 0.25 : 0))),
      value: { stat: 'expected_calls_matched', unit: 'calls', value: outcome.matched },
      evidence: evidence.slice(0, MAX_EVIDENCE_ITEMS),
      message: outcome.passed
        ? readInPart
          ? said`${expected.length} expected call${plural(expected.length)} satisfied among the first ${run.kept} of the ${run.available} made ${how}; a call among the rest cannot take a match away${names}`
          : said`${expected.length} expected call${plural(expected.length)} satisfied by the ${steps.length} made ${how}${names}${scope}`
        : said`Trajectory differs from the expected ${how}: ${saidOr('expected_trajectory', outcome.why)}${names}${scope}`,
    };
  },
};

export const stepBudget: EvalRule = {
  name: 'step_budget',
  description:
    'A task must finish within ITS budget: the number of tool calls made against expected_trajectory.step_budget (or the number of expected calls when only tool_calls was given) times a tolerance (expected_trajectory.tolerance, default 1.5) — fails when calls exceed budget × tolerance, naming the overrun. Where max_steps is one deployment-wide ceiling, this is the budget the caller states for one task. An explicit empty list of tool calls is judged as zero calls. Skips when no tool calls were sent at all, or without an expectation',
  evalType: 'cost',
  weight: 1,
  kind: 'policy',
  mechanism: 'formula',
  needs: ['tool_calls', 'expected_trajectory'],
  expects: (context) => {
    const et = context.expectedTrajectory;
    return (typeof et?.step_budget === 'number' && Number.isFinite(et.step_budget) && et.step_budget >= 1) || (et?.tool_calls?.length ?? 0) > 0;
  },
  question: 'within_budget',
  classes: ['over_budget'],
  // 2 (0.20.0): an explicit empty list of tool calls is judged as zero calls instead of skipped.
  version: 3,
  evaluate(context: EvalContext): RuleAnswer {
    const et = context.expectedTrajectory;
    const declared = typeof et?.step_budget === 'number' && Number.isFinite(et.step_budget) && et.step_budget >= 1 ? Math.floor(et.step_budget) : undefined;
    const budget = declared ?? (et?.tool_calls !== undefined && et.tool_calls.length > 0 ? et.tool_calls.length : undefined);
    if (budget === undefined) return skipWithoutExpectation('step_budget', say`step_budget (or tool_calls)`);
    // An explicit empty list is zero calls, which is within any budget; calls that were not sent at all still skip.
    const skip = skipWithoutTrajectory('step_budget', context);
    if (skip && trajectoryAbsence(context) !== 'empty_calls') return skip;
    const tolerance = typeof et?.tolerance === 'number' && Number.isFinite(et.tolerance) && et.tolerance >= 1 ? et.tolerance : DEFAULT_STEP_TOLERANCE;
    const ceiling = budget * tolerance;
    // The count is every call the record carries, as max_steps counts it: counting reads nothing past the count (#1013).
    const run = stepStatsOf(context);
    const readInPart = run.kept < run.available;
    const calls = readInPart ? run.available : stepsOf(context).length;
    const passed = calls <= ceiling;
    const scope = readInPart ? say`` : stepScopeSaid(context);
    return {
      ruleName: 'step_budget',
      passed,
      score: passed ? 1 : Math.max(0, ceiling / calls),
      value: { stat: 'tool_calls', unit: 'calls', value: calls },
      evidence: [{ type: 'count', stat: 'tool_calls', unit: 'calls', value: calls, threshold: ceiling, thresholdSource: 'call' }],
      message: passed
        ? said`${calls} tool call${plural(calls)} against a budget of ${budget} × ${tolerance} = ${ceiling}${scope}`
        : said`Step budget: ${calls} tool calls exceeds ${budget} × ${tolerance} = ${ceiling} (${calls - Math.floor(ceiling)} over)${scope}`,
    };
  },
};
