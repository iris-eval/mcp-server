/*
 * The full-text index over traces (#7): its schema, how it stays in sync,
 * and what happens on a SQLite without FTS5.
 *
 * Shape.
 *
 *   trace_search_docs  doc_id INTEGER PRIMARY KEY → (tenant_id, trace_id).
 *                      The index needs an integer row id per trace, and
 *                      traces.rowid is not one it can keep: traces has a
 *                      TEXT primary key, so its rowid is implicit and VACUUM
 *                      may renumber it — and `--purge` runs VACUUM. An
 *                      INTEGER PRIMARY KEY is never renumbered. A trace has a
 *                      row here exactly when its words are in the index.
 *   trace_search       FTS5, contentless (content=''): it holds the
 *                      inverted index and no copy of the text. iris.db holds
 *                      agent inputs and outputs verbatim once already; a
 *                      second copy would be a second place the text of a
 *                      deleted trace could survive, and would double the
 *                      file. The snippet is built from the trace row the
 *                      query returns anyway (search.ts). The one exception
 *                      is CJK text (below, the CJK stream): for a trace
 *                      that holds Chinese, Japanese or Korean, the pieces
 *                      that index it are kept beside it, because a trigger
 *                      cannot rebuild them; they leave with the trace on
 *                      every route and their pages are zeroed.
 *   idx_traces_search_filter
 *                      a covering index for the join back to traces; see
 *                      SEARCH_FILTER_INDEX below.
 *
 * What is indexed. input and output as they are; tool_calls and metadata
 * by their string and number leaves, extracted by SQLite's json_tree, never
 * their keys — searching "output" must not match every trace that has a
 * tool call; and the text of the trace's spans (#683, below). The
 * extraction is one SQL expression (indexRow below) used by every write,
 * so the values a delete hands FTS5 are the values the insert gave it.
 *
 * Span text. A trace sent over OTLP keeps its first model call's input and
 * output on the trace row; the later model calls of an agent loop, tool
 * arguments and results, and exception messages are only in its spans. The
 * fifth column is the string values of each span's attributes and of its
 * events' attributes:
 *   - never keys, numbers or booleans (token counts and latencies are
 *     noise to a search), and not the span ids the OTLP door keeps
 *     (otel.span_id, otel.parent_span_id: random hex). Resource attributes
 *     are not stored on spans, so the service name that repeats on every
 *     trace is not in it;
 *   - a string that holds a JSON object or array (`gen_ai.input.messages`
 *     is one) by its string leaves, so the keys inside it are not words of
 *     every trace;
 *   - each distinct string once per trace. A model call re-sends the whole
 *     conversation so far, so an agent loop's later calls repeat every
 *     earlier message; indexed once, the history costs nothing more;
 *   - in span start order (then span id, then attribute order), so the
 *     text is the same however the spans were written;
 *   - each value cut to SPAN_VALUE_MAX_CHARS, and the trace's span text to
 *     SPAN_TEXT_MAX_CHARS, so one large payload cannot dominate the index.
 * It is computed in SQL (spanValuesSql below) from the spans table, like the
 * other columns from the trace row, so every write and every trigger
 * derives it the same way and no copy of it is stored. A trace's words are
 * taken out of the index BEFORE its row is deleted, because the cascade
 * removes its spans with it, and the triggers on spans re-index a trace
 * whose spans change after it was indexed (insertSpan, or a hand-run
 * statement), so a delete always hands FTS5 the text it was given.
 *
 * Staying in sync: inserts are queued by the adapter and written by its
 * indexer (the queue, below), updates and deletes by triggers.
 *   - Deletes and updates are triggers because a trace leaves the table by
 *     several routes — delete_trace, the retention sweep, --purge, a
 *     hand-run DELETE by an operator — and changes by one (the metadata
 *     patch). A trigger runs on every route, in the same transaction,
 *     including routes written after this file. The same holds for spans:
 *     a span inserted, updated or deleted on a trace already in the index
 *     re-indexes that trace.
 *   - Inserts are not, because they cannot be fast from a trigger: SQLite
 *     runs each trigger statement inside a statement savepoint, and FTS5
 *     flushes its pending terms to a new segment at every savepoint. A batch
 *     of 1,000 traces became 1,000 one-document segments and a merge storm:
 *     255 µs per trace from a trigger against 76 µs from the same statement
 *     run by the adapter (measured on the machine in the changelog). There
 *     is one insert route (insertTraces). A batch of INDEX_INLINE_MIN
 *     traces or more is indexed in the transaction that writes it, after
 *     its traces and spans, in one statement; a smaller one is queued, and
 *     the indexer writes its words later in batches, the same way (#729;
 *     the queue, below). A trace inserted any other way has
 *     no docs row and no queue row, so the delete trigger leaves the index
 *     alone for it, and the next start indexes it (reconcileSearchIndex,
 *     then the build).
 *
 * Building. The migration creates the index empty. The traces already
 * stored are indexed after the start, BUILD_BATCH at a time, each step its
 * own short transaction with the event loop free between steps, so the
 * server answers MCP and HTTP requests throughout; searches read the traces
 * (the scan) until the index holds every one, then use it. A trace stored
 * mid-build is queued as always; whichever of the build and the indexer
 * reaches it first indexes it, and the other skips it. Closing stops the
 * build at its next step and the next start carries on from there.
 *
 * Erasure. `secure-delete` is set on the index (SQLite 3.42+): deleting a
 * row removes its words from the index at once instead of leaving them in
 * older segments until a merge, so a deleted trace's words are gone from
 * the file the way its row is (the database already runs with
 * secure_delete = ON; see sqlite-adapter.ts). That is why a delete is FTS5's
 * 'delete' command with the row's old values and not contentless_delete=1:
 * that option deletes by rowid through a tombstone and leaves the words in
 * the segment, where `strings iris.db` finds them (the erasure test in
 * tests/unit/storage/trace-search.test.ts caught exactly that).
 * secure-delete costs about 2.6 ms a row, which a sweep of thousands cannot
 * pay; a large sweep deletes with it off and then merges the index into one
 * segment, which drops every deleted entry, with the same result on disk
 * (sweepEraseMode and mergeOwedStep below; bulkIndexDelete does the same in
 * one statement for --purge).
 *
 * Never holding the event loop. A stdio MCP client waits on the server, and
 * a Node process answers nothing while a SQLite statement runs. So nothing
 * that grows with the store runs as one statement once the server is up:
 * the build, the retention sweep, the merge a sweep owes and the erasure of
 * a retired index each run in steps sized to about BUILD_STEP_MS of work
 * (nextStepSize), each step its own transaction, with the event loop free
 * between them. Each is resumable: the build walks by rowid and skips what
 * is indexed, the sweep deletes what is still past the window, a merge owed
 * is recorded in ERASE_OWED_TABLE in the transaction that owes it, and a
 * retired index is erased until nothing of it is left.
 *
 * Without FTS5. better-sqlite3's bundled SQLite has FTS5. Node's built-in
 * node:sqlite has it from Node 22.16.0; on 22.13.0 to 22.15.0 it does not
 * (checked on each release), and a better-sqlite3 built from source against
 * a system SQLite may not either. The CI search-index job runs Linux, macOS
 * and Windows with both drivers, the built-in at 22.13.0 and 24. Without
 * FTS5 the migration creates nothing, the adapter answers a search
 * by reading the traces themselves with the same tokenizer (slower, the same
 * matches), and on the first start with FTS5 the index is built. A file whose
 * index exists but whose SQLite cannot load FTS5 has its triggers dropped at
 * start (otherwise every delete would fail on "no such module"), and its
 * words erased after the start (an index no process here can keep, at the
 * end of this file); the index is rebuilt from scratch on the next start
 * that can. An index built
 * before the span column (four columns) is dropped and rebuilt the same
 * way on the first start with FTS5.
 */
import type { Driver } from './driver.js';
import { foldName } from './sqlite-file.js';
import { cjkStream, hasCjk, mayHoldCjk as textMayHoldCjk, searchableText, streamText, SEARCH_FIELDS } from './search.js';

export const SEARCH_TABLE = 'trace_search';
export const SEARCH_DOCS_TABLE = 'trace_search_docs';
const TRIGGERS = [
  'trace_search_au',
  'trace_search_bd',
  'trace_search_spans_bi',
  'trace_search_spans_ai',
  'trace_search_spans_bd',
  'trace_search_spans_ad',
  'trace_search_spans_bu',
  'trace_search_spans_au',
] as const;

/*
 * The CJK stream (#682; search.ts, cjkStream, says what it holds). It is
 * built in JavaScript, and a trigger cannot run JavaScript, so it is kept
 * the way the spans text is not: its own contentless FTS5 table, filled
 * only for traces that hold CJK text, and beside it the exact text each row
 * was given (CJK_DOCS_TABLE), which every delete hands back. A trace whose
 * text changes after it was indexed (the metadata patch, a span added or
 * edited, by the adapter or by hand) has its CJK row taken out at once, by
 * trigger and exactly, and is queued (CJK_PENDING_TABLE) to be streamed
 * again: by the adapter straight after its own writes, and by the build at
 * the next start for anything else. Traces with no CJK never enter any of
 * the three tables.
 */
export const CJK_TABLE = 'trace_search_cjk';
export const CJK_DOCS_TABLE = 'trace_search_cjk_docs';
export const CJK_PENDING_TABLE = 'trace_search_cjk_pending';
const CJK_COLUMNS = 'input, output, tool_calls, metadata, spans, uni';
/** bm25 weights of the CJK stream's columns, as the main index weighs its fields; `uni` like the rest of the side fields. */
export const CJK_BM25_WEIGHTS = '1.0, 1.0, 0.5, 0.5, 0.5, 0.5';
const RETIRED_CJK_TABLE = 'trace_search_cjk_retired';
const RETIRED_CJK_DOCS_TABLE = 'trace_search_cjk_docs_retired';
/** Triggers an earlier release created: dropped wherever the current ones are. */
const RETIRED_TRIGGERS = ['trace_search_ad'] as const;
const ALL_TRIGGERS = [...TRIGGERS, ...RETIRED_TRIGGERS];

/**
 * Every column a trace filter or sort reads, keyed by trace_id. A search
 * joins each matched id back to traces to apply the other filters; without
 * this index that join reads the trace row itself, and tenant_id and
 * timestamp sit after input, output and tool_calls in it — past kilobytes of
 * text, often on overflow pages. Measured at 100k traces on the machine in
 * the changelog: a word in 6% of traces took 350 ms through the row and
 * 23 ms through this index.
 */
export const SEARCH_FILTER_INDEX = 'idx_traces_search_filter';

/*
 * It is created by the adapter, not by the migration: at once on a store
 * with no traces, after the start on one with traces (sqlite-adapter.ts,
 * createFilterIndex). Building it reads every trace row, past the text
 * before its columns, in one statement: 0.65 s at 100,000 agent-loop
 * traces, which the migration spent before the server answered anyone.
 * Nothing needs it to be correct; a search joins through the traces' own
 * key until it exists, more slowly.
 */
export const CREATE_FILTER_INDEX = `CREATE INDEX IF NOT EXISTS ${SEARCH_FILTER_INDEX} ON traces (trace_id, tenant_id, timestamp, agent_name, framework, session_id, latency_ms, cost_usd)`;

/** Whether the search index exists and its covering index does not yet. */
export function filterIndexMissing(db: Driver): boolean {
  return objectExists(db, 'table', SEARCH_TABLE) && !objectExists(db, 'index', SEARCH_FILTER_INDEX);
}

