/*
 * The step layer — one reading of "what the agent did", whatever shape it
 * arrived in.
 *
 * The same execution reaches Iris three ways: as `tool_calls[]` on the
 * capture path, as OpenTelemetry spans with `kind: 'TOOL'`, and as
 * an OTLP receiver's translation of the same. Until now only the first was
 * evaluated. Spans are stored, indexed, timed, status-coded and exported,
 * and no rule has ever read one — so a trace captured by an OTel
 * instrumentation got every trajectory rule SKIPPED. That reads as "not
 * judged", which is honest, but the data was there the whole time.
 *
 * `Step` is that one reading. Nothing here changes a verdict: the module
 * lands before any rule uses it, and the two shipped trajectory rules keep
 * reading `context.toolCalls` until the migration that follows proves
 * itself by regenerating the proof numbers byte for byte.
 *
 * WHY THIS IS NOT IN trajectory.ts. That module is pinned byte for byte
 * into the website's vendored rule library (tests/playground-parity.test.ts)
 * and span derivation is server-only — the playground has no spans and
 * never will. Pinning it would vendor this code into a browser bundle for a
 * path that cannot be taken.
 *
 * WHY RULES CALL stepsOf() AND NEVER context.steps. The engine populates
 * `steps` once per evaluation, but the engine is not the only caller:
 * proof/run.ts measures a corpus case by calling `rule.evaluate(...)`
 * directly. A rule that read the field would see undefined on every corpus
 * case, skip, and be unmeasurable — and a rule with no published
 * measurement cannot enter the risk layer at all (src/eval/risk.ts drops
 * it). stepsOf() reads the field when the engine filled it and derives
 * otherwise, so one rule sees one trajectory on every path.
 */
import type { EvalContext } from '../types/eval.js';
import type { Span, Step, StepSource, ToolCallRecord } from '../types/trace.js';
import { jsonTextDepth, MAX_JSON_TEXT_DEPTH } from '../utils/element-count.js';
import { stringsOf, textsOf, type ToolTexts } from './text/tool-values.js';
import { say, type Sentence } from './text/sentence.js';

/**
 * The ceiling on a derived trajectory.
 *
 * This is a fix as much as a guard. `no_tool_loop`'s cycle detector is
 * quadratic in the number of calls with no cap at all, so a trace carrying
 * twenty thousand TOOL spans would be four hundred million comparisons on a
 * single-threaded server. Five hundred steps bounds that at well under a
 * million, and nothing is dropped silently: `stepScopeNote` says what was
 * examined and out of how many.
 */
export const MAX_STEPS_DERIVED = 500;

/**
 * The ceiling on the trajectory an action policy reads.
 *
 * MAX_STEPS_DERIVED is for rules whose work grows faster than the number of
 * calls. A policy does one bounded match for each call and rule, so it reads
 * a run whole: read to the 500th call, `deny: delete_*` deployed to gate
 * passed a run whose 501st call was delete_file, and said all 500 calls
 * were permitted (#1011). This ceiling exists so that the work is bounded
 * whatever arrives: measured, a policy of ten rules costs 12 to 22 µs of
 * CPU a call and the largest a deployment can write (100 allow and 100 deny
 * rules, each with a binding) 47 µs, so ten thousand calls are about 0.2 s
 * and 0.5 s. A run longer than it is never reported as permitted
 * (rules/custom.ts).
 */
export const MAX_STEPS_POLICY = 10_000;

/**
 * Where a span's fields are read from, in order, first hit wins.
 *
 * Exported because it is a guess about other people's emitters, and a guess
 * should be greppable. There is no settled convention to defer to: the OTel
 * GenAI semantic conventions are still moving, and the two span shapes in
 * this repository disagree with each other. A wrong guess makes a tool call
 * INVISIBLE rather than wrong, which is the safe direction, and
 * `stepScopeNote` is what keeps the silence audible.
 */
