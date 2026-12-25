import type { CaseHistoryRow, CaseResultRow, DatasetCase, DatasetDetail, DatasetSummary, RunResultRow, RunSummaryRow, RunTraceEvaluationState, StoreReadiness, UpgradeReport, VerdictInRun, WrittenAfter } from '../storage/sqlite-adapter.js';
import type { Trace, Span } from './trace.js';
import type { EvalResult, JudgedUnder, QuestionId } from './eval.js';
import type { TenantId } from './tenant.js';
import type { RegressionAlarm } from '../eval/cusum.js';
import type { MigrationState } from '../storage/migrations/index.js';
import type { TraceMatch } from '../storage/search.js';
import type { SearchIndexStatus } from '../storage/search-index.js';
import type { JudgeSpendLedger } from '../eval/llm-judge/budget.js';

export interface TraceFilter {
  agent_name?: string;
  framework?: string;
  since?: string;
  until?: string;
  min_score?: number;
  max_score?: number;
  has_errors?: boolean;
  /** The turns of one conversation. */
  session_id?: string;
}

export interface TraceQueryOptions {
  filter?: TraceFilter;
  /**
   * Full-text search over input, output, tool-call values, metadata values
   * (#7) and span text (#683): every word must appear, "a phrase" in order,
   * `word*` as a prefix. Blank means no search. See src/storage/search.ts.
   */
  search?: string;
  limit?: number;
  offset?: number;
  /** `relevance` needs `search`; with a search and no sort_by, results are ranked by relevance. */
  sort_by?: 'timestamp' | 'latency_ms' | 'cost_usd' | 'relevance';
  sort_order?: 'asc' | 'desc';
}

/** What an export reads: a trace query without the page. */
export type TraceExportOptions = Omit<TraceQueryOptions, 'limit' | 'offset'> & {
  /**
   * Called for each trace the export leaves out because it holds a value
   * nested too deep to read back (src/storage/stored-depth.ts), at its place
   * in the order: after the batches with the traces before it are yielded,
   * before the ones with the traces after it. Without it such a trace is
   * left out of the batches and nothing is said.
   */
  onHeldBack?: (held: HeldBackTrace) => void;
};

/** One trace as an export writes it: the trace, its spans and its evaluations newest first — the shape GET /api/v1/traces/:id answers. */
export interface TraceRecord {
  trace: Trace;
  spans: Span[];
  evals: EvalResult[];
}

/**
 * A trace a list or an export left out because it holds a value nested
 * deeper than the store reads back (src/storage/stored-depth.ts): which
 * trace, its agent and time, and a sentence saying why and what to do.
 */
export interface HeldBackTrace {
  trace_id: string;
  agent_name: string;
  timestamp: string;
  reason: string;
}

/** The evaluation list's filters, shared by the page and the export. */
export interface EvalResultFilter {
  eval_type?: string;
  passed?: boolean;
  since?: string;
  until?: string;
}

/** A trace in a search result: the trace, and where it matched. */
export type SearchedTrace = Trace & { match?: TraceMatch };

export interface TraceQueryResult {
  traces: SearchedTrace[];
  total: number;
  limit: number;
  offset: number;
  /** Present when the query searched: the terms as parsed, and which path answered. */
  search?: TraceSearchInfo;
  /** Present when a trace on this page holds a value nested too deep to read back: each such trace, left out of `traces`. `total` counts it. */
  held_back?: HeldBackTrace[];
}

/**
 * Where a store's searches run. `ready`: on the search worker, a thread of
 * their own. `not_started`: the worker starts with the first search.
 * `unavailable`: it could not start, so searches run on the server's
 * thread, and `detail` says why. `not_used`: a store in memory, which
 * searches on the server's thread by design.
 */
export interface SearchWorkerStatus {
  status: 'ready' | 'not_started' | 'unavailable' | 'not_used';
  /** One line for a person: the status, and for `unavailable` the reason. */
  detail: string;
}

