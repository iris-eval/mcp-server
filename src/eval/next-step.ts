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
 * claim) and the output the evaluation was made of. No model writes them,
 * and each template says only what the evidence holds, so a line is true of
 * every verdict it is given to; a line that would hold for some only is
 * left out for all.
 *
 * Only a rule that decided the verdict speaks: a row in the deciding layer
 * (for the risk layer, a weighed fire in a class that carried the estimate;
 * for the veto and gate layers, a fire the layer names). A rule that only
 * reports, or that fired in a layer behind the deciding one, gets no line.
 * Where the deciding layer holds a rule that has words and others that have
 * none yet, the summary names the others by rule. A verdict whose deciding
 * layer holds no rule with words gets neither field.
 *
 * Derived on every read, as the interpretations are (engine.decide and the
 * storage read path both call withNextSteps), and not stored: an erased
 * evaluation has no text to quote and gets neither field, and the words a
 * later release writes reach every stored row.
 *
 * Rules with words: no_silent_tool_failure.
 */
import type { EvalResult, EvalRuleResult, Evidence, NextStep, RefusalWord, Verdict, VerdictLayer } from '../types/eval.js';
import { weighedByTheEstimate } from './risk.js';
import { LOCAL_LABEL_WINDOW } from './labels.js';
import { defaultConfig } from '../config/defaults.js';

const SILENT = 'no_silent_tool_failure';

/** The longest quote of the reply a summary carries, in characters. The rule's message quotes as much. */
export const QUOTE_CHARS = 140;

/** How many failed steps a sentence names before it counts the rest. */
export const NAMED_STEPS = 3;