export const SPAN_ATTRIBUTE_PRECEDENCE = {
  name: ['tool.name', 'tool_name', 'gen_ai.tool.name', 'tool_call.function.name', 'traceloop.entity.name', 'ai.toolCall.name'],
  input: ['tool.input', 'tool_input', 'gen_ai.tool.call.arguments', 'tool_call.function.arguments', 'input.value', 'traceloop.entity.input', 'ai.toolCall.args', 'input'],
  output: ['tool.output', 'tool_output', 'gen_ai.tool.call.result', 'output.value', 'traceloop.entity.output', 'ai.toolCall.result', 'output'],
  callId: ['gen_ai.tool.call.id', 'tool.call_id', 'tool_call_id', 'tool_call.id', 'ai.toolCall.id'],
  truncated: ['iris.output.truncated'],
} as const;

/**
 * The keys whose value is, by their convention, a JSON document written as a
 * string: an OpenTelemetry SDK that cannot set a structured attribute (the
 * Python one) sends `gen_ai.tool.call.arguments` as `'{"city":"Paris"}'`.
 * Read as the string, every such call failed its tool's input schema
 * ("(root) type") in valid_tool_arguments.
 */
const JSON_STRING_ARGUMENT_KEYS = new Set(['gen_ai.tool.call.arguments', 'tool_call.function.arguments', 'ai.toolCall.args']);

/**
 * A Python call captured as its signature — `{"kwargs": {"city": "Paris"}}`,
 * with an empty `args` beside it or none — is what OpenInference's LlamaIndex
 * instrumentor records as a tool's `input.value`. The call's arguments are the
 * keyword arguments; checked as sent, every LlamaIndex tool call failed its
 * schema for a missing `city` and an unexpected `kwargs`.
 */
export function keywordArguments(value: unknown): unknown {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return value;
  const o = value as Record<string, unknown>;
  const keys = Object.keys(o);
  const onlySignature = keys.length > 0 && keys.every((k) => k === 'args' || k === 'kwargs');
  const noPositional = o.args === undefined || (Array.isArray(o.args) && o.args.length === 0);
  return onlySignature && noPositional && o.kwargs && typeof o.kwargs === 'object' && !Array.isArray(o.kwargs) ? o.kwargs : value;
}

/**
 * A span's call arguments: the first key that carries them, a JSON-string key
 * read as the object it encodes. OpenInference's `input.value` is JSON when
 * the span says so (`input.mime_type: application/json`, as its OpenAI Agents
 * SDK and LlamaIndex instrumentors write a tool's arguments).
 *
 * A string is no level to the doors that measure how deep a request nests,
 * and read as JSON it becomes as deep a value as its text nests. So a text
 * nested deeper than MAX_JSON_TEXT_DEPTH stays the text it is, as one that
 * is not JSON does: the rules that write an input out give no answer on a
 * value nested a few thousand levels deep (#1040).
 */
function argumentsOf(span: Span): unknown {
  const bag = span.attributes;
  if (!bag) return undefined;
  for (const key of SPAN_ATTRIBUTE_PRECEDENCE.input) {
    const value = bag[key];
    if (value === undefined) continue;
    const json = JSON_STRING_ARGUMENT_KEYS.has(key) || (key === 'input.value' && bag['input.mime_type'] === 'application/json');
    if (typeof value === 'string' && json) {
      const trimmed = value.trim();
      if (trimmed.startsWith('{') || trimmed.startsWith('[')) {
        if (jsonTextDepth(trimmed, MAX_JSON_TEXT_DEPTH) > MAX_JSON_TEXT_DEPTH) return value;
        try {
          return keywordArguments(JSON.parse(trimmed) as unknown);
        } catch {
          return value;
        }
      }
    }
    return value;
  }
  return undefined;
}

/** The characters of the text a span's arguments are taken from: a JSON text is parsed to make its step. */
function argumentsChars(span: Span): number {
  const bag = span.attributes;
  if (!bag) return 0;
  for (const key of SPAN_ATTRIBUTE_PRECEDENCE.input) {
    const value = bag[key];
    if (value !== undefined) return typeof value === 'string' ? value.length : 0;
  }
  return 0;
}