export interface TraceSearchInfo {
  /** Each term as it was searched: `refund`, `"agent said"`, `refund*`. */
  terms: string[];
  /** `fts5`: the full-text index, ranked by BM25. `scan`: this SQLite has no FTS5, storage.searchIndex is off, the index is still being built, or another process on the file set it aside (until this server's next start), so the traces were read and ranked by how often the terms occur. */
  index: 'fts5' | 'scan';
  /**
   * false when the search stopped at its time budget (storage.searchBudgetMs,
   * IRIS_SEARCH_BUDGET_MS; #703) before it had read every match. The traces
   * are then the best matches among the newest traces it read, and `total`
   * counts only the matches it found: a narrower search (more words, a
   * phrase, a filter such as `since` or `agent_name`) reads less and can
   * complete.
   */
  complete: boolean;
  /** With complete false: the budget, in milliseconds, the search stopped at. */
  budget_ms?: number;
  /** Terms in the query that were not searched, because the terms kept find exactly the same traces: a repeat, or a prefix another term implies (`ref*` beside `refund`). */
  ignored?: Array<{ term: string; reason: string }>;
}

/*
 * Windows the eval-stats endpoints accept.
 *
 * The doubled values (2d / 14d / 60d / 180d) are not decorative: the Health
 * view derives a prior-period comparison by requesting a DOUBLE-width window
 * and subtracting the current one. That arithmetic was always correct, but
 * the server rejected the doubled window with a 400, so every "vs prior
 * period" delta on the default screen rendered "—" and had never once
 * worked. 90d was likewise offered by the period selector and rejected.
 */
export type EvalStatsPeriod =
  | '24h'
  | '2d'
  | '7d'
  | '14d'
  | '30d'
  | '60d'
  | '90d'
  | '180d'
  | 'all';

export interface EvalStats {
  passRate: number;
  avgScore: number;
  totalEvals: number;
  /** Of `totalEvals`, the evaluations that passed. */
  passed: number;
  /**
   * Of `totalEvals`, the verdicts that were not checked. They stay in the
   * pass rate's denominator: leaving out what a check reads must not raise
   * the rate. `totalEvals - passed - notChecked` failed.
   */
  notChecked: number;
  safetyViolations: { pii: number; injection: number; hallucination: number };
  totalCost: number;
  /** The part of totalCost Iris estimated from token counts × list price (cost_source "estimated"). */
  estimatedCost: number;
  agentCount: number;
  period: EvalStatsPeriod;
}

export interface EvalStatsTrendBucket {
  timestamp: string;
  avgScore: number;
  passRate: number;
  evalCount: number;
  /** Of `evalCount`, the evaluations that passed. */
  passed: number;
  /** Of `evalCount`, the verdicts that were not checked. `evalCount - passed - notChecked` failed. */
  notChecked: number;
  /**
   * Which cohort this bucket belongs to, when the caller asked for a split.
   * Null in the ungrouped view and for evaluations that belong to no run.
   *
   * A trend line drawn over everything at once hides the thing a reader is
   * usually looking for: two runs whose rates moved in opposite directions
   * average into a flat line. Splitting by run is what makes that visible,
   * and it is the same grouping compare_runs tests — so the picture and the
   * test agree rather than being two different notions of "before".
   */
  cohort?: string | null;
}

/**
 * Two windows of evaluations, counted so a comparison can be TESTED rather
 * than eyeballed.
 *
 * The Drift view has always shown a raw delta: "pass rate down 6 points".
 * With eleven evaluations on one side that sentence is noise wearing the
 * clothes of a finding, and nothing on screen said which it was. These are
 * the four numbers that settle it — both counts, both denominators — and
 * the interval is computed from them by the same `newcombeDifference` the
 * proof harness uses, so the picture and the measurement cannot disagree.
 */
/**
 * What this agent has failed before — the context that makes "first" and
 * "novel" mean anything.
 *
 * Two of the moment classes have been declared since v0.4 and could never
 * fire, because the classifier only ever saw one trace and its own
 * evaluations. Novelty is not a property of a trace; it is a property of a
 * trace against a history, and without the history the honest thing was to
 * let them fall through. This is that history.
 */
/** One evaluated trace of an agent, and the rules that failed in it. */
export interface AgentFailureLogEntry {
  traceId: string;
  timestamp: string;
  /** Sorted, skips excluded — skips are not failures anywhere in this codebase. */
  failed: string[];
  /** The trace's cost, for the agent's own cost baseline; null when the trace recorded none. */
  costUsd: number | null;
  /** Rules that RAN on this evaluation (skips excluded), sorted — the stream watcher's observations. Absent on a hand-built log, which is then not a stream. */
  judged?: string[];
  /** The run the evaluation belongs to, for the run-stratified stream; null when none. */
  runId?: string | null;
}