/**
 * bm25 column weights, in column order: input, output, tool_calls, metadata,
 * spans. A word in what the agent was asked or said counts twice a word in
 * a tool argument, a metadata value or a span attribute, which carry ids
 * and boilerplate as well as text.
 */
export const BM25_WEIGHTS = '1.0, 1.0, 0.5, 0.5, 0.5';

/** String and number leaves of a JSON column; text that is not JSON is indexed as it is. */
function jsonText(col: string): string {
  return `CASE WHEN json_valid(${col}) THEN (SELECT group_concat(value, ' ') FROM json_tree(${col}) WHERE type IN ('text', 'integer', 'real')) ELSE ${col} END`;
}

/** Longest single span value indexed, in characters. */
export const SPAN_VALUE_MAX_CHARS = 4_096;
/** Most span text one trace indexes, in characters. */
export const SPAN_TEXT_MAX_CHARS = 32_768;
/** Between two span values, as between the leaves of the other JSON columns in a snippet. */
export const SPAN_TEXT_SEPARATOR = ' · ';

/** Attributes the OTLP door adds to every span to keep the sender's ids (src/otel/ingest.ts). */
const DOOR_SPAN_KEYS = "'otel.span_id', 'otel.parent_span_id'";

/** json_tree's input for one attribute value: an object or array as it is, text that holds one parsed, any other value quoted so its one leaf is itself. */
function leafSource(value: string, type: string): string {
  return `CASE WHEN ${type} IN ('object', 'array') THEN ${value} WHEN ${type} = 'text' AND substr(ltrim(${value}), 1, 1) IN ('{', '[') AND json_valid(${value}) THEN ${value} ELSE json_quote(${value}) END`;
}

/**
 * Every string leaf of the spans matching `where` (over s, the spans row):
 * attributes, then each event's attributes, with the order they sort by.
 */
function spanLeaves(where: string): string {
  return `SELECT s.trace_id, s.span_id, s.name, s.start_time, 0 AS src, a.id AS a_ord, t.id AS t_ord, t.value AS leaf
      FROM spans s, json_each(CASE WHEN json_valid(s.attributes) THEN s.attributes ELSE '{}' END) a, json_tree(${leafSource('a.value', 'a.type')}) t
      WHERE ${where} AND a.key NOT IN (${DOOR_SPAN_KEYS}) AND t.type = 'text'
    UNION ALL
    SELECT s.trace_id, s.span_id, s.name, s.start_time, 1 + e.key, ea.id, t.id, t.value
      FROM spans s, json_each(CASE WHEN json_valid(s.events) THEN s.events ELSE '[]' END) e,
        json_each(CASE WHEN e.type = 'object' AND json_type(e.value, '$.attributes') = 'object' THEN json_extract(e.value, '$.attributes') ELSE '{}' END) ea,
        json_tree(${leafSource('ea.value', 'ea.type')}) t
      WHERE ${where} AND t.type = 'text'`;
}

/** A span leaf's place in the text: start time, span id, then where in the span; compared as a string, it sorts as that tuple. */
const LEAF_ORDER = `printf('%s%s%s%s%08d%08d%08d', start_time, char(1), span_id, char(1), src, a_ord, t_ord)`;

/**
 * The distinct span values of the traces whose spans match `where`, one
 * row each (trace_id, span_id, name, v, k), each cut to
 * SPAN_VALUE_MAX_CHARS and placed by `k`, the first place it occurs. The
 * one definition of span text: the index column is these values joined by
 * SPAN_TEXT_SEPARATOR in `k` order and cut to SPAN_TEXT_MAX_CHARS
 * (spanTextSql), and the snippet and the search without FTS5 join the same
 * rows the same way (readSpanText).
 */
export function spanValuesSql(where: string): string {
  return `SELECT trace_id, span_id, name, v, MIN(k) AS k FROM (
      SELECT trace_id, span_id, name, substr(trim(leaf), 1, ${SPAN_VALUE_MAX_CHARS}) AS v, ${LEAF_ORDER} AS k FROM (${spanLeaves(where)})
    ) WHERE v <> '' GROUP BY trace_id, v`;
}

/** The span text of the trace `traceRef` names, as the index column holds it. */
export function spanTextSql(traceRef: string): string {
  return `(SELECT substr(COALESCE(group_concat(v, '${SPAN_TEXT_SEPARATOR}' ORDER BY k), ''), 1, ${SPAN_TEXT_MAX_CHARS}) FROM (${spanValuesSql(`s.trace_id = ${traceRef}`)}))`;
}

/**
 * The five indexed values of a trace, in column order: the one expression
 * every write uses. `ref` names a trace row (t, OLD, NEW); the span text is
 * read from the spans table by its trace id.
 */
function indexRow(ref: string): string {
  return `${ref}.input, ${ref}.output, ${jsonText(`${ref}.tool_calls`)}, ${jsonText(`${ref}.metadata`)}, ${spanTextSql(`${ref}.trace_id`)}`;
}

const COLUMNS = 'input, output, tool_calls, metadata, spans';

/** Index the traces whose docs rows match `where` (over d, the docs row, and t, the trace). */
const INDEX_WHERE = (where: string) =>
  `INSERT INTO ${SEARCH_TABLE} (rowid, ${COLUMNS}) SELECT d.doc_id, ${indexRow('t')} FROM ${SEARCH_DOCS_TABLE} d JOIN traces t ON t.trace_id = d.trace_id WHERE ${where}`;

/** The 'delete' command: FTS5 needs the values the row was indexed with, recomputed from OLD. Nothing when the trace was never indexed. */
const DELETE_OLD = `INSERT INTO ${SEARCH_TABLE} (${SEARCH_TABLE}, rowid, ${COLUMNS})
      SELECT 'delete', doc_id, ${indexRow('OLD')} FROM ${SEARCH_DOCS_TABLE} WHERE trace_id = OLD.trace_id`;

/** Take the indexed trace `traceRef` names out of the index, with the values it holds now. */
const UNINDEX = (traceRef: string) =>
  `INSERT INTO ${SEARCH_TABLE} (${SEARCH_TABLE}, rowid, ${COLUMNS}) SELECT 'delete', d.doc_id, ${indexRow('t')} FROM ${SEARCH_DOCS_TABLE} d JOIN traces t ON t.trace_id = d.trace_id WHERE d.trace_id = ${traceRef}`;
/** Put it back, with the values it holds now. */
const REINDEX = (traceRef: string) => INDEX_WHERE(`d.trace_id = ${traceRef}`);

/** The doc id of the trace `traceRef` names. */
const docOf = (traceRef: string) => `(SELECT doc_id FROM ${SEARCH_DOCS_TABLE} WHERE trace_id = ${traceRef})`;
/** Take the trace's CJK row out with the text it was given, and forget that text. */
const CJK_UNINDEX = (traceRef: string) =>
  `INSERT INTO ${CJK_TABLE} (${CJK_TABLE}, rowid, ${CJK_COLUMNS}) SELECT 'delete', doc_id, ${CJK_COLUMNS} FROM ${CJK_DOCS_TABLE} WHERE doc_id = ${docOf(traceRef)};
    DELETE FROM ${CJK_DOCS_TABLE} WHERE doc_id = ${docOf(traceRef)}`;
/**
 * Whether a stored value could hold CJK: any character past ASCII, or a \u
 * escape (a JSON string inside a span attribute, written by a client that
 * escapes, spells CJK that way). A cheap test, never wrong the other way:
 * indexCjk then tests the text itself before it does any real work. (A GLOB
 * over the CJK ranges was exact, but cost about 70 µs a KB on every value.)
 */
const mayHoldCjk = (e: string) => `(length(${e}) <> length(CAST(${e} AS BLOB)) OR instr(${e}, '\\u') > 0)`;
const traceMayHoldCjk = (traceRef: string) =>
  `(EXISTS (SELECT 1 FROM traces t WHERE t.trace_id = ${traceRef} AND (${mayHoldCjk('t.input')} OR ${mayHoldCjk('t.output')} OR ${mayHoldCjk('t.tool_calls')} OR ${mayHoldCjk('t.metadata')}))
    OR EXISTS (SELECT 1 FROM spans s WHERE s.trace_id = ${traceRef} AND (${mayHoldCjk('s.attributes')} OR ${mayHoldCjk('s.events')})))`;
/** Queue the trace to be streamed again when its text could hold CJK. */
const CJK_PEND = (traceRef: string) => `INSERT OR IGNORE INTO ${CJK_PENDING_TABLE} (doc_id) SELECT doc_id FROM ${SEARCH_DOCS_TABLE} WHERE trace_id = ${traceRef} AND ${traceMayHoldCjk(traceRef)}`;

const CREATE_CJK_TABLES = `
  CREATE TABLE IF NOT EXISTS ${CJK_DOCS_TABLE} (
    doc_id INTEGER PRIMARY KEY,
    input TEXT NOT NULL, output TEXT NOT NULL, tool_calls TEXT NOT NULL, metadata TEXT NOT NULL, spans TEXT NOT NULL, uni TEXT NOT NULL
  );
  CREATE TABLE IF NOT EXISTS ${CJK_PENDING_TABLE} (doc_id INTEGER PRIMARY KEY);
  CREATE VIRTUAL TABLE IF NOT EXISTS ${CJK_TABLE} USING fts5(
    ${CJK_COLUMNS},
    content = '',
    tokenize = 'unicode61 remove_diacritics 2'
  );
`;

/*
 * The queue (#729). A small insert (one trace from log_trace or
 * POST /api/v1/traces) does not write the index in the transaction that
 * stores the trace: it adds the id here, and the adapter's indexer
 * (indexQueued) writes the index in batches after it. One trace a commit
 * cost 558 µs to index on its own and 95 µs in a batch of 1,000 (366 µs to
 * 1,059 µs with five spans a trace), and a stored trace wrote 38 pages to
 * the log where 0.19.0 wrote 13.5. A queued trace has no
 * docs row, so every index trigger leaves it alone: an update, or a span
 * added before it is indexed, is simply read when it is, inside the
 * indexer's write lock. The trace's text is never copied here, only its
 * id, and the delete trigger below takes a queued trace off the queue on
 * every route a trace leaves by, as the index triggers take an indexed one
 * out of the index. Searches never miss a queued trace: the adapter
 * indexes the queue before a search reads the index. The queue is read in
 * the traces' own order (their rowid), so doc ids, which break a tie in
 * the ranking, still follow arrival.
 */
export const QUEUE_TABLE = 'trace_search_queue';
const QUEUE_TRIGGERS = ['trace_search_queue_bd', 'trace_search_queue_au'] as const;
const CREATE_QUEUE = `
  CREATE TABLE IF NOT EXISTS ${QUEUE_TABLE} (trace_id TEXT PRIMARY KEY) WITHOUT ROWID;
  CREATE TRIGGER IF NOT EXISTS trace_search_queue_bd BEFORE DELETE ON traces BEGIN
    DELETE FROM ${QUEUE_TABLE} WHERE trace_id = OLD.trace_id;
  END;
  CREATE TRIGGER IF NOT EXISTS trace_search_queue_au AFTER UPDATE OF trace_id ON traces WHEN NEW.trace_id IS NOT OLD.trace_id BEGIN
    UPDATE ${QUEUE_TABLE} SET trace_id = NEW.trace_id WHERE trace_id = OLD.trace_id;
  END;
`;