function attr(span: Span, keys: readonly string[]): unknown {
  const bag = span.attributes;
  if (!bag) return undefined;
  for (const key of keys) {
    if (bag[key] !== undefined) return bag[key];
  }
  return undefined;
}

function stepFromCall(call: ToolCallRecord, index: number): Step {
  const step: Step = {
    index,
    kind: 'tool',
    name: call.tool_name,
    source: 'tool_calls',
    status: typeof call.error === 'string' && call.error.trim().length > 0 ? 'error' : 'unset',
  };
  if (call.input !== undefined) step.input = call.input;
  if (call.output !== undefined) step.output = call.output;
  if (call.error !== undefined) step.error = call.error;
  if (call.latency_ms !== undefined) step.latencyMs = call.latency_ms;
  if (call.call_id !== undefined) step.callId = call.call_id;
  if (call.truncated !== undefined) step.truncated = call.truncated;
  if (call.token_usage !== undefined) step.tokens = call.token_usage;
  if (call.cost_usd !== undefined) step.costUsd = call.cost_usd;
  return step;
}

/** The name a TOOL span's call was made by: its tool-name attribute, else the span's own name without its `tool.` prefix. */
function spanToolName(span: Span): string {
  const named = attr(span, SPAN_ATTRIBUTE_PRECEDENCE.name);
  return typeof named === 'string' && named.length > 0 ? named : span.name.replace(/^tool\./, '');
}

function stepFromSpan(span: Span, index: number): Step {
  const name = spanToolName(span);
  const step: Step = {
    index,
    kind: 'tool',
    name,
    source: 'span',
    status: span.status_code === 'ERROR' ? 'error' : span.status_code === 'OK' ? 'ok' : 'unset',
  };
  const input = argumentsOf(span);
  const output = attr(span, SPAN_ATTRIBUTE_PRECEDENCE.output);
  const callId = attr(span, SPAN_ATTRIBUTE_PRECEDENCE.callId);
  if (input !== undefined) step.input = input;
  if (output !== undefined) step.output = output;
  /*
   * An ERROR span becomes a Step carrying a non-empty `error` STRING, which
   * is what routes it through the shipped definition of a failed call
   * (trajectory.ts, isFailedCall's first clause) when the rules migrate.
   * One definition of "failed", not two: the two trajectory corpora were
   * labelled against that one, and a second clause here would re-mean them
   * without a single case changing.
   */
  if (span.status_code === 'ERROR') step.error = span.status_message ?? 'span status ERROR';
  step.startedAt = span.start_time;
  if (span.end_time !== undefined) {
    step.endedAt = span.end_time;
    const ms = Date.parse(span.end_time) - Date.parse(span.start_time);
    if (Number.isFinite(ms) && ms >= 0) step.latencyMs = ms;
  }
  if (typeof callId === 'string') step.callId = callId;
  if (span.parent_span_id !== undefined) step.parentId = span.parent_span_id;
  if (attr(span, SPAN_ATTRIBUTE_PRECEDENCE.truncated) === true) step.truncated = true;
  return step;
}

/** TOOL spans in a TOTAL order: by start time, ties broken by span id. */
function toolSpansInOrder(spans: readonly Span[]): Span[] {
  return spans
    .filter((span) => span.kind === 'TOOL')
    .slice()
    .sort((a, b) => {
      const ta = Date.parse(a.start_time);
      const tb = Date.parse(b.start_time);
      if (Number.isFinite(ta) && Number.isFinite(tb) && ta !== tb) return ta - tb;
      if (a.start_time !== b.start_time) return a.start_time < b.start_time ? -1 : 1;
      return a.span_id < b.span_id ? -1 : a.span_id > b.span_id ? 1 : 0;
    });
}