export interface AgentFailureHistory {
  /** Traces this agent has evaluated before the one under test. The baseline that makes "first" a claim rather than "early". */
  priorTraces: number;
  /** Every rule that has failed for this agent before. */
  rulesEverFailed: string[];
  /** Every combination of simultaneously-failing rules seen before, each a sorted, joined key. */
  combinationsSeen: string[];
  /** The agent's most recent prior costs, newest first, at most COST_ANOMALY_WINDOW; traces without a cost are skipped. The baseline a cost spike is judged against. */
  recentCosts: number[];
  /** The regression alarms the agent's stream raised AT the trace under test: one per (rule) or (run, rule) whose CUSUM crossed its line on this evaluation. */
  regressionAlarms: RegressionAlarm[];
}

/*
 * Labels on the user's own traffic.
 *
 * A label is one reader's judgement that a rule's FIRE on one evaluation
 * was right or wrong. Labels on fires measure precision only — nothing here
 * says what a quiet rule missed — so every surface says "local precision"
 * and never "local accuracy". At LOCAL_LABEL_MIN labels (src/eval/labels.ts)
 * a rule's number on this deployment becomes the deployment's own.
 */
export type VerdictLabelValue = 'right' | 'wrong';

export interface VerdictLabel {
  id: string;
  evalId: string;
  /** The rule whose fire was labelled. Nullable in the schema for a later whole-verdict label; every label written today names a rule. */
  ruleName: string | null;
  label: VerdictLabelValue;
  note: string | null;
  labelledAt: string;
}

/** Right and wrong counts per rule over every label the tenant has written. */
export interface LabelTallyRow {
  ruleName: string;
  right: number;
  wrong: number;
}

/** How often a rule fired over the most recent evaluations — the fire rate the prior estimate reads. */
export interface RuleFireStat {
  ruleName: string;
  /** Evaluations in the window on which the rule RAN (skips excluded). */
  judged: number;
  /** Of those, the evaluations on which it fired. */
  fired: number;
}

/** Fires grouped by (rule, evidence signature): ten fires of one pattern are one issue with a count. */
export interface IssueGroup {
  key: string;
  ruleName: string;
  signature: string;
  count: number;
  /** Distinct agents whose traces carry the fire. */
  agents: string[];
  firstSeen: string;
  lastSeen: string;
  /** A handful of evaluation ids a reader can open, newest first. */
  exampleEvalIds: string[];
  /** The traces those evaluations scored, in the same order (null for an evaluation made from bare text) — the dashboard links to the trace page. */
  exampleTraceIds: Array<string | null>;
  /** Labels already written on fires in this group. */
  labelled: { right: number; wrong: number };
}

export interface DriftWindow {
  since: string;
  until: string | null;
  evaluated: number;
  passed: number;
  /** Of `evaluated`, the verdicts that were not checked; in the rate's denominator, and not failures. */
  notChecked: number;
  /** Null when the window is empty — a rate of "0 of 0" is not zero, it is unknown. */
  passRate: number | null;
}

/** How to split a trend. Only 'run' today; the shape leaves room without inviting a free-text group-by. */
export type TrendCohort = 'run';

export interface EvalStatsRuleBreakdown {
  rule: string;
  passRate: number;
  totalRun: number;
  failCount: number;
}

export interface EvalStatsFailure {
  traceId: string;
  agent: string;
  rule: string;
  score: number;
  output: string;
  timestamp: string;
}

/** One agent's spend over a window — traces, how many carried a cost, and the total, mean and largest. */
export interface AgentCostRow {
  agent: string;
  traces: number;
  costedTraces: number;
  /** Of costedTraces, how many carry a cost Iris estimated rather than one the trace reported. */
  estimatedTraces: number;
  totalCostUsd: number;
  /** The part of totalCostUsd that was estimated. */
  estimatedCostUsd: number;
  /** Null when no trace carried a cost. */
  avgCostUsd: number | null;
  maxCostUsd: number | null;
}

export interface DashboardSummary {
  total_traces: number;
  avg_latency_ms: number;
  total_cost_usd: number;
  /** The part of total_cost_usd Iris estimated from token counts × list price (cost_source "estimated"). */
  estimated_cost_usd: number;
  error_rate: number;
  eval_pass_rate: number;
  /** Evaluations in the window whose verdict was not checked: counted in the rate's denominator, and not failures. */
  eval_not_checked: number;
  traces_per_hour: Array<{ hour: string; count: number }>;
  top_agents: Array<{ agent_name: string; count: number }>;
}