const CREATE_TABLES = `
  CREATE TABLE IF NOT EXISTS ${SEARCH_DOCS_TABLE} (
    doc_id INTEGER PRIMARY KEY,
    tenant_id TEXT NOT NULL,
    trace_id TEXT NOT NULL UNIQUE
  );
  CREATE VIRTUAL TABLE IF NOT EXISTS ${SEARCH_TABLE} USING fts5(
    ${COLUMNS},
    content = '',
    tokenize = 'unicode61 remove_diacritics 2'
  );
`;

/*
 * The delete trigger runs BEFORE the row goes: the foreign key's cascade
 * deletes the trace's spans with it, and an AFTER trigger would find none
 * left to recompute the span text from. The span triggers' WHEN clause is
 * a lookup in the docs table's unique index; during insertTraces the docs
 * rows are written after the spans, so it is false there and they cost
 * that lookup alone.
 */
const indexed = (traceRef: string) => `EXISTS (SELECT 1 FROM ${SEARCH_DOCS_TABLE} WHERE trace_id = ${traceRef})`;
const SPAN_COLUMNS = 'trace_id, span_id, name, start_time, attributes, events';
const CREATE_TRIGGERS = `
  CREATE TRIGGER IF NOT EXISTS trace_search_au AFTER UPDATE OF input, output, tool_calls, metadata, trace_id, tenant_id ON traces BEGIN
    ${DELETE_OLD};
    ${CJK_UNINDEX('OLD.trace_id')};
    UPDATE ${SEARCH_DOCS_TABLE} SET tenant_id = NEW.tenant_id, trace_id = NEW.trace_id WHERE trace_id = OLD.trace_id;
    INSERT INTO ${SEARCH_TABLE} (rowid, ${COLUMNS}) SELECT doc_id, ${indexRow('NEW')} FROM ${SEARCH_DOCS_TABLE} WHERE trace_id = NEW.trace_id;
    ${CJK_PEND('NEW.trace_id')};
  END;
  CREATE TRIGGER IF NOT EXISTS trace_search_bd BEFORE DELETE ON traces BEGIN
    ${DELETE_OLD};
    ${CJK_UNINDEX('OLD.trace_id')};
    DELETE FROM ${CJK_PENDING_TABLE} WHERE doc_id = ${docOf('OLD.trace_id')};
    DELETE FROM ${SEARCH_DOCS_TABLE} WHERE trace_id = OLD.trace_id;
  END;
  CREATE TRIGGER IF NOT EXISTS trace_search_spans_bi BEFORE INSERT ON spans WHEN ${indexed('NEW.trace_id')} BEGIN
    ${UNINDEX('NEW.trace_id')};
    ${CJK_UNINDEX('NEW.trace_id')};
  END;
  CREATE TRIGGER IF NOT EXISTS trace_search_spans_ai AFTER INSERT ON spans WHEN ${indexed('NEW.trace_id')} BEGIN
    ${REINDEX('NEW.trace_id')};
    ${CJK_PEND('NEW.trace_id')};
  END;
  CREATE TRIGGER IF NOT EXISTS trace_search_spans_bd BEFORE DELETE ON spans WHEN ${indexed('OLD.trace_id')} BEGIN
    ${UNINDEX('OLD.trace_id')};
    ${CJK_UNINDEX('OLD.trace_id')};
  END;
  CREATE TRIGGER IF NOT EXISTS trace_search_spans_ad AFTER DELETE ON spans WHEN ${indexed('OLD.trace_id')} BEGIN
    ${REINDEX('OLD.trace_id')};
    ${CJK_PEND('OLD.trace_id')};
  END;
  CREATE TRIGGER IF NOT EXISTS trace_search_spans_bu BEFORE UPDATE OF ${SPAN_COLUMNS} ON spans BEGIN
    ${UNINDEX('OLD.trace_id')};
    ${CJK_UNINDEX('OLD.trace_id')};
    ${UNINDEX('NEW.trace_id')} AND NEW.trace_id IS NOT OLD.trace_id;
    INSERT INTO ${CJK_TABLE} (${CJK_TABLE}, rowid, ${CJK_COLUMNS}) SELECT 'delete', doc_id, ${CJK_COLUMNS} FROM ${CJK_DOCS_TABLE} WHERE doc_id = ${docOf('NEW.trace_id')} AND NEW.trace_id IS NOT OLD.trace_id;
    DELETE FROM ${CJK_DOCS_TABLE} WHERE doc_id = ${docOf('NEW.trace_id')} AND NEW.trace_id IS NOT OLD.trace_id;
  END;
  CREATE TRIGGER IF NOT EXISTS trace_search_spans_au AFTER UPDATE OF ${SPAN_COLUMNS} ON spans BEGIN
    ${REINDEX('OLD.trace_id')};
    ${REINDEX('NEW.trace_id')} AND NEW.trace_id IS NOT OLD.trace_id;
    ${CJK_PEND('OLD.trace_id')};
    ${CJK_PEND('NEW.trace_id')};
  END;
`;

/**
 * A background step's bound, in milliseconds of work: a request waits at
 * most about this long behind it. What a trace costs to index or delete
 * depends on its text (a trace with an agent loop's spans takes several
 * times one without), so each step is sized from what the last one did and
 * how long it took: the build from BUILD_BATCH traces within
 * BUILD_BATCH_RANGE, the others from their own start and range.
 *
 * Sized to STEP_TARGET_MS, not to the bound: two steps of the same size
 * vary, and one sized to the bound itself ran over it about every other
 * step (at 100,000 agent-loop traces, 515 of the build's 1,328 steps were
 * over 50 ms, the longest 110 ms). Aimed at 35 ms and grown at most by half
 * per step, one step in 1,485 was.
 */
export const BUILD_STEP_MS = 50;
export const STEP_TARGET_MS = 35;
export const BUILD_BATCH = 32;
export const BUILD_BATCH_RANGE = [8, 1024] as const;

/**
 * The next step's size: `done`, the work the last step did (traces, rows or
 * pages), scaled to STEP_TARGET_MS by the milliseconds it took, and at most
 * half again what it did, so one fast step cannot size the next to many
 * slow ones.
 */
export function nextStepSize(done: number, tookMs: number, [min, max]: readonly [number, number]): number {
  const scaled = tookMs > 0 ? Math.floor((done * STEP_TARGET_MS) / tookMs) : max;
  return Math.max(min, Math.min(max, Math.ceil(done * 1.5), scaled));
}

/** The build's next step size. */
export function nextBuildBatch(size: number, tookMs: number): number {
  return nextStepSize(size, tookMs, BUILD_BATCH_RANGE);
}

/**
 * One step of the build: the next `max` traces after `after` (a traces
 * rowid), each indexed unless it already is (ids first, then its words),
 * under one write lock. Walking by rowid keeps every step the same small
 * cost; a step that searched the whole table for unindexed traces made the
 * build quadratic (178 s at 100,000 traces, one step stalling 2.5 s).
 * Returns the last rowid it covered, or null past the end of the table.
 */
export function indexNextBatch(db: Driver, after: number, max = BUILD_BATCH): number | null {
  return db
    .transaction((): number | null => withoutAutomerge(db, () => {
      const upTo = (db.prepare('SELECT MAX(rowid) AS m FROM (SELECT rowid FROM traces WHERE rowid > ? ORDER BY rowid LIMIT ?)').get(after, max) as { m: number | null }).m;
      if (upTo === null || upTo === undefined) return null;
      const before = Number((db.prepare(`SELECT COALESCE(MAX(doc_id), 0) AS m FROM ${SEARCH_DOCS_TABLE}`).get() as { m: number }).m);
      const added = db
        .prepare(
          `INSERT INTO ${SEARCH_DOCS_TABLE} (tenant_id, trace_id) SELECT tenant_id, trace_id FROM traces WHERE rowid > ? AND rowid <= ? AND trace_id NOT IN (SELECT trace_id FROM ${SEARCH_DOCS_TABLE}) ORDER BY rowid`,
        )
        .run(after, upTo).changes;
      if (added > 0) {
        db.prepare(INDEX_WHERE('d.doc_id > ?')).run(before);
        db.prepare(`INSERT OR IGNORE INTO ${CJK_PENDING_TABLE} (doc_id) SELECT d.doc_id FROM ${SEARCH_DOCS_TABLE} d WHERE d.doc_id > ? AND ${traceMayHoldCjk('d.trace_id')}`).run(before);
      }
      return Number(upTo);
    }))
    .immediate();
}

/** Whether any trace is not in the index yet, or waits to have its CJK streamed. */
export function unindexedRemain(db: Driver): boolean {
  return (
    db.prepare(`SELECT 1 FROM traces WHERE trace_id NOT IN (SELECT trace_id FROM ${SEARCH_DOCS_TABLE}) LIMIT 1`).get() !== undefined ||
    db.prepare(`SELECT 1 FROM ${CJK_PENDING_TABLE} LIMIT 1`).get() !== undefined
  );
}

/** Whether any trace has a CJK stream: searches consult the CJK table only then (and when the query holds CJK). */
export function cjkIndexed(db: Driver): boolean {
  return db.prepare(`SELECT 1 FROM ${CJK_DOCS_TABLE} LIMIT 1`).get() !== undefined;
}

/**
 * Stream the CJK of these indexed traces into the CJK table, in the
 * caller's transaction: each trace's row is replaced (taken out with the
 * text it was given, if it had one) and the text stored beside it, when its
 * fields hold CJK; a trace whose fields hold none is left with no row. The
 * fields are read back as the search reads them (searchableText, and the
 * span text from SQL), so the stream is of exactly the indexed text.
 */
export function indexCjk(db: Driver, docIds: readonly number[]): void {
  if (docIds.length === 0) return;
  const readTrace = db.prepare(`SELECT t.trace_id, t.input, t.output, t.tool_calls, t.metadata FROM ${SEARCH_DOCS_TABLE} d JOIN traces t ON t.trace_id = d.trace_id WHERE d.doc_id = ?`);
  const unindex = db.prepare(`INSERT INTO ${CJK_TABLE} (${CJK_TABLE}, rowid, ${CJK_COLUMNS}) SELECT 'delete', doc_id, ${CJK_COLUMNS} FROM ${CJK_DOCS_TABLE} WHERE doc_id = ?`);
  const forget = db.prepare(`DELETE FROM ${CJK_DOCS_TABLE} WHERE doc_id = ?`);
  const store = db.prepare(`INSERT INTO ${CJK_DOCS_TABLE} (doc_id, ${CJK_COLUMNS}) VALUES (?, ?, ?, ?, ?, ?, ?)`);
  const add = db.prepare(`INSERT INTO ${CJK_TABLE} (rowid, ${CJK_COLUMNS}) VALUES (?, ?, ?, ?, ?, ?, ?)`);
  const done = db.prepare(`DELETE FROM ${CJK_PENDING_TABLE} WHERE doc_id = ?`);
  const readRawSpans = db.prepare(`SELECT group_concat(COALESCE(attributes, '') || char(10) || COALESCE(events, ''), char(10)) AS raw FROM spans WHERE trace_id = ?`);
  const parse = (v: unknown): unknown => {
    if (typeof v !== 'string') return undefined;
    try {
      return JSON.parse(v);
    } catch {
      return v;
    }
  };
  for (const docId of docIds) {
    unindex.run(docId);
    forget.run(docId);
    done.run(docId);
    const row = readTrace.get(docId) as { trace_id: string; input: string | null; output: string | null; tool_calls: string | null; metadata: string | null } | undefined;
    if (!row) continue;
    // The stored text first, as it is: most traces queued here only had a character past ASCII, and hold no CJK.
    const rawSpans = (readRawSpans.get(row.trace_id) as { raw: string | null } | undefined)?.raw ?? null;
    if (![row.input, row.output, row.tool_calls, row.metadata, rawSpans].some((v) => textMayHoldCjk(v))) continue;
    const spans = readSpanText(db, [row.trace_id]).get(row.trace_id)?.text ?? '';
    const fields = searchableText({ input: row.input, output: row.output, tool_calls: parse(row.tool_calls), metadata: parse(row.metadata) }, spans);
    if (!SEARCH_FIELDS.some((f) => hasCjk(fields[f]))) continue;
    const columns: Record<string, string> = {};
    const uni: string[] = [];
    for (const f of ['input', 'output', 'tool_calls', 'metadata', 'spans'] as const) {
      const stream = cjkStream(fields[f]);
      columns[f] = stream ? streamText(stream.bi) : '';
      if (stream && stream.uni.length > 0) uni.push(streamText(stream.uni));
    }
    const values = [columns.input, columns.output, columns.tool_calls, columns.metadata, columns.spans, uni.join(' ')];
    store.run(docId, ...values);
    add.run(docId, ...values);
  }
}

