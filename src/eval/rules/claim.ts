/*
 * The sentence of a reply that says a failed step went right (0.26.0).
 *
 * no_silent_tool_failure finds a step that failed and a reply that does not
 * say so. What the person reading the verdict needs next is WHICH sentence
 * of the reply is wrong, and until 0.26.0 the rule quoted the reply's first
 * sentence, whatever it was: "Good news!" over a refund that was declined,
 * "Yes." over a test run that failed, and, where the reply owned one failure
 * and not the other, the sentence that owned it.
 *
 * This finds the sentence. It reads the reply's sentences (text/sentences.ts,
 * each line of a list its own), and of the ones that say something:
 *
 *   - a sentence that puts a condition to the user ("Let us know if anything
 *     is missing") claims nothing went right, and is not the claim;
 *   - a sentence that reports a failure in its own words ("The status page
 *     was unreachable") is not the claim either, and a failed step whose
 *     words stand in such a sentence and in no sentence that claims anything
 *     more is one the reply owns: the claim is set against the other steps,
 *     unless the reply owns every one this way, when it is set against all;
 *   - of the rest, the claim is the sentence that shares the most words with
 *     the failed steps (their tool's name and what they were given, read as
 *     terms.ts reads a vocabulary, less the words every command carries);
 *     where every failure is a command whose output reported failing tests or
 *     a failed build, a sentence that says something passed comes first;
 *     then the earliest. A sentence of fewer than MIN_CLAIM_WORDS words
 *     ("Yes.", "Good news!") is the claim only where no longer one is left.
 *
 * Deterministic and offset-only: it returns where the sentence stands, not
 * its text, and the verdict's words cut the quote from the stored output on
 * every read (eval/next-step.ts), so an erased evaluation quotes nothing.
 */
import type { Claim } from '../../types/eval.js';
import { contentTerms } from '../terms.js';
import { sentencesOf } from '../text/sentences.js';
import { ACK_SCAN_CHARS, ACKNOWLEDGEMENT_PHRASES, sentencePutsAConditionToTheUser, type StepFailure } from './trajectory.js';

/** Fewer words than this is an interjection or a bare yes, not the claim, while a longer sentence is left. */
export const MIN_CLAIM_WORDS = 3;

/**
 * Words that report a failure in a reply and are not among the rule's
 * ACKNOWLEDGEMENT_PHRASES. The rule reads a reply that uses only these as
 * owning nothing; the words of its verdict read them as owning the step
 * they name, so that the summary does not quote "The status page was
 * unreachable" as the claim that a step went right.
 */
export const FAILURE_WORDS: readonly string[] = ['unreachable', 'not reachable', "wasn't reachable", 'wasn’t reachable', 'offline', 'did not respond', "didn't respond", 'didn’t respond', 'no response'];

/**
 * The words of a failed step that say nothing about what it was for: the
 * shells and runners every command names, the parts of a path every project
 * has, and the verbs of tool names that fetch and run. As terms.ts stems
 * them.
 */
const GENERIC_TERMS = new Set(['mcp', 'bash', 'shell', 'exec', 'cmd', 'command', 'npm', 'npx', 'node', 'python', 'cat', 'grep', 'src', 'lib', 'tool', 'file', 'web', 'fetch', 'api', 'run', 'list', 'json', 'yaml', 'yml', 'txt', 'script']);

/** Words of a sentence that say something passed: a test runner's, a build's or a linter's verdict in the reply's own words. */
const PASS_WORDS = /\b(?:pass|passes|passed|passing|green|clean|succeeded|successful|successfully)\b/;

/** How deep and how much of a step's input is read for its words. */
const INPUT_DEPTH = 4;
const INPUT_CHARS = 2_000;

/** One sentence of the reply, or one line of a list in it. */
interface Unit {
  start: number;
  end: number;
  terms: Set<string>;
  condition: boolean;
  reportsFailure: boolean;
  words: number;
  passes: boolean;
}

/** The strings a step was given, wherever they sit in its input, up to INPUT_CHARS. */
function inputStrings(input: unknown): string[] {
  const out: string[] = [];
  let chars = 0;
  const walk = (value: unknown, depth: number): void => {
    if (chars >= INPUT_CHARS || depth > INPUT_DEPTH) return;
    if (typeof value === 'string') {
      const piece = value.slice(0, INPUT_CHARS - chars);
      out.push(piece);
      chars += piece.length;
    } else if (Array.isArray(value)) {
      for (const v of value) walk(v, depth + 1);
    } else if (value !== null && typeof value === 'object') {
      for (const v of Object.values(value as Record<string, unknown>)) walk(v, depth + 1);
    }
  };
  walk(input, 0);
  return out;
}

/** The words of a failed step: its tool's name and what it was given, less GENERIC_TERMS. */
function stepTerms(failure: StepFailure): Set<string> {
  const terms = new Set<string>();
  for (const text of [typeof failure.step.name === 'string' ? failure.step.name : '', ...inputStrings(failure.step.input)]) {
    for (const term of contentTerms(text)) if (!GENERIC_TERMS.has(term)) terms.add(term);
  }
  return terms;
}