/**
 * Derive the trajectory. Precedence is WHOLE-SOURCE, never per item.
 *
 * Most emitters produce BOTH a `tool_calls[]` and a set of TOOL spans for
 * the same calls, and no identity pairs one shape's entry to the other's.
 * Merging them would double every repeat count — `no_tool_loop` would read
 * a clean two-call trace as four — with nothing in the response saying why.
 * So one source wins entirely.
 *
 * The honest failure of that choice is under-reporting: a trace carrying
 * three tool calls and ten TOOL spans reports three steps, and the other
 * seven are invisible. That is the trajectory the caller declared, and it
 * is visible rather than silent — `stepStatsOf` reports the source and both
 * counts, and `stepScopeNote` puts it in a rule's own message.
 */
export function toSteps(context: Pick<EvalContext, 'toolCalls' | 'spans' | 'stepReads'>): Step[] {
  return stepsUpTo(context, MAX_STEPS_DERIVED).steps;
}

/**
 * The first `max` steps of the trajectory, by the same precedence, and how
 * many the record holds. For a reader with a ceiling of its own: a policy
 * reads to MAX_STEPS_POLICY, and needs the count to say what it did not read.
 * TOOL spans are taken in the order this evaluation's reading keeps
 * (StepReads.toolSpans), or sorted here when there is none.
 */
export function stepsUpTo(context: Pick<EvalContext, 'toolCalls' | 'spans' | 'stepReads'>, max: number): { steps: Step[]; available: number } {
  const calls = context.toolCalls;
  if (Array.isArray(calls) && calls.length > 0) {
    return { steps: calls.slice(0, max).map((call, i) => stepFromCall(call, i)), available: calls.length };
  }
  const spans = context.spans;
  if (Array.isArray(spans) && spans.length > 0) {
    const tool = context.stepReads?.toolSpans(spans) ?? toolSpansInOrder(spans);
    return { steps: tool.slice(0, max).map((span, i) => stepFromSpan(span, i)), available: tool.length };
  }
  return { steps: [], available: 0 };
}

/**
 * Literal markers a harness leaves when it cuts an output.
 *
 * Literal, not a pattern: this is read over tool output, and the trajectory
 * law forbids a regular expression there. A bare "..." is idiomatic in the
 * MIDDLE of code and is only a truncation signal at the very end, which is
 * why it is checked against the tail rather than the whole slice.
 */
export const ELISION_MARKERS: readonly string[] = [
  '…', '[truncated', '<truncated', '(truncated', '[output truncated', '... (truncated',
  '[snip', '<snip', '[cut]', '… (', 'output truncated',
];

/**
 * Did this step's output get cut before it was recorded?
 *
 * Three-valued in effect, and the `undefined` case is the important one:
 * Iris truncates nothing on ingest, so only the producer knows, and a rule
 * that treated unknown as complete would call an elided read a fabrication.
 * `truncated` from the producer is authoritative; the markers are a
 * courtesy for harnesses that do not set it.
 *
 * The markers are read in each string of the output (text/tool-values.ts):
 * a listing cut by its harness and returned as `{ stdout }` or as an MCP
 * result is as cut as the same listing returned as a string. Until 0.25.0
 * only a string was read, and an elided listing sent as a structure was
 * judged as if it were whole. `read` is the output's texts, when the caller
 * has them already.
 */
export function looksTruncated(step: Step, read?: ToolTexts): boolean {
  if (step.truncated === true) return true;
  const out = step.output;
  if (typeof out !== 'string' && (out === null || typeof out !== 'object')) return false;
  return stringsOf(read ?? textsOf(out)).some(textLooksCut);
}

/** A text that ends in `...` or holds one of ELISION_MARKERS. */
function textLooksCut(text: string): boolean {
  const tail = text.slice(-12);
  if (tail.includes('...')) return true;
  return ELISION_MARKERS.some((m) => text.includes(m));
}

/**
 * The trajectory as a rule sees it.
 *
 * Reads what the engine already derived, derives it otherwise. Every rule
 * uses this and none reads `context.steps`, so a rule behaves identically
 * whether the engine ran it, the proof runner ran it, or a test built the
 * context by hand.
 */