/** One step of streaming the queued traces: up to `max` of them, under one write lock. Returns how many, or null when none wait. */
export function indexCjkPending(db: Driver, max: number): number | null {
  return db
    .transaction((): number | null => withoutAutomerge(db, () => {
      const ids = (db.prepare(`SELECT doc_id FROM ${CJK_PENDING_TABLE} ORDER BY doc_id LIMIT ?`).all(max) as Array<{ doc_id: number }>).map((r) => Number(r.doc_id));
      if (ids.length === 0) return null;
      indexCjk(db, ids);
      return ids.length;
    }))
    .immediate();
}

/*
 * Merges out of the build's steps. FTS5 merges older segments as it writes
 * new ones (automerge), inside whichever step's commit flushes: the build's
 * slowest steps were those. So a build step turns automerge off for its own
 * writes, and levelMergeStep does that merging in steps of its own, the
 * way automerge would have (a level merges once it holds `usermerge`
 * segments, 4), sized by the rows each step wrote.
 */
/** FTS5's default automerge. */
const AUTOMERGE = 4;

/** Run `write` with automerge off on the FTS5 tables, restored after it in the same transaction. In the caller's transaction, which refuses an index no longer kept (IndexForfeitedError). */
export function withoutAutomerge<T>(db: Driver, write: () => T): T {
  assertIndexKept(db);
  const tables = ftsTables(db).filter((t) => objectExists(db, 'table', t));
  for (const t of tables) db.exec(`INSERT INTO ${t} (${t}, rank) VALUES ('automerge', 0)`);
  try {
    return write();
  } finally {
    for (const t of tables) db.exec(`INSERT INTO ${t} (${t}, rank) VALUES ('automerge', ${AUTOMERGE})`);
  }
}

/** A merge step's page budget: sized by the rows the last step wrote (nextStepSize), and never over the top of the range, since one merge's work is lumpy past it. */
export const MERGE_PAGES = 64;
export const MERGE_PAGES_RANGE = [16, 512] as const;

/** Rows changed so far on this connection (FTS5 writes a page as a row of its data table). */
function totalChanges(db: Driver): number {
  return Number((db.prepare('SELECT total_changes() AS n').get() as { n: number }).n);
}

/**
 * One step of the merges the build's writes owe, under one write lock:
 * about `pages` pages of each FTS5 table merged where a level holds enough
 * segments ('merge' with a positive count). Returns the rows it wrote: 0
 * when there was nothing to merge.
 */
export function levelMergeStep(db: Driver, pages: number): number {
  return db
    .transaction((): number => {
      assertIndexKept(db);
      let written = 0;
      for (const t of ftsTables(db)) {
        if (!objectExists(db, 'table', t)) continue;
        const before = totalChanges(db);
        db.exec(`INSERT INTO ${t} (${t}, rank) VALUES ('merge', ${Math.max(1, Math.floor(pages))})`);
        // FTS5's own test for a merge that found nothing to do: it changes fewer than two rows.
        const d = totalChanges(db) - before;
        if (d >= 2) written += d;
      }
      return written;
    })
    .immediate();
}

const cache = new WeakMap<Driver, boolean>();

/**
 * Whether this connection's SQLite can build the index: FTS5 compiled in,
 * new enough for secure-delete (3.42) and for an ordered group_concat
 * (3.44). Probed by creating the real shape
 * in the connection's temp schema, so the answer is about this build, not a
 * version number.
 */
export function fts5Available(db: Driver): boolean {
  const known = cache.get(db);
  if (known !== undefined) return known;
  let ok = false;
  try {
    db.exec(`CREATE VIRTUAL TABLE temp.iris_fts5_probe USING fts5(x, content = '')`);
    db.exec(`INSERT INTO temp.iris_fts5_probe (iris_fts5_probe, rank) VALUES ('secure-delete', 1)`);
    // The span column joins its values with an ordered group_concat (3.44).
    db.prepare(`SELECT group_concat(x, ',' ORDER BY x) AS g FROM (SELECT 1 AS x)`).get();
    ok = true;
  } catch {
    ok = false;
  } finally {
    try {
      db.exec('DROP TABLE IF EXISTS temp.iris_fts5_probe');
    } catch {
      // Dropping a table the probe never created cannot matter.
    }
  }
  cache.set(db, ok);
  return ok;
}

/**
 * Answer the probe for this connection without running it. Tests use it to stand in for a build without FTS5. A restore
 * uses it on the copy it builds (storage/restore.ts), so migration 015 creates no index there: a store with its ledger
 * row and no index is the state a build without FTS5 leaves, and the next start builds the index from the traces.
 */
export function assumeFts5(db: Driver, available: boolean): void {
  cache.set(db, available);
}

function objectExists(db: Driver, type: 'table' | 'trigger' | 'index', name: string): boolean {
  return db.prepare('SELECT 1 FROM sqlite_master WHERE type = ? AND name = ?').get(type, name) !== undefined;
}

/*
 * Retiring an index. Rebuilding from scratch (an index built before the
 * span column, or one whose triggers a start without FTS5 dropped) needs the
 * old index gone, and gone means zeroed: its pages hold the words of traces
 * that still exist, and a trace deleted later would leave its words in
 * those pages. Dropping it rewrites every one of its pages, zeroed by
 * secure_delete, and as one statement it held the event loop for 5.2 s at
 * 100,000 agent-loop traces (a 225 MB index, #695).
 *
 * So the start renames it (instant), with its docs table, and the
 * background build erases it before it indexes a trace, in steps
 * (eraseRetiredStep): some hundreds of rows of its shadow tables deleted per
 * step, each page zeroed as it is freed, and the emptied tables dropped at
 * the end. FTS5's shadow tables are read-only to SQL on a connection in
 * SQLite's defensive mode, which better-sqlite3 turns on; each step turns it
 * off for its own DELETE statements and back on (Driver.writeShadowTables).
 * The retired index is never read again, so what those deletes leave of its
 * structure does not matter; only its bytes do. A connection that still
 * refuses the write drops the rest in one statement, as before. Until the
 * erasure finishes, the words of a trace deleted in that moment are still in
 * the retired index's pages; the erasure zeroes them with the rest.
 */
export const RETIRED_TABLE = 'trace_search_retired';
const RETIRED_DOCS_TABLE = 'trace_search_docs_retired';
/** Everything a retirement leaves: the FTS5 tables, erased by their shadow tables, then the plain ones. */
const RETIRED_FTS = [RETIRED_TABLE, RETIRED_CJK_TABLE] as const;
const RETIRED_PLAIN = [RETIRED_CJK_DOCS_TABLE, RETIRED_DOCS_TABLE] as const;
/** The shadow tables of a contentless FTS5 table that grow with it, each with the key a step deletes by (`idx` is WITHOUT ROWID). */
const SHADOWS = [
  ['data', 'rowid'],
  ['docsize', 'rowid'],
  ['idx', 'segid, term'],
] as const;

/** Take the index out of use: its triggers dropped, it and its docs table renamed for the build to erase. In the caller's transaction. */
function retireIndex(db: Driver): void {
  for (const t of ALL_TRIGGERS) db.exec(`DROP TRIGGER IF EXISTS ${t}`);
  // One retired index at a time: a second retirement before the first was erased drops what is left of that one now.
  dropRetiredIndex(db);
  db.exec(`ALTER TABLE ${SEARCH_TABLE} RENAME TO ${RETIRED_TABLE}`);
  if (objectExists(db, 'table', CJK_TABLE)) db.exec(`ALTER TABLE ${CJK_TABLE} RENAME TO ${RETIRED_CJK_TABLE}`);
  if (objectExists(db, 'table', CJK_DOCS_TABLE)) db.exec(`ALTER TABLE ${CJK_DOCS_TABLE} RENAME TO ${RETIRED_CJK_DOCS_TABLE}`);
  db.exec(`DROP TABLE IF EXISTS ${CJK_PENDING_TABLE}`);
  // Renamed, not emptied: a DELETE of every docs row is itself a long statement, and the erasure takes it in steps.
  db.exec(`ALTER TABLE ${SEARCH_DOCS_TABLE} RENAME TO ${RETIRED_DOCS_TABLE}`);
  // A merge the old index owed is moot: all of it is erased.
  if (objectExists(db, 'table', ERASE_OWED_TABLE)) db.exec(`DELETE FROM ${ERASE_OWED_TABLE}`);
  // The build indexes every trace again, queued or not.
  if (objectExists(db, 'table', QUEUE_TABLE)) db.exec(`DELETE FROM ${QUEUE_TABLE}`);
}

/** Whether anything of a retired index is left to erase. */
export function retiredRemain(db: Driver): boolean {
  return [...RETIRED_FTS, ...RETIRED_PLAIN].some((t) => objectExists(db, 'table', t));
}

/**
 * Drop what is left of a retired index, all of it, in the caller's
 * transaction. A retired index is out of use (a search reads the traces,
 * and a start that turns the index on builds a new one), so nothing is
 * lost; a purge drops it so its commit leaves no word of a deleted trace in
 * it. Its FTS5 tables need FTS5 to drop.
 */
export function dropRetiredIndex(db: Driver): void {
  for (const t of [...RETIRED_FTS, ...RETIRED_PLAIN]) if (objectExists(db, 'table', t)) db.exec(`DROP TABLE ${t}`);
}

/** Whether the file holds an FTS5 index, kept or retired: what a connection without FTS5 can neither empty nor drop. */
export function fts5IndexPresent(db: Driver): boolean {
  return [SEARCH_TABLE, CJK_TABLE, ...RETIRED_FTS].some((t) => objectExists(db, 'table', t));
}

/** Delete up to `rows` rows of `table`, chosen by `key`, but none that `keep` (an SQL condition) holds for; how many went. */
function deleteSome(db: Driver, table: string, key: string, rows: number, keep?: string): number {
  return db.prepare(`DELETE FROM ${table} WHERE (${key}) IN (SELECT ${key} FROM ${table}${keep ? ` WHERE NOT ${keep}` : ''} LIMIT ?)`).run(rows).changes;
}

/**
 * One step of erasing a retired index, under one write lock: up to `rows`
 * rows of the first of its tables that has any, deleted with each freed
 * page zeroed; once all are empty, the tables themselves are dropped (a few
 * pages each by then). Returns whether anything is left for another step.
 * `oneStatement` drops what is left at once: the fallback for a connection
 * that refuses to write shadow tables.
 */