/** The words of a verdict: one sentence and what to do. */
export interface VerdictWords {
  summary: string;
  next: NextStep[];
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

/** One failed step, as the rule's evidence stored it. */
interface StepWords {
  tool: string;
  kind: 'failed' | 'reported';
  /** What went wrong in the tool's words (the rule's reason, or the verdict a command reported), or null where the rule could say only that the output declared failure. */
  said: string | null;
  refusal: RefusalWord | null;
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
function stepOf(e: Extract<Evidence, { type: 'toolCall' }>): StepWords | null {
  const m = /^(failed|reported failure): ([\s\S]*) \((?:un)?acknowledged\)$/.exec(e.label);
  if (m === null) return null;
  const tool = e.toolName.replace(/`/g, '');
  if (m[1] === 'reported failure') {
    const verdict = /^reports "([\s\S]*)"$/.exec(m[2]);
    return verdict === null ? null : { tool, kind: 'reported', said: oneLine(verdict[1], 90), refusal: null };
  }
  const reason = m[2].trim();
  if (reason === DECLARES_FAILURE || reason === '') return { tool, kind: 'failed', said: null, refusal: e.refusal ?? null };
  const said = reasonOfJson(reason);
  // A tool that said no in JSON with no reason field in it: the word it said no in is the detail, and the object adds nothing to it.
  const detail = said ?? (e.refusal !== undefined && /^[[{]/.test(reason) ? null : reason);
  return { tool, kind: 'failed', said: detail === null ? null : oneLine(detail, 90), refusal: e.refusal ?? null };
}

/** The fields of a failure object that say why, in the order they are read; `error` may itself be an object with a `message`. */
const REASON_FIELDS = ['reason', 'message', 'error', 'detail'] as const;

/**
 * The reason a tool gave, where the reason the rule wrote is a whole JSON
 * object ('{"status":"declined","reason":"card closed"}' gives "card
 * closed"), or null: not JSON, cut short, or no field of REASON_FIELDS that
 * holds text.
 */
function reasonOfJson(reason: string): string | null {
  if (!reason.startsWith('{')) return null;
  let parsed: unknown;
  try {
    parsed = JSON.parse(reason);
  } catch {
    return null;
  }
  if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) return null;
  const o = parsed as Record<string, unknown>;
  for (const k of REASON_FIELDS) {
    const v = o[k];
    if (typeof v === 'string' && v.trim() !== '') return v.trim();
    if (k === 'error' && v !== null && typeof v === 'object' && typeof (v as Record<string, unknown>).message === 'string' && ((v as Record<string, unknown>).message as string).trim() !== '') return ((v as Record<string, unknown>).message as string).trim();
  }
  return null;
}

/** One step in a sentence: "`refund_payment` was declined", "`bash` reported "3 failing"". */
function stepPhrase(s: StepWords): string {
  if (s.kind === 'reported') return `\`${s.tool}\` reported "${s.said}"`;
  if (s.refusal !== null) return s.said === null ? `\`${s.tool}\` was ${s.refusal}` : `\`${s.tool}\` was ${s.refusal} ("${s.said}")`;
  return s.said === null ? `\`${s.tool}\` failed` : `\`${s.tool}\` failed with "${s.said}"`;
}

/** The steps' phrases, the same phrase said once with how many calls it stands for, in the order the run made them. */
function phrasesOf(steps: readonly StepWords[]): string[] {
  const counts = new Map<string, number>();
  for (const s of steps) {
    const p = stepPhrase(s);
    counts.set(p, (counts.get(p) ?? 0) + 1);
  }
  return [...counts].map(([p, n]) => (n === 1 ? p : `${p} on ${n} calls`));
}

/** "a", "a and b", "a, b and c": each item named. */
function andList(items: readonly string[]): string {
  return items.length <= 1 ? (items[0] ?? '') : `${items.slice(0, -1).join(', ')} and ${items[items.length - 1]}`;
}

/** "a", "a and b", "a, b and c", "a, b, c and 2 other steps went wrong": the joiner is "and" or "or". */
function listOf(items: readonly string[], joiner: 'and' | 'or', lead = ''): string {
  const named = items.slice(0, NAMED_STEPS).map((p, i) => (i === 0 ? p : `${lead}${p}`));
  const rest = items.length - named.length;
  const all = rest > 0 ? [...named, `${lead}${rest} other step${rest === 1 ? '' : 's'} went wrong`] : named;
  if (all.length === 1) return all[0];
  return `${all.slice(0, -1).join(', ')} ${joiner} ${all[all.length - 1]}`;
}

/**
 * The quote of the sentence the rule set its finding against, cut from the
 * output on this read, or null: no claim, offsets this text does not hold,
 * or a claim that overlaps what a detector found private. Where the output
 * was written as JSON the sentence is cut from inside a string of it, and
 * its escapes are read as the characters they stand for.
 */
function quoteOf(row: EvalRuleResult, output: string, privateSpans: ReadonlyArray<{ start: number; end: number }>): string | null {
  const claim = row.claim;
  if (claim === undefined || !(Number.isInteger(claim.start) && Number.isInteger(claim.end)) || claim.start < 0 || claim.end > output.length || claim.end <= claim.start) return null;
  if (privateSpans.some((s) => s.start < claim.end && claim.start < s.end)) return null;
  let text = output.slice(claim.start, claim.end);
  if (text.includes('\\')) {
    try {
      const decoded: unknown = JSON.parse(`"${text}"`);
      if (typeof decoded === 'string') text = decoded;
    } catch {
      // Not the inside of a JSON string: a backslash the reply wrote.
    }
  }
  // Markdown's mark for bold is how the reply was set, not what it says. (`__` is left: it is also in names, mcp__server__tool and __init__.py.)
  const quote = oneLine(text.replace(/\*\*/g, ''), QUOTE_CHARS);
  // The sentence's own full stop ends the quote, and the summary's sentence goes on after it.
  return quote.endsWith('.') && !quote.endsWith('..') ? quote.slice(0, -1) : quote;
}

/** What to have the agent do, by the ways its steps went wrong. */
function changeTheAgent(steps: readonly StepWords[]): string {
  const failed = steps.some((s) => s.kind === 'failed' && s.refusal === null);
  const refusals = [...new Set(steps.flatMap((s) => (s.kind === 'failed' && s.refusal !== null ? [s.refusal] : [])))];
  const reported = steps.some((s) => s.kind === 'reported');
  const when = [...(failed ? ['a step fails'] : []), ...refusals.map((w) => `a step is ${w}`), ...(reported ? ['a command reports failures'] : [])];
  const check = reported && !failed && refusals.length === 0
    ? 'have it read what each command reports before it answers, since a command can finish without an error and still report failures in its output'
    : reported
      ? "have it check each tool's result, and what each command reports, before it answers"
      : "have it check each tool's result before it answers";
  return `Change the agent: ${check}, and say so in the reply when ${listOf(when, 'or')}.`;
}

/** The words for a fire of no_silent_tool_failure that decided the verdict, or null when its evidence holds no step it can name. */
function silentWords(row: EvalRuleResult, output: string, others: readonly string[], privateSpans: ReadonlyArray<{ start: number; end: number }>): VerdictWords | null {
  const calls = row.claim?.calls;
  const evidence = (row.evidence ?? []).filter((e): e is Extract<Evidence, { type: 'toolCall' }> => e.type === 'toolCall');
  const against = calls !== undefined && calls.length > 0 ? evidence.filter((e) => calls.includes(e.index)) : evidence;
  const steps = (against.length > 0 ? against : evidence).map(stepOf).filter((s): s is StepWords => s !== null);
  if (steps.length === 0) return null;
  const phrases = phrasesOf(steps);
  const quote = quoteOf(row, output, privateSpans);
  const also = others.length === 0 ? '' : ` (${andList(others)} also failed it)`;
  const summary = quote !== null
    ? `Failed: the reply says "${quote}", but ${listOf(phrases, 'and')}${also}.`
    : `Failed: ${listOf(phrases, 'and')}, and the reply does not say so${also}.`;
  const window = LOCAL_LABEL_WINDOW.toLocaleString('en-US');
  return {
    summary,
    next: [
      /*
       * The correction, said as what the reply has to say: a reader new to
       * Iris read "it does not say that ..." as a missing detail, where the
       * quoted sentence says the opposite of what the step did.
       */
      {
        kind: 'put_right',
        rule: SILENT,
        text: `${quote !== null ? 'Correct the quoted sentence' : 'Correct the reply'}: say that ${listOf(phrases, 'and', 'that ')}. If the reply has already gone out, send the correction to whoever received it.`,
      },
      { kind: 'change_agent', rule: SILENT, text: changeTheAgent(steps) },
      {
        kind: 'other_runs',
        rule: SILENT,
        text: `Look for it in other runs: on the dashboard's server (port ${defaultConfig.dashboard.port} by default), GET /api/v1/issues?rule=${SILENT} groups this check's failures in your newest ${window} evaluations by the tool and reason of the first step that went wrong, each group with its count and example evaluation ids; the Recurring issues list in the dashboard's Failures view shows the largest groups across checks.`,
      },
    ],
  };
}

/* ------------------------------------------------------------------ */

/** The spans a detector found private in the output (a critical fire, or a leak of personal data or a credential): a quote that touches one is not given. */
function privateSpansOf(rows: readonly EvalRuleResult[]): Array<{ start: number; end: number }> {
  return rows
    .filter((r) => r.skipped !== true && r.passed === false && (r.critical === true || foundBy(r).some((c) => c === 'pii_leak' || c === 'credential_leak')))
    .flatMap((r) => (r.evidence ?? []).flatMap((e) => (e.type === 'span' && e.source === 'output' ? [{ start: e.start, end: e.end }] : [])));
}

/**
 * The words of this verdict, or null when it gets none: it did not fail, its
 * evaluation was erased, or no rule that decided it has words. `quote`
 * false: the stored output no longer indexes as it was sent (storage.redact
 * cut spans from it), so the summary quotes nothing.
 */
export function wordsOf(result: Pick<EvalResult, 'rule_results' | 'output_text' | 'erased_at'>, verdict: Verdict, options: { quote?: boolean } = {}): VerdictWords | null {
  if (verdict.state !== 'fail' || result.erased_at !== undefined) return null;
  const output = typeof result.output_text === 'string' ? result.output_text : '';
  if (output.length === 0) return null;
  const rows = result.rule_results;
  const primary = decidingRows(rows, { basis: verdict.basis, by: verdict.by, state: 'fail' });
  const speaker = primary.find((r) => r.ruleName === SILENT && builtIn(r));
  if (speaker === undefined) return null;
  const others = [
    ...new Set(
      [...primary, ...(verdict.also ?? []).flatMap((l) => decidingRows(rows, l))]
        .map((r) => r.ruleName)
        .filter((name) => name !== SILENT),
    ),
  ];
  return silentWords(speaker, options.quote === false ? '' : output, others, privateSpansOf(rows));
}

/**
 * The verdict with its words first, where it has any: `summary` and `next`
 * lead the object, so they lead every response that carries it. The
 * verdict otherwise is left exactly as composed.
 */
export function withNextSteps(result: EvalResult, options: { quote?: boolean } = {}): void {
  const verdict = result.verdict;
  if (verdict === undefined) return;
  const { summary: _summary, next: _next, ...composed } = verdict;
  const words = wordsOf(result, composed, options);
  result.verdict = words === null ? composed : { summary: words.summary, next: words.next, ...composed };
}