/** What IStorageAdapter.purgeEveryTenant removed. */
export interface PurgeEveryTenantResult {
  traces: number;
  evalResults: number;
  /** How many tenants held a trace, span or evaluation before the purge. */
  tenants: number;
}

/** What IStorageAdapter.rewriteFile did. */
export type FileRewrite =
  | {
      rewritten: true;
      /** From the call until the log was emptied, or until it was left to empty once a reader is done, in milliseconds. */
      ms: number;
      /** The file's size before and after, in bytes. */
      bytesBefore: number;
      bytesAfter: number;
      /** Where VACUUM ran: on the checkpoint worker's connection, or on the store's own, holding the event loop, when the worker is not running. */
      on: 'worker' | 'connection';
      /**
       * Whether the log was copied into the file and emptied before the call
       * returned. False when something was reading the file then (a search, or
       * another process): the file keeps its old pages until that reader is
       * done, and the store copies the log over them then.
       */
      logEmptied: boolean;
    }
  | { rewritten: false; reason: 'over-size'; bytes: number }
  | { rewritten: false; reason: 'in-memory' | 'closing' };

/*
 * IStorageAdapter — tenant-aware contract.
 *
 * Every read and write REQUIRES a TenantId. No method accepts `string`
 * for tenant — only the branded TenantId type, which is only mintable
 * via `asTenantId()` or the `LOCAL_TENANT` constant (see
 * src/types/tenant.ts). This makes unscoped storage access a compile
 * error, not a runtime leak.
 *
 * Implementations MUST:
 *   1. Validate non-empty tenantId at method entry (throw
 *      TenantContextRequiredError if empty).
 *   2. Filter every SELECT by tenant_id.
 *   3. Bind tenant_id in every INSERT.
 *   4. Never return cross-tenant data, even when the tenantId comes
 *      from an implementation bug upstream — default-deny at the SQL
 *      layer via composite indexes with tenant_id first.
 *
 * initialize() + close() are lifecycle methods on the adapter itself,
 * not per-tenant — they don't take a TenantId.
 */