export function eraseRetiredStep(db: Driver, rows: number, oneStatement = false): boolean {
  return db
    .transaction((): boolean => {
      if (!oneStatement) {
        for (const fts of RETIRED_FTS) {
          for (const [shadow, key] of SHADOWS) {
            const table = `${fts}_${shadow}`;
            if (objectExists(db, 'table', table) && db.writeShadowTables(() => deleteSome(db, table, key, rows)) > 0) return true;
          }
        }
        for (const table of RETIRED_PLAIN) if (objectExists(db, 'table', table) && deleteSome(db, table, 'rowid', rows) > 0) return true;
      }
      dropRetiredIndex(db);
      return false;
    })
    .immediate();
}

/** Whether an error is SQLite refusing a write to a shadow table (defensive mode). */
export function isShadowWriteRefused(err: unknown): boolean {
  return err instanceof Error && /may not be modified/.test(err.message);
}

/** The erasure step's size in rows (an FTS5 data row is about one page). */
export const ERASE_ROWS = 64;
export const ERASE_ROWS_RANGE = [16, 16_384] as const;

/** Whether the index has the span column: false for one built before #683. Read from its declaration, which needs no FTS5. */
function hasSpanColumn(db: Driver): boolean {
  const row = db.prepare("SELECT sql FROM sqlite_master WHERE type = 'table' AND name = ?").get(SEARCH_TABLE) as { sql: string } | undefined;
  return row !== undefined && /\bspans\b/.test(row.sql);
}

/** Where one span's values sit in a trace's span text. */
export interface SpanTextPart {
  span_id: string;
  name: string;
  start: number;
  end: number;
}

export interface SpanText {
  text: string;
  parts: SpanTextPart[];
}

/**
 * The span text of these traces, keyed by trace id, with which span each
 * stretch came from: spanValuesSql's rows joined as the index column joins
 * them, so the snippet and the search without FTS5 read the same text the
 * index holds. Needs no FTS5.
 */
export function readSpanText(db: Driver, traceIds: readonly string[]): Map<string, SpanText> {
  const out = new Map<string, SpanText>();
  if (traceIds.length === 0) return out;
  // One trace per run of one prepared statement: 138 µs a trace against 246 for one statement over 500 (its GROUP BY sorts them all together).
  const read = db.prepare(`${spanValuesSql('s.trace_id = ?')} ORDER BY k`);
  // The id appears once in each half of spanLeaves' UNION.
  const rows = traceIds.flatMap((id) => read.all(id, id) as Array<{ trace_id: string; span_id: string; name: string; v: string }>);
  for (const r of rows) {
    let entry = out.get(r.trace_id);
    if (!entry) {
      entry = { text: '', parts: [] };
      out.set(r.trace_id, entry);
    }
    if (entry.text.length > 0) entry.text += SPAN_TEXT_SEPARATOR;
    const start = entry.text.length;
    entry.text += r.v;
    const last = entry.parts[entry.parts.length - 1];
    if (last && last.span_id === r.span_id) last.end = entry.text.length;
    else entry.parts.push({ span_id: r.span_id, name: r.name, start, end: entry.text.length });
  }
  // SQLite's substr counts characters, not UTF-16 units: cut the same way.
  for (const entry of out.values()) {
    const chars = Array.from(entry.text);
    if (chars.length <= SPAN_TEXT_MAX_CHARS) continue;
    entry.text = chars.slice(0, SPAN_TEXT_MAX_CHARS).join('');
    entry.parts = entry.parts.filter((p) => p.start < entry.text.length).map((p) => ({ ...p, end: Math.min(p.end, entry.text.length) }));
  }
  return out;
}

/** The index's CREATE statements, as installSearchIndex runs them: a test builds real FTS5 tables from them (EMPTY_FTS5_DATA). */
export const SEARCH_TABLES_SQL = [CREATE_TABLES, CREATE_CJK_TABLES] as const;

/**
 * Create the index, empty. The migration's body; idempotent. The traces
 * already stored are indexed after the server has started, in steps
 * (indexNextBatch), never here: on a large store the build takes seconds
 * (20.4 s at 100,000 traces on the machine in the changelog), and a start
 * that waited for it would leave a stdio MCP client timing out on connect.
 */
export function installSearchIndex(db: Driver): void {
  // A store that keeps an index made before this one stops keeping it (indexKeptInFile).
  raiseGeneration(db);
  db.exec(CREATE_TABLES);
  db.exec(CREATE_CJK_TABLES);
  db.exec(CREATE_OWED);
  db.exec(`INSERT INTO ${SEARCH_TABLE} (${SEARCH_TABLE}, rank) VALUES ('secure-delete', 1)`);
  db.exec(`INSERT INTO ${CJK_TABLE} (${CJK_TABLE}, rank) VALUES ('secure-delete', 1)`);
  db.exec(CREATE_TRIGGERS);
  db.exec(CREATE_QUEUE);
}

/**
 * `ready`: every trace is in the index and searches use it. `building`: the
 * index exists and is being filled; searches read the traces until it is
 * done, so they are slower but never miss a trace. `unavailable`: no FTS5.
 * `off`: storage.searchIndex is off, so there is no index to keep and every
 * search reads the traces.
 */
export type SearchIndexState = 'ready' | 'building' | 'unavailable' | 'off';

/** Where the index is: health, the self-test and the build's own log lines read it. */
export interface SearchIndexStatus {
  state: SearchIndexState;
  /** What a search reads now: the index, or the traces themselves. */
  index: 'fts5' | 'scan';
  /** Traces stored, and how many of them the index holds; counted while it is being built, and equal when it is ready. Null without FTS5. */
  total: number | null;
  indexed: number | null;
  /** Traces whose Chinese, Japanese or Korean text waits to be indexed. */
  cjk_pending: number;
  /** Whether a retired index waits to be erased before the build (retiring an index, below). */
  retired: boolean;
}

/**
 * The index's status on this connection. `state` is the adapter's when it
 * has one; a caller reading a file it did not start (the self-test) passes
 * none, and it is worked out from the file as the next start would find it.
 */
export function searchIndexProgress(db: Driver, state?: SearchIndexState): SearchIndexStatus {
  const has = (t: string) => objectExists(db, 'table', t);
  const count = (sql: string) => Number((db.prepare(sql).get() as { n: number }).n);
  const settled = state ?? (fts5Available(db) ? undefined : 'unavailable');
  if (settled === 'unavailable') return { state: 'unavailable', index: 'scan', total: null, indexed: null, cjk_pending: 0, retired: false };
  const retired = retiredRemain(db);
  if (settled === 'off') return { state: 'off', index: 'scan', total: null, indexed: null, cjk_pending: 0, retired };
  const cjk_pending = has(CJK_PENDING_TABLE) ? count(`SELECT COUNT(*) AS n FROM ${CJK_PENDING_TABLE}`) : 0;
  if (settled === 'ready') return { state: 'ready', index: 'fts5', total: null, indexed: null, cjk_pending, retired };
  const total = count('SELECT COUNT(*) AS n FROM traces');
  const indexed = has(SEARCH_TABLE) && has(SEARCH_DOCS_TABLE) ? count(`SELECT COUNT(*) AS n FROM ${SEARCH_DOCS_TABLE}`) : 0;
  const building = settled === 'building' || indexed < total || cjk_pending > 0 || retired || !has(SEARCH_TABLE);
  return building ? { state: 'building', index: 'scan', total, indexed, cjk_pending, retired } : { state: 'ready', index: 'fts5', total, indexed, cjk_pending, retired };
}

/**
 * Run at every start, after the migrations. Brings the index to a state the
 * triggers and the adapter can keep, whatever happened since the last start:
 *
 *   - FTS5 here, index missing (the migration ran on a build without FTS5):
 *     create it; `building`.
 *   - FTS5 here, triggers missing (a start without FTS5 dropped them, and
 *     deletes and updates since then were not applied to the index), or more
 *     docs rows than traces: empty the index and start over; `building`.
 *   - FTS5 here, fewer docs rows than traces (the upgrade, or a trace
 *     inserted by something other than the adapter): `building`.
 *   - every trace indexed: `ready`.
 *
 * Nothing here indexes a trace: that is the caller's background build.
 *   - no FTS5, triggers present: drop them, so deletes and updates keep
 *     working; search reads the traces instead, and the adapter erases the
 *     index after the start (an index no process here can keep, below).
 *   - FTS5 here, the index turned off (`wanted` false, storage.searchIndex):
 *     drop the triggers and retire the index for the adapter to erase;
 *     `off`, and search reads the traces.
 */
export function reconcileSearchIndex(db: Driver, available = fts5Available(db), wanted = true): SearchIndexState {
  let state: SearchIndexState = 'unavailable';
  // Checked and repaired under one write lock, so two processes starting on one file cannot both rebuild.
  db.transaction(() => {
    const hasTable = objectExists(db, 'table', SEARCH_TABLE);
    const triggersPresent = TRIGGERS.filter((t) => objectExists(db, 'trigger', t)).length;
    if (!available || !wanted) {
      // Nothing indexes the queue here; the index is rebuilt from the traces on the next start that can.
      forfeitIndex(db);
      // No FTS5: the adapter erases the index after the start (an index no process here can keep, below).
      if (!available) return;
      /*
       * Turned off (storage.searchIndex): nothing keeps the index, so it
       * goes, rather than hold the words of traces deleted from now on. It
       * is retired, and the adapter erases it in steps after the start, and
       * then the covering index only a search reads (dropSearchFilterIndex).
       * Turned on again, the next start builds a new one.
       */
      if (hasTable) retireIndex(db);
      // Emptied above and by the retirement: the queue, and the merges a sweep owed the index.
      db.exec(`DROP TABLE IF EXISTS ${QUEUE_TABLE}`);
      db.exec(`DROP TABLE IF EXISTS ${ERASE_OWED_TABLE}`);
      state = 'off';
      return;
    }
    if (hasTable && !hasSpanColumn(db)) {
      // Built before the span column: FTS5 cannot add one, so retire the index and build a new one.
      retireIndex(db);
      installSearchIndex(db);
      state = 'building';
      return;
    }
    if (hasTable && !objectExists(db, 'table', CJK_TABLE)) {
      // Built before the CJK stream: the index stays; its triggers are replaced by ones that keep the stream, and every trace that could hold CJK is queued.
      for (const t of ALL_TRIGGERS) db.exec(`DROP TRIGGER IF EXISTS ${t}`);
      installSearchIndex(db);
      db.exec(`INSERT OR IGNORE INTO ${CJK_PENDING_TABLE} (doc_id) SELECT d.doc_id FROM ${SEARCH_DOCS_TABLE} d WHERE ${traceMayHoldCjk('d.trace_id')}`);
    }
    if (!hasTable) installSearchIndex(db);
    db.exec(CREATE_OWED);
    // An index built before the queue gets it now (#729); idempotent.
    db.exec(CREATE_QUEUE);
    const counts = db
      .prepare(`SELECT (SELECT COUNT(*) FROM traces) AS traces, (SELECT COUNT(*) FROM ${SEARCH_DOCS_TABLE}) AS docs`)
      .get() as { traces: number; docs: number };
    const traces = Number(counts.traces);
    const docs = Number(counts.docs);
    if (hasTable && (triggersPresent < TRIGGERS.length || docs > traces)) {
      retireIndex(db);
      installSearchIndex(db);
      state = 'building';
      return;
    }
    const pending = db.prepare(`SELECT 1 FROM ${CJK_PENDING_TABLE} LIMIT 1`).get() !== undefined;
    // A trace waiting on the queue is accounted for: the adapter's indexer takes it, and a search drains the queue first.
    const queued = Number(
      (db.prepare(`SELECT COUNT(*) AS n FROM ${QUEUE_TABLE} q WHERE NOT EXISTS (SELECT 1 FROM ${SEARCH_DOCS_TABLE} d WHERE d.trace_id = q.trace_id)`).get() as { n: number }).n,
    );
    state = docs + queued < traces || pending || retiredRemain(db) ? 'building' : 'ready';
  }).immediate();
  return state;
}

