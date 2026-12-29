import type { IStorageAdapter } from '../types/query.js';
import type { EvalResult } from '../types/eval.js';
import type { Trace } from '../types/trace.js';
import type { WrittenAfter } from '../storage/sqlite-adapter.js';
import type { TenantId } from '../types/tenant.js';
import { irisError } from './errors.js';
import { StoredValueTooDeepError } from '../storage/stored-depth.js';
import { quoted, say, type Sentence } from '../eval/text/sentence.js';

/*
 * Linking an evaluation to a trace that does not exist.
 *
 * eval_results.trace_id is a foreign key. Passing an unknown trace_id to
 * evaluate_output used to run the whole evaluation and then fail at the
 * INSERT with SQLite's own words — "FOREIGN KEY constraint failed" — which
 * names no field, no value and no fix (#376). Worse for the paid tools:
 * evaluate_with_llm_judge had already spent the provider call by the time
 * the insert refused it.
 *
 * Two layers, because a check-then-insert has a gap: the pre-check refuses
 * BEFORE any work (and before any money) with the trace_id named; the
 * insert wrapper translates the constraint error for the race where the
 * trace is deleted between the check and the write.
 */
export function unknownTraceSaid(traceId: string): Sentence {
  // The id is the caller's argument, and an agent passes on what it read: a quote.
  return say`trace_id ${quoted('trace_id', traceId)} does not match any stored trace, so the evaluation cannot be linked to it. Nothing was evaluated or written. Pass the trace_id returned by log_trace (or listed by get_traces), or omit trace_id to store an unlinked evaluation.`;
}

/** The same, as a string. */
export const unknownTraceMessage = (traceId: string): string => String(unknownTraceSaid(traceId));

/**
 * The same refuse-before-any-work check, returning the row it already read.
 *
 * evaluate_output needs the trace itself (its `tool_calls`, so a caller who
 * has already logged the trajectory does not have to resend it), and the
 * existence check had to load the row anyway. Fetching it twice would be
 * two reads for one fact — and two chances for them to disagree.
 */
/** The IRIS_UNKNOWN_TRACE error, built once for both the pre-check and the insert race. */
export function unknownTraceError(traceId: string) {
  return irisError('IRIS_UNKNOWN_TRACE', unknownTraceSaid(traceId), {
    field: 'trace_id',
    recovery: [
      say`Pass the trace_id that log_trace returned, or one listed by get_traces.`,
      say`Or omit trace_id to store an unlinked evaluation.`,
    ],
  });
}

export async function getTraceOrThrow(
  storage: IStorageAdapter,
  tenantId: TenantId,
  traceId: string,
): Promise<Trace> {
  const trace = await storage.getTrace(tenantId, traceId);
  if (!trace) throw unknownTraceError(traceId);
  return trace;
}

export async function assertTraceExists(
  storage: IStorageAdapter,
  tenantId: TenantId,
  traceId: string,
): Promise<void> {
  if (!(await traceIsStored(storage, tenantId, traceId))) throw unknownTraceError(traceId);
}

/**
 * Whether a trace is stored. One that holds a value nested too deep to read
 * back (storage/stored-depth.ts) is stored: it can be linked to and deleted,
 * though it is not returned.
 */
export async function traceIsStored(storage: IStorageAdapter, tenantId: TenantId, traceId: string): Promise<boolean> {
  try {
    return (await storage.getTrace(tenantId, traceId)) !== null;
  } catch (err) {
    if (err instanceof StoredValueTooDeepError) return true;
    throw err;
  }
}

/** What a store's failure says, as text: an error's message, or the value itself, made a string; nothing where it is nothing or reading it throws. */
function textOfFailure(err: unknown): string {
  try {
    const said: unknown = err instanceof Error ? err.message : err;
    return said === null || said === undefined ? '' : String(said);
  } catch {
    return '';
  }
}

/** insertEvalResult with the foreign-key race translated into the same clear message. */
export async function insertLinkedEvalResult(
  storage: IStorageAdapter,
  tenantId: TenantId,
  result: EvalResult,
): Promise<void> {
  return namingTheTrace(result, () => storage.insertEvalResult(tenantId, result));
}

/** insertEvalResultAfter, with the same race translated. */
export async function insertLinkedEvalResultAfter(
  storage: IStorageAdapter,
  tenantId: TenantId,
  result: EvalResult & { trace_id: string },
  after: string | null,
): Promise<WrittenAfter> {
  return namingTheTrace(result, () => storage.insertEvalResultAfter(tenantId, result, after));
}

async function namingTheTrace<T>(result: EvalResult, write: () => Promise<T>): Promise<T> {
  try {
    return await write();
  } catch (err) {
    // What the store failed with is thrown on as it is. Reading it for the race must not throw in its place: a store can reject with nothing at all,
    // or with a value whose every read throws. Every other value is read as text, an error's message whatever it holds, so each says here what it says.
    let code: unknown;
    try {
      code = (err as { code?: unknown } | null | undefined)?.code;
    } catch {
      code = undefined;
    }
    const message = textOfFailure(err);
    if (result.trace_id && (code === 'SQLITE_CONSTRAINT_FOREIGNKEY' || /FOREIGN KEY constraint failed/i.test(message))) {
      throw unknownTraceError(result.trace_id);
    }
    // An evaluation made beside a trace carries no foreign key (migration 020), so it has no such race: the pre-check is its only refusal.
    throw err;
  }
}