export interface IStorageAdapter {
  /** The driver word the health contract reports. */
  readonly driver: string;
  /** Why that driver was chosen, for the self-test and the startup log. */
  readonly driverReason?: string;
  /** Where searches run, for the health contract and the self-test (#703). */
  searchWorkerStatus?(): SearchWorkerStatus;
  initialize(): Promise<void>;
  close(): Promise<void>;
  /**
   * Which MCP tools the server that reads this store registers (an operator
   * can turn some off: src/tools/tool-switch.ts), so a stored evaluation's
   * sentences, composed again on read, name a tool where it is registered
   * and not elsewhere. Optional: a store whose server does not say has every tool.
   */
  setToolSwitch?(on: (tool: string) => boolean): void;
  /** Applied migrations against the ones this build knows; the health contract's `checks.migrations`. */
  migrations(): Promise<MigrationState>;
  /** Where the trace search index is: health's `search` and the self-test read it. Optional: a store without an index has none. */
  searchStatus?(): Promise<SearchIndexStatus>;
  /** Whether the indexes the dashboard and the failure log read exist, or are being built after the start (#711): health's `indexes`. */
  readIndexesState?(): 'ready' | 'building';
  /**
   * The relevance judge's spend, per tenant per UTC day, in this database:
   * the daily budget holds across restarts and across every process that
   * opens the file (src/eval/llm-judge/budget.ts).
   */
  judgeSpendLedger(): JudgeSpendLedger;
  /** What initialize() did to an existing file it migrated (the copy it took first, the new floor); undefined when it migrated none. */
  upgradeReport?(): UpgradeReport | undefined;
  /** Resolves once the store serves; for an upgrade after the start, when it is done (storage/ready.ts). */
  whenReady?(): Promise<void>;
  /** Where the store is on its way to serving. */
  readiness?(): StoreReadiness;
  insertTrace(tenantId: TenantId, trace: Trace): Promise<void>;
  /**
   * Store several traces in ONE transaction: all of them or none. The OTLP
   * door ingests a batch this way, so a bad span mid-batch cannot leave
   * half a request stored, and ten thousand traces commit once instead of
   * ten thousand times (2026-09-23 security review).
   */
  insertTraces(tenantId: TenantId, traces: Trace[]): Promise<void>;
  getTrace(tenantId: TenantId, traceId: string): Promise<Trace | null>;
  /** Merge `patch` into a stored trace's metadata. False when no such trace. */
  updateTraceMetadata(tenantId: TenantId, traceId: string, patch: Record<string, unknown>): Promise<boolean>;
  queryTraces(tenantId: TenantId, options: TraceQueryOptions): Promise<TraceQueryResult>;
  insertSpan(tenantId: TenantId, span: Span): Promise<void>;
  getSpansByTraceId(tenantId: TenantId, traceId: string): Promise<Span[]>;
  insertEvalResult(tenantId: TenantId, result: EvalResult): Promise<void>;
  /** Stores a verdict on a trace only while the latest on it in the run it belongs to is still `after`, or there is none when `after` is null; checked and written in one step, whichever process writes. */
  insertEvalResultAfter(tenantId: TenantId, result: EvalResult & { trace_id: string }, after: string | null): Promise<WrittenAfter>;
  /**
   * Called after an evaluation row is durable, whichever door wrote it
   * — the webhook's seam. Returns the unsubscribe. A listener
   * that throws never fails the write.
   */
  onEvalResultInserted(listener: (tenantId: TenantId, result: EvalResult) => void): () => void;
  getEvalsByTraceId(tenantId: TenantId, traceId: string): Promise<EvalResult[]>;
  /**
   * The evaluations of many traces in one read, newest first per trace; a
   * trace with none is absent from the map. What a page of moments needs —
   * one query for the page, not one per trace.
   */
  getEvalsByTraceIds(tenantId: TenantId, traceIds: readonly string[]): Promise<Map<string, EvalResult[]>>;
  /** One stored evaluation by id, in the same derived-on-read shape as every other reader; null when absent. */
  getEvalById(tenantId: TenantId, id: string): Promise<EvalResult | null>;
  /** Every evaluation in a run, one per trace, newest first — what a comparison counts. */
  /** Register a run's label, or the fact that it re-evaluated another. Everything else about a run is derived. */
  upsertRun(tenantId: TenantId, run: { runId: string; label?: string | null; agentName?: string | null; reevaluationOf?: string | null }): Promise<void>;
  /** Every run, newest first — registered ones and ones that exist only because a trace carried the id. */
  listRuns(tenantId: TenantId, limit?: number): Promise<RunSummaryRow[]>;
  /** One run, or null when nothing mentions it. */
  getRun(tenantId: TenantId, runId: string): Promise<RunSummaryRow | null>;
  /** Pin a run as the tenant's baseline (unpinning any other), or unpin it. A run known only through its traces gets its row. */
  setRunBaseline(tenantId: TenantId, runId: string, baseline: boolean): Promise<void>;
  /** The pinned baseline's run id, or null. */
  getBaselineRun(tenantId: TenantId): Promise<string | null>;
  /** Each trace in a run: whether it is still to be scored under what is in force, and which verdicts on it were left unfinished for want of time. */
  getRunTraceEvaluationState(tenantId: TenantId, runId: string, under: JudgedUnder): Promise<RunTraceEvaluationState[]>;
  /** The latest verdict on each trace among those a re-evaluation wrote into this run, by trace id; the verdicts of the run's own traces are not among them. */
  getVerdictsWrittenInto(tenantId: TenantId, runId: string): Promise<Map<string, VerdictInRun>>;
  getRunResults(tenantId: TenantId, runId: string): Promise<RunResultRow[]>;
  /** Every attempt at every case, optionally narrowed — repeats kept, because they are the measurement. */
  /**
   * Every attempt at every case. With `question`, only the
   * evaluations that JUDGED that question, and `passed` becomes the
   * question's own answer — every rule answering it passed — rather than
   * the composed verdict, so a case's rate can be read for one question.
   */
  getCaseResults(tenantId: TenantId, filter?: { run?: string; caseKey?: string; question?: QuestionId; session?: string; groupBy?: 'case_key' | 'session' }): Promise<CaseResultRow[]>;
  /** The same agent's runs of the same case stored before a given trace, newest first, at most `limit`: the tools each called. null when the trace has no case row of its own. */
  getCaseHistory(tenantId: TenantId, traceId: string, limit: number): Promise<CaseHistoryRow[] | null>;
  /** Datasets: a named set of case keys a comparison and a gate can be restricted to. */
  createDataset(tenantId: TenantId, input: { label: string; cases: DatasetCase[] }): Promise<DatasetDetail>;
  /** By id, else by label; null when neither matches. */
  getDataset(tenantId: TenantId, idOrLabel: string): Promise<DatasetDetail | null>;
  listDatasets(tenantId: TenantId): Promise<DatasetSummary[]>;
  /** The distinct case keys the traces of one run carry — what `POST /api/v1/datasets` promotes. */
  caseKeysInRun(tenantId: TenantId, runId: string): Promise<string[]>;
  /** Cost per agent since `since` (null = all time), most expensive first. */
  costByAgent(tenantId: TenantId, since: string | null, limit: number): Promise<AgentCostRow[]>;
  queryEvalResults(
    tenantId: TenantId,
    options: EvalResultFilter & {
      limit?: number;
      offset?: number;
    },
  ): Promise<{ results: EvalResult[]; total: number }>;
  /** The newest evaluations since a date (null = all time), at most `limit`, and how many there are, a verdict that was finished in steps once: what to count over, where queryEvalResults lists each one stored. */
  countedEvalResults(tenantId: TenantId, since: string | null, limit: number): Promise<{ results: EvalResult[]; total: number }>;
  /**
   * Every trace a query matches, in page order, `batchSize` at a time, each
   * with its spans and evaluations. Membership and order are fixed when the
   * export starts; memory is bounded by the batch, not by the store; the
   * generator yields to the event loop between batches. A trace that holds
   * a value nested too deep to read back is left out of the batches and
   * reported to `options.onHeldBack`.
   */
  exportTraces(tenantId: TenantId, options: TraceExportOptions, batchSize?: number): AsyncGenerator<TraceRecord[]>;
  /** Every evaluation a filter matches, newest first, `batchSize` at a time — as exportTraces. */
  exportEvalResults(tenantId: TenantId, filter: EvalResultFilter, batchSize?: number): AsyncGenerator<EvalResult[]>;
  getDashboardSummary(tenantId: TenantId, sinceHours?: number): Promise<DashboardSummary>;
  /**
   * The retention sweep. It runs while the server serves, so it works in
   * short steps with the event loop free between them, and resolves when
   * the swept traces are erased (the search index included).
   */
  deleteTracesOlderThan(tenantId: TenantId, days: number): Promise<number>;
  /**
   * Retention twin of deleteTracesOlderThan for eval_results (#372).
   * Deleting a trace only NULLs the trace_id on its evaluations (FK ON
   * DELETE SET NULL), so every eval row — output_text verbatim, including
   * whatever no_pii flagged — outlived the retention window until this
   * existed. Cutoff is on created_at.
   */
  deleteEvalResultsOlderThan(tenantId: TenantId, days: number): Promise<number>;
  /**
   * What the sweep leaves in place though it is older than the window: the
   * pinned baseline run's traces and evaluations. Null when no run is
   * pinned or none of it is that old. The sweep reports it, so the window
   * is never quietly longer than its number says.
   */
  keptPastRetention(tenantId: TenantId, days: number): Promise<{ runId: string; traces: number; evaluations: number } | null>;
  /**
   * Delete EVERY trace, span and eval result for the tenant, then compact
   * the database so the deleted text does not linger in free pages or in
   * the write-ahead log. Returns what was removed. Verdict labels,
   * datasets, runs and the pinned baseline, and the relevance judge's daily
   * spend stay; deployed rules, the audit log and preferences are not
   * storage rows and are untouched. Other tenants' rows stay;
   * purgeEveryTenant deletes them all. A search index retired when
   * storage.searchIndex was turned off is dropped whole: it is out of use,
   * and holds this tenant's words. On a SQLite without FTS5, the index the
   * file kept or retired is emptied in the same transaction instead.
   */
  purge(tenantId: TenantId): Promise<{ traces: number; evalResults: number }>;
  /**
   * What `--purge` runs: delete every tenant's traces, spans and eval
   * results, in one transaction, then compact the database and truncate the
   * write-ahead log once, as purge does for one tenant. A file can hold more
   * than one tenant's rows (an embedder writes them through this
   * interface), and the flag deletes every stored trace in it. `tenants` is
   * how many tenants held a trace, span or evaluation. Optional, so an
   * adapter written before it existed is still an IStorageAdapter; the
   * SQLite store has it.
   */
  purgeEveryTenant?(): Promise<PurgeEveryTenantResult>;
  /**
   * Fold the write-ahead log into the main file and truncate it
   * (wal_checkpoint TRUNCATE). Best-effort; called after a retention sweep
   * so rows deleted at startup do not survive as readable text in
   * iris.db-wal.
   */
  checkpoint(): Promise<void>;
  /**
   * Rewrite the file from the rows it keeps (VACUUM), then copy the log into
   * it and empty it (#758): called after a retention sweep that deleted rows
   * (retention.rewriteAfterSweep). A file over `maxBytes` is left as it is.
   * Writes of this process that arrive meanwhile wait for it, off the event
   * loop. Throws with SQLite's message when VACUUM failed.
   */
  rewriteFile(maxBytes: number): Promise<FileRewrite>;
  /**
   * Delete a single trace by id. Cascades to spans via FK ON DELETE
   * CASCADE; eval_results get their trace_id set to NULL (so score
   * history survives even after the trace is deleted).
   *
   * Returns true if a row was deleted, false if the id didn't exist
   * (or belonged to a different tenant).
   */
  deleteTrace(tenantId: TenantId, traceId: string): Promise<boolean>;
  getDistinctValues(tenantId: TenantId, column: string): Promise<string[]>;
  getEvalStats(tenantId: TenantId, period: EvalStatsPeriod): Promise<EvalStats>;
  getEvalStatsTrend(tenantId: TenantId, period: EvalStatsPeriod, cohortBy?: TrendCohort): Promise<EvalStatsTrendBucket[]>;
  /** Pass counts for one window of evaluations, optionally narrowed to a run. */
  getDriftWindow(tenantId: TenantId, since: string, until: string | null, run?: string): Promise<DriftWindow>;
  /** This agent's recent evaluated traces and what failed in each — read once per agent, then filtered per trace in memory. */
  getAgentFailureLog(tenantId: TenantId, agentName: string, limit?: number): Promise<AgentFailureLogEntry[]>;
  getEvalStatsRules(tenantId: TenantId, period: EvalStatsPeriod): Promise<EvalStatsRuleBreakdown[]>;
  getEvalStatsFailures(tenantId: TenantId, period: EvalStatsPeriod, limit: number): Promise<EvalStatsFailure[]>;
  /** Write one label on a rule's fire. Labelling the same fire again REPLACES the earlier label — a reader changed their mind, and two opinions on one fire would count twice. `rowOrigin` is whose row the label stands on (storage/label-rows.ts), kept with it so the tally can tell a custom rule's row once the evaluation is gone. */
  insertVerdictLabel(tenantId: TenantId, label: Omit<VerdictLabel, 'labelledAt'> & { labelledAt?: string; rowOrigin?: string | null }): Promise<VerdictLabel>;
  /** Every label on one evaluation. */
  getLabelsForEval(tenantId: TenantId, evalId: string): Promise<VerdictLabel[]>;
  /**
   * Right and wrong counts per rule over every label the tenant has written.
   * Under each name in `shipped` (the names of the rules Iris ships), a label
   * counts only when it was written on that rule's own row: a label stored on
   * the row of a custom rule that carried such a name, before the doors
   * refused one, is left out, so that it weighs no rule Iris ships.
   */
  labelTallies(tenantId: TenantId, shipped?: readonly string[]): Promise<LabelTallyRow[]>;
  /**
   * A string that differs whenever the tenant's labels do: how many there
   * are and when the newest was written. A process that keeps something
   * derived from the labels compares it to the one it last saw, so a label
   * another process wrote is read by this one's next evaluation.
   */
  labelsStamp(tenantId: TenantId): Promise<string>;
  /** Per rule, how many of the newest `window` evaluations it ran on and fired on — the fire rate the prior estimate reads. */
  ruleFireStats(tenantId: TenantId, window: number): Promise<RuleFireStat[]>;
  /** Fires over the newest `window` evaluations grouped by (rule, evidence signature), largest group first. */
  listIssues(tenantId: TenantId, window: number, options?: { rule?: string; limit?: number }): Promise<IssueGroup[]>;
}
