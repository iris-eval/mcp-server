/*
 * A field a trace was logged without is a field the rules were not sent.
 *
 * The store keeps such a field as NULL, and reads some of them back as null
 * (rowToTrace: the input, output, framework, latency and cost; rowToSpan: a
 * span's parent, status message and end), which get_traces and the
 * dashboard show as they are. A trace is first scored from the request that
 * brought it in, where a field left out is undefined. The doors that read it
 * back to score it again (evaluate_runs, evaluate_output with a trace_id,
 * the dashboard's re-evaluate and its rule preview) handed the rules null in
 * its place, and a rule that tells a sent field from an unsent one by
 * `!== undefined` read the null as sent: on a trace logged without an input,
 * grounded_in_reads read the length of an input that was not there, threw,
 * and the verdict went from pass to not checked when the trace was scored
 * again.
 *
 * So what the rules read is taken through this where the engine reads a
 * call (EvalEngine.read), which every door that scores passes, and where the
 * rule preview hands a rule a stored trace without the engine. A null field
 * of the call, and of each of its spans, is left out, as it was when the
 * trace came in. The output is not a field a call may leave out, and is kept
 * as it is. A tool call's own fields are not touched: the store keeps the
 * calls as the JSON they were sent in, and gives back a null the caller sent.
 */
import type { EvalContext } from '../types/eval.js';

/** The span with its null fields left out; the span itself where none is null. */
function spanWithoutNulls(span: unknown): unknown {
  if (typeof span !== 'object' || span === null) return span;
  const fields = Object.entries(span);
  return fields.some(([, value]) => value === null) ? Object.fromEntries(fields.filter(([, value]) => value !== null)) : span;
}

/**
 * A copy of the call with every field set to null left out, but the output,
 * and the same of each span. Each field of the call is read once, as the
 * spread that copied it before did: an embedder's getter is asked one time.
 */
export function withoutNulls<T extends EvalContext>(context: T): T {
  const fields = Object.entries(context).filter(([key, value]) => key === 'output' || value !== null);
  return Object.fromEntries(fields.map(([key, value]) => [key, key === 'spans' && Array.isArray(value) ? value.map(spanWithoutNulls) : value])) as T;
}