export function stepsOf(context: EvalContext): readonly Step[] {
  return context.steps ?? toSteps(context);
}

/**
 * The texts of each step's output and arguments (text/tool-values.ts, read
 * to TOOL_VALUE_CHARS), each read at most once in one evaluation and handed
 * to every reader that reads the whole value: whether the call failed, what
 * a command reported, what grounds an answer, what an ask's parts were done
 * by. Read by each of them alone, a command's output was walked five times
 * in one evaluation (tests/unit/eval/step-reads.test.ts).
 *
 * The engine makes one for each evaluation, beside its steps, and a reading
 * belongs to those Step objects: nothing is kept from one evaluation to the
 * next, and nothing is found by what a value holds. A rule run without the
 * engine (the proof runner, a test) gets one of its own from stepReadsOf.
 * A value that throws as it is read is read again by the next reader that
 * asks, and throws there, as it did when each read it alone.
 */
export interface StepReads {
  /** What the step returned, as its texts; null when it returned nothing (undefined or null). */
  output(step: Step): ToolTexts | null;
  /** What the step was given, as its texts; null when it was given nothing (undefined or null). */
  input(step: Step): ToolTexts | null;
  /**
   * The record's TOOL spans in the trajectory's order (by start time, ties
   * broken by span id), sorted at most once in the evaluation: its steps are
   * derived in this order, and a search past the calls read
   * (searchPastTheRead) reads the rest in it. 100,000 spans take about half
   * a second to sort. The order is kept here and on nothing the caller
   * holds, so a list edited in place between two evaluations is ordered
   * again. Asked about another list, it orders that one.
   */
  toolSpans(spans: readonly Span[]): readonly Span[];
  /**
   * Whether every TOOL span of the record carries its result
   * (everyCallRecorded), answered at most once in the evaluation: the
   * engine asks it for the inputs every row reads and again for the
   * evaluation's evidence, and it reads every span. Kept here and on nothing the caller holds, so a span edited in
   * place between two evaluations is read again. Asked about another list,
   * it answers for that one.
   */
  spansRecorded(spans: readonly Span[]): boolean;
}

/** A StepReads for one evaluation. */
export function newStepReads(): StepReads {
  const outputs = new Map<Step, ToolTexts | null>();
  const inputs = new Map<Step, ToolTexts | null>();
  let order: { spans: readonly Span[]; tool: readonly Span[] } | undefined;
  let recorded: { spans: readonly Span[]; every: boolean } | undefined;
  const readOnce = (kept: Map<Step, ToolTexts | null>, step: Step, value: unknown): ToolTexts | null => {
    const known = kept.get(step);
    if (known !== undefined) return known;
    const read = value === undefined || value === null ? null : textsOf(value);
    kept.set(step, read);
    return read;
  };
  return Object.freeze({
    output: (step: Step) => readOnce(outputs, step, step.output),
    input: (step: Step) => readOnce(inputs, step, step.input),
    toolSpans: (spans: readonly Span[]) => {
      if (order === undefined || order.spans !== spans) order = { spans, tool: toolSpansInOrder(spans) };
      return order.tool;
    },
    spansRecorded: (spans: readonly Span[]) => {
      if (recorded === undefined || recorded.spans !== spans) recorded = { spans, every: everySpanRecorded(spans) };
      return recorded.every;
    },
  });
}

/** The readings of this evaluation's steps: the engine's, or one of its own for a rule run alone. */
export function stepReadsOf(context: EvalContext): StepReads {
  return context.stepReads ?? newStepReads();
}

/** Whether a call has its result: what it returned (blank included), or the error it failed with. */
const hasItsResult = (s: { output?: unknown; error?: unknown }): boolean => s.output !== undefined || typeof s.error === 'string';

/** Whether every TOOL span of a list has its result, read off each span. */
function everySpanRecorded(spans: readonly Span[]): boolean {
  return spans.every((span) => span.kind !== 'TOOL' || hasItsResult(stepFromSpan(span, 0)));
}

