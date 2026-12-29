import { z } from 'zod';
import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import type { IStorageAdapter, TraceSearchInfo } from '../types/query.js';
import { LOCAL_TENANT } from '../types/tenant.js';
import { strictInput } from './strict-input.js';
import { describeTool, ERROR_ENVELOPE_SENTENCE } from './describe.js';
import { ALL_TOOLS_ON, type ToolIsOn } from './tool-switch.js';
import { advertisedOutput } from './advertise.js';
import { guarded, respond } from './respond.js';
import { fenceListed, fenceRecord, fenceText, fenceTrace, fenceValue, HELD_BACK_SAID_FIELDS, newFence, repeatable, untrustedField, untrustedHeader, type Fence } from './untrusted.js';

/** How much of each stored text a page carries unless include_text is true: enough to recognise a trace, not enough to carry a document. */
export const SNIPPET_CHARS = 500;
import { IMPLIED_BY, parseSearch, REPEATS_EARLIER, searchRefusal, SEARCH_MAX_LENGTH, SEARCH_MAX_PREFIXES, SEARCH_MAX_TERMS, SEARCH_MIN_PREFIX_CHARS, type TraceMatch } from '../storage/search.js';

/*
 * An ISO-8601 instant (2026-08-01T00:00:00Z, offsets allowed) or calendar
 * date (2026-08-01). Stored timestamps are ISO strings and the adapter
 * compares them lexically, so both forms bound the query correctly; a
 * date-only value is the natural "since the 1st" spelling and is kept
 * rather than forced into a full timestamp.
 */
const isoInstant = z.iso.datetime({ offset: true });
const isoDate = z.iso.date();
export function isIsoTimestamp(value: string): boolean {
  return isoInstant.safeParse(value).success || isoDate.safeParse(value).success;
}
const TIMESTAMP_HINT = 'must be an ISO 8601 timestamp (e.g. 2026-08-01T00:00:00Z) or date (2026-08-01)';
/**
 * The `since` / `until` field schema. Shared with the dashboard's trace
 * query (dashboard/validation.ts) so both read paths refuse the same
 * unparseable bounds with the same hint.
 */
export const isoTimestamp = z.string().refine(isIsoTimestamp, {
  // The rejected value is repeated so the error names what was sent, as the
  // crossed-bound errors do (v0.6.0 acceptance pass, B8/C9), where it can be:
  // this text goes out with no fence (untrusted.ts, repeatable).
  error: (issue) => `${repeatable(issue.input)} ${TIMESTAMP_HINT}`,
});

/** The cross-field bounds a trace query can carry. */
export interface TraceRangeArgs {
  min_score?: number;
  max_score?: number;
  since?: string;
  until?: string;
  q?: string;
  sort_by?: string;
}

/**
 * The search text (#7), shared by both read paths. Any string is safe to
 * send — it is parsed into terms, never passed to SQLite as query syntax
 * (src/storage/search.ts) — so the only refusals are length, a query
 * with no word in it at all, which would otherwise read as "no matches",
 * and a query over what one search may cost (searchRefusal: a prefix too
 * short to narrow anything, too many terms or prefixes; #703).
 */
export const traceSearchText = z.string().max(SEARCH_MAX_LENGTH, { error: `q is at most ${SEARCH_MAX_LENGTH} characters` });

/** Blank search text is no search: an empty search box, not a query for nothing. */
export function searchOf(q: string | undefined): string | undefined {
  return q !== undefined && q.trim() !== '' ? q : undefined;
}

/**
 * Cross-field checks the per-field schema cannot express (#373). A range
 * whose bounds cross — min_score 0.9 / max_score 0.1, or since after until
 * — used to be accepted and return an empty page, which reads as "no such
 * traces" when the truth is "no trace could ever match this". Refusing it
 * with the two values named is what the argument descriptions promise.
 *
 * One function for both read paths: `get_traces` (MCP) and
 * `GET /api/v1/traces` (dashboard) call it from their `superRefine`, so a
 * bound the tool rejects is never one the HTTP query quietly accepts.
 */
export function addTraceRangeIssues(args: TraceRangeArgs, ctx: z.RefinementCtx): void {
  if (args.min_score !== undefined && args.max_score !== undefined && args.min_score > args.max_score) {
    ctx.addIssue({
      code: 'custom',
      path: ['min_score'],
      message: `min_score (${args.min_score}) must be <= max_score (${args.max_score}) — the range is empty and no trace could match it`,
    });
  }
  // Compared only when both are the dates the field's schema takes: a date parser reads more than dates (V8 reads a
  // sentence that ends in a number as one), and this message repeats both values.
  if (args.since !== undefined && args.until !== undefined && isIsoTimestamp(args.since) && isIsoTimestamp(args.until) && Date.parse(args.since) > Date.parse(args.until)) {
    ctx.addIssue({
      code: 'custom',
      path: ['since'],
      message: `since (${args.since}) must not be later than until (${args.until}) — the window is empty and no trace could match it`,
    });
  }
  const q = searchOf(args.q);
  const parsed = q !== undefined ? parseSearch(q) : undefined;
  if (q !== undefined && parsed?.terms.length === 0) {
    ctx.addIssue({
      code: 'custom',
      path: ['q'],
      message: `q (${repeatable(q)}) has no word to search for — search matches words and numbers; punctuation and a bare * are not searchable`,
    });
  }
  // What one search may cost (#703): the adapter holds the same limits, so no route reaches the index past them.
  const refused = parsed !== undefined ? searchRefusal(parsed) : undefined;
  if (refused !== undefined) {
    ctx.addIssue({ code: 'custom', path: ['q'], message: `q is refused: ${refused}` });
  }
  if (args.sort_by === 'relevance' && q === undefined) {
    ctx.addIssue({
      code: 'custom',
      path: ['sort_by'],
      message: 'sort_by "relevance" ranks a search, and this query has no q — pass q, or sort by timestamp, latency_ms or cost_usd',
    });
  }
}