/**
 * reconcileSearchIndex, and the generation this connection's store keeps
 * the index at, recorded in the same transaction (indexKeptInFile): one an
 * index made by a release from before it had none gets one now.
 */
export function reconcileAndKeep(db: Driver, available = fts5Available(db), wanted = true): SearchIndexState {
  let state: SearchIndexState = 'unavailable';
  db.transaction(() => {
    state = reconcileSearchIndex(db, available, wanted);
    keptGeneration.delete(db);
    keptAtSchema.delete(db);
    if (state !== 'ready' && state !== 'building') return;
    if (indexGeneration(db) === 0) raiseGeneration(db);
    keptGeneration.set(db, indexGeneration(db));
  }).immediate();
  return state;
}

/** Queue traces the adapter has just inserted for the index (#729), in the caller's transaction. */
export function enqueueTraces(db: Driver, traceIds: readonly string[]): void {
  const add = db.prepare(`INSERT OR IGNORE INTO ${QUEUE_TABLE} (trace_id) VALUES (?)`);
  for (const id of traceIds) add.run(id);
}

/** Whether the covering index only a search reads is in the file. */
export function searchFilterIndexExists(db: Driver): boolean {
  return db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'index' AND name = ?").get(SEARCH_FILTER_INDEX) !== undefined;
}

/**
 * Drop the covering index only a search reads, once the index is off: one
 * statement that zeroes its pages, 75 to 133 ms at 100,000 traces, so it
 * runs after the start, not in it.
 */
export function dropSearchFilterIndex(db: Driver): void {
  db.exec(`DROP INDEX IF EXISTS ${SEARCH_FILTER_INDEX}`);
}

/** Whether any trace waits on the queue. */
export function queueWaiting(db: Driver): boolean {
  return db.prepare(`SELECT 1 FROM ${QUEUE_TABLE} LIMIT 1`).get() !== undefined;
}

/**
 * Whether a trace stored at or before `rowid` waits on the queue. The queue
 * is read, and each of its traces looked up: left to itself, SQLite walked
 * the traces up to `rowid` instead, 189 ms at 100,000 traces for a queue
 * that held only the newest.
 */
export function queuedUpTo(db: Driver, rowid: number): boolean {
  return db.prepare(`SELECT 1 FROM ${QUEUE_TABLE} q CROSS JOIN traces t ON t.trace_id = q.trace_id WHERE t.rowid <= ? LIMIT 1`).get(rowid) !== undefined;
}


/**
 * One step of the indexer: up to `max` queued traces written to the index,
 * with their spans and their CJK stream, and taken off the queue, under one
 * write lock. A queued trace the build has indexed meanwhile is only taken
 * off. The words go in through INDEX_WHERE, the expression the delete
 * trigger later recomputes them with, as on every other route. Returns how
 * many traces left the queue, or null when none waited.
 */
export function indexQueued(db: Driver, max: number): number | null {
  return db
    // Merges its writes owe run in steps of their own, after the queue (levelMergeStep; merges out of the build's steps).
    .transaction((): number | null => withoutAutomerge(db, () => {
      const ids = (db.prepare(`SELECT q.trace_id FROM ${QUEUE_TABLE} q LEFT JOIN traces t ON t.trace_id = q.trace_id ORDER BY t.rowid LIMIT ?`).all(max) as Array<{ trace_id: string }>).map((r) => r.trace_id);
      if (ids.length === 0) return null;
      const before = Number((db.prepare(`SELECT COALESCE(MAX(doc_id), 0) AS m FROM ${SEARCH_DOCS_TABLE}`).get() as { m: number }).m);
      const addDoc = db.prepare(
        `INSERT INTO ${SEARCH_DOCS_TABLE} (tenant_id, trace_id) SELECT tenant_id, trace_id FROM traces WHERE trace_id = ? AND NOT EXISTS (SELECT 1 FROM ${SEARCH_DOCS_TABLE} WHERE trace_id = ?)`,
      );
      let added = 0;
      for (const id of ids) added += addDoc.run(id, id).changes;
      if (added > 0) {
        db.prepare(INDEX_WHERE('d.doc_id > ?')).run(before);
        // The CJK stream in the same step, so a search after the drain finds CJK text too.
        const cjk = (db.prepare(`SELECT d.doc_id FROM ${SEARCH_DOCS_TABLE} d WHERE d.doc_id > ? AND ${traceMayHoldCjk('d.trace_id')}`).all(before) as Array<{ doc_id: number }>).map((r) => Number(r.doc_id));
        indexCjk(db, cjk);
      }
      const take = db.prepare(`DELETE FROM ${QUEUE_TABLE} WHERE trace_id = ?`);
      for (const id of ids) take.run(id);
      return ids.length;
    }))
    .immediate();
}

/**
 * Index traces the adapter has just inserted, with their spans, in the
 * caller's transaction: their docs rows, then their words in one statement,
 * through the same SQL expression a delete later recomputes them with. Run
 * after the batch's spans are written: a docs row written before a span
 * would make the span triggers re-index the trace once per span.
 */
export function indexInsertedTraces(db: Driver, tenantId: string, traceIds: readonly string[]): void {
  if (traceIds.length === 0) return;
  const before = Number((db.prepare(`SELECT COALESCE(MAX(doc_id), 0) AS m FROM ${SEARCH_DOCS_TABLE}`).get() as { m: number }).m);
  const addDoc = db.prepare(`INSERT INTO ${SEARCH_DOCS_TABLE} (tenant_id, trace_id) VALUES (?, ?)`);
  for (const id of traceIds) addDoc.run(tenantId, id);
  db.prepare(INDEX_WHERE('d.doc_id > ?')).run(before);
}

/*
 * The retention sweep (sqlite-adapter.ts, deleteTracesOlderThan) deletes in
 * steps, and chooses once, for the whole sweep, how the index is erased:
 *
 *   - 'rows': fewer than 1 in PER_ROW_LIMIT of the indexed traces are going.
 *     Each is erased as it is deleted (secure-delete on). A step may be a
 *     single trace, which at 100,000 agent-loop traces costs about 120 ms.
 *   - 'merge': more are going. Each step deletes with secure-delete off
 *     (deleteOwingMerge), which leaves the deleted words in older segments
 *     and records in ERASE_OWED_TABLE, in the same transaction, that the
 *     index owes a merge. mergeOwedStep then merges the index some pages at
 *     a time until it is one segment. Merging into the oldest segment drops
 *     every deleted entry: the same result on disk as 'optimize' (a test
 *     compares the file's bytes), each freed page zeroed by the database's
 *     secure_delete. The sweep returns when the merge is done; a merge that
 *     a closing server left unfinished is carried on by the next start.
 *
 * Other writes go on between the steps with secure-delete on: a step turns
 * it off and back on inside its own transaction. It turns FTS5's automerge
 * off the same way, so no merge of older segments lands inside a delete
 * step; the merge owed does that work, in steps of its own.
 */
export const ERASE_OWED_TABLE = 'trace_search_erase_owed';
const CREATE_OWED = `CREATE TABLE IF NOT EXISTS ${ERASE_OWED_TABLE} (fts TEXT PRIMARY KEY)`;

export type SweepEraseMode = 'rows' | 'merge';

/** How a sweep of `going` indexed traces erases them from an index of `indexed`. */
export function sweepEraseMode(going: number, indexed: number): SweepEraseMode {
  return going * PER_ROW_LIMIT <= indexed ? 'rows' : 'merge';
}

/** The FTS5 tables a delete writes to: the index, and the CJK stream where it exists. */
function ftsTables(db: Driver): string[] {
  return objectExists(db, 'table', CJK_TABLE) ? [SEARCH_TABLE, CJK_TABLE] : [SEARCH_TABLE];
}

/** Run `remove` (a DELETE whose trigger takes each trace out of the index) with secure-delete off, and record the merge that erases what it leaves. In the caller's transaction. */
export function deleteOwingMerge<T>(db: Driver, remove: () => T): T {
  if (!objectExists(db, 'table', SEARCH_TABLE)) return remove();
  const tables = ftsTables(db);
  for (const t of tables) db.exec(`INSERT INTO ${t} (${t}, rank) VALUES ('secure-delete', 0); INSERT INTO ${t} (${t}, rank) VALUES ('automerge', 0)`);
  try {
    const out = remove();
    const owe = db.prepare(`INSERT OR IGNORE INTO ${ERASE_OWED_TABLE} (fts) VALUES (?)`);
    for (const t of tables) owe.run(t);
    return out;
  } finally {
    for (const t of tables) db.exec(`INSERT INTO ${t} (${t}, rank) VALUES ('secure-delete', 1); INSERT INTO ${t} (${t}, rank) VALUES ('automerge', ${AUTOMERGE})`);
  }
}

/** Whether a merge is owed. */
export function mergeOwed(db: Driver): boolean {
  return objectExists(db, 'table', ERASE_OWED_TABLE) && db.prepare(`SELECT 1 FROM ${ERASE_OWED_TABLE} LIMIT 1`).get() !== undefined;
}

/**
 * One step of the merge owed, under one write lock: about `pages` pages of
 * each owing index merged ('merge' with a negative count merges whatever
 * segments there are, down to one). An index FTS5 has nothing left to merge
 * in is one segment, and owes nothing more once that segment is the oldest
 * (deletesKept); one that is not is padded (padForOldestMerge) and merged
 * again by the next step. Returns whether a merge is still owed, and the
 * rows the step wrote (what the next step is sized from).
 */
export function mergeOwedStep(db: Driver, pages: number): { owed: boolean; written: number; padded: number } {
  return db
    .transaction((): { owed: boolean; written: number; padded: number } => {
      assertIndexKept(db);
      const paid = db.prepare(`DELETE FROM ${ERASE_OWED_TABLE} WHERE fts = ?`);
      let written = 0;
      let padded = 0;
      for (const { fts } of db.prepare(`SELECT fts FROM ${ERASE_OWED_TABLE}`).all() as Array<{ fts: string }>) {
        if (!objectExists(db, 'table', fts)) {
          paid.run(fts);
          continue;
        }
        const before = totalChanges(db);
        db.exec(`INSERT INTO ${fts} (${fts}, rank) VALUES ('merge', ${-Math.max(1, Math.floor(pages))})`);
        // FTS5's own test for a merge that found nothing to do: it changes fewer than two rows.
        const d = totalChanges(db) - before;
        if (d >= 2) written += d;
        else if (deletesKept(db, fts)) {
          padForOldestMerge(db, fts);
          padded += 1;
        } else paid.run(fts);
      }
      return { owed: db.prepare(`SELECT 1 FROM ${ERASE_OWED_TABLE} LIMIT 1`).get() !== undefined, written, padded };
    })
    .immediate();
}