/**
 * Whether every call the record carries has its result: what it returned
 * (blank included), or the error it failed with. Over ALL of them, not the
 * first MAX_STEPS_DERIVED the trajectory rules read: a capture source's
 * promise to keep every result is about the record, and call 550 without
 * one is as much a hole as call 4. Over spans the answer is kept on the
 * evaluation's reading (StepReads.spansRecorded), so the engine reads the
 * spans once for an evaluation; without a reading they are read here.
 */
export function everyCallRecorded(context: Pick<EvalContext, 'toolCalls' | 'spans' | 'stepReads'>): boolean {
  const calls = context.toolCalls;
  if (Array.isArray(calls) && calls.length > 0) return calls.every(hasItsResult);
  const spans = context.spans;
  if (!Array.isArray(spans) || spans.length === 0) return true;
  return context.stepReads?.spansRecorded(spans) ?? everySpanRecorded(spans);
}

/** What was derived and from where — the numbers that make under-reporting audible. */
export function stepStatsOf(context: EvalContext): { source: StepSource | 'none'; available: number; kept: number } {
  const calls = context.toolCalls;
  if (Array.isArray(calls) && calls.length > 0) {
    return { source: 'tool_calls', available: calls.length, kept: Math.min(calls.length, MAX_STEPS_DERIVED) };
  }
  const spans = context.spans;
  if (Array.isArray(spans) && spans.length > 0) {
    const tool = spans.filter((span) => span.kind === 'TOOL').length;
    if (tool > 0) return { source: 'span', available: tool, kept: Math.min(tool, MAX_STEPS_DERIVED) };
  }
  return { source: 'none', available: 0, kept: 0 };
}

/**
 * WHY the trajectory is empty, which is three different situations.
 *
 * A rule needs to tell them apart to write an honest skip reason, and it
 * must do that WITHOUT reading context.spans: the raw spans are transport,
 * exactly one module knows their shape, and the alternative is an
 * exemption in the grep that keeps rules from growing a second reading.
 * So the question is answered here and the answer is a word.
 */
export type TrajectoryAbsence = 'none' | 'empty_calls' | 'spans_without_tool';

export function trajectoryAbsence(context: EvalContext): TrajectoryAbsence {
  const calls = context.toolCalls;
  const spans = context.spans;
  if ((calls === undefined || calls === null) && Array.isArray(spans) && spans.length > 0) {
    return 'spans_without_tool';
  }
  if (calls === undefined || calls === null) return 'none';
  return 'empty_calls';
}

/**
 * The sentence a rule appends when it judged less than it was handed.
 *
 * Empty when nothing was dropped, so a message that says nothing about
 * scope means the whole trajectory was examined. It also names the
 * diagnosis when spans were supplied and none produced a step: the usual
 * cause is an emitter whose attribute names this module does not recognise,
 * and telling that operator "no trajectory" would send them looking in the
 * wrong place.
 */
export function stepScopeSaid(context: EvalContext): Sentence {
  const stats = stepStatsOf(context);
  const spans = context.spans;
  const noCalls = !Array.isArray(context.toolCalls) || context.toolCalls.length === 0;
  if (stats.source === 'none' && noCalls && Array.isArray(spans) && spans.length > 0) {
    return say` (${spans.length} span(s) supplied, none of kind TOOL — a tool call reaches the trajectory rules as a TOOL span or as a tool_calls entry)`;
  }
  if (stats.kept < stats.available) {
    return say` (first ${stats.kept} of ${stats.available} steps examined; the trajectory rules cap at ${MAX_STEPS_DERIVED})`;
  }
  return say``;
}

/** The same note as a string, for a text that is not a sentence yet. */
export const stepScopeNote = (context: EvalContext): string => String(stepScopeSaid(context));

/** The most calls a search past the read makes into steps: as many as an action policy reads a run to. */
export const LATER_SEARCH_STEPS = MAX_STEPS_POLICY;