const inputSchema = {
  agent_name: z.string().optional().describe('Filter by agent name — exact match (no wildcards)'),
  framework: z.string().optional().describe('Filter by agent framework — exact match (e.g., langchain, autogen)'),
  session: z.string().optional().describe('Filter by session id — the turns of one conversation, as logged with session_id'),
  q: traceSearchText.optional().describe(`Full-text search over input, output, tool-call values, metadata values and span attribute and event values. Every word must appear; "quoted phrase"; word* for a prefix of ${SEARCH_MIN_PREFIX_CHARS}+ characters (1 for CJK). Case and accents ignored. At most ${SEARCH_MAX_TERMS} terms, ${SEARCH_MAX_PREFIXES} of them prefixes`),
  since: isoTimestamp.optional().describe('Inclusive lower bound, an ISO 8601 timestamp or date; anything else is rejected'),
  until: isoTimestamp.optional().describe('Inclusive upper bound, an ISO 8601 timestamp or date, at or after since'),
  min_score: z.number().min(0).max(1).optional().describe('Minimum score (0..1) of each trace\'s latest evaluation; at most max_score'),
  max_score: z.number().min(0).max(1).optional().describe('Maximum score (0..1) of each trace\'s latest evaluation'),
  // Mirrors traceQuerySchema in dashboard/validation.ts — both capture paths
  // (MCP tool, HTTP query) enforce the same 1..1000 bound. Unclamped, limit:-1
  // meant "LIMIT -1" in SQLite, i.e. every row (#332).
  limit: z.number().int().min(1).max(1000).default(50).describe('Results per page (default 50, max 1000 — values above are rejected)'),
  offset: z.number().int().min(0).default(0).describe('Zero-based pagination offset — skip first N results (non-negative integer)'),
  sort_by: z.enum(['timestamp', 'latency_ms', 'cost_usd', 'relevance']).optional().describe('Sort by timestamp | latency_ms | cost_usd | relevance (default relevance with q, else timestamp)'),
  sort_order: z.enum(['asc', 'desc']).default('desc').describe('Sort order: asc | desc (default desc — most recent / highest first)'),
  include_summary: z.boolean().default(false).describe('Include dashboard summary stats in same response — saves a round-trip when ingesting for dashboards'),
  include_text: z
    .boolean()
    .default(false)
    .describe(`Return each stored text whole. By default each is cut to ${SNIPPET_CHARS} characters, and the trace's cut lists what was cut with its full length; iris://traces/{trace_id} reads one trace whole`),
};

// Cross-field range checks — see addTraceRangeIssues above.
const inputSchemaWithRanges = strictInput(inputSchema).superRefine(addTraceRangeIssues);

export const getTracesOutputSchema = z.looseObject({
  untrusted: untrustedField,
  traces: z.array(z.looseObject({ trace_id: z.string() })).describe(`the page of traces: trace_id, agent_name, framework, input, output, tool_calls, latency_ms, token_usage, cost_usd, metadata, timestamp; with q, match { field, snippet, fragments, span } too. Stored text is fenced (see untrusted) and cut to ${SNIPPET_CHARS} characters unless include_text; cut maps each shortened path to its full length`),
  total: z.number().int().describe('how many traces match the filters, across every page'),
  limit: z.number().int().describe('the page size applied'),
  offset: z.number().int().describe('the offset applied'),
  summary: z.looseObject({}).optional().describe('the dashboard aggregates for the last hour, when include_summary was true'),
  search: z
    .looseObject({
      terms: z.array(z.string()),
      index: z.enum(['fts5', 'scan']),
      complete: z.boolean(),
      budget_ms: z.number().int().optional(),
      ignored: z.array(z.looseObject({ term: z.string(), reason: z.string() })).optional(),
    })
    .optional()
    .describe('with q: the terms searched, whether the full-text index or a scan answered, and complete: false when the search stopped at its time budget (budget_ms) — then traces and total cover only the newest traces it read. ignored lists repeated or implied terms not searched'),
});

/**
 * What a search says back of q. Its terms are the caller's words, lower-cased
 * and without their punctuation, in the order they were sent. One plain word
 * alone stays as it is, as a name does. Of several, each is fenced: a list of
 * words reads as the sentence it was. A term the search left out is one of
 * them, and so is the term that implies it; why it was left out is Iris's.
 */
