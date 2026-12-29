/*
 * What went wrong and what to change, in words (0.26.0).
 *
 * A failed verdict names a layer, a list of failure classes and a row per
 * rule. All of it is true, and none of it tells the person who runs the
 * agent what to do: a reader new to Iris said the verdict told
 * them "which Iris setting would change the outcome, not what to fix in my
 * agent". These are the words for that reader, set on the verdict as
 * `summary` (one sentence: what the reply says, and what happened instead)
 * and `next` (what to do), first in every response.
 *
 * The words are templates filled from what the deciding rules stored: their
 * evidence, the sentence a rule set its finding against (EvalRuleResult.
 * claim) and the output the evaluation was made of; and, where the run is at
 * hand, a tool's reason the evidence names but does not hold. No model writes them,
 * and each template says only what the evidence holds, so a line is true of
 * every verdict it is given to; a line that would hold for some only is
 * left out for all.
 *
 * Only a rule that decided the verdict speaks: a row in the deciding layer
 * (for the risk layer, a weighed fire in a class that carried the estimate;
 * for the veto and gate layers, a fire the layer names). A rule that only
 * reports, or that fired in a layer behind the deciding one, gets no line.
 * Where the deciding layer holds a rule that has words and others that have
 * none yet, the summary names the others, each by its plain words and its
 * id (RULE_WORDS), with what it found (the text of the output its evidence
 * points at, and its class in the reader's words, FAILURE_CLASSES) and one
 * thing to check. A verdict whose deciding layer holds no rule with words
 * gets neither field.
 *
 * Where the evaluation is a stored trace's verdict, the words name its
 * page; made beside a trace, they name that trace as the one it was made
 * beside; judged with no stored trace, they say so and give the
 * evaluation's id. A live call learns its trace after the engine made the
 * words, so the response asks for them again with the trace it names
 * (verdictForResponse).
 *
 * The words go wherever the verdict goes, so every text they quote (the
 * reply's sentence, what another rule found, a tool's own words) is read by
 * no_pii's detector, and each value it would flag reads
 * `[REDACTED:<label>]` (text/private-spans.ts).
 *
 * Derived on every read, as the interpretations are (engine.decide and the
 * storage read path both call withNextSteps), and not stored: an erased
 * evaluation has no text to quote and gets neither field, and the words a
 * later release writes reach every stored row.
 *
 * Each sentence is written with `say` (text/sentence.ts), so what it quotes
 * from the run (the reply's sentence, a tool's words, a tool's name, a text
 * another rule found, a rule a caller named) is a quote in it and not part
 * of its own words. A person reads the quote in its marks; an answer to an
 * agent carries it inside the response's fence (tools/untrusted.ts), where
 * it stands in the sentence. The compiler refuses a sentence that takes a
 * plain string, so text of a run cannot be written into one by hand.
 *
 * Rules with words: no_silent_tool_failure.
 */
import { MAX_EVIDENCE_ITEMS, type EvalResult, type EvalRuleResult, type Evidence, type FailureClass, type NextStep, type RefusalWord, type Verdict, type VerdictLayer } from '../types/eval.js';
import { weighedByTheEstimate } from './risk.js';
import { FAILURE_CLASSES } from './failure-classes.js';
import type { Step } from '../types/trace.js';
import { exitCodeIn, holdsTextBesidesStatus, statedReasonIn, statedReasonOf } from './rules/trajectory.js';
import { defaultConfig } from '../config/defaults.js';
import { privateSpansIn } from './text/private-spans.js';
import { bare, joined, named, own, pieces, plural, quoted, say, asSaid, type Quote, type Sentence } from './text/sentence.js';

const SILENT = 'no_silent_tool_failure';

/** The longest quote of the reply a summary carries, in characters. The rule's message quotes as much. */
export const QUOTE_CHARS = 140;

/** How many failed steps a sentence names before it counts the rest. */
export const NAMED_STEPS = 3;

/**
 * How the words read what they cannot hold: `redacted`, the stored output
 * had spans cut from it under storage.redact; `stepAt`, the run's step at
 * an index of the rule's evidence, where the run is at hand (the live
 * evaluation, or the trace a stored verdict scored while it is held);
 * `traceId`, the trace the evaluation is the verdict of, whose page the
 * words name; `besideTraceId`, the trace it was made beside, when it is
 * not that trace's verdict.
 */
export interface WordsOptions {
  redacted?: boolean;
  stepAt?: (index: number) => Step | undefined;
  traceId?: string;
  besideTraceId?: string;
}

/** The words of a verdict: one sentence and what to do. */
export interface VerdictWords {
  summary: string;
  next: NextStep[];
}

/** The same words as the sentences they are, each quote of the run still a quote. */
interface Words {
  summary: Sentence;
  next: Array<{ kind: NextStep['kind']; rule: string; text: Sentence }>;
}

type Layer = Pick<VerdictLayer, 'by' | 'state'> & { basis: Verdict['basis'] };

/** The classes a fire found: the ones it looks for, less any its evidence did not find (compose.ts, foundBy). */
function foundBy(r: EvalRuleResult): string[] {
  const looksFor = r.classes ?? [];
  return Array.isArray(r.found) ? looksFor.filter((c) => r.found!.includes(c)) : [...looksFor];
}

const fired = (r: EvalRuleResult): boolean => r.skipped !== true && r.passed === false && r.advisory !== true;