/*
 * Where a merge drops what was deleted. A delete made with secure-delete
 * off leaves the row's entries in the segment that holds them and writes,
 * in a newer segment, an entry per word that marks the row deleted. FTS5
 * drops the two only when it merges into the index's oldest segment: the
 * one segment on the last of its levels (fts5IndexMergeLevel in SQLite's
 * fts5_index.c, bOldest). Any other merge keeps the marks, and with them
 * each word. Segments also move down a level when one written below them
 * is as large (fts5StructurePromote), and the count of levels never
 * shrinks, so the index can end up with every segment on a level below the
 * last. Merging those writes one segment that still holds every mark; and
 * to FTS5 a single segment is merged already, so neither 'merge' nor
 * 'optimize' rewrites it again. The swept words then stay in the file,
 * found by no search (#758).
 */

/** The record FTS5 keeps its segments in: `<table>_data`, id 10 (FTS5_STRUCTURE_ROWID). */
const STRUCTURE_ROWID = 10;
/** The marker a version-2 structure record carries after its cookie (FTS5_STRUCTURE_V2). */
const STRUCTURE_V2 = [0xff, 0x00, 0x00, 0x01];

/**
 * The segments of `fts`, level by level, each as its count of leaf pages:
 * read from its structure record the way fts5StructureDecode reads it. A
 * 4-byte cookie, the version-2 marker if present, then varints: the
 * levels, the segments, the write counter, and per level the segments in a
 * merge, the segment count and each segment's fields (id, first and last
 * leaf page; five more in version 2).
 */
export function segmentsByLevel(db: Driver, fts: string): number[][] {
  const row = db.prepare(`SELECT block FROM ${fts}_data WHERE id = ?`).get(STRUCTURE_ROWID) as { block: Uint8Array } | undefined;
  if (row === undefined) return [];
  const b = row.block;
  let at = 4;
  const v2 = STRUCTURE_V2.every((x, i) => b[at + i] === x);
  if (v2) at += 4;
  // SQLite's varint: seven bits a byte, high bit set while more follow, the ninth byte whole. Only small values are read as numbers; the rest are skipped.
  const varint = (): number => {
    let v = 0;
    for (let k = 0; k < 9; k++) {
      const c = b[at++] ?? 0;
      if (k === 8) return v * 256 + c;
      v = v * 128 + (c & 0x7f);
      if ((c & 0x80) === 0) break;
    }
    return v;
  };
  const levels = varint();
  varint(); // segments
  varint(); // write counter
  const out: number[][] = [];
  for (let l = 0; l < levels && at < b.length; l++) {
    varint(); // segments in a merge
    const n = varint();
    const sizes: number[] = [];
    for (let i = 0; i < n; i++) {
      varint(); // id
      const first = varint();
      const last = varint();
      sizes.push(last - first + 1);
      if (v2) for (let k = 0; k < 5; k++) varint();
    }
    out.push(sizes);
  }
  return out;
}

/** Whether an index FTS5 has nothing left to merge in may still hold deleted entries: it has a segment on a level below its last. */
export function deletesKept(db: Driver, fts: string): boolean {
  const levels = segmentsByLevel(db, fts);
  return levels.some((sizes, l) => sizes.length > 0 && l < levels.length - 1);
}

/**
 * How many pads one index is given before a merge must be one into its
 * oldest segment. It needs two at most (one of many words against a
 * segment of one page, then one of one word); a merge that needs more than
 * this stops with an error rather than merging without end.
 */
export const MAX_PADS = 4;

/** The rowid of the entry padForOldestMerge indexes and deletes again: no trace's (doc ids start at 1). */
const PAD_ROWID = -1;
/** Words in a pad that must fill more than one leaf page: its deleted entries alone take about 15 bytes a word, against FTS5's 4,050-byte page. */
const PAD_WORDS = 1000;

/**
 * Make a later merge of `fts` one into its oldest segment. One entry is
 * indexed and deleted again, with secure-delete and automerge off, which
 * writes two segments on level 0. With segments on two levels, a 'merge'
 * with a negative count moves every segment to a new last level and merges
 * them there (fts5IndexOptimizeStruct), dropping every deleted entry, the
 * pad's too. A segment of one page is moved down beside the pad instead
 * (fts5StructurePromote), so against one the pad is many words long: the
 * merge of that level then writes a segment of several pages, which the
 * next pad of one word leaves where it is. The pad cancels itself: no
 * search finds it, and the index's row and token totals are what they were.
 */
function padForOldestMerge(db: Driver, fts: string): void {
  const onePage = segmentsByLevel(db, fts).some((sizes) => sizes.some((pages) => pages <= 1));
  const text = onePage ? Array.from({ length: PAD_WORDS }, (_, i) => `pad${i}`).join(' ') : '0';
  db.exec(`INSERT INTO ${fts} (${fts}, rank) VALUES ('secure-delete', 0); INSERT INTO ${fts} (${fts}, rank) VALUES ('automerge', 0)`);
  try {
    db.prepare(`INSERT INTO ${fts} (rowid, input) VALUES (?, ?)`).run(PAD_ROWID, text);
    db.prepare(`INSERT INTO ${fts} (${fts}, rowid, input) VALUES ('delete', ?, ?)`).run(PAD_ROWID, text);
  } finally {
    db.exec(`INSERT INTO ${fts} (${fts}, rank) VALUES ('secure-delete', 1); INSERT INTO ${fts} (${fts}, rank) VALUES ('automerge', ${AUTOMERGE})`);
  }
}

/**
 * Deleting every trace of a tenant at once: --purge, which serves nothing
 * and exits when it is done, so it may hold the event loop. Run `remove`
 * (the DELETE, whose trigger takes each trace out of the index) inside the
 * caller's transaction, choosing how the words are erased:
 *
 *   - every trace indexed is going: empty the index outright ('delete-all')
 *     and the trigger has nothing left to do;
 *   - more than 1 in PER_ROW_LIMIT of the index is going: switch
 *     secure-delete off for the delete and rewrite the index once afterwards
 *     ('optimize' merges every segment into one, dropping the deleted
 *     entries; the freed pages are zeroed by the database's secure_delete).
 *     Measured on the machine in the changelog: a delete with secure-delete
 *     cost 2.6 ms a row against 0.12 ms without, and 'optimize' over an
 *     index of 97,000 traces took 2.0 s, after which none of the deleted
 *     words were left in the file;
 *   - otherwise: row by row, each erased as it goes.
 *
 * `going` is how many traces the DELETE will remove.
 */
const PER_ROW_LIMIT = 125;
export function bulkIndexDelete<T>(db: Driver, going: number, remove: () => T): T {
  if (going === 0 || !objectExists(db, 'table', SEARCH_TABLE)) return remove();
  const indexed = Number((db.prepare(`SELECT COUNT(*) AS n FROM ${SEARCH_DOCS_TABLE}`).get() as { n: number }).n);
  if (indexed === 0) return remove();
  const tables = objectExists(db, 'table', CJK_TABLE) ? [SEARCH_TABLE, CJK_TABLE] : [SEARCH_TABLE];
  if (going >= indexed) {
    for (const t of tables) db.exec(`INSERT INTO ${t} (${t}) VALUES ('delete-all')`);
    if (tables.length > 1) db.exec(`DELETE FROM ${CJK_DOCS_TABLE}; DELETE FROM ${CJK_PENDING_TABLE};`);
    db.exec(`DELETE FROM ${SEARCH_DOCS_TABLE}`);
    return remove();
  }
  if (going * PER_ROW_LIMIT <= indexed) return remove();
  for (const t of tables) db.exec(`INSERT INTO ${t} (${t}, rank) VALUES ('secure-delete', 0)`);
  try {
    const out = remove();
    for (const t of tables) {
      db.exec(`INSERT INTO ${t} (${t}) VALUES ('optimize')`);
      // 'optimize' stops at one segment, which need not be the oldest (deletesKept): padded and optimized again until it is.
      for (let i = 0; i < MAX_PADS && deletesKept(db, t); i++) {
        padForOldestMerge(db, t);
        db.exec(`INSERT INTO ${t} (${t}) VALUES ('optimize')`);
      }
    }
    return out;
  } finally {
    for (const t of tables) db.exec(`INSERT INTO ${t} (${t}, rank) VALUES ('secure-delete', 1)`);
  }
}

/*
 * An index no process here can keep. A SQLite without FTS5 (Node's
 * built-in before 22.16) can neither write an FTS5 index nor drop one, and
 * with the index's triggers in place its every delete and update of a
 * trace or a span fails on "no such module". So a start without FTS5
 * forfeits the index (reconcileSearchIndex drops the triggers), and its
 * words leave the file after the start, in steps (eraseForfeitedStep):
 * every row of the FTS5 tables' shadow tables and of the plain tables
 * beside them, deleted as plain tables, each freed page zeroed by the
 * connection's secure_delete. To that SQLite they are plain tables, and on
 * Node 22.13.0 every one of those DELETEs runs. What stays is the tables
 * themselves, each FTS5 table's `_config` rows, which FTS5 reads to open
 * the table, and, written by the last step, the two `_data` records FTS5
 * itself writes for an empty table (EMPTY_FTS5_DATA): a process with FTS5
 * that still reads or writes the table (an Iris release from before this
 * one, which does not check, below) finds an empty index, not an
 * unreadable one. A start with FTS5 finds the triggers gone, retires the
 * index (a rename, which reads none of what was erased), drops it, and
 * builds a new one from the traces. A process without FTS5 that finds the
 * forfeited index holding rows again (that older release indexing) erases
 * them again at its next sweep.
 *
 * Another process can have the file open meanwhile. One with FTS5 that
 * keeps the index checks, inside each transaction that reads or writes it
 * (indexKeptInFile), that the index in the file is still the one it
 * keeps: every trigger in place, and the generation it recorded at its
 * start (GENERATION_TABLE), which every forfeit and every new index
 * raises, so a forfeit that a later start with FTS5 covered by a new
 * index is seen too. When it is not, the process stops keeping it: its
 * searches read the traces until its next start. And a start with FTS5
 * while a process without it runs puts the triggers back, so that process's
 * next write of a trace or a span fails on "no such module": the adapter
 * forfeits the index again and makes the write once more.
 */
/** Every FTS5 table a file can hold, kept or retired. */
const FORFEIT_FTS = [SEARCH_TABLE, CJK_TABLE, ...RETIRED_FTS] as const;
/** The plain tables beside them, each with the key a step deletes by: ids, the CJK stream's text, the queues, the merges owed (the queue is WITHOUT ROWID). */
const FORFEIT_PLAIN = [
  ...[SEARCH_DOCS_TABLE, CJK_DOCS_TABLE, CJK_PENDING_TABLE, ERASE_OWED_TABLE, ...RETIRED_PLAIN].map((table) => [table, 'rowid'] as const),
  [QUEUE_TABLE, 'trace_id'] as const,
];

/**
 * The index's generation, one row: raised in the transaction of every
 * forfeit (forfeitIndex) and of every new index (installSearchIndex). A
 * store that keeps the index records it at its start (reconcileSearchIndex)
 * and keeps the index while the file holds that value. VACUUM keeps it, as
 * it keeps every row; a table's root page or a schema row's rowid it may
 * not.
 */
export const GENERATION_TABLE = 'search_index_generation';

function raiseGeneration(db: Driver): void {
  db.exec(`CREATE TABLE IF NOT EXISTS ${GENERATION_TABLE} (id INTEGER PRIMARY KEY CHECK (id = 1), generation INTEGER NOT NULL)`);
  db.exec(`INSERT INTO ${GENERATION_TABLE} (id, generation) VALUES (1, 1) ON CONFLICT (id) DO UPDATE SET generation = generation + 1`);
}