function searchShown(fence: Fence, search: TraceSearchInfo): TraceSearchInfo {
  const words = search.terms.length + (search.ignored?.length ?? 0);
  const shown = (term: string): string => fenceListed(fence, 'search_term', term, words);
  const why = (reason: string): string => {
    if (reason === REPEATS_EARLIER) return reason;
    return reason.startsWith(IMPLIED_BY) ? `${IMPLIED_BY}${shown(reason.slice(IMPLIED_BY.length))}` : fenceText(fence, 'search_term', reason);
  };
  return {
    ...search,
    terms: search.terms.map(shown),
    ...(search.ignored !== undefined ? { ignored: search.ignored.map(({ term, reason }) => ({ term: shown(term), reason: why(reason) })) } : {}),
  };
}

/**
 * A stored trace as a page shows it: every text fenced (untrusted.ts). The
 * fragments of its match are pieces of one stored text, cut where the search
 * hit: of several, each is fenced, however plain the word that matched.
 */
function traceShown<T extends object>(fence: Fence, trace: T): T & { cut?: Record<string, number> } {
  const shown = fenceTrace(fence, trace);
  const match = (trace as { match?: TraceMatch }).match;
  if (match?.fragments === undefined) return shown;
  const fragments = match.fragments.map((piece) => ({ ...piece, text: fenceListed(fence, 'match', piece.text, match.fragments.length) }));
  return { ...shown, match: { ...(shown as { match?: object }).match, fragments } };
}

export function registerGetTracesTool(server: McpServer, storage: IStorageAdapter, on: ToolIsOn = ALL_TOOLS_ON): void {
  server.registerTool(
    'get_traces',
    {
      title: 'Get Traces',
      description: describeTool({
        summary:
          'Query stored traces with filters, pagination and sorting; optionally with the dashboard summary.',
        does:
          'Read-only, local. Exact-match agent_name and framework, inclusive since and until, min_score and max_score on each trace\'s latest evaluation, and q: full-text search, ranked, with a snippet. limit is 1..1000 (default 50). A crossed range is refused, never returned as an empty page.',
        whenNot:
          'To score a trace (evaluate_output) or create one (log_trace). As a live stream: poll with backoff.',
        returns: getTracesOutputSchema,
        errors:
          'IRIS_STORAGE_ERROR. Out-of-range bounds are refused, naming the values; no match is total 0, not an error. ' + ERROR_ENVELOPE_SENTENCE,
        siblings: {
          log_trace: 'record an execution',
          evaluate_output: 'score one output',
          delete_trace: 'remove one trace',
        },
        on,
      }),
      inputSchema: inputSchemaWithRanges,
      outputSchema: advertisedOutput(getTracesOutputSchema),
      annotations: {
        readOnlyHint: true,      // Pure query: never writes, never deletes
        destructiveHint: false,  // Inverse of readOnly — trivially false
        idempotentHint: true,    // Same args → same result (modulo new traces that may have landed since)
        // Local storage only, but what it returns was written outside Iris: by agents, their users and their tools.
        openWorldHint: true,
      },
    },
    guarded(async (args) => {
      // OSS single-tenant: MCP caller is the local user.
      const search = searchOf(args.q);
      const result = await storage.queryTraces(LOCAL_TENANT, {
        ...(search !== undefined ? { search } : {}),
        filter: {
          agent_name: args.agent_name,
          framework: args.framework,
          session_id: args.session,
          since: args.since,
          until: args.until,
          min_score: args.min_score,
          max_score: args.max_score,
        },
        limit: args.limit,
        offset: args.offset,
        ...(args.sort_by !== undefined ? { sort_by: args.sort_by as 'timestamp' | 'latency_ms' | 'cost_usd' | 'relevance' } : {}),
        sort_order: args.sort_order as 'asc' | 'desc',
      });

      // Every stored text comes back fenced, and cut to a snippet unless the caller asked for it whole (untrusted.ts).
      const fence = newFence(args.include_text ? undefined : SNIPPET_CHARS);
      const traces = result.traces.map((t) => traceShown(fence, t));
      // A trace that holds a value nested too deep to read back is left out of the page and named here, with why (storage/stored-depth.ts).
      const heldBack = result.held_back?.map((h) => fenceRecord(fence, h, HELD_BACK_SAID_FIELDS));
      const summary = args.include_summary ? fenceValue(fence, 'summary', await storage.getDashboardSummary(LOCAL_TENANT)) : undefined;
      // Written before the header is: the header is there when anything in the answer was fenced, and a search of several words fences each.
      const searched = result.search ? searchShown(fence, result.search) : undefined;

      return respond(getTracesOutputSchema, {
        ...untrustedHeader(fence),
        traces,
        total: result.total,
        limit: result.limit,
        offset: result.offset,
        ...(heldBack !== undefined ? { held_back: heldBack } : {}),
        ...(searched !== undefined ? { search: searched } : {}),
        ...(summary !== undefined ? { summary } : {}),
      });
    }),
  );
}