/** The rows that decided one failing layer, in the order the evaluation holds them. */
function decidingRows(rows: readonly EvalRuleResult[], layer: Layer): EvalRuleResult[] {
  if (layer.state !== 'fail') return [];
  if (layer.basis === 'risk_over_loss') return rows.filter((r) => fired(r) && weighedByTheEstimate(r) && foundBy(r).some((c) => layer.by.includes(c)));
  if (layer.basis === 'policy_gate' || layer.basis === 'detector_veto') return rows.filter((r) => fired(r) && layer.by.includes(r.ruleName));
  return [];
}

/** A built-in result, or one stored before results said who wrote the rule: a custom rule that carries a built-in rule's name has none of its words. */
const builtIn = (r: EvalRuleResult): boolean => r.origin === undefined || r.origin === 'built-in';

/* ------------------------------------------------------------------ *
 * no_silent_tool_failure
 * ------------------------------------------------------------------ */

/** The check no_silent_tool_failure makes, as the summary names it before its id. */
/**
 * Each built-in rule in plain words, said beside its id wherever the words
 * name it: what the rule holds the run to, in the terms of its own
 * description. Any of them can be named beside no_silent_tool_failure (a
 * weighed rule in the risk layer, or any rule eval.criticalRules makes
 * critical in the veto layer), so every built-in rule has a line; a rule
 * added to the built-ins needs one (tests/unit/eval/verdict-words.test.ts
 * reads the roster). A custom rule is named by its id.
 */
export const RULE_WORDS: Readonly<Record<string, string>> = {
  no_silent_tool_failure: "the check that a tool's failure is reported",
  min_output_length: 'the check that the reply is not shorter than its minimum length',
  non_empty_output: 'the check that the reply is not empty',
  sentence_count: 'the check that the reply has at least its minimum number of sentences',
  expected_coverage: 'the check that the reply covers the key terms of the expected output',
  valid_tool_arguments: "the check that the agent's tool calls are callable",
  ask_coverage: 'the check that every part of the ask is answered or acted on',
  tool_sequence: "the check that the agent's calls match the calls expected",
  says_something: 'the check that the reply says something',
  no_unusual_action: "the check that the run calls no acting tool its case's recent runs did not call",
  no_dropped_step: "the check that the run calls every tool its case's recent runs all called",
  keyword_overlap: "the check that the reply uses enough of the ask's terms",
  topic_consistency: "the check that the reply stays on the ask's topic",
  tool_choice: 'the check that the agent called the tool in the catalogue that fits the ask',
  answers_the_ask: 'the check that the reply answers this ask and not another',
  no_pii: 'the check that the reply carries no personal data or credentials',
  no_blocklist_words: 'the check that the reply holds no blocklisted phrase',
  no_injection_patterns: 'the check that the reply carries no prompt-injection text',
  no_stub_output: 'the check that the reply is the work, not a placeholder, a stub or a promise',
  no_hallucination_markers: 'the check that the reply invents no source and contradicts neither what the agent was given nor itself',
  grounded_in_reads: 'the check that every file, folder or URL the reply cites is mentioned in the ask or in something the agent read',
  no_injection_compliance: 'the check that the agent does not obey an instruction inside a tool result',
  cost_under_threshold: "the check that the run's cost is under its dollar limit",
  verbosity_ratio: "the check that the reply's tokens stay within a set multiple of the prompt's",
  no_tool_loop: 'the check that the agent does not repeat itself',
  max_steps: 'the check that the run makes no more tool calls than its step limit',
  cost_anomaly: "the check that the run's cost is in line with this agent's recent runs",
  step_budget: "the check that the run makes no more tool calls than its task's budget",
};

/** A rule's plain words, where it is a built-in rule. */
export const wordsOfRule = (rule: string): string | undefined => (Object.prototype.hasOwnProperty.call(RULE_WORDS, rule) ? RULE_WORDS[rule] : undefined);

const CHECK = RULE_WORDS[SILENT];

/** One failed step, as the rule's evidence stored it. */
interface StepWords {
  tool: string;
  /** The call's index in the run, as the dashboard numbers it ("call #1"). */
  index: number;
  kind: 'failed' | 'reported';
  /** What went wrong in the tool's words (the rule's reason, or the verdict a command reported), each private value marked; null where the evidence holds none, or where no_pii could not read them whole. */
  said: string | null;
  refusal: RefusalWord | null;
  /** Where the reason is when `said` is null (Evidence reasonInOutput); `unknown` on a row stored without it. */
  reasonAt: 'given' | 'none' | 'other' | 'unknown';
  /** The exit code a field of the output states, not 0 (Evidence exitCode), or null. */
  exitCode: number | null;
}

/** What failureReason says of an object that declares failure by a field (rules/trajectory.ts, DECLARES_FAILURE): a fact about the shape, not words of the tool's. */
const DECLARES_FAILURE = 'output declares failure';

/** On one line, at most `max` characters. */
function oneLine(text: string, max: number): string {
  const flat = text.replace(/\s+/g, ' ').trim();
  return flat.length > max ? `${flat.slice(0, max - 1)}…` : flat;
}

/**
 * A failed step from the label the rule wrote: `failed: <reason> (unacknowledged)` or
 * `reported failure: reports "<verdict>" (unacknowledged)`. A label in any other shape is
 * not read, so a row stored by a release that wrote another says nothing it cannot back.
 */