/** The generation in the file; 0 where none was ever recorded (an index made by an Iris release from before it). */
export function indexGeneration(db: Driver): number {
  if (!objectExists(db, 'table', GENERATION_TABLE)) return 0;
  const row = db.prepare(`SELECT generation FROM ${GENERATION_TABLE} WHERE id = 1`).get() as { generation: number } | undefined;
  return row === undefined ? 0 : Number(row.generation);
}

/** The tables FTS5 keeps beside each of its own. */
const FTS5_SHADOW_SUFFIXES = ['data', 'idx', 'content', 'docsize', 'config'] as const;
const SEARCH_INDEX_NAMES: ReadonlySet<string> = new Set(
  [
    ...FORFEIT_FTS,
    ...FORFEIT_FTS.flatMap((table) => FTS5_SHADOW_SUFFIXES.map((suffix) => `${table}_${suffix}`)),
    ...FORFEIT_PLAIN.map(([table]) => table),
    GENERATION_TABLE,
    ...ALL_TRIGGERS,
    ...QUEUE_TRIGGERS,
    SEARCH_FILTER_INDEX,
  ].map((name) => name.toLowerCase()),
);

/**
 * Whether a name is one the search index uses in a file, kept or retired: its tables and the ones FTS5 keeps beside
 * them, its triggers, its covering index. It is for words only: a restore lists what a backup held that Iris did not
 * create, and the index is not that. A name is never a reason to use what a file holds under it.
 */
export function isSearchIndexName(name: string): boolean {
  // As SQLite compares names: the letters A to Z without regard to case, and no other character folded.
  return SEARCH_INDEX_NAMES.has(foldName(name));
}

/** The generation each connection's store keeps the index at, recorded in its start's transaction (reconcileSearchIndex). */
const keptGeneration = new WeakMap<Driver, number>();

/** The generation this connection's store keeps the index at; undefined where it keeps none, or has recorded none. */
export function keptIndexGeneration(db: Driver): number | undefined {
  return keptGeneration.get(db);
}

/**
 * The `_data` rows of an FTS5 table that holds nothing, as FTS5 writes them
 * when the table is made or emptied with 'delete-all': the averages record
 * (id 1, empty) and the structure record (id 10, seven zero bytes: no
 * levels, no segments). The erasure leaves exactly these in each kept FTS5
 * table (above); a test derives them again from a real FTS5 table, so a
 * SQLite that writes them differently fails a test rather than a reader.
 */
export const EMPTY_FTS5_DATA: ReadonlyArray<readonly [number, Uint8Array]> = [
  [1, new Uint8Array(0)],
  [10, new Uint8Array(7)],
];
/** The FTS5 tables whose `_data` keeps those records: the kept index's, which an older release may still read. A retired one is dropped. */
const EMPTY_KEPT = [SEARCH_TABLE, CJK_TABLE] as const;
const hex = (b: Uint8Array) => `X'${Buffer.from(b).toString('hex')}'`;
/** A `_data` row that is one of those records. */
const IS_EMPTY_RECORD = `(${EMPTY_FTS5_DATA.map(([id, block]) => `(id = ${id} AND block = ${hex(block)})`).join(' OR ')})`;

/** A process that kept the index found it forfeited by another (above): what it was doing is not done, and nothing of it was written. */
export class IndexForfeitedError extends Error {
  constructor() {
    super('the search index was set aside by another process on this database, whose SQLite has no FTS5');
    this.name = 'IndexForfeitedError';
  }
}

/**
 * The schema version (the file header's count of schema changes, which
 * every process's CREATE and DROP raises) at which each connection last
 * found the index kept, with the generation it found. A forfeit drops
 * triggers and a new index creates tables, and each raises the generation
 * in the same transaction, so both raise the version: while the version is
 * the same, the index is still kept, and the check reads the header alone.
 */
const keptAtSchema = new WeakMap<Driver, { version: number; generation: number | undefined }>();

/**
 * Whether the file holds the index this connection's store keeps: the FTS5
 * table, every trigger, and the generation the store recorded at its start
 * (`generation`, by default this connection's; a search thread's
 * connection recorded none and is sent its store's). False once a start
 * without FTS5 forfeited it, and once a later start with FTS5 replaced it.
 */
export function indexKeptInFile(db: Driver, generation: number | undefined = keptGeneration.get(db)): boolean {
  const version = Number((db.prepare('PRAGMA schema_version').get() as { schema_version: number }).schema_version);
  const known = keptAtSchema.get(db);
  if (known !== undefined && known.version === version && known.generation === generation) return true;
  // One statement, so the version is the one the schema was read at; the generation, read next, is the same snapshot in a transaction.
  const row = db
    .prepare(
      `SELECT (SELECT COUNT(*) FROM sqlite_master WHERE type = 'trigger' AND name IN (${TRIGGERS.map(() => '?').join(', ')})) AS triggers, ` +
        `EXISTS (SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?) AS fts, ` +
        `(SELECT schema_version FROM pragma_schema_version) AS version`,
    )
    .get(...TRIGGERS, SEARCH_TABLE) as { triggers: number; fts: number; version: number };
  const kept = Number(row.triggers) === TRIGGERS.length && Number(row.fts) === 1 && (generation === undefined || indexGeneration(db) === generation);
  if (kept) keptAtSchema.set(db, { version: Number(row.version), generation });
  else keptAtSchema.delete(db);
  return kept;
}

/** In a transaction that reads or writes the index: refuse, changing nothing, when it is no longer kept (IndexForfeitedError). */
function assertIndexKept(db: Driver): void {
  if (!indexKeptInFile(db)) throw new IndexForfeitedError();
}

/** Whether any of the index's triggers is in the file: what makes a write fail on a SQLite without FTS5. */
export function indexTriggersPresent(db: Driver): boolean {
  return db.prepare(`SELECT 1 FROM sqlite_master WHERE type = 'trigger' AND name IN (${ALL_TRIGGERS.map(() => '?').join(', ')}) LIMIT 1`).get(...ALL_TRIGGERS) !== undefined;
}

/** Forfeit the index: its triggers dropped, its queue and the merges owed it emptied, in the caller's transaction. Its words go by eraseForfeitedStep. */
export function forfeitIndex(db: Driver): void {
  for (const t of [...ALL_TRIGGERS, ...QUEUE_TRIGGERS]) db.exec(`DROP TRIGGER IF EXISTS ${t}`);
  // A store that keeps the index at the generation before this one stops keeping it (indexKeptInFile), whatever a later start puts back.
  raiseGeneration(db);
  if (objectExists(db, 'table', QUEUE_TABLE)) db.exec(`DELETE FROM ${QUEUE_TABLE}`);
  if (objectExists(db, 'table', ERASE_OWED_TABLE)) db.exec(`DELETE FROM ${ERASE_OWED_TABLE}`);
}

/**
 * The tables a forfeited index is erased from, each with the key a step
 * deletes by, whether it is an FTS5 shadow table, and the rows it keeps
 * (`keep`, an SQL condition: a kept FTS5 table's empty records).
 */
function forfeitTables(db: Driver): Array<{ table: string; key: string; shadow: boolean; keep?: string }> {
  const out: Array<{ table: string; key: string; shadow: boolean; keep?: string }> = [];
  for (const fts of FORFEIT_FTS) {
    for (const [s, key] of SHADOWS) out.push({ table: `${fts}_${s}`, key, shadow: true, ...(s === 'data' && (EMPTY_KEPT as readonly string[]).includes(fts) ? { keep: IS_EMPTY_RECORD } : {}) });
  }
  for (const [table, key] of FORFEIT_PLAIN) out.push({ table, key, shadow: false });
  return out.filter((t) => objectExists(db, 'table', t.table));
}

/** The kept FTS5 tables' `_data` tables that do not hold exactly the empty records. */
function emptyRecordsOwed(db: Driver): string[] {
  return EMPTY_KEPT.map((fts) => `${fts}_data`).filter(
    (data) => objectExists(db, 'table', data) && Number((db.prepare(`SELECT COUNT(*) AS n FROM ${data} WHERE ${IS_EMPTY_RECORD}`).get() as { n: number }).n) !== EMPTY_FTS5_DATA.length,
  );
}

/** Write the empty records into each `_data` table that lacks them (emptyRecordsOwed), in the caller's transaction. */
function writeEmptyRecords(db: Driver, tables: readonly string[]): void {
  // As literals: a zero-length blob is bound differently by the two drivers, and these must be blobs, byte for byte.
  const values = EMPTY_FTS5_DATA.map(([id, block]) => `(${id}, ${hex(block)})`).join(', ');
  for (const data of tables) writeShadow(db, () => db.exec(`INSERT OR REPLACE INTO ${data} (id, block) VALUES ${values}`));
}

/** Whether a forfeited index is still to erase while no trigger keeps it: a row besides the empty records, or those records not yet written. What eraseForfeitedStep is for. */
export function forfeitedRemain(db: Driver): boolean {
  if (indexTriggersPresent(db)) return false;
  return forfeitTables(db).some(({ table, keep }) => db.prepare(`SELECT 1 FROM ${table}${keep ? ` WHERE NOT ${keep}` : ''} LIMIT 1`).get() !== undefined) || emptyRecordsOwed(db).length > 0;
}

/**
 * One step of erasing a forfeited index, under one write lock: up to
 * `rows` rows of the next of its tables that has any, each freed page
 * zeroed; once none has any, the empty records written (above). The
 * tables stay. `erased`: a step was made, and there may be more. `done`:
 * nothing is left. `stopped`: a start with FTS5 has put the triggers back,
 * so what is in the file is that start's index, and nothing was erased.
 */
export function eraseForfeitedStep(db: Driver, rows: number): 'erased' | 'done' | 'stopped' {
  return db
    .transaction((): 'erased' | 'done' | 'stopped' => {
      if (indexTriggersPresent(db)) return 'stopped';
      for (const { table, key, shadow, keep } of forfeitTables(db)) {
        const gone = shadow ? writeShadow(db, () => deleteSome(db, table, key, rows, keep)) : deleteSome(db, table, key, rows);
        if (gone > 0) return 'erased';
      }
      const owed = emptyRecordsOwed(db);
      if (owed.length === 0) return 'done';
      writeEmptyRecords(db, owed);
      return 'erased';
    })
    .immediate();
}

/** Every row of a forfeited index deleted at once, and the empty records written, in the caller's transaction: what --purge does on a SQLite without FTS5. */
export function emptyForfeitedIndex(db: Driver): void {
  for (const { table, shadow, keep } of forfeitTables(db)) {
    const sql = `DELETE FROM ${table}${keep ? ` WHERE NOT ${keep}` : ''}`;
    if (shadow) writeShadow(db, () => db.exec(sql));
    else db.exec(sql);
  }
  writeEmptyRecords(db, emptyRecordsOwed(db));
}

/**
 * A write to an FTS5 shadow table, as a plain table: as it is where this
 * SQLite has no FTS5, to which it is one, and with defensive mode off for
 * it where FTS5 refuses it (Driver.writeShadowTables).
 */
function writeShadow<R>(db: Driver, write: () => R): R {
  try {
    return write();
  } catch (err) {
    if (!isShadowWriteRefused(err)) throw err;
    return db.writeShadowTables(write);
  }
}

/** Whether an error is a SQLite without FTS5 refusing a statement that reaches an FTS5 table (a trigger another process put back). */
export function isNoFts5Module(err: unknown): boolean {
  return err instanceof Error && /no such module: fts5/.test(err.message);
}
