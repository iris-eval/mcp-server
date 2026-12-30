/*
 * How deep a value the store writes, and reads back, may nest.
 *
 * JSON.stringify calls itself once for each level of a value, so how deep a
 * value it can write out depends on the stack of the thread that calls it.
 * Measured on CI (run 51375629526), a test's thread wrote out 1,730 levels
 * of objects with Node 22.24.0 on Windows, 4,091 with Node 22.24.0 on Linux
 * and 4,379 with Node 24.24.0 on Linux; JSON.parse read 200,000 levels on
 * each. So a trace written where the stack held more was read back where it
 * holds less, and could not be written out again: the list that held it
 * failed whole, the one-trace reads answered a stack overflow, and an export
 * stopped part-way.
 *
 * Every value the store writes and every stored value it reads back is
 * measured here first, by nestingDepth, which keeps a stack of its own, so
 * a value of any depth is measured. The writer refuses a value nested
 * deeper than the limit: an embedder's own insertTrace, which no door stands
 * in front of, gets the refusal the doors give. The reader refuses a stored
 * row nested deeper (one written before the doors existed): a read of that
 * one trace answers StoredValueTooDeepError, and a list leaves the trace out
 * and names it in held_back, with every other trace returned.
 */
import { MAX_EVALUATED_DEPTH, nestingDepth } from '../utils/element-count.js';
import type { HeldBackTrace } from '../types/query.js';
import { bare, said } from '../eval/text/sentence.js';

/**
 * The deepest a stored value may nest: twice MAX_EVALUATED_DEPTH (512), the
 * most security.maxInputDepth can be set to, so 1,024.
 *
 * No door lets in a value nested deeper than 512 levels, so nothing a door
 * accepts is refused here, and a trace stored before the doors existed at up
 * to twice their depth is still read back. It stays well under the lowest
 * JSON.stringify ceiling measured above (1,730 levels): a value the store
 * returns is one every path that writes it out can write.
 */
export const STORED_DEPTH_LIMIT = 2 * MAX_EVALUATED_DEPTH;

/** A value nested deeper than the limit needs two characters of JSON text for each level, so a shorter text is not measured. */
const SHORTEST_TOO_DEEP = 2 * (STORED_DEPTH_LIMIT + 1);

/**
 * A trace holds a value nested deeper than STORED_DEPTH_LIMIT. `writing`:
 * the store was asked to keep it, and kept nothing of it; otherwise it was
 * stored before the limit existed, and is not read back. `status` is what
 * the dashboard answers with, as for InputTooDeepError.
 */
export class StoredValueTooDeepError extends Error {
  readonly status = 422;
  readonly limit = STORED_DEPTH_LIMIT;
  constructor(
    readonly traceId: string,
    readonly writing: boolean,
  ) {
    super(
      // The id is a stored row's, or the call's: a quote.
      writing
        ? said`Trace ${bare('trace_id', traceId)} nests more than ${STORED_DEPTH_LIMIT} levels deep, the deepest the store keeps, so nothing was stored for it. Send the nested value flatter, or as text.`
        : said`Trace ${bare('trace_id', traceId)} holds a value nested more than ${STORED_DEPTH_LIMIT} levels deep, deeper than the store reads a trace back, so it was not read. Every other trace reads as before. It can be deleted, and logged again with the nested value flatter, or as text.`,
    );
    this.name = 'StoredValueTooDeepError';
  }
}

/** A value to store as JSON text, refused when it nests deeper than the limit. */
export function writeStoredJson(value: unknown, traceId: string): string {
  if (nestingDepth(value, STORED_DEPTH_LIMIT) > STORED_DEPTH_LIMIT) throw new StoredValueTooDeepError(traceId, true);
  return JSON.stringify(value);
}

/** A stored JSON text read back as its value, refused when the value nests deeper than the limit. */
export function readStoredJson(text: string, traceId: string): unknown {
  const value: unknown = JSON.parse(text);
  if (text.length >= SHORTEST_TOO_DEEP && nestingDepth(value, STORED_DEPTH_LIMIT) > STORED_DEPTH_LIMIT) throw new StoredValueTooDeepError(traceId, false);
  return value;
}

/** The note a list carries for a trace it left out (`row` is its stored row, whose own columns are plain values). */
export function heldBack(row: Record<string, unknown>, err: StoredValueTooDeepError): HeldBackTrace {
  return { trace_id: String(row.trace_id), agent_name: String(row.agent_name), timestamp: String(row.timestamp), reason: err.message };
}