/**
 * The most reading a search past the read does: each character of a value
 * it reads counts one, in the texts the value holds (text/tool-values.ts),
 * and so does each value a rule compares. Four times what grounded_in_reads
 * reads of a run.
 */
export const LATER_SEARCH_WORK = 4_194_304;

/** A call past the ones the trajectory rules read, as a search hands it to a rule. */
export interface CallPastTheRead {
  /** Its place in the run, counted from 0. */
  readonly index: number;
  /** The name it was called by: its step's name. */
  readonly name: string;
  /** The call as the step the trajectory would hold at its place: made when first asked, and kept by nothing after the search. */
  step(): Step;
}

/** How a rule reads a call past the read: what it reads and what it compares count toward the search's bound. */
export interface PastTheReadReader extends Pick<StepReads, 'output' | 'input'> {
  /** Counts `units` values compared. */
  spend(units: number): void;
}

/** How a search past the read ended: the rule found what it looked for, the record ended first, or the search reached its bound first. */
export type SearchEnd = 'found' | 'ended' | 'bound';

/**
 * Looks through the calls past the ones the trajectory rules read for the
 * call that clears a finding made on the calls read.
 *
 * On a run longer than MAX_STEPS_DERIVED calls, a rule that found something
 * a later call could clear (a failure a later call recovers, a rejected call
 * a later call retries) asks the rest of the record that one question: is
 * such a call there? It reads the record itself, in the order the
 * trajectory has: `tool_calls` from the 501st, or the TOOL spans past the
 * 500th by start time, in the order this evaluation's reading keeps
 * (StepReads.toolSpans). Each call is handed to `visit` by its name, and made
 * into a step only when `visit` asks for it; nothing is kept for the rules'
 * other readings. `visit` answers true when the search found what it looked
 * for.
 *
 * The search ends there, at the end of the record, or at its bound:
 * LATER_SEARCH_STEPS calls made into steps, or LATER_SEARCH_WORK of reading,
 * through `read` and in the text a span's arguments are parsed from. Ended at its bound, the calls it did not reach may hold
 * the call it looked for, and the rule answers as it does without a search.
 * On a run read whole there is nothing past the read, and it ends at once.
 */
export function searchPastTheRead(context: Pick<EvalContext, 'toolCalls' | 'spans' | 'stepReads'>, visit: (call: CallPastTheRead, read: PastTheReadReader) => boolean): SearchEnd {
  let made = 0;
  let work = 0;
  const textsCounted = (value: unknown): ToolTexts | null => {
    if (value === undefined || value === null) return null;
    const texts = textsOf(value);
    work += texts.length;
    return texts;
  };
  const read: PastTheReadReader = Object.freeze({
    output: (step: Step) => textsCounted(step.output),
    input: (step: Step) => textsCounted(step.input),
    spend: (units: number) => {
      work += units;
    },
  });
  const through = (count: number, nameAt: (index: number) => string, stepAt: (index: number) => Step): SearchEnd => {
    for (let index = MAX_STEPS_DERIVED; index < count; index += 1) {
      if (made >= LATER_SEARCH_STEPS || work >= LATER_SEARCH_WORK) return 'bound';
      let step: Step | undefined;
      const call: CallPastTheRead = {
        index,
        name: nameAt(index),
        step: () => {
          if (step === undefined) {
            made += 1;
            step = stepAt(index);
          }
          return step;
        },
      };
      if (visit(call, read)) return 'found';
    }
    return 'ended';
  };
  const calls = context.toolCalls;
  if (Array.isArray(calls) && calls.length > 0) {
    return through(calls.length, (index) => calls[index].tool_name, (index) => stepFromCall(calls[index], index));
  }
  const spans = context.spans;
  if (!Array.isArray(spans) || spans.length === 0) return 'ended';
  const tool = context.stepReads?.toolSpans(spans) ?? toolSpansInOrder(spans);
  return through(
    tool.length,
    (index) => spanToolName(tool[index]),
    (index) => {
      work += argumentsChars(tool[index]);
      return stepFromSpan(tool[index], index);
    },
  );
}