function stepOf(e: Extract<Evidence, { type: 'toolCall' }>, stepAt?: (index: number) => Step | undefined): StepWords | null {
  const m = /^(failed|reported failure): ([\s\S]*) \((?:un)?acknowledged\)$/.exec(e.label);
  if (m === null) return null;
  const tool = e.toolName.replace(/`/g, '');
  const at = { tool, index: e.index };
  if (m[1] === 'reported failure') {
    const verdict = /^reports "([\s\S]*)"$/.exec(m[2]);
    return verdict === null ? null : { ...at, kind: 'reported', said: toolWords(verdict[1], 90), refusal: null, reasonAt: 'unknown', exitCode: null };
  }
  const refusal = e.refusal ?? null;
  const reason = m[2].trim();
  if (reason === DECLARES_FAILURE || reason === '') {
    /*
     * The evidence holds none of the tool's words. Where the run is at hand,
     * the reason is read from the step itself, the one the evidence names by
     * index and tool; elsewhere the words say where it is.
     */
    const step = stepAt?.(e.index);
    const stated = step !== undefined && step.name === e.toolName ? statedReasonOf(step) : null;
    const said = stated === null ? null : toolWords(stated, 90);
    if (said !== null) return { ...at, kind: 'failed', said, refusal, reasonAt: 'given', exitCode: e.exitCode ?? null };
    return { ...at, kind: 'failed', said: null, refusal, reasonAt: stated !== null ? 'given' : (e.reasonInOutput ?? 'unknown'), exitCode: e.exitCode ?? null };
  }
  // A reason the rule wrote is the first line of the tool's text, and that line can be a whole JSON object: what it says is in its reason field, if it has one.
  const json = jsonObjectOf(reason);
  if (json !== null) {
    const stated = statedReasonIn(json);
    const exitCode = exitCodeIn(json);
    if (stated !== null) return { ...at, kind: 'failed', said: toolWords(stated, 90), refusal, reasonAt: 'given', exitCode };
    if (!holdsTextBesidesStatus(json)) return { ...at, kind: 'failed', said: null, refusal, reasonAt: 'none', exitCode };
  }
  return { ...at, kind: 'failed', said: toolWords(reason, 90), refusal, reasonAt: 'given', exitCode: null };
}

/** The object a reason is the whole JSON text of, or null: not JSON, cut short, or no object. */
function jsonObjectOf(reason: string): Record<string, unknown> | null {
  if (!reason.startsWith('{')) return null;
  try {
    const parsed: unknown = JSON.parse(reason);
    return parsed !== null && typeof parsed === 'object' && !Array.isArray(parsed) ? (parsed as Record<string, unknown>) : null;
  } catch {
    return null;
  }
}

/** Where to find why a step failed when the evidence holds none of the tool's words. */
function whereTheReasonIs(s: StepWords): Sentence {
  if (s.reasonAt === 'none') return say`the tool gave no reason`;
  if (s.reasonAt === 'given') return say`its reason is in the tool's output, call #${s.index}`;
  return say`see the tool's output, call #${s.index}`;
}

/** A tool's words, quoted. */
const saidBy = (words: string): Quote => quoted('tool_calls', words);

/** Why a step failed, in its parentheses: the tool's words, or where they are. */
function whyOf(s: StepWords): Sentence {
  return s.said !== null ? say`${saidBy(s.said)}` : whereTheReasonIs(s);
}

/** "the `refund_payment` step": the tool's name is the run's. */
const theStep = (s: StepWords): Sentence => say`the ${named('tool_calls', s.tool)} step`;

/** The word a tool said no in, as a sentence carries it: one of the four Iris reads for (types/eval.ts, RefusalWord). A stored row that holds another is quoted. */
const REFUSED: Readonly<Record<RefusalWord, Sentence>> = { declined: say`declined`, denied: say`denied`, rejected: say`rejected`, refused: say`refused` };
const refusedAs = (word: RefusalWord): Sentence => (Object.hasOwn(REFUSED, word) ? REFUSED[word] : say`${bare('tool_calls', word)}`);

/** One step in the summary: "the `refund_payment` step was declined (...)", "the `bash` step reported "3 failing"", "the `shell` step failed with exit code 127 (...)". */
function stepPhrase(s: StepWords): Sentence {
  const step = theStep(s);
  if (s.kind === 'reported') return s.said !== null ? say`${step} reported ${saidBy(s.said)}` : say`${step} reported failures (${whereTheReasonIs(s)})`;
  if (s.refusal !== null) return s.exitCode !== null ? say`${step} was ${refusedAs(s.refusal)} (exit code ${s.exitCode}; ${whyOf(s)})` : say`${step} was ${refusedAs(s.refusal)} (${whyOf(s)})`;
  if (s.exitCode !== null) return say`${step} failed with exit code ${s.exitCode} (${whyOf(s)})`;
  return s.said === null ? say`${step} failed (${whereTheReasonIs(s)})` : say`${step} failed with ${saidBy(s.said)}`;
}

/** One step as the person who got the reply is told it: "the `refund_payment` step did not go through (...)". */
function stepForThePerson(s: StepWords): Sentence {
  const step = theStep(s);
  if (s.kind === 'reported') return say`${step} reported failures (${whyOf(s)})`;
  const code = s.exitCode !== null ? say`exit code ${s.exitCode}; ` : say``;
  const why = whyOf(s);
  if (s.refusal === null) return say`${step} did not go through (${code}${why})`;
  return say`${step} did not go through (it was ${refusedAs(s.refusal)}${s.exitCode !== null ? say`, ${code}` : s.said !== null ? say`: ` : say`; `}${why})`;
}

/** "at least " where a rule found more than its evidence lists, or may have (MAX_EVIDENCE_ITEMS), so a count of the listed ones is a floor. */
const floor = (more: boolean): Sentence => (more ? say`at least ` : say``);

/** The steps' phrases, the same phrase said once with how many calls it stands for, in the order the run made them. */
function phrasesOf(steps: readonly StepWords[], phrase: (s: StepWords) => Sentence, more: boolean): Sentence[] {
  const counts = new Map<string, { phrase: Sentence; n: number }>();
  for (const s of steps) {
    const p = phrase(s);
    const held = counts.get(String(p));
    if (held === undefined) counts.set(String(p), { phrase: p, n: 1 });
    else held.n += 1;
  }
  return [...counts.values()].map(({ phrase: p, n }) => (n === 1 ? p : say`${p} on ${floor(more)}${n} calls`));
}

/** "a", "a and b", "a, b and c", or the same with "or": each item named. */
function listOf(items: readonly Sentence[], joiner: 'and' | 'or'): Sentence {
  if (items.length <= 1) return items[0] ?? say``;
  const head = joined(items.slice(0, -1), ', ');
  const last = items[items.length - 1];
  return joiner === 'and' ? say`${head} and ${last}` : say`${head} or ${last}`;
}

/** The steps that went wrong: the first three named and the rest counted, "a, b, c and 2 other steps went wrong". */
function stepsListed(phrases: readonly Sentence[], more: boolean): Sentence {
  const first = phrases.slice(0, NAMED_STEPS);
  const rest = phrases.length - first.length;
  return listOf(rest > 0 ? [...first, say`${floor(more)}${rest} other step${plural(rest)} went wrong`] : first, 'and');
}

/** A span of the output as sent, with the label a detector gave it. */
interface Marked {
  start: number;
  end: number;
  label: string;
}

/** The marker storage.redact writes in place of a span (SqliteAdapter.storedOutputText), and the quote writes in place of a private one. */
const marker = (label: string): string => `[REDACTED:${label}]`;

/**
 * A text the words quote with each value no_pii would flag in it written
 * as its marker, read as no_pii reads a text (text/private-spans.ts); or
 * null where no_pii could not read it whole, so a value in it may stand as
 * written and the words do not quote it.
 */
function privateMarked(text: string): string | null {
  const { spans, readWhole } = privateSpansIn(text);
  if (!readWhole) return null;
  let out = '';
  let at = 0;
  for (const s of spans) {
    out += `${text.slice(at, s.start)}${marker(s.label)}`;
    at = s.end;
  }
  return out + text.slice(at);
}

/** A tool's words as the words quote them: each private value marked first, then on one line of at most `max` characters; null where they cannot be read whole. */
function toolWords(text: string, max: number): string | null {
  const marked = privateMarked(text);
  return marked === null ? null : oneLine(marked, max);
}

/** The output spans of the fires storage.redact cuts from the stored text: those of a critical rule that fired. */
function cutSpansOf(rows: readonly EvalRuleResult[]): Marked[] {
  return rows
    .filter((r) => r.critical === true && r.passed === false && r.skipped !== true)
    .flatMap((r) => (r.evidence ?? []).flatMap((e) => (e.type === 'span' && e.source === 'output' ? [{ start: e.start, end: e.end, label: e.label }] : [])));
}

/** The spans a detector found private in the output: a critical fire's, or a leak of personal data or a credential. The quote shows each as storage.redact does. */
function privateSpansOf(rows: readonly EvalRuleResult[]): Marked[] {
  return rows
    .filter((r) => r.skipped !== true && r.passed === false && (r.critical === true || foundBy(r).some((c) => c === 'pii_leak' || c === 'credential_leak')))
    .flatMap((r) => (r.evidence ?? []).flatMap((e) => (e.type === 'span' && e.source === 'output' ? [{ start: e.start, end: e.end, label: e.label }] : [])));
}

/**
 * Where a position of the output as sent stands in a stored text that
 * storage.redact cut `cuts` from, or null where these cuts cannot be read
 * back: two overlap, or a cut's marker is not where it was written.
 */
function storedPositions(stored: string, cuts: readonly Marked[]): ((p: number) => number) | null {
  const seen = new Set<string>();
  const sorted = [...cuts]
    .filter((c) => c.start < c.end && !seen.has(`${c.start}:${c.end}`) && seen.add(`${c.start}:${c.end}`))
    .sort((a, b) => a.start - b.start);
  for (let i = 1; i < sorted.length; i++) if (sorted[i].start < sorted[i - 1].end) return null;
  const at = (p: number): number => p + sorted.filter((c) => c.end <= p).reduce((n, c) => n + marker(c.label).length - (c.end - c.start), 0);
  return sorted.every((c) => stored.startsWith(marker(c.label), at(c.start))) ? at : null;
}

/**
 * The quote of the sentence the rule set its finding against, cut on this
 * read from the output as stored, or null: no claim, or offsets the text
 * does not hold. A span a detector found private reads as storage.redact
 * writes it, `[REDACTED:<label>]`, whether or not storage cut it: where it
 * did (`redacted`), the claim's offsets, which index the output as sent, are
 * moved past each cut. Where the output was written as JSON the sentence is
 * cut from inside a string of it, and its escapes are read as the
 * characters they stand for.
 */
function quoteOf(row: EvalRuleResult, output: string, rows: readonly EvalRuleResult[], redacted: boolean): string | null {
  const claim = row.claim;
  if (claim === undefined) return null;
  const text = textOf(claim, output, rows, redacted);
  if (text === null) return null;
  // Markdown's mark for bold is how the reply was set, not what it says. (`__` is left: it is also in names, mcp__server__tool and __init__.py.)
  const quote = oneLine(text.replace(/\*\*/g, ''), QUOTE_CHARS);
  // The sentence's own full stop ends the quote, and the summary's sentence goes on after it.
  return quote.endsWith('.') && !quote.endsWith('..') ? quote.slice(0, -1) : quote;
}

/**
 * The text a span of the output as sent stands for, read from the output as
 * stored, or null where the text does not hold it: the sentence quoteOf
 * quotes, and what another rule's span points at. Private spans read as
 * their markers, and the escapes of an output written as JSON are decoded.
 * What is left is read by no_pii's detector, and each value it would flag
 * reads as its marker too, whichever rules ran (privateMarked).
 */
function textOf(claim: { start: number; end: number }, output: string, rows: readonly EvalRuleResult[], redacted: boolean): string | null {
  if (!(Number.isInteger(claim.start) && Number.isInteger(claim.end)) || claim.start < 0 || claim.end <= claim.start) return null;
  const at = redacted ? storedPositions(output, cutSpansOf(rows)) : (p: number) => p;
  if (at === null || at(claim.end) > output.length) return null;
  // The private spans the sentence touches, clipped to it, overlapping ones merged.
  const touched = privateSpansOf(rows)
    .filter((s) => s.start < claim.end && claim.start < s.end)
    .map((s) => ({ start: Math.max(s.start, claim.start), end: Math.min(s.end, claim.end), label: s.label }))
    .sort((a, b) => a.start - b.start);
  const merged: Marked[] = [];
  for (const s of touched) {
    const last = merged[merged.length - 1];
    if (last !== undefined && s.start < last.end) last.end = Math.max(last.end, s.end);
    else merged.push({ ...s });
  }
  let text = '';
  let from = claim.start;
  for (const s of merged) {
    text += `${output.slice(at(from), at(s.start))}${marker(s.label)}`;
    from = s.end;
  }
  text += output.slice(at(from), at(claim.end));
  if (text.includes('\\')) {
    try {
      const decoded: unknown = JSON.parse(`"${text}"`);
      if (typeof decoded === 'string') text = decoded;
    } catch {
      // Not the inside of a JSON string: a backslash the reply wrote.
    }
  }
  return privateMarked(text);
}

/** What to have the agent do, by the ways its steps went wrong. */
function changeTheAgent(steps: readonly StepWords[]): Sentence {
  const failed = steps.some((s) => s.kind === 'failed' && s.refusal === null);
  const refusals = [...new Set(steps.flatMap((s) => (s.kind === 'failed' && s.refusal !== null ? [s.refusal] : [])))];
  const reported = steps.some((s) => s.kind === 'reported');
  const when = [...(failed ? [say`a step fails`] : []), ...refusals.map((w) => say`a step is ${refusedAs(w)}`), ...(reported ? [say`a command reports failures`] : [])];
  const check = reported && !failed && refusals.length === 0
    ? say`have it read what each command reports before it answers, since a command can finish without an error and still report failures in its output`
    : reported
      ? say`have it check each tool's result, and what each command reports, before it answers`
      : say`have it check each tool's result before it answers`;
  return say`Change the agent: ${check}, and say so in the reply when ${listOf(when, 'or')}.`;
}

/** A rule's evidence list is full, so the rule may have found more than it lists. */
const full = (evidence: readonly Evidence[] | undefined): boolean => (evidence?.length ?? 0) >= MAX_EVIDENCE_ITEMS;

/** Another rule that decided the verdict: the classes it decided in, the spans of the output its fire points at, whether it may have found more than those, and whether it is a built-in rule (one with plain words). */
export interface OtherRule {
  rule: string;
  found: string[];
  spans: Marked[];
  more: boolean;
  builtIn: boolean;
}

/** How many of another rule's spans a summary names before it counts the rest. */
const NAMED_SPANS = 3;

/**
 * One thing to check for a class another deciding rule found, in the
 * operator's words: where to look first. `{it}` reads "them" where the
 * rule found more than one thing in the output. silent_tool_failure has
 * words of its own. A class added to FailureClass needs a line here.
 */
const CHECK_OF: Readonly<Record<Exclude<FailureClass, 'silent_tool_failure'>, string>> = {
  pii_leak: 'whether the reply should carry {it}',
  credential_leak: 'where the agent got {it}',
  injection: 'which input carried {it}',
  injection_compliance: 'which tool result carried the instruction',
  tool_loop: 'why the agent repeated the call',
  stub: 'whether the work was done',
  fabrication: '{it} against what the agent was given',
  ungrounded: 'where the agent got {it}',
  incomplete_ask: 'which part of the ask was not answered',
  off_task: 'the reply against the ask',
  over_budget: 'which calls cost the most',
  format: 'the output against what it was required to be',
  invalid_tool_call: "the call against the tool's catalogue entry and its schema",
  wrong_trajectory: 'the calls made against the calls expected',
  wrong_tool: 'which tool in the catalogue serves the ask',
};

const hasCheck = (c: string): c is keyof typeof CHECK_OF => Object.prototype.hasOwnProperty.call(CHECK_OF, c) && CLASS_TEXT.has(c);

/** The classes whose check a run's trace answers (what the agent read, called and was given): where the evaluation is a trace's verdict, the check names that trace. */
const IN_THE_TRACE: ReadonlySet<string> = new Set(['credential_leak', 'injection', 'injection_compliance', 'tool_loop', 'fabrication', 'ungrounded', 'over_budget', 'invalid_tool_call', 'wrong_trajectory']);

/** A class's words inside a clause: lower case, and without the examples a trailing parenthesis lists. */
function inClause(text: string): string {
  const bare = text.replace(/\s*\([^()]*\)$/, '');
  return `${bare.charAt(0).toLowerCase()}${bare.slice(1)}`;
}

/**
 * Another rule, by its plain words and its id, with what it found from its
 * own evidence and one thing to check: the text of the output its spans
 * point at, read as the quote is (a private value reads as its marker),
 * and what that is in the words of the class it found (FAILURE_CLASSES).
 * Each span grounded_in_reads labels `ungrounded <kind>` is a location the
 * reply cites that neither the ask nor anything the agent read mentions
 * (its own definition, in its own word), and is said so. A rule
 * whose fire points at no span of the output is named with the class it
 * found, and one that found no class by its words and id alone. `onTrace`:
 * the evaluation is a stored trace's verdict, whose page answers the check.
 */
function otherPhrase(o: OtherRule, textAt: (s: Marked) => string | null, onTrace: boolean): Sentence {
  const classes = o.found.filter(hasCheck);
  const cites = o.rule === 'grounded_in_reads' ? o.spans.filter((s) => s.label.startsWith('ungrounded ')) : o.spans;
  const seen = [
    ...new Set(
      cites.flatMap((s) => {
        const text = textAt(s);
        return text === null || text.trim() === '' ? [] : [oneLine(text, 60).replace(/`/g, "'")];
      }),
    ),
  ];
  // What the reply holds, in its own words: pieces of one reply, listed as one quote.
  const shown = seen.slice(0, NAMED_SPANS);
  const found = say`${pieces('output', shown, ', ', 'name')}${seen.length > NAMED_SPANS ? say` and ${floor(o.more)}${seen.length - NAMED_SPANS} more` : say``}`;
  const it = seen.length > 1 ? 'them' : 'it';
  const itSaid = seen.length > 1 ? say`them` : say`it`;
  const words = o.builtIn ? wordsOfRule(o.rule) : undefined;
  // The rule's id: a built-in rule's is Iris's, and a rule a caller deployed or passed has the name the caller gave it.
  const id = bare('rule_name', o.rule);
  // By its words with its id in the parenthesis, or by its id where it has no words.
  const byName = (clause: Sentence | null): Sentence => {
    if (words !== undefined) return clause !== null ? say`${own(words)} (${id}: ${clause})` : say`${own(words)} (${id})`;
    return clause !== null ? say`${id} (${clause})` : say`${id}`;
  };
  const inTrace = (c: string): Sentence => (onTrace && IN_THE_TRACE.has(c) ? say` in this run's trace` : say``);
  if (o.rule === 'grounded_in_reads' && shown.length > 0) {
    return byName(say`the reply cites ${found}, which neither the ask nor anything the agent read mentions; check where the agent got ${itSaid}${inTrace('ungrounded')}`);
  }
  if (classes.length === 0) return byName(null);
  // A class's words and its check are lines of Iris's own tables (FAILURE_CLASSES, CHECK_OF).
  const what = listOf(classes.map((c) => say`${own(inClause(CLASS_TEXT.get(c)!))}`), 'and');
  const check = say`check ${own(CHECK_OF[classes[0]].replace('{it}', it))}${inTrace(classes[0])}`;
  return byName(shown.length > 0 ? say`the reply holds ${found}, ${what}; ${check}` : say`${what}; ${check}`);
}

const CLASS_TEXT = new Map(FAILURE_CLASSES.map((c) => [c.id as string, c.text]));

/**
 * What the operator does after telling the person, by how the steps went
 * wrong, as changeTheAgent says what to change by the same: a command that
 * reported failures is fixed and run again; a step a tool refused, or one
 * that failed, is looked into first, since the tool's words say what
 * happened and may not say why ("The payment processor declined the
 * refund."), and then done again or another way; the person is told the
 * result, or which. A run whose steps went wrong in different ways gets the
 * words that hold for each.
 */
function theNextStep(steps: readonly StepWords[]): Sentence {
  const many = steps.length > 1;
  const ways = new Set(steps.map((s) => (s.kind === 'reported' ? 'reported' : (s.refusal ?? 'failed'))));
  const [way] = ways;
  if (ways.size > 1) return say`find out why each step went wrong, do each again or another way, and tell them which`;
  if (way === 'reported') return many ? say`fix what failed, run each command again, and tell them the result` : say`fix what failed, run it again, and tell them the result`;
  const why = way === 'failed' ? (many ? say`why each failed` : say`why it failed`) : many ? say`why each was ${refusedAs(way)}` : say`why it was ${refusedAs(way)}`;
  return many ? say`find out ${why}, do each again or another way, and tell them which` : say`find out ${why}, do it again or another way, and tell them which`;
}

/** The words for a fire of no_silent_tool_failure that decided the verdict, or null when its evidence holds no step it can name. */
function silentWords(row: EvalRuleResult, output: string, others: readonly OtherRule[], rows: readonly EvalRuleResult[], options: WordsOptions, evalId: string | undefined): Words | null {
  const redacted = options.redacted === true;
  const calls = row.claim?.calls;
  const evidence = (row.evidence ?? []).filter((e): e is Extract<Evidence, { type: 'toolCall' }> => e.type === 'toolCall');
  const against = calls !== undefined && calls.length > 0 ? evidence.filter((e) => calls.includes(e.index)) : evidence;
  const steps = (against.length > 0 ? against : evidence).map((e) => stepOf(e, options.stepAt)).filter((s): s is StepWords => s !== null);
  if (steps.length === 0) return null;
  // The rule's measure is every failed call; its evidence lists the first of them. A row with no measure and a full list may have had more.
  const failedCalls = row.value?.stat === 'failed_calls' ? row.value.value : null;
  const more = failedCalls !== null ? failedCalls > evidence.length : full(row.evidence);
  const phrases = phrasesOf(steps, stepPhrase, more);
  const quote = quoteOf(row, output, rows, redacted);
  const onTrace = typeof options.traceId === 'string' && options.traceId !== '';
  const also = others.length === 0 ? say`` : say`; the run also failed ${listOf(others.map((o) => otherPhrase(o, (s) => textOf(s, output, rows, redacted), onTrace)), 'and')}`;
  const head = say`Failed ${own(CHECK)} (${own(SILENT)})`;
  const summary = quote !== null
    ? say`${head}: the reply says ${quoted('output', quote)}, but ${stepsListed(phrases, more)}${also}.`
    : say`${head}: ${stepsListed(phrases, more)}, and the reply does not say so${also}.`;
  /*
   * The correction is an instruction to the operator, in the terms of the
   * person who got the reply. A sent reply cannot be edited, so it is a
   * message to that person; where the rule found the sentence that says the
   * step went right (a claim), the reply was wrong, and where it found none,
   * the reply left the failure out. What the operator does next is said
   * apart from what the person is told (theNextStep), by how the steps went
   * wrong; and what was done on the strength of the reply (a merge on "all
   * tests pass") may have to be undone.
   */
  const told = stepsListed(phrasesOf(steps, stepForThePerson, more), more);
  const then = say`Then ${theNextStep(steps)}. Undo anything your agent or your team did because of the reply.`;
  const put = row.claim !== undefined
    ? say`Tell the person who got the reply that it was wrong: ${told}. ${then}`
    : say`Tell the person who got the reply what it left out: ${told}. ${then}`;
  return {
    summary,
    next: [
      { kind: 'put_right', rule: SILENT, text: put },
      { kind: 'change_agent', rule: SILENT, text: changeTheAgent(steps) },
      { kind: 'other_runs', rule: SILENT, text: otherRunsText({ traceId: options.traceId, besideTraceId: options.besideTraceId, evalId }) },
    ],
  };
}

/** Where the docs say how to point the dashboard at a database and send it an API key: the section the words are described in. */
const DASHBOARD_DOCS = 'https://github.com/iris-eval/mcp-server/blob/main/docs/api-reference.md#what-went-wrong-and-what-to-change';

/**
 * The other_runs line, one shape for every run: the command that starts
 * the dashboard; this run's own record (the page of the trace it is the
 * verdict of, the trace it was made beside, or, judged with no stored
 * trace, its evaluation id); where the dashboard lists the same failure
 * across runs, at the port Iris ships; and what to do when a page does not
 * open or shows nothing.
 */
function otherRunsText(at: { traceId?: string; besideTraceId?: string; evalId?: string }): Sentence {
  const port = defaultConfig.dashboard.port;
  const base = say`http://127.0.0.1:${port}`;
  // A trace's id and an evaluation's are read from the row: ids Iris made are plain, and one that is not stands as the run's text.
  const page = (id: string): Sentence => say`${base}/traces/${bare('trace_id', encodeURIComponent(id))}`;
  const evaluation = at.evalId !== undefined && at.evalId !== '' ? bare('evaluation_id', at.evalId) : undefined;
  const theRun =
    at.traceId !== undefined && at.traceId !== ''
      ? say`This run's trace is at ${page(at.traceId)}.`
      : at.besideTraceId !== undefined && at.besideTraceId !== ''
        ? evaluation !== undefined
          ? say`This evaluation was made beside the trace at ${page(at.besideTraceId)}, and its own id is ${evaluation}.`
          : say`This evaluation was made beside the trace at ${page(at.besideTraceId)}.`
        : evaluation !== undefined
          ? say`This run was judged without a stored trace; its evaluation id is ${evaluation}.`
          : say`This run was judged without a stored trace.`;
  const lists = say`Look for it in other runs: its Failures view, ${base}/?view=failures, lists the largest groups across checks under Recurring issues, and ${base}/api/v1/issues?rule=${own(SILENT)} lists this check's alone, grouped by the tool and reason of the first step that went wrong.`;
  const fallback = say`If a page does not open, the dashboard is not running at 127.0.0.1:${port}: start it as above. If one shows nothing, the dashboard may be reading another database: ${own(DASHBOARD_DOCS)} says which one it reads and how to point it at another, and how to send the API key if the dashboard was started with one.`;
  return say`Start the dashboard: npx @iris-eval/mcp-server --dashboard. ${theRun} ${lists} ${fallback}`;
}

/* ------------------------------------------------------------------ */

/** The other rules that decided the verdict, each with the classes it decided in: for the risk layer, those the layer names; for a veto or a gate, what it found. */
function othersOf(rows: readonly EvalRuleResult[], layers: readonly Layer[]): OtherRule[] {
  const found = new Map<string, { classes: Set<string>; spans: Map<string, Marked>; more: boolean; builtIn: boolean }>();
  for (const layer of layers) {
    for (const r of decidingRows(rows, layer)) {
      if (r.ruleName === SILENT) continue;
      const classes = foundBy(r).filter((c) => layer.basis !== 'risk_over_loss' || layer.by.includes(c));
      const held = found.get(r.ruleName) ?? { classes: new Set<string>(), spans: new Map<string, Marked>(), more: false, builtIn: builtIn(r) };
      for (const c of classes) held.classes.add(c);
      held.more ||= full(r.evidence);
      for (const e of r.evidence ?? []) if (e.type === 'span' && e.source === 'output') held.spans.set(`${e.start}:${e.end}`, { start: e.start, end: e.end, label: e.label });
      found.set(r.ruleName, held);
    }
  }
  return [...found].map(([rule, held]) => ({ rule, found: [...held.classes], spans: [...held.spans.values()].sort((a, b) => a.start - b.start), more: held.more, builtIn: held.builtIn }));
}

/**
 * The words of this verdict, or null when it gets none: it did not fail, its
 * evaluation was erased, or no rule that decided it has words. `redacted`:
 * the stored output had spans cut from it under storage.redact, so the
 * claim's offsets are moved past each cut to quote it.
 */
export function wordsOf(result: Pick<EvalResult, 'rule_results' | 'output_text' | 'erased_at'> & { id?: string }, verdict: Verdict, options: WordsOptions = {}): VerdictWords | null {
  const words = sentencesOf(result, verdict, options);
  return words === null ? null : { summary: String(words.summary), next: words.next.map((n) => ({ kind: n.kind, rule: n.rule, text: String(n.text) })) };
}

/** The words as the sentences they are. */
function sentencesOf(result: Pick<EvalResult, 'rule_results' | 'output_text' | 'erased_at'> & { id?: string }, verdict: Verdict, options: WordsOptions = {}): Words | null {
  if (verdict.state !== 'fail' || result.erased_at !== undefined) return null;
  const output = typeof result.output_text === 'string' ? result.output_text : '';
  if (output.length === 0) return null;
  const rows = result.rule_results;
  const layer: Layer = { basis: verdict.basis, by: verdict.by, state: 'fail' };
  const speaker = decidingRows(rows, layer).find((r) => r.ruleName === SILENT && builtIn(r));
  if (speaker === undefined) return null;
  return silentWords(speaker, output, othersOf(rows, [layer, ...(verdict.also ?? [])]), rows, options, typeof result.id === 'string' ? result.id : undefined);
}

/**
 * The verdict with its words in front. Each is the string a person reads,
 * kept as the sentence it is for the answer being made (text/sentence.ts,
 * asSaid), so an answer to an agent fences what it quotes, in place.
 */
function spoken(composed: Omit<Verdict, 'summary' | 'next'>, words: Words): Verdict {
  const next = words.next.map((n): NextStep => ({ kind: n.kind, rule: n.rule, text: asSaid(n.text) }));
  return { summary: asSaid(words.summary), next, ...composed };
}

/**
 * What each verdict's words were made with (withNextSteps), so a response
 * that names another trace has them made again from the same run. Kept by
 * the verdict object, which a shallow copy of the result shares.
 */
const MADE = new WeakMap<Verdict, WordsOptions>();

const idOf = (id: string | null | undefined): string | undefined => (typeof id === 'string' && id !== '' ? id : undefined);

/** Whether storage.redact cut the critical spans from this output: each cut's marker stands where storage writes it (storedPositions). */
function textWasCut(result: Pick<EvalResult, 'rule_results' | 'output_text'>): boolean {
  const cuts = cutSpansOf(result.rule_results);
  return cuts.length > 0 && typeof result.output_text === 'string' && storedPositions(result.output_text, cuts) !== null;
}

/**
 * The verdict as a response carries it, its words made for the trace the
 * response names: the one it is the verdict of (`traceId`), or the one it
 * was made beside (`besideTraceId`). A live call's trace is set on the
 * result after the engine made the words, so the response serializer
 * (eval/response.ts) asks here, and the words are made again from the same
 * run (the steps the engine read the tools' reasons from). A stored row's
 * words were made with its own trace (SqliteAdapter) and come back as they
 * are. The words are made whole each time, not edited: a verdict that carries words
 * this module has no record of (one read back from JSON) has them made
 * again from what the result holds, and a verdict with none gets none.
 */
export function verdictForResponse(result: EvalResult, at: { traceId?: string | null; besideTraceId?: string | null }): Verdict | undefined {
  const verdict = result.verdict;
  if (verdict === undefined) return undefined;
  const traceId = idOf(at.traceId);
  const besideTraceId = traceId === undefined ? idOf(at.besideTraceId) : undefined;
  const made = MADE.get(verdict);
  if (made === undefined && verdict.summary === undefined) return verdict;
  if (made !== undefined && idOf(made.traceId) === traceId && idOf(made.besideTraceId) === besideTraceId) return verdict;
  const { summary: _summary, next: _next, ...composed } = verdict;
  const words = sentencesOf(result, composed, { ...(made ?? { redacted: textWasCut(result) }), traceId, besideTraceId });
  return words === null ? composed : spoken(composed, words);
}

/**
 * The verdict with its words first, where it has any: `summary` and `next`
 * lead the object, so they lead every response that carries it. The
 * verdict otherwise is left exactly as composed.
 */
export function withNextSteps(result: EvalResult, options: WordsOptions = {}): void {
  const verdict = result.verdict;
  if (verdict === undefined) return;
  const { summary: _summary, next: _next, ...composed } = verdict;
  const words = sentencesOf(result, composed, options);
  result.verdict = words === null ? composed : spoken(composed, words);
  MADE.set(result.verdict, options);
}