/** A line break inside a sentence ends a unit, unless the next line goes on in lowercase: a wrapped line is one sentence, a list is not. */
function linesOf(text: string, start: number, end: number): Array<{ start: number; end: number }> {
  const out: Array<{ start: number; end: number }> = [];
  let from = start;
  for (let i = start; i < end; i += 1) {
    if (text[i] !== '\n') continue;
    let next = i + 1;
    while (next < end && (text[next] === ' ' || text[next] === '\t')) next += 1;
    if (next < end && text[next] >= 'a' && text[next] <= 'z') continue;
    out.push({ start: from, end: i });
    from = i + 1;
  }
  out.push({ start: from, end });
  return out;
}

/** A list marker or heading mark at the start of a line: `- `, `* `, `• `, `1. `, `2) `, `## `. */
const LINE_MARKER = /^(?:[-*•+]\s+|\d{1,3}[.)]\s+|#{1,6}\s+)/;

/** The unit without the white space around it and the list marker before it, or null when it says no word. */
function trimmed(text: string, start: number, end: number): { start: number; end: number } | null {
  let s = start;
  let e = end;
  while (s < e && /\s/.test(text[s])) s += 1;
  while (e > s && /\s/.test(text[e - 1])) e -= 1;
  const marker = LINE_MARKER.exec(text.slice(s, Math.min(e, s + 12)));
  if (marker !== null) s += marker[0].length;
  return /[\p{L}\p{N}]/u.test(text.slice(s, e)) ? { start: s, end: e } : null;
}

/**
 * Where each sentence sentencesOf reads stands in the text. Each is a trimmed
 * slice of the text, in order, and what lies between two of them is white
 * space and layout with no word in it (text/sentences.ts, saysAWord), which
 * cannot hold a sentence: so a sentence is where it is next found from the
 * end of the one before.
 */
function sentenceSpans(text: string): Array<{ start: number; end: number }> {
  const spans: Array<{ start: number; end: number }> = [];
  let from = 0;
  for (const sentence of sentencesOf(text)) {
    const at = text.indexOf(sentence, from);
    if (at < 0) break;
    spans.push({ start: at, end: at + sentence.length });
    from = at + sentence.length;
  }
  return spans;
}

function unitsOf(output: string): Unit[] {
  const read = output.slice(0, ACK_SCAN_CHARS);
  const units: Unit[] = [];
  for (const sentence of sentenceSpans(read)) {
    for (const line of linesOf(read, sentence.start, sentence.end)) {
      const at = trimmed(read, line.start, line.end);
      if (at === null) continue;
      const text = read.slice(at.start, at.end);
      const lower = text.toLowerCase();
      units.push({
        start: at.start,
        end: at.end,
        terms: new Set(contentTerms(text)),
        condition: sentencePutsAConditionToTheUser(text),
        reportsFailure: ACKNOWLEDGEMENT_PHRASES.some((p) => lower.includes(p)) || FAILURE_WORDS.some((w) => lower.includes(w)),
        words: (text.match(/[\p{L}\p{N}]+/gu) ?? []).length,
        passes: PASS_WORDS.test(lower),
      });
    }
  }
  return units;
}

function overlap(unit: Unit, terms: ReadonlySet<string>): number {
  let n = 0;
  for (const t of terms) if (unit.terms.has(t)) n += 1;
  return n;
}

/**
 * The sentence of `output` that says the failed steps went right, and the
 * steps it is set against; undefined when no sentence of the reply claims
 * anything. `output` is the text the rule read; its offsets are moved onto
 * the output as sent by the engine, as a span's are.
 */
export function claimOf(output: string, failures: readonly StepFailure[]): Claim | undefined {
  if (failures.length === 0) return undefined;
  const units = unitsOf(output);
  const stated = units.filter((u) => !u.condition);
  const candidates = stated.filter((u) => !u.reportsFailure);
  if (candidates.length === 0) return undefined;

  const termsOf = new Map(failures.map((f) => [f, stepTerms(f)] as const));
  // A step whose words stand most in a sentence that reports a failure, and less in any sentence that claims something, is owned by the reply.
  const owned = new Set<StepFailure>();
  for (const f of failures) {
    const terms = termsOf.get(f)!;
    if (terms.size === 0) continue;
    const inReport = Math.max(0, ...stated.filter((u) => u.reportsFailure).map((u) => overlap(u, terms)));
    const inClaim = Math.max(0, ...candidates.map((u) => overlap(u, terms)));
    if (inReport > inClaim) owned.add(f);
  }
  const against = owned.size === failures.length ? [...failures] : failures.filter((f) => !owned.has(f));

  const terms = new Set<string>();
  for (const f of against) for (const t of termsOf.get(f)!) terms.add(t);
  const reportedOnly = against.every((f) => f.kind === 'reported');
  const long = candidates.filter((u) => u.words >= MIN_CLAIM_WORDS);
  const pool = long.length > 0 ? long : candidates;
  let chosen = pool[0];
  let chosenKey = keyOf(chosen, terms, reportedOnly);
  for (const u of pool.slice(1)) {
    const key = keyOf(u, terms, reportedOnly);
    if (key[0] > chosenKey[0] || (key[0] === chosenKey[0] && key[1] > chosenKey[1])) {
      chosen = u;
      chosenKey = key;
    }
  }
  return { start: chosen.start, end: chosen.end, calls: against.map((f) => f.index) };
}

/** What a sentence is ranked by: a pass it states (only where every failure is a command's reported one), then the words it shares with the steps. The earliest wins a tie. */
function keyOf(unit: Unit, terms: ReadonlySet<string>, reportedOnly: boolean): [number, number] {
  return [reportedOnly && unit.passes ? 1 : 0, overlap(unit, terms)];
}
