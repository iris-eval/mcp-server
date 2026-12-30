/*
 * SqliteAdapter — tenant-enforcing SQLite implementation of IStorageAdapter.
 *
 * Every public method takes a TenantId as its first parameter and uses
 * it in the SQL layer to prevent cross-tenant data leaks. See the
 * 2026-04-23 threat model §5 for the design principles.
 *
 * Discipline:
 *   - Every method first validates tenantId is a non-empty string.
 *     If validation fails, throws TenantContextRequiredError. This is
 *     defense-in-depth — the TenantId type system already prevents
 *     empty strings at compile time, but we verify at runtime too so
 *     any dynamic bypass (e.g. a buggy cast) still fails safe.
 *   - Every INSERT binds tenant_id from the parameter, never from the
 *     payload data.
 *   - Every SELECT includes `WHERE tenant_id = ?` as the first
 *     condition; composite indexes put tenant_id first.
 *   - Aggregate queries (stats, trends) scope to the tenant.
 *   - DELETE operations scope to the tenant — a tenant can only delete
 *     its own data.
 */
import { openDriver, isBusyError, type Driver, type DriverName } from './driver.js';
import { FINISHES_AS_STORED, FinishedVerdicts, NOT_CHECKED } from './finished-verdicts.js';
import { storedRowOriginSql } from './label-rows.js';
import { resolveCaseKey } from '../eval/case-key.js';
import { caseRunOf, storedRunTools } from '../eval/case-history.js';

/** How long a statement waits on another connection's lock before SQLITE_BUSY — on the connection and as the pragma, one number. */
export const BUSY_TIMEOUT_MS = 5000;
/**
 * How long a start tries again for a write lock another connection holds
 * (another Iris process's background step, another program's long write):
 * its migrations, on the adapter's connection or the checkpoint worker's,
 * and the search index's reconcile are tried again, after a pause, until
 * this much time has passed. Each try waits BUSY_TIMEOUT_MS itself, by
 * SQLite's count of its busy handler's sleeps, which on a loaded machine
 * run long in real time; so this is about five tries, and the last can end
 * one try's wait after it. As long as a request waits for a store that is
 * upgrading (STORE_READY_WAIT_MS).
 */
export const START_LOCK_WAIT_MS = 30_000;

/**
 * A start, or a server's upgrade after its start, that found the write lock
 * held by another connection for all of its wait (START_LOCK_WAIT_MS).
 *
 * A start's message names the file, for the person who ran it. An
 * upgrade's is the reason health and each refused request give, and names
 * none; the server's log names the file as it starts.
 */
export class DatabaseHeldError extends Error {
  /** SQLite's busy answer, as the error it ends: retryable wherever that is (driver.ts, isBusyError). */
  readonly code = 'SQLITE_BUSY';
  constructor(dbPath: string, waitedMs: number, cause: unknown, during: 'start' | 'upgrade' = 'start') {
    const held = `stayed locked by another connection writing it (another Iris process, or another program with the file open) for ${Math.round(waitedMs / 1000)} s`;
    super(
      during === 'start'
        ? `${dbPath} ${held}, so this process did not start (database is locked). Start it again once that writer is done, or stop the writer.`
        : `The database ${held}, so the upgrade did not run (database is locked). Restart the server once that writer is done, or stop the writer.`,
      { cause },
    );
    this.name = 'DatabaseHeldError';
  }
}
import { toolsHash } from '../eval/catalogue.js';
import { evidenceSignature, issueKey } from '../eval/labels.js';
import { ensureOwnerOnly } from '../utils/write-atomic.js';
import type {
  IStorageAdapter,
  DashboardSummary,
  TraceQueryOptions,
  TraceQueryResult,
  TraceSearchInfo,
  TraceExportOptions,
  TraceRecord,
  HeldBackTrace,
  EvalResultFilter,
  SearchWorkerStatus,
  EvalStatsPeriod,
  EvalStats,
  AgentFailureLogEntry,
  AgentCostRow,
  DriftWindow,
  EvalStatsTrendBucket,
  TrendCohort,
  EvalStatsRuleBreakdown,
  EvalStatsFailure,
  IssueGroup,
  LabelTallyRow,
  RuleFireStat,
  VerdictLabel,
  FileRewrite,
  PurgeEveryTenantResult,
} from '../types/query.js';
import type { Trace, Span, Step, ToolCallRecord, TraceCapture } from '../types/trace.js';
import type { EvalResult, QuestionId, Provenance, EvalRuleResult, Evidence, JudgedUnder, Unfinished } from '../types/eval.js';
import { isLeft, UNFINISHED_AS_STORED, unfinishedOf } from '../eval/unfinished.js';
import { deriveCoverage, deriveCriticalSkipped, judgedAlike } from '../eval/verdict.js';
import { compose, interpretations, DEFAULT_COMPOSE, type ComposeConfig } from '../eval/compose.js';
import { withNextSteps } from '../eval/next-step.js';
import { toSteps } from '../eval/steps.js';
import { rememberRiskEstimate, storedRiskEstimate, RISK_KEY_VERSION } from '../eval/risk.js';
import type { TenantId } from '../types/tenant.js';
import { TenantContextRequiredError } from '../types/tenant.js';
import { randomBytes } from 'node:crypto';
import { runMigrations, migrationState, inspectMigrations, assertCompatible, DOWNGRADING_URL, type MigrationState, type MigrationPlan } from './migrations/index.js';
import { backupDatabase, backupDatabaseWith, deleteLeftovers, lastWriteOf, LEFTOVER_AGE_MS, type BackupResult } from './backup.js';
import { PKG_VERSION } from '../config/defaults.js';
import { Checkpointer, AUTOCHECKPOINT_PAGES, TAIL_CHECKPOINT_PAGES, STEP_TRUNCATE_PAGES } from './checkpointer.js';
import { readPathsMissing, DROP_REPLACED, READ_PATH_INDEX_NAMES } from './read-paths.js';
import { assumeFts5, fts5Available, reconcileAndKeep, keptIndexGeneration, indexNextBatch, nextBuildBatch, nextStepSize, eraseRetiredStep, isShadowWriteRefused, retiredRemain, dropRetiredIndex, IndexForfeitedError, indexKeptInFile, forfeitIndex, forfeitedRemain, eraseForfeitedStep, emptyForfeitedIndex, isNoFts5Module, ERASE_ROWS, ERASE_ROWS_RANGE, sweepEraseMode, deleteOwingMerge, mergeOwed, mergeOwedStep, MAX_PADS, levelMergeStep, filterIndexMissing, CREATE_FILTER_INDEX, MERGE_PAGES, MERGE_PAGES_RANGE, searchIndexProgress, type SearchIndexStatus, BUILD_BATCH, unindexedRemain, indexInsertedTraces, bulkIndexDelete, indexCjk, indexCjkPending, CJK_PENDING_TABLE, SEARCH_DOCS_TABLE, type SearchIndexState, BUILD_BATCH_RANGE, enqueueTraces, indexQueued, queueWaiting, queuedUpTo, searchFilterIndexExists, dropSearchFilterIndex, QUEUE_TABLE } from './search-index.js';
import { parseSearch, searchRefusal, describeTerm, mayHoldCjk, type ParsedSearch, type TraceMatch } from './search.js';
import { installSearchFunctions, matchSearch, type MatchRequest, type MatchResult, type SearchPlan } from './search-match.js';
import { SearchWorkerClient, SearchWorkerUnavailable, warnSearchWorkerUnavailable } from './search-worker-client.js';
import { heldBack, readStoredJson, StoredValueTooDeepError, writeStoredJson } from './stored-depth.js';
import { SqliteJudgeSpendLedger } from './judge-spend.js';
import { resolveTraceCost } from '../cost/trace-cost.js';

const ALLOWED_SORT_COLUMNS = new Set(['timestamp', 'latency_ms', 'cost_usd']);

/** Rows an export reads per statement; the bound on what one export holds in memory at once. */
export const EXPORT_BATCH = 250;

/**
 * The indexes a trace list reads, named (#711). A session or an agent is
 * the narrowest range, and each index is in time order; otherwise the page
 * walks the covering time index, which also holds latency and cost, so a
 * page sorted by either sorts index entries and reads 50 rows rather than
 * every row (0.37 s at 100,000 traces when the planner took another
 * index). The count takes the smallest index that answers its filters.
 * The export walks the page's index too.
 */
function traceIndexes(filter: TraceQueryOptions['filter']): { countIndex: string; pageIndex: string } {
  const narrowest = filter?.session_id !== undefined ? 'idx_traces_tenant_session' : filter?.agent_name ? 'idx_traces_tenant_agent_timestamp' : undefined;
  return {
    countIndex: narrowest ?? (filter?.since || filter?.until ? 'idx_traces_tenant_timestamp_cover' : 'idx_traces_tenant_framework'),
    pageIndex: narrowest ?? 'idx_traces_tenant_timestamp_cover',
  };
}

/**
 * Whether a trace query keeps the traces whose latest verdict is in a score's
 * bounds: the one query that asks which verdict stands latest, and so the one
 * that looks at what was finished in steps first. Any other starts at once, as
 * it always did.
 */
const byScore = (filter: TraceQueryOptions['filter']): boolean => filter?.min_score !== undefined || filter?.max_score !== undefined;

/** An id list read in one statement, handed out `size` at a time. */
function* chunks(ids: readonly string[], size: number): Generator<string[]> {
  for (let i = 0; i < ids.length; i += size) yield ids.slice(i, i + size);
}

/**
 * Stored rule results, read back in one shape. Every reader sorts or groups
 * by `ruleName`, so a single stored result without one stopped the server at
 * startup (the local-label refresh sorts rule names). A result written with
 * `rule` instead of `ruleName` — the shape of hand-seeded or externally
 * written rows; no release writes it — is read under `rule`; a result with
 * neither is dropped; a value that is not a JSON list reads as no results.
 * Missing `message` and `score` read as '' and 0, so the result still fits
 * the published response schema.
 */
export function parseRuleResults<T = EvalRuleResult>(raw: unknown): T[] {
  if (raw === null || raw === undefined || raw === '') return [];
  let parsed: unknown;
  try {
    parsed = JSON.parse(String(raw));
  } catch {
    return [];
  }
  if (!Array.isArray(parsed)) return [];
  const out: T[] = [];
  for (const item of parsed) {
    if (item === null || typeof item !== 'object') continue;
    const r = item as Record<string, unknown>;
    const ruleName = typeof r.ruleName === 'string' ? r.ruleName : typeof r.rule === 'string' ? r.rule : undefined;
    if (ruleName === undefined) continue;
    out.push({ message: '', score: 0, ...r, ruleName } as T);
  }
  return out;
}
const ALLOWED_SORT_ORDERS = new Set(['asc', 'desc']);

/**
 * Defense-in-depth runtime check. The TypeScript brand prevents most
 * misuse at compile time; this catches any dynamic cast bypass.
 */
function assertTenant(tenantId: TenantId): void {
  if (typeof tenantId !== 'string' || tenantId.length === 0) {
    throw new TenantContextRequiredError(
      'SqliteAdapter method invoked without a valid TenantId; refusing to query',
    );
  }
}

export type RedactMode = 'none' | 'critical_spans';
export interface SqliteAdapterOptions {
  /** storage.redact — replace the spans a critical detector flagged in the stored text. */
  redact?: RedactMode;
  /** Force a driver (tests, the self-test); unset reads IRIS_SQLITE_DRIVER, then native with the fallback. */
  driver?: 'native' | 'node';
  /** Tests only: false behaves as a SQLite built without FTS5, so the search fallback can be exercised on a build that has it. */
  fts5?: boolean;
  /**
   * Where the store's own lines go: the search index build starting and
   * finishing, and anything that stopped it. The server passes its logger;
   * unset, `info` lines are dropped and `warn` lines go to stderr.
   */
  log?: (level: 'info' | 'warn', line: string) => void;
  /** storage.searchBudgetMs — how long one search may read before it answers with what it found (default SEARCH_BUDGET_MS). */
  searchBudgetMs?: number;
  /** false runs every search on this connection, on the caller's thread (the benchmark's comparison); default: on a worker thread, for a store in a file. */
  searchWorker?: boolean;
  /** Tests only: the module the search worker runs, to make it fail to start. */
  searchWorkerEntry?: URL;
  /** storage.synchronous — when a commit reaches the disk; see initialize(). Default `normal`. */
  synchronous?: SynchronousMode;
  /**
   * storage.searchIndex — `off` keeps no full-text index: a write stores the
   * trace and nothing more, and a search reads the traces within its budget
   * (search-match.ts, the scan). An index kept before is erased after the
   * start; `on` again builds a new one. Default `on`.
   */
  searchIndex?: 'on' | 'off';
  /** Copy the file before applying a migration to it (default true; backup.ts). */
  backup?: boolean;
  /** For tests: how long a start waits in all for a write lock another connection holds (default START_LOCK_WAIT_MS). */
  startLockWaitMs?: number;
  /**
   * Tests only: the log sizes, in pages, at which this connection checkpoints
   * while the worker runs (default TAIL_CHECKPOINT_PAGES) and a background
   * step has the worker empty the log (default STEP_TRUNCATE_PAGES), so a test
   * can prove what they do on a smaller log.
   */
  checkpointPages?: { tail: number; stepTruncate: number };
  /**
   * On a file with migrations pending, let initialize() return before the
   * copy and the migrations, which then run on the checkpoint worker's
   * connection; whenReady() resolves when they are done (default false:
   * initialize() returns with the file migrated). The server sets it, so
   * it answers its client while a large file is copied and migrated.
   */
  upgradeAfterStart?: boolean;
}

/** Where a store is on its way to serving: whenReady() resolves at `ready`. */
export interface StoreReadiness {
  state: 'opening' | 'copying' | 'migrating' | 'ready' | 'failed';
  /** When it entered this state (epoch ms). */
  since: number;
  /** For `failed`, the reason. */
  detail?: string;
}

/** What a start that migrated an existing file did: the storage layer's half of #704. */
export interface UpgradeReport {
  dbPath: string;
  /** The release that last migrated the file, when one was recorded. */
  from: string | null;
  /** This release. */
  to: string;
  /** The migrations this start applied. */
  applied: string[];
  /** The oldest release that could open the file before, and can now. */
  floorBefore: string | null;
  floorAfter: string | null;
  /** The copy taken first, or why there is none. */
  backup: BackupResult;
}
export type SynchronousMode = 'normal' | 'full';

/**
 * How long one search may read matches, in milliseconds, before it stops
 * and answers with what it found (`search.complete: false`). A search runs
 * on the event loop, and every MCP and HTTP request waits while it does, so
 * this is also the longest a search can hold them (#703). At 100,000
 * traces on the machine in the changelog, a word in every trace takes about
 * a quarter of it, and the costliest query the limits allow about 600 ms.
 */
export const SEARCH_BUDGET_MS = 1000;

/**
 * The queue indexer's timing (#729; scheduleIndexing). Queued traces are
 * indexed once writes pause for INDEX_IDLE_MS, and not before: a search
 * indexes the queue itself before it reads the index, so how soon a trace
 * is indexed changes no answer, and a step run between two writes of a
 * stream holds the second one for the step. When the queue reaches
 * INDEX_BACKLOG_TRACES, the indexer starts during the stream, and a write
 * that finds more than that queued indexes some of it before it returns
 * (holdBackForIndex), so the queue a search indexes first never holds more.
 */
export const INDEX_IDLE_MS = 25;
export const INDEX_BACKLOG_TRACES = 1000;
/**
 * A batch of at least this many traces (an OTLP request, `iris-eval
 * ingest`) is indexed in the transaction that stores it, as before #729:
 * it is already a batch, and its index write costs no more there (128 µs a
 * trace in batches of 100, 95 µs in batches of 1,000, against 558 µs one
 * at a time). Queueing it too cost 5% of OTLP ingest and made the search
 * after a burst wait for the queue. Smaller batches are queued.
 */
export const INDEX_INLINE_MIN = 100;

/** How often a delete's checkpoint is tried again while a reader holds it off (eraseFromFile). */
const ERASE_RETRY_MS = 20;
/** How long a delete waits for its erasure on the checkpoint worker, off the event loop, before it leaves it to the retry (eraseFromFile). */
const ERASE_WAIT_MS = 250;

/**
 * SQL for "this row's run is not the tenant's pinned baseline": the
 * retention sweep keeps that run. Binds one parameter, the tenant id. A row
 * with no run is never the baseline. `runExpr` names its table: a bare
 * `run_id` inside the subquery would be the runs table's own.
 */
export const NOT_THE_BASELINE_RUN = (runExpr: string): string => `NOT EXISTS (SELECT 1 FROM runs b WHERE b.tenant_id = ? AND b.baseline = 1 AND b.run_id = ${runExpr})`;

/** How many times the merge a sweep owes runs a step that threw before it stops (settleOwedMerge), and the pause before each retry, times the attempt. */
const MERGE_STEP_ATTEMPTS = 3;
const MERGE_RETRY_MS = 100;
/** The retention sweep's step, in traces: from one, because erasing one trace row by row can take 120 ms by itself. */
const SWEEP_BATCH = 1;
const SWEEP_BATCH_RANGE = [1, 1024] as const;
/** The evaluation sweep's step, in rows. */
const EVAL_SWEEP_BATCH = 256;
const EVAL_SWEEP_BATCH_RANGE = [64, 16_384] as const;

/** Give the event loop a turn: requests that arrived during a step are answered before the next. */
const yieldToRequests = () => new Promise<void>((resolve) => setImmediate(resolve));
/**
 * How the background write steps share the write lock with another
 * process. Each step holds it for about STEP_TARGET_MS (search-index.ts)
 * and the next one starts a turn of the event loop later, so between steps
 * the lock is often free for well under a millisecond. Another process's
 * write waits for it in SQLite's busy handler, which sleeps between tries
 * (1, 2, 5, 10, 15, 20, 25, 25, 25, 50 and 50 ms, then 100 ms each, until
 * the sleeps it asked for add up to BUSY_TIMEOUT_MS) and so rarely tries
 * inside one of those gaps: during a 17 s rebuild of 100,000 traces,
 * another process's insert failed "database is locked" after its wait.
 *
 * So once the steps have held the lock for LOCK_SHARE_MS they rest for
 * LOCK_REST_MS, and a process waiting for the lock tries at least once in
 * each rest that is longer than one of its sleeps. The rest is chosen from
 * how long a 100 ms sleep really takes, which is longer where a host's
 * sleeps run long: 92 to 129 ms measured on Windows, and about twice the
 * asked-for time on a macOS CI runner, where one 5 s wait took about 10 s.
 * 300 ms is 1.5 times that 200 ms. The share is chosen so the rests stay
 * about an eighth of a long build (300 of 2,300 ms), and a waiter meets a
 * rest within about 2.3 s of steps, inside the wait it gets: 5 s by
 * SQLite's count of its sleeps, longer in real time where they run long.
 */
export const LOCK_SHARE_MS = 2_000;
export const LOCK_REST_MS = 300;
/** What every text field of an erased evaluation reads afterwards. */
export const ERASED_MESSAGE = 'erased with the trace';

/**
 * A run as a reader sees it.
 *
 * Almost every field here is DERIVED from the rows in the run rather than
 * read out of the `runs` table, and that is deliberate. Two sources for one
 * fact is how a registry starts disagreeing with the data it describes: a
 * stored `n` drifts the moment a trace is deleted, and a stored
 * `rulesetHash` is wrong the moment one trace in the run is re-evaluated.
 * The registry therefore stores only what CANNOT be derived — the caller's
 * own label, and the fact that a run was produced by re-evaluating another
 * one — and everything countable is counted at read time.
 */
export interface RunSummaryRow {
  runId: string;
  /** The caller's name for this batch; null when it was never registered. */
  label: string | null;
  /** Set when this run came from re-evaluating another, so a rules change is never read as an agent change. */
  reevaluationOf: string | null;
  traces: number;
  evaluated: number;
  passed: number;
  /** Of `evaluated`, the verdicts that were not checked. They are not passes and not failures: `evaluated - passed - notChecked` failed. */
  notChecked: number;
  agentNames: string[];
  engineVersions: string[];
  rulesetHashes: string[];
  startedAt: string | null;
  lastActivityAt: string | null;
  /** Pinned as the baseline every later run is compared against; at most one per tenant. */
  baseline: boolean;
}

/** One trace's latest evaluation inside a run — the unit a comparison counts. */
/** One case in a dataset: the key, and the answer the reader expects (carried, not yet read by any statistic). */
export interface DatasetCase {
  caseKey: string;
  expected: unknown | null;
}

export interface DatasetSummary {
  id: string;
  label: string;
  version: number;
  createdAt: string;
  /** How many case keys the dataset holds. */
  cases: number;
}

export interface DatasetDetail extends DatasetSummary {
  caseKeys: DatasetCase[];
}

/** Labels are unique per tenant; the route answers 409 with this sentence. */
export class DatasetExistsError extends Error {
  readonly status = 409;
  constructor(label: string) {
    super(`A dataset labelled "${label}" already exists; labels are unique. Read it at GET /api/v1/datasets/${encodeURIComponent(label)}, or choose another label.`);
    this.name = 'DatasetExistsError';
  }
}

export interface RunResultRow {
  evalId: string;
  traceId: string | null;
  /** What makes this the same question as a row in another run; null when nothing supplied or derived one. */
  caseKey: string | null;
  agentName: string | null;
  passed: boolean;
  /** The verdict's state. `unknown` is not checked: it is `passed: false` and it is not a failure. */
  state: VerdictState;
  /** Rules that fired, for the per-rule breakdown. Skips are not failures. */
  failedRules: string[];
  /**
   * Rules that ran on this evaluation, whether they passed or fired. A rule
   * absent from this list did not judge the case, and a comparison counts
   * it as neither a pass nor a failure: until this list existed a row held
   * only the rules that fired, so a rule that skipped read as one that
   * passed, and a run that stopped sending evidence read as an improvement.
   */
  judgedRules: string[];
  /** The fired rules that were critical under the configuration the evaluation ran with. */
  criticalFailed: string[];
  engineVersion: string | null;
  rulesetHash: string | null;
  configHash: string | null;
  createdAt: string;
  /** How many older evaluations of these traces were collapsed away. */
  supersededInRun?: number;
  /** Present when checks were left undone for want of time: `left` when evaluate_runs over the trace's own run (`traceRunId`) can finish them, `final` when nothing can (eval/unfinished.ts). */
  unfinished?: 'left' | 'final';
  /** The rules that left checks which can still be made, and whether each is critical; present when there are any. */
  leftBy?: Array<{ rule: string; critical: boolean }>;
  /** It passed, and would not have if those rules had failed: finishing it can make it a failure. */
  canFall?: true;
  /** The run the trace was logged into: this one, or the one that this one re-scored. */
  traceRunId?: string | null;
}

/** One trace of a run, as evaluate_runs reads it before it scores anything. */
export interface RunTraceEvaluationState {
  traceId: string;
  /** It has no verdict, or the latest on it, in whichever run that was written, is not current (judgedAlike): it is to be scored whole. */
  toScore: boolean;
  /**
   * The current verdicts on it left without some checks, which can be made
   * where they stand, each the latest on the trace in its run. `runId` is the run it was written into, and null for the
   * trace's own.
   */
  unfinished: Array<{ evalId: string; runId: string | null; createdAt: string } & Unfinished>;
  /** Those left so by the same ruleset under another configuration or another minor version: nothing is added to them. */
  standing: Array<{ evalId: string; runId: string | null }>;
  /** A current verdict on it left checks undone that no repeat finishes, and none is left that one does. */
  unfinishable: boolean;
  /** The run its latest verdict was written into, and null for the trace's own; absent when it has none. */
  latestIn?: string | null;
}

/** The latest verdict on a trace in one run, by its id, its date and what it was reached under. */
export interface VerdictInRun {
  evalId: string;
  createdAt: string;
  under: { [K in keyof JudgedUnder]: string | null };
}

/** The columns that hold what a verdict was reached under. */
type StoredUnder = { ruleset_hash: string | null; config_hash: string | null; engine_version: string | null };

const underOfStored = (row: StoredUnder): VerdictInRun['under'] => ({ rulesetHash: row.ruleset_hash, configHash: row.config_hash, engineVersion: row.engine_version });

/** What became of a verdict written only if none had come before it (insertEvalResultAfter): `latest` is the one that had, or null when the one expected is gone. */
export type WrittenAfter = { written: true } | { written: false; latest: string | null };

/** One attempt at one case — every attempt, because repetition is what is being measured. */
export interface CaseResultRow {
  evalId: string;
  traceId: string | null;
  caseKey: string | null;
  /** The conversation the trace belongs to; null when it carried none. */
  sessionId: string | null;
  runId: string | null;
  passed: boolean;
  /** The verdict's state; with a question filter, that question's own answer (pass or fail). */
  state: VerdictState;
  createdAt: string;
}

/**
 * One agent's runs of one case stored before a given row, newest first.
 * Named and exported so the test that holds its plan reads this statement
 * and not a copy of it.
 */
export const CASE_HISTORY_SQL = `SELECT c.trace_id AS trace_id, c.tools AS tools
           FROM case_runs c INDEXED BY idx_case_runs_tenant_case_agent
          WHERE c.tenant_id = ? AND c.case_key = ? AND c.agent_name = ? AND c.rowid < ?
          ORDER BY c.rowid DESC
          LIMIT ?`;

/** One earlier run of a case, as getCaseHistory reads it from case_runs (migration 023). */
export interface CaseHistoryRow {
  traceId: string;
  /** The distinct tools the run called, in first-call order; an empty list when it made none; null when its calls were not recorded, or the stored list is not one Iris writes (storedRunTools). */
  tools: string[] | null;
}

export type VerdictState = 'pass' | 'fail' | 'unknown';

/**
 * A stored evaluation's verdict state, from its columns (migration 021).
 * `pass` exactly when the row passed. A row with no state (older than the
 * column and not yet reached by the background fill, or one the fill could
 * not settle) is counted as it always was: a failure when it did not pass.
 * Every count reads the column the same way, so they agree with each other
 * before the fill as well as after it.
 */
export function storedState(row: { passed?: unknown; verdict_state?: unknown }): VerdictState {
  if (row.passed === 1 || row.passed === true) return 'pass';
  return row.verdict_state === 'unknown' ? 'unknown' : 'fail';
}

/** The state an evaluation is stored with: never `pass` unless it passed, and absent only when it carries no verdict to read. */
function stateColumn(result: EvalResult): VerdictState | null {
  if (result.passed) return 'pass';
  if (result.verdict) return result.verdict.state === 'unknown' ? 'unknown' : 'fail';
  return result.insufficient_data ? 'unknown' : null;
}

/**
 * The state the background fill writes for a row read back from the store.
 *
 * A row that did not pass and whose verdict, composed again, reads `pass`
 * is one this build cannot reproduce: 0.19.0 gave such a row as not
 * checked when required evidence was missing and did not store the
 * requirement with it. Writing `fail` would settle what the row cannot
 * tell, so its state is left unset and it is counted as before.
 */
function filledState(row: { passed?: unknown }, result: EvalResult): VerdictState | null {
  const passed = row.passed === 1 || row.passed === true;
  if (passed) return 'pass';
  if (result.verdict === undefined) return result.insufficient_data ? 'unknown' : null;
  if (result.verdict.state === 'pass') return null;
  return result.verdict.state === 'unknown' ? 'unknown' : 'fail';
}

/** One row of an agent's evaluated history, as agentLogRows reads it. */
interface AgentLogRow {
  id: string;
  created_at: string;
  rule_results: string | null;
  run_id: string | null;
  trace_id: string;
  timestamp: string;
  cost_usd: number | null;
}

/** The native driver's name — the default, and what the proof was measured on. */
export const SQLITE_DRIVER: DriverName = 'better-sqlite3';

/** The composer facts a stored evaluation is read back under (rowToEvalResult says why), so the write can store its risk estimate under the same. */
function composeConfigOf(provenance: Provenance): ComposeConfig {
  const composer = provenance.composer;
  // `rules`: a row stamped before the field existed was composed under rules 1, and reads back under them.
  return { ...DEFAULT_COMPOSE, ...(composer ?? {}), calibration: composer?.calibration ?? null, rules: composer?.rules ?? 1 };
}

/**
 * The risk fill's step, in evaluations, sized like the other background
 * steps (search-index.ts, nextStepSize) and timed with its commit: the
 * commit rewrites every row the step touched and took about as long as the
 * estimates. A fill that stopped at STEP_TARGET_MS of estimates, before the
 * commit, held the event loop 47 ms at the median and 79 ms at the most
 * (20,000 evaluations from 0.19.0).
 */
const RISK_FILL_ROWS = 32;
const RISK_FILL_ROWS_RANGE = [8, 2048] as const;
/** A fill this large starts the checkpoint worker and waits for it first (fillRiskEstimates). */
const RISK_FILL_WORKER_ROWS = 2048;
/**
 * The two risk columns for an evaluation (migration 018): the estimate and
 * its key as JSON, and this build's key version. An evaluation without
 * provenance is never composed on read, and one with no detector to
 * estimate from has nothing to store: both store no estimate and are
 * marked as done, so the background fill does not visit them again.
 */
/**
 * The rows the background fill has still to visit: no version, or another
 * build's. Three queries rather than one with OR: SQLite answers an OR over
 * one index by collecting every matching rowid before the LIMIT applies,
 * which made each step cost as much as the whole backlog. Each of these is
 * one range of idx_eval_results_risk_version, read only as far as the LIMIT.
 */
export const RISK_FILL_QUERIES = [
  // Named: with statistics, SQLite read every evaluation for `IS NULL` instead, at every start (query-plans.test.ts).
  'SELECT rowid AS rid, * FROM eval_results INDEXED BY idx_eval_results_risk_version WHERE risk_version IS NULL LIMIT ?',
  'SELECT rowid AS rid, * FROM eval_results INDEXED BY idx_eval_results_risk_version WHERE risk_version < ? LIMIT ?',
  'SELECT rowid AS rid, * FROM eval_results INDEXED BY idx_eval_results_risk_version WHERE risk_version > ? LIMIT ?',
] as const;
/*
 * WHICH VERDICT STANDS, where several could: the newest on a trace, and of the
 * traces of a run that ask one case the one whose verdict is newest. A verdict
 * that finished another (Provenance.finishes, eval/unfinished.ts) is no newer
 * answer: it is the same one with more of its checks made, days later perhaps.
 * It is placed by the date and the id of the first verdict it finished, so
 * finishing one never makes another stand; its own date orders only the steps
 * that finished it. Its own `created_at` stays the day it was written, which is
 * what a listing and an export of evaluations read. What counts evaluations
 * counts it once, at the date of the first (finished-verdicts.ts).
 */
/** `e.created_at`, or of a verdict that finished another that one's. Read from the provenance only where it says so. */
const placedAt = (e: string): string => `CASE WHEN instr(${e}.provenance, '${FINISHES_AS_STORED}') > 0 THEN json_extract(${e}.provenance, '$.finishes.createdAt') ELSE ${e}.created_at END`;
const placedAs = (e: string): string => `CASE WHEN instr(${e}.provenance, '${FINISHES_AS_STORED}') > 0 THEN json_extract(${e}.provenance, '$.finishes.evalId') ELSE ${e}.id END`;
/** The provenance of a verdict that finished another, and nothing of any other: what inPlace reads, for a query over every verdict there is. */
const provenanceToPlace = (e: string): string => `CASE WHEN instr(${e}.provenance, '${FINISHES_AS_STORED}') > 0 THEN ${e}.provenance END AS provenance`;
/** ORDER BY for the verdicts of one trace, the one that stands first. */
const standingFirst = (e: string): string => `${placedAt(e)} DESC, ${placedAs(e)} DESC, ${e}.created_at DESC, ${e}.id DESC`;

/** The same of rows read newest first: each that finished another in the place of that one. */
function inPlace<T>(rows: readonly T[], of: (row: T) => { id: string; at: string; finishes: Provenance['finishes'] }): readonly T[] {
  const read = rows.map((row, n) => ({ row, n, ...of(row) }));
  if (read.every(({ finishes }) => finishes === undefined)) return rows;
  const place = new Map(read.map(({ id, n }) => [id, n]));
  const placed = read.map(({ row, n, at, finishes }) => ({ row, n, at: finishes?.createdAt ?? at, as: finishes === undefined ? n : (place.get(finishes.evalId) ?? n) }));
  return placed.sort((a, b) => (a.at === b.at ? a.as - b.as || a.n - b.n : a.at < b.at ? 1 : -1)).map(({ row }) => row);
}

const placeOfStored = (row: Record<string, unknown>): { id: string; at: string; finishes: Provenance['finishes'] } => ({
  id: String(row.id),
  at: String(row.created_at),
  finishes: typeof row.provenance === 'string' && row.provenance.includes(FINISHES_AS_STORED) ? (JSON.parse(row.provenance) as Provenance).finishes : undefined,
});
const placeOfResult = (e: EvalResult): { id: string; at: string; finishes: Provenance['finishes'] } => ({ id: e.id, at: e.created_at ?? '', finishes: e.provenance?.finishes });

/**
 * Whether a stored pass would be none, had the checks it was left without each
 * found something: what is stored is composed again under the settings it was
 * composed by, with those rules failed. A rule that only reports leaves it a
 * pass; one that decides is accepted unanswered only where the deployment said
 * so (eval.onCriticalSkipped), and one that is weighed adds to the estimate.
 */
function canFall(rows: EvalRuleResult[], stored: unknown): boolean {
  if (typeof stored !== 'string') return true;
  const provenance = JSON.parse(stored) as Provenance;
  const found = rows.map((row): EvalRuleResult => (isLeft(row) ? { ...row, skipped: false, passed: false, score: 0 } : row));
  return compose({ rule_results: found, provenance } as EvalResult, composeConfigOf(provenance)).state !== 'pass';
}

/** Newest first by `created_at`; equal times keep the order they were read in. */
const newestFirst = (a: EvalResult, b: EvalResult): number => {
  const x = a.created_at ?? '';
  const y = b.created_at ?? '';
  return x === y ? 0 : x < y ? 1 : -1;
};

function riskColumns(result: EvalResult): [string | null, string | null] {
  if (!result.provenance) return [null, RISK_KEY_VERSION];
  const cfg = composeConfigOf(result.provenance);
  const stored = storedRiskEstimate(result, cfg.prior, cfg.priorMode);
  return [stored ? JSON.stringify(stored) : null, RISK_KEY_VERSION];
}

/** The one stderr line a start that migrated an existing file prints. */
export function upgradeLine(r: UpgradeReport): string {
  const lockedOut = r.floorAfter !== null && r.floorAfter !== r.floorBefore ? ` Iris releases before ${r.floorAfter} cannot open it now.` : '';
  const copy = r.backup.taken
    ? ` The file as it was is at ${r.backup.path}; to go back, see ${DOWNGRADING_URL}.`
    : ` No copy was taken first: ${r.backup.reason}. To keep one, stop every Iris process and copy the file before the next upgrade.`;
  return `[iris.storage] Upgraded ${r.dbPath} for Iris ${r.to} (${r.applied.join(', ')}).${lockedOut}${copy}`;
}

export class SqliteAdapter implements IStorageAdapter {
  /** Whether the server reading this store registers deploy_rule (IStorageAdapter.setToolSwitch). */
  private deployRuleTool = true;

  setToolSwitch(on: (tool: string) => boolean): void {
    this.deployRuleTool = on('deploy_rule');
  }

  /** After-insert listeners for evaluations; see IStorageAdapter.onEvalResultInserted. */
  private readonly evalListeners = new Set<(tenantId: TenantId, result: EvalResult) => void>();

  onEvalResultInserted(listener: (tenantId: TenantId, result: EvalResult) => void): () => void {
    this.evalListeners.add(listener);
    return () => {
      this.evalListeners.delete(listener);
    };
  }

  /** Which driver holds the file: `better-sqlite3`, or `node` when the built-in was chosen or fallen back to. */
  get driver(): DriverName {
    return this.db.name;
  }

  /** Why that driver holds the file: the default, a deployment's choice, or the fallback and its cause. */
  get driverReason(): string {
    return this.db.reason;
  }
  private db: Driver;
  /** Which verdicts are one, finished in steps: every read that counts evaluations asks it for the ones to count. */
  private readonly finished: FinishedVerdicts;
  private readonly dbPath: string;
  /** When the file was last written, read before it is opened: the copy before an upgrade is named for it where the clock reads earlier (backup.ts, copyTime). */
  private readonly lastWrite: Date | undefined;

  /** storage.redact — see SqliteAdapterOptions. */
  private readonly redact: RedactMode;
  /** storage.synchronous — see SqliteAdapterOptions. */
  private readonly synchronous: SynchronousMode;

  /** Whether searches use the FTS5 index or read the traces; settled in initialize(). */
  private searchIndex: SearchIndexState = 'unavailable';
  private readonly searchIndexWanted: boolean;
  /** The background build of the search index, while one runs; see buildSearchIndex. */
  private searchBuild: Promise<SearchIndexState> | undefined;
  /** The indexes the hot reads name, being built after the start, while they are (buildReadPaths), and whether all of them exist. */
  private readPaths: Promise<void> | undefined;
  private readPathsReady = false;
  /** The covering index being built after the start, while it is; see createFilterIndex. */
  private filterIndex: Promise<void> | undefined;
  private riskFill: Promise<void> | undefined;
  /** The merge a sweep owes, while one runs; see settleOwedMerge. */
  private merging: Promise<Error | undefined> | undefined;
  /** The erasure of an index no process here keeps, while one runs; see eraseForfeited. */
  private forfeitErase: Promise<void> | undefined;
  /** Retention sweeps in progress: close() waits for each to stop at its next step. */
  private readonly sweeps = new Set<Promise<unknown>>();
  /** The worker thread that checkpoints the WAL off the event loop (checkpointer.ts); none for a database in memory. */
  private checkpointer: Checkpointer | undefined;
  private closing = false;
  private markClosing: () => void = () => undefined;
  /** Resolves when close() begins: a wait that must not hold a close up races it. Declared after markClosing, whose initializer would otherwise replace the resolver. */
  private readonly closingNow: Promise<void> = new Promise((resolve) => (this.markClosing = resolve));
  /** The queue indexer (#729; scheduleIndexing): its idle timer, the drain running, its last step (indexStep), and the traces this process queued since the queue was last empty. */
  private indexTimer: ReturnType<typeof setTimeout> | undefined;
  private indexing: Promise<void> | undefined;
  private indexSteps: Promise<unknown> = Promise.resolve();
  private indexBatch = BUILD_BATCH;
  private queuedSinceDrain = 0;
  private readonly fts5Override: boolean | undefined;
  /** SqliteAdapterOptions.checkpointPages, or the defaults. */
  private readonly tailCheckpointPages: number;
  private readonly stepTruncatePages: number;
  private readonly log: (level: 'info' | 'warn', line: string) => void;
  /** storage.searchBudgetMs — see SEARCH_BUDGET_MS. */
  private readonly searchBudgetMs: number;
  /** Whether searches run on a worker thread (SqliteAdapterOptions.searchWorker); the client once one has started. */
  private readonly searchOnWorker: boolean;
  private searchWorker: SearchWorkerClient | undefined;
  private readonly searchWorkerEntry: URL | undefined;
  /** Why the search worker could not start, once it has not: searches then stay on this thread. */
  private searchWorkerFailure: string | undefined;
  /** A delete's checkpoint waiting for a reader (eraseFromFile). */
  private eraseRetry: NodeJS.Timeout | undefined;
  private readonly backupFirst: boolean;
  private readonly upgradeAfterStart: boolean;
  private readonly startLockWaitMs: number;
  private upgrade: UpgradeReport | undefined;
  /** Resolves once the store serves: with initialize(), or when the upgrade after the start is done (upgradeAfterStart). */
  private ready: Promise<void> = Promise.resolve();
  private readyState: StoreReadiness = { state: 'opening', since: Date.now() };
  /** The highest traces rowid known to be in the search index; see catchUpOtherWriters. */
  private indexedThrough = 0;

  constructor(dbPath: string, options?: SqliteAdapterOptions) {
    this.dbPath = dbPath;
    this.redact = options?.redact ?? 'none';
    this.synchronous = options?.synchronous ?? 'normal';
    this.fts5Override = options?.fts5;
    this.tailCheckpointPages = options?.checkpointPages?.tail ?? TAIL_CHECKPOINT_PAGES;
    this.stepTruncatePages = options?.checkpointPages?.stepTruncate ?? STEP_TRUNCATE_PAGES;
    this.searchIndexWanted = options?.searchIndex !== 'off';
    this.log = options?.log ?? ((level, line) => (level === 'warn' ? process.stderr.write(`[iris.storage] ${line}\n`) : undefined));
    this.searchBudgetMs = options?.searchBudgetMs ?? SEARCH_BUDGET_MS;
    this.backupFirst = options?.backup ?? true;
    this.upgradeAfterStart = options?.upgradeAfterStart ?? false;
    this.startLockWaitMs = options?.startLockWaitMs ?? START_LOCK_WAIT_MS;
    this.lastWrite = lastWriteOf(dbPath);
    /*
     * The busy wait belongs to the CONNECTION, not to a pragma run after
     * the first statement. `PRAGMA journal_mode = WAL` on a cold file takes
     * an exclusive lock for the switch, and until 0.14.0 `busy_timeout` was
     * set only after it — so two processes opening one cold file at the
     * same instant (the CLI ingest race test, on a loaded CI runner) had
     * the second one fail on that very first pragma with SQLITE_BUSY and no
     * wait at all. The migration race was closed in 0.13.0 with
     * BEGIN IMMEDIATE; the statement before it was never covered.
     */
    this.db = openDriver(dbPath, { timeout: BUSY_TIMEOUT_MS, ...(options?.driver ? { driver: options.driver } : {}) });
    this.finished = new FinishedVerdicts(this.db, yieldToRequests);
    installSearchFunctions(this.db);
    // A store in memory has no file a second connection could open: it searches on this one.
    this.searchOnWorker = (options?.searchWorker ?? true) && dbPath !== ':memory:';
    this.searchWorkerEntry = options?.searchWorkerEntry;
  }

  /** What this start's migration did to an existing file; undefined when it applied nothing to one. */
  upgradeReport(): UpgradeReport | undefined {
    return this.upgrade;
  }

  /**
   * Resolves once the store serves: when initialize() does, or, for an
   * upgrade after the start, once the copy, the migrations and the search
   * index's reconcile are done. Rejects with the reason the upgrade failed.
   */
  whenReady(): Promise<void> {
    return this.ready;
  }

  /** Where the store is on its way to serving (StoreReadiness). */
  readiness(): StoreReadiness {
    return this.readyState;
  }

  /** Applied against known — the health contract's `checks.migrations`. */
  async migrations(): Promise<MigrationState> {
    return migrationState(this.db);
  }

  private spendLedger: SqliteJudgeSpendLedger | undefined;

  /** The relevance judge's spend ledger on this connection (migration 017). */
  judgeSpendLedger(): SqliteJudgeSpendLedger {
    this.spendLedger ??= new SqliteJudgeSpendLedger(this.db);
    return this.spendLedger;
  }

  /**
   * `PRAGMA journal_mode = WAL` on a cold file upgrades the connection's
   * SHARED lock to EXCLUSIVE, and SQLite does not run the busy handler on
   * that upgrade — two connections each holding SHARED and each waiting
   * for the other to let go would never return — so it answers
   * SQLITE_BUSY at once. Two processes opening one cold file at the same
   * instant therefore still lost one of them on this statement, whatever
   * `busy_timeout` said: the 0.14.0 fix (the timeout set before the
   * switch, see the constructor) covers a plain wait, never this upgrade.
   * Found by a CI run on the Node 22 built-in driver (0.16.0). The
   * wait is done here instead: retry on BUSY with a short backoff inside
   * the same budget. Once either process is through, the file is WAL and
   * the pragma is a read. An error that is not BUSY is thrown as it came.
   */
  private async switchToWal(): Promise<void> {
    const deadline = Date.now() + BUSY_TIMEOUT_MS;
    for (let delay = 5; ; delay = Math.min(delay * 2, 200)) {
      try {
        this.db.pragma('journal_mode = WAL');
        return;
      } catch (err) {
        if (!isBusyError(err) || Date.now() >= deadline) throw err;
        await new Promise((resolve) => setTimeout(resolve, delay));
      }
    }
  }

  async initialize(): Promise<void> {
    this.db.pragma(`busy_timeout = ${BUSY_TIMEOUT_MS}`);
    try {
      // A file a newer release migrated past this one is refused before anything here writes to it, the journal-mode switch included.
      assertCompatible(inspectMigrations(this.db));
      await this.switchToWal();
    } catch (err) {
      // The same rule as a refused migration below: a failed boot must not leak the handle.
      this.db.close();
      throw err;
    }
    this.db.pragma('foreign_keys = ON');
    /*
     * When a commit reaches the disk (storage.synchronous, #711). FULL
     * syncs the write-ahead log on every commit: about 1.5 ms a write,
     * most of what a stored trace costs. NORMAL, SQLite's own guidance for
     * a write-ahead log, syncs it at each checkpoint instead. Neither can
     * corrupt the file, and a crash of Iris loses nothing under either;
     * what NORMAL gives up is the writes since the last sync on a power cut
     * or an operating-system crash, which roll back. `full` keeps every
     * commit through both.
     *
     * Until 0.20.0 nothing here set it, and what a store got depended on
     * the driver and the start: better-sqlite3's SQLite is built with
     * SQLITE_DEFAULT_WAL_SYNCHRONOUS=1, so it opened a file that was
     * already WAL at NORMAL (every start but the one that created the
     * file), while node:sqlite ran FULL throughout. Now both run what the
     * config says, NORMAL unless it says `full`.
     */
    this.db.pragma(`synchronous = ${this.synchronous === 'full' ? 'FULL' : 'NORMAL'}`);
    // secure_delete is on for this connection from the moment it opened (driver.ts, ERASE_ON_FREE; #372).
    if (this.fts5Override !== undefined) assumeFts5(this.db, this.fts5Override);
    /*
     * iris.db holds agent inputs and outputs verbatim, and a tool that
     * detects PII necessarily stores the PII it found. better-sqlite3
     * creates the file with the process umask (typically 0644 = readable by
     * every local account), and WAL mode creates two sidecars that hold the
     * same data. Narrow all three after the pragmas, since -wal/-shm do not
     * exist until WAL is enabled. No-op on Windows and on :memory:.
     */
    if (this.dbPath !== ':memory:') {
      ensureOwnerOnly(this.dbPath, `${this.dbPath}-wal`, `${this.dbPath}-shm`);
      // What a stopped restore or copy left beside the file an hour ago or more (backup.ts, listLeftovers): a copy of every trace it held, which nothing else lists.
      deleteLeftovers(this.dbPath, { olderThan: new Date(Date.now() - LEFTOVER_AGE_MS) });
    }
    /*
     * A file that already holds data and has migrations pending is copied
     * first (backup.ts): a migration cannot be undone, and the release
     * before it may not open the file afterwards. The compatibility check
     * comes before the copy, so a file this release refuses is left alone.
     */
    const plan = inspectMigrations(this.db);
    const upgrading = plan.pending.length > 0 && plan.applied.length > 0 && this.dbPath !== ':memory:';
    if (upgrading && this.upgradeAfterStart) {
      this.ready = this.upgradeInBackground(plan);
      // Read through whenReady(); a rejection nobody has asked about yet is not an unhandled one.
      this.ready.catch(() => undefined);
      return;
    }
    try {
      const backup: BackupResult = upgrading && this.backupFirst ? backupDatabase(this.db, this.dbPath, { from: plan.lastWriter, to: PKG_VERSION, lastWrite: this.lastWrite }) : { taken: false, reason: 'copies are turned off for this store' };
      const held = this.whileLockHeld();
      await held(() => runMigrations(this.db));
      if (upgrading) this.recordUpgrade(plan, backup);
      await held(() => this.reconcile());
    } catch (err) {
      // A refused boot (a failed migration) must not leak the handle.
      this.db.close();
      throw err;
    }
    this.startBackgroundWork();
  }

  /**
   * The copy and the migrations after the start (upgradeAfterStart), on the
   * checkpoint worker's connection, so neither holds the event loop: VACUUM
   * INTO alone takes 2.4 to 2.7 s at 100,000 agent-loop traces. The copy is
   * finished before the first migration writes, and nothing else writes
   * meanwhile: the store's own background work starts after, and the server
   * holds requests until whenReady(). Without a worker, the adapter's
   * connection does both, as initialize() does.
   */
  private async upgradeInBackground(plan: MigrationPlan): Promise<void> {
    const at = (state: StoreReadiness['state'], detail?: string) => (this.readyState = { state, since: Date.now(), ...(detail !== undefined ? { detail } : {}) });
    try {
      this.ensureCheckpointer();
      const worker = this.checkpointer;
      const onWorker = worker !== undefined && (await worker.whenStarted()) && worker.active;
      at('copying');
      const options = { from: plan.lastWriter, to: PKG_VERSION, lastWrite: this.lastWrite };
      const backup: BackupResult = !this.backupFirst
        ? { taken: false, reason: 'copies are turned off for this store' }
        : onWorker
          ? await backupDatabaseWith(this.db, this.dbPath, options, (sql) => worker.exec(sql))
          : backupDatabase(this.db, this.dbPath, options);
      if (this.closing) throw new Error('the store was closed before its upgrade ran');
      at('migrating');
      const held = this.whileLockHeld('upgrade');
      if (onWorker) {
        try {
          await held(() => worker.migrate());
        } catch (err) {
          // A migration that failed fails here as it would at the start; a worker that stopped mid-way leaves the rest to this connection.
          if (worker.active) throw err;
          await held(() => runMigrations(this.db));
        }
      } else {
        await held(() => runMigrations(this.db));
      }
      this.recordUpgrade(plan, backup);
      await held(() => this.reconcile());
      this.startBackgroundWork();
    } catch (err) {
      at('failed', err instanceof Error ? err.message : String(err));
      throw err;
    }
  }

  /**
   * A start's writes tried again while another connection holds the write
   * lock past BUSY_TIMEOUT_MS: on the adapter's connection, or the
   * migrations on the checkpoint worker's (the upgrade after the start).
   * Each is safe to run again: a migration checks whether it is applied
   * under the write lock it takes, the bookkeeping after them sets what is
   * unset, and the search index is reconciled in one transaction that reads
   * what it repairs under its lock. The log says when the start begins to
   * wait; past START_LOCK_WAIT_MS in all, DatabaseHeldError says why the
   * start stopped and what to do.
   */
  private whileLockHeld(during: 'start' | 'upgrade' = 'start'): <T>(write: () => T | Promise<T>) => Promise<T> {
    const began = performance.now();
    let said = false;
    return async <T>(write: () => T | Promise<T>): Promise<T> => {
      for (let pause = 250; ; pause = Math.min(pause * 2, 2_000)) {
        try {
          return await write();
        } catch (err) {
          if (!isBusyError(err)) throw err;
          const waited = performance.now() - began;
          if (waited + pause >= this.startLockWaitMs) throw new DatabaseHeldError(this.dbPath, waited, err, during);
          if (!said) this.log('warn', `${this.dbPath} is locked by another connection writing it; the start tries again for ${Math.round(this.startLockWaitMs / 1000)} s.`);
          said = true;
          await new Promise((resolve) => setTimeout(resolve, pause));
        }
      }
    };
  }

  private recordUpgrade(plan: MigrationPlan, backup: BackupResult): void {
    this.upgrade = { dbPath: this.dbPath, from: plan.lastWriter, to: PKG_VERSION, applied: plan.pending, floorBefore: plan.floor, floorAfter: plan.floorAfter, backup };
    process.stderr.write(`${upgradeLine(this.upgrade)}\n`);
  }

  /** After the migrations, every start: build, repair or stand down the search index (search-index.ts). The store serves from here. */
  private reconcile(): void {
    this.searchIndex = reconcileAndKeep(this.db, fts5Available(this.db), this.searchIndexWanted);
    if (this.searchIndex === 'ready') this.indexedThrough = this.maxTraceRowid();
    this.readyState = { state: 'ready', since: Date.now() };
  }

  /** The work that runs behind the start, once the file is migrated and reconciled. */
  private startBackgroundWork(): void {
    // The covering index a search's filters read (search-index.ts, CREATE_FILTER_INDEX): at once on a store with no traces, where there is nothing to read; after the start on one with traces.
    if (this.searchIndex !== 'unavailable' && filterIndexMissing(this.db)) {
      if (this.db.prepare('SELECT 1 FROM traces LIMIT 1').get() === undefined) this.db.exec(CREATE_FILTER_INDEX);
      else this.filterIndex = this.createFilterIndex();
    }
    // The indexes the hot reads name (read-paths.ts): built by migration 019 on a store with no traces, after the start on one with traces.
    const missing = readPathsMissing(this.db);
    this.readPathsReady = missing.length === 0;
    if (!this.readPathsReady) this.readPaths = this.buildReadPaths(missing.map((i) => i.sql));
    // Traces stored before the index existed are indexed after the start, not during it.
    if (this.searchIndex === 'building') this.searchBuild = this.buildSearchIndex();
    // Evaluations with no stored risk estimate (written before migration 018, or by an older corpus) get one, behind the start.
    this.riskFill = this.fillRiskEstimates();
    // Turned off: the index this file kept is erased after the start, in steps.
    if (this.searchIndex === 'off' && (retiredRemain(this.db) || searchFilterIndexExists(this.db))) this.searchBuild = this.eraseIndexTurnedOff();
    // No FTS5 here: the index this file kept is forfeited, and its words are erased after the start, in steps (search-index.ts, an index no process here can keep).
    if (this.searchIndex === 'unavailable' && forfeitedRemain(this.db)) this.eraseForfeited();
    // A merge a sweep owed when the last server closed: carried on after the start, too.
    if (this.indexKept && mergeOwed(this.db)) void this.settleOwedMerge();
    // Traces an earlier run, or another process, queued and never indexed.
    if (this.indexKept && queueWaiting(this.db)) this.scheduleIndexing(0, true);
  }

  /**
   * Move WAL checkpoints to a worker thread, at the store's first write
   * (checkpointer.ts); until it is ready, and if it fails, this connection
   * checkpoints as before. A thread that stopped after it was ready is
   * replaced; one that could not start is not tried again.
   */
  private ensureCheckpointer(): void {
    if (this.dbPath === ':memory:' || this.closing) return;
    const stopped = this.checkpointer?.stopped;
    if (stopped === 'no' || stopped === 'before-ready') return;
    try {
      this.checkpointer = new Checkpointer({
        path: this.dbPath,
        driver: this.db.name,
        busyMs: BUSY_TIMEOUT_MS,
        onReady: () => {
          if (!this.closing) this.db.pragma(`wal_autocheckpoint = ${this.tailCheckpointPages}`);
        },
        onFailed: (reason) => {
          if (this.closing) return;
          this.db.pragma(`wal_autocheckpoint = ${AUTOCHECKPOINT_PAGES}`);
          this.log('warn', `WAL checkpoints run on the server's own connection again (${reason}); a write that triggers one waits for it.`);
        },
        warn: (line) => this.log('warn', line),
      });
    } catch (err) {
      this.log('warn', `WAL checkpoints stay on the server's own connection (the checkpoint worker did not start: ${err instanceof Error ? err.message : String(err)}).`);
    }
  }

  async close(): Promise<void> {
    // Background work in progress stops at its next step; each is resumable, and the next start carries on.
    this.closing = true;
    this.markClosing();
    // An upgrade after the start runs to the end of the step it is in: a copy is not followed by the migrations, and a migration is never cut off.
    await this.ready.catch(() => undefined);
    await Promise.all([this.filterIndex, this.readPaths, this.searchBuild, this.merging, this.riskFill, this.forfeitErase, ...this.sweeps]);
    /*
     * The indexer stops at its next step, and what this process queued is
     * indexed now: a short-lived process (iris-eval ingest) leaves nothing
     * on the queue for a server to find. What cannot be indexed now waits
     * for the next start.
     */
    if (this.indexTimer) clearTimeout(this.indexTimer);
    this.indexTimer = undefined;
    await this.indexing;
    if (this.indexKept) {
      try {
        while (indexQueued(this.db, BUILD_BATCH_RANGE[1]) !== null);
      } catch {
        // The next start's indexer takes it.
      }
    }
    // The search thread closes its own connection before this one closes.
    await this.searchWorker?.close();
    this.searchWorker = undefined;
    // A delete still waiting for a reader to finish (eraseFromFile): nothing of this process reads now.
    if (this.eraseRetry) {
      clearInterval(this.eraseRetry);
      this.eraseRetry = undefined;
      await this.truncateCheckpointNow();
    }
    await this.checkpointer?.close();
    this.db.close();
  }

  /**
   * Choose a search's page: on the search worker when this store has one
   * (search-worker-client.ts), else on this connection. A worker that
   * could not start (its thread failed before it could open the file) is
   * no reason to fail the search: it runs here, and the next search tries
   * a worker again.
   */
  private async match(request: MatchRequest): Promise<MatchResult> {
    const result = await this.matchOn({ ...request, indexGeneration: keptIndexGeneration(this.db) });
    if (result.forfeited) this.standDown();
    return result;
  }

  private async matchOn(request: MatchRequest): Promise<MatchResult> {
    if (!this.searchOnWorker || this.closing || this.searchWorkerFailure !== undefined) return matchSearch(this.db, request);
    // The driver this connection ended up with, never the one asked for: a machine that fell back to node:sqlite here would fail to open the native one there.
    this.searchWorker ??= new SearchWorkerClient({ path: this.dbPath, driver: this.db.name === 'node' ? 'node' : 'native', busyTimeoutMs: BUSY_TIMEOUT_MS }, undefined, this.searchWorkerEntry, undefined, (line) => this.log('warn', line));
    try {
      return await this.searchWorker.search(request);
    } catch (err) {
      if (!(err instanceof SearchWorkerUnavailable)) throw err;
      // It will not start on this machine: say so once, and search here from now on.
      this.searchWorkerFailure = err.reason;
      const client = this.searchWorker;
      this.searchWorker = undefined;
      void client.close();
      warnSearchWorkerUnavailable(err.reason);
      return matchSearch(this.db, request);
    }
  }

  /** Where this store's searches run (SearchWorkerStatus): for the health contract and the self-test. */
  searchWorkerStatus(): SearchWorkerStatus {
    if (!this.searchOnWorker) return { status: 'not_used', detail: 'not used: a store in memory searches on the main thread' };
    if (this.searchWorkerFailure !== undefined) return { status: 'unavailable', detail: `unavailable (${this.searchWorkerFailure}), searches run on the main thread` };
    if (this.searchWorker?.isReady()) return { status: 'ready', detail: 'ready: searches run on their own thread' };
    return { status: 'not_started', detail: 'not started: it starts with the first search' };
  }

  /**
   * Resolves when the search index holds every trace (`ready`), or at once
   * with the state when there is nothing to build. Searches never wait for
   * it: until then they read the traces. For tests, the benchmark and any
   * caller that wants to know.
   */
  async whenSearchIndexReady(): Promise<SearchIndexState> {
    const state = await (this.searchBuild ?? Promise.resolve(this.searchIndex));
    if ((state === 'ready' || state === 'building') && !this.closing) {
      await this.indexing;
      await this.drainQueue(Infinity);
    }
    return this.searchIndex;
  }

  /**
   * Index what waits on the queue (#729), after the write that queued it
   * rather than inside it. A write only adds the trace's id to the queue;
   * this writes the index in steps, each under its own write lock and sized
   * to about BUILD_STEP_MS of work, with the event loop free between them.
   * It starts once writes pause for INDEX_IDLE_MS, so a burst of writes is
   * indexed in batches after it, and at once when this process has queued
   * INDEX_BACKLOG_TRACES, so the queue, and what a search has to index
   * before it reads the index, stays that small while writes never pause.
   */
  private scheduleIndexing(queued: number, now = false): void {
    if (this.closing) return;
    this.queuedSinceDrain += queued;
    if (this.indexing) return;
    if (this.indexTimer) clearTimeout(this.indexTimer);
    const start = () => {
      this.indexTimer = undefined;
      this.indexing = this.runIndexer().finally(() => {
        this.indexing = undefined;
      });
    };
    if (now || this.queuedSinceDrain >= INDEX_BACKLOG_TRACES) {
      start();
      return;
    }
    this.indexTimer = setTimeout(start, INDEX_IDLE_MS);
    this.indexTimer.unref?.();
  }

  private async runIndexer(): Promise<void> {
    try {
      // Each step's merges after it, as the build does, so writes that never pause never leave a level for FTS5's own crisis merge.
      while (!this.closing && (await this.indexStep()) !== null) await this.mergeIndexed();
    } catch (err) {
      // Another writer held the lock past busy_timeout, or the file failed: the queue keeps its traces, and the next write, search or start tries again.
      process.stderr.write(`[iris.storage] Indexing queued traces for search stopped (${err instanceof Error ? err.message : String(err)}); they stay queued, and searches index them first.\n`);
    }
  }

  /**
   * One step of the queue indexer (indexQueued), sized to about
   * BUILD_STEP_MS, on a turn of the event loop of its own after the step
   * before it, whoever asked for either: the indexer after writes pause, a
   * search draining the queue, a write held back. Requests run between any
   * two steps, so the event loop is never held longer than one step. The
   * traces it took off the queue, or null when none waited (or the store is
   * closing, whose close indexes the rest).
   */
  private indexStep(): Promise<number | null> {
    return this.indexerStep((): number | null => {
      if (this.closing) return null;
      const started = performance.now();
      const n = this.orStandDown(() => indexQueued(this.db, this.indexBatch), null);
      if (n === null) {
        this.queuedSinceDrain = 0;
        return null;
      }
      const took = performance.now() - started;
      this.indexBatch = nextBuildBatch(this.indexBatch, took);
      this.queuedSinceDrain = Math.max(0, this.queuedSinceDrain - n);
      return n;
    });
  }

  /**
   * Run `work` as the indexer's next step: on a turn of the event loop of
   * its own, after the step before it (indexStep), and never while the
   * checkpoint worker truncates the log, which holds the write lock once
   * its copies are done (a step started then would wait for it with the
   * event loop held, or hold the lock when it asks for it and turn it
   * away).
   */
  private indexerStep<T>(work: () => T): Promise<T> {
    const step = this.indexSteps.then(() => this.turnWithoutTruncate()).then(work);
    this.indexSteps = step.catch(() => undefined);
    return step;
  }

  /** A turn of the event loop of its own, where no TRUNCATE is in progress when it resolves: the work after it runs in that same turn. */
  private async turnWithoutTruncate(): Promise<void> {
    // The covering index built after the start holds the write lock while it is (createFilterIndex): a step waits for it, as the build's do.
    if (this.filterIndex) await this.filterIndex;
    await yieldToRequests();
    while (this.checkpointer?.truncateInProgress) {
      await this.checkpointer.whenTruncated();
      await yieldToRequests();
    }
  }

  /**
   * The merges the queue's steps owe (they write with automerge off,
   * indexQueued), as indexer steps of their own until no level needs one
   * (levelMergeStep). The indexer runs them; a search draining the queue
   * does not, and leaves them to the indexer after it.
   */
  private async mergeIndexed(): Promise<void> {
    while (!this.closing) {
      const written = await this.indexerStep((): number => {
        if (this.closing) return 0;
        const started = performance.now();
        const n = this.orStandDown(() => levelMergeStep(this.db, this.mergePages), 0);
        if (n > 0) this.mergePages = nextStepSize(Math.min(this.mergePages, n), performance.now() - started, MERGE_PAGES_RANGE);
        return n;
      });
      if (written === 0) return;
    }
  }

  /**
   * Index the queue, in steps (indexStep), for up to `budgetMs`: what a
   * search does before it reads the index, so it misses no trace stored
   * before it began. `upTo` is the last trace rowid it must find; traces
   * stored while it drains are indexed by the indexer after it. Whether
   * everything up to there is indexed. The queue this process leaves holds
   * at most INDEX_BACKLOG_TRACES; more waits only when another process
   * queued traces and has not indexed them.
   */
  private async drainQueue(budgetMs: number, upTo = Infinity): Promise<boolean> {
    const deadline = performance.now() + budgetMs;
    const waiting = Number.isFinite(upTo) ? () => queuedUpTo(this.db, upTo) : () => queueWaiting(this.db);
    let stepped = false;
    while (waiting()) {
      // Set aside by another process meanwhile (standDown): nothing to wait for, and the search reads the traces.
      if (!this.indexKept) return true;
      if (this.closing || performance.now() >= deadline) return false;
      await this.indexStep();
      stepped = true;
    }
    // The merges those steps owe, after this search (mergeIndexed).
    if (stepped) this.scheduleIndexing(0, true);
    return true;
  }

  /** Resolves when no background work runs: the build, a merge a sweep owes, a sweep. For tests and the benchmark. */
  async whenIdle(): Promise<void> {
    while (this.filterIndex || this.readPaths || this.searchBuild || this.merging || this.riskFill || this.forfeitErase || this.sweeps.size > 0)
      await Promise.all([this.filterIndex, this.readPaths, this.searchBuild, this.merging, this.riskFill, this.forfeitErase, ...this.sweeps]);
  }

  /**
   * Where the search index is, for health and the self-test: its state,
   * what a search reads now, and how many of the stored traces it holds.
   * The traces are counted only while it is being built; ready, it holds
   * them all.
   */
  async searchStatus(): Promise<SearchIndexStatus> {
    // Read from the file: another process may have set the index aside since this store last used it (indexStillKept).
    if (this.indexKept) this.db.transaction(() => this.indexStillKept())();
    return searchIndexProgress(this.db, this.searchIndex);
  }

  /**
   * Fill the search index from the traces already stored, after the start
   * rather than during it (search-index.ts, installSearchIndex, says why).
   * One step at a time, each under its own write lock and sized to
   * stay under BUILD_STEP_MS from the last step's work and time, yielding
   * to the event loop between steps so requests are answered while it runs. An index
   * retired at the start is erased first, in steps of the same size rule.
   * Another process writing the same file only makes a step wait
   * (busy_timeout); a step that still fails leaves the index building and
   * searches on the scan, and the next start tries again. It says when it
   * starts and when it is done, with the counts and the time.
   */
  private async buildSearchIndex(): Promise<SearchIndexState> {
    await yieldToRequests();
    this.ensureCheckpointer();
    const began = performance.now();
    try {
      const at = searchIndexProgress(this.db, 'building');
      const [total, indexed] = [at.total ?? 0, at.indexed ?? 0];
      const what =
        indexed < total
          ? `indexing ${(total - indexed).toLocaleString('en-US')} of ${total.toLocaleString('en-US')} stored trace(s)`
          : `indexing the Chinese, Japanese and Korean text of ${at.cjk_pending.toLocaleString('en-US')} trace(s)`;
      this.log('info', `Search index: ${at.retired ? 'erasing the previous index, then ' : ''}${what} in the background; until it is done, a search reads the traces (the same results, slower)`);
      // An index retired at the start is erased first (search-index.ts, retiring an index).
      // No write step while an index is built after the start: it holds the write lock, and a step would wait for it on the event loop.
      if (this.filterIndex || this.readPaths) await this.indexesAfterStart();
      await this.eraseRetiredIndex();
      let after = 0;
      let batch = BUILD_BATCH;
      while (!this.closing) {
        await this.beforeWriteStep();
        const started = performance.now();
        const last = indexNextBatch(this.db, after, batch);
        batch = nextBuildBatch(batch, performance.now() - started);
        // The merges that step's writes owe, in steps of their own (search-index.ts, merges out of the build's steps).
        await this.levelMerges();
        if (last === null) {
          // Every trace is in the index: stream the ones queued for CJK, in steps of the same size rule.
          let queued = BUILD_BATCH;
          while (!this.closing) {
            await this.beforeWriteStep();
            const began = performance.now();
            if (indexCjkPending(this.db, queued) === null) break;
            queued = nextBuildBatch(queued, performance.now() - began);
            await this.levelMerges();
            await yieldToRequests();
          }
          if (this.closing) break;
          // Past the end. A purge's VACUUM may have renumbered rowids behind the walk: check, and walk again if so.
          const through = this.maxTraceRowid();
          if (!unindexedRemain(this.db)) {
            this.indexedThrough = through;
            this.searchIndex = 'ready';
            const { total } = searchIndexProgress(this.db, 'building');
            this.log('info', `Search index ready: ${(total ?? 0).toLocaleString('en-US')} trace(s) indexed in ${((performance.now() - began) / 1000).toFixed(1)} s`);
            break;
          }
          after = 0;
        } else {
          after = last;
        }
        await yieldToRequests();
      }
    } catch (err) {
      if (err instanceof IndexForfeitedError) this.standDown();
      else this.log('warn', `Building the trace search index stopped (${err instanceof Error ? err.message : String(err)}); search reads the traces until the next start finishes it.`);
    } finally {
      this.searchBuild = undefined;
    }
    return this.searchIndex;
  }

  /**
   * Create the covering index a search's filters read (search-index.ts,
   * CREATE_FILTER_INDEX), after the start: on the checkpoint worker's
   * connection, so the event loop is free while it reads every trace row,
   * or on this one when the worker cannot run. It holds the write lock
   * meanwhile; the store's own background steps wait for it, and a write a
   * client sends in that moment waits for it too, as it would behind any
   * other writer. Runs even when the store is closing: close() waits for it.
   */
  private async createFilterIndex(): Promise<void> {
    await yieldToRequests();
    const began = performance.now();
    try {
      this.ensureCheckpointer();
      const worker = this.checkpointer;
      if (worker && (await worker.whenStarted()) && worker.active) {
        try {
          await worker.exec(CREATE_FILTER_INDEX);
        } catch {
          // Refused there (the write lock held past the busy timeout, or the worker stopped): here instead, after any TRUNCATE in flight (insertTraces says why).
          while (this.checkpointer?.truncateInProgress) await this.checkpointer.whenTruncated();
          this.db.exec(CREATE_FILTER_INDEX);
        }
      } else {
        while (this.checkpointer?.truncateInProgress) await this.checkpointer.whenTruncated();
        this.db.exec(CREATE_FILTER_INDEX);
      }
      this.log('info', `Search index: the covering index for search filters was built after the start, in ${((performance.now() - began) / 1000).toFixed(1)} s`);
    } catch (err) {
      this.log('warn', `Building the covering index for search filters failed (${err instanceof Error ? err.message : String(err)}); search works without it, more slowly, and the next start tries again.`);
    } finally {
      this.filterIndex = undefined;
    }
  }

  /**
   * Before a background write step: once the log holds STEP_TRUNCATE_PAGES,
   * have the checkpoint worker copy and empty it (TRUNCATE), and wait for
   * that here, off the event loop. Otherwise the adapter's own checkpoint
   * (TAIL_CHECKPOINT_PAGES) lands in one step's commit in every few that
   * rewrite many rows, and holds the event loop with it (checkpointer.ts).
   * Also waits out a TRUNCATE someone else started, which holds the write
   * lock once its copies are done: a step started meanwhile would wait for
   * it in the busy handler, on the event loop, or hold the lock when it
   * asks for it and turn it away. Checked in the turn the step runs in,
   * after its yield: the erasure's retry (eraseFromFile) can start a
   * TRUNCATE between the two.
   */
  private async beforeWriteStep(): Promise<void> {
    // The lock shared with another process (LOCK_SHARE_MS): a gap since the last step as long as a rest counts as one.
    const now = performance.now();
    if (now - this.lastStepEnded >= LOCK_REST_MS) this.sharedSince = now;
    else if (now - this.sharedSince >= LOCK_SHARE_MS && !this.closing) {
      await new Promise((resolve) => setTimeout(resolve, LOCK_REST_MS));
      this.sharedSince = performance.now();
    }
    const worker = this.checkpointer;
    if (worker?.active && !worker.truncateInProgress && worker.logBytes() >= this.stepTruncatePages * this.pageBytes()) void worker.truncate().catch(() => undefined);
    // Checked again after each yield: the erasure's retry can start a TRUNCATE while this waits, and the step must start in the turn that saw none.
    while (this.checkpointer?.truncateInProgress) {
      await this.checkpointer.whenTruncated();
      // The worker's answer arrives as an I/O event: a step run from it would run in the same turn of the event loop as the next one, back to back.
      await yieldToRequests();
    }
    // The step runs in this turn, once this returns, and lets go of the lock with it: the turn's end is the step's.
    setImmediate(() => (this.lastStepEnded = performance.now()));
  }

  /** When the background steps began holding the write lock without a rest, and when the last one ended (beforeWriteStep). */
  private sharedSince = 0;
  private lastStepEnded = Number.NEGATIVE_INFINITY;

  private pageSize: number | undefined;
  /** The file's page size, read once. */
  private pageBytes(): number {
    if (this.pageSize === undefined) {
      const out = this.db.pragma('page_size') as Array<{ page_size: number }> | { page_size: number };
      this.pageSize = Number((Array.isArray(out) ? out[0] : out).page_size);
    }
    return this.pageSize;
  }

  /**
   * Build the indexes the hot reads name, after the start (read-paths.ts):
   * each on the checkpoint worker's connection, one statement at a time so
   * a write can go between them, or on this one when the worker cannot
   * run; then drop the ones they replace. Until all exist the reads run
   * without naming them (pinned). A build that fails leaves the reads so,
   * and the next start tries again. Runs even when the store is closing:
   * close() waits for it.
   */
  private async buildReadPaths(statements: readonly string[]): Promise<void> {
    await yieldToRequests();
    // One writer at a time: the covering index first, when it is being built too.
    if (this.filterIndex) await this.filterIndex;
    const began = performance.now();
    try {
      this.ensureCheckpointer();
      const worker = this.checkpointer;
      const onWorker = worker !== undefined && (await worker.whenStarted()) && worker.active;
      const run = async (sql: string) => {
        if (onWorker) {
          try {
            return await worker.exec(sql);
          } catch {
            // Refused there (the write lock held past the busy timeout, or the worker stopped): here instead.
          }
        }
        // After any TRUNCATE in flight (insertTraces says why).
        while (this.checkpointer?.truncateInProgress) await this.checkpointer.whenTruncated();
        this.db.exec(sql);
      };
      for (const sql of statements) await run(sql);
      this.readPathsReady = true;
      await run(DROP_REPLACED);
      this.log('info', `Storage: the indexes the dashboard and the failure log read were built after the start, in ${((performance.now() - began) / 1000).toFixed(1)} s`);
    } catch (err) {
      this.log('warn', `Building the indexes the dashboard and the failure log read failed (${err instanceof Error ? err.message : String(err)}); those reads work without them, more slowly, and the next start tries again.`);
    } finally {
      this.readPaths = undefined;
    }
  }

  /** Resolves once no index is being built after the start: each holds the write lock while it is. */
  private async indexesAfterStart(): Promise<void> {
    await this.filterIndex;
    await this.readPaths;
  }

  /** Whether the indexes the hot reads name all exist, or are still being built after the start: for health and the self-test. */
  readIndexesState(): 'ready' | 'building' {
    return this.readPathsReady ? 'ready' : 'building';
  }

  /** `INDEXED BY name`, or nothing while that index is still being built after the start (read-paths.ts). */
  private pinned(name: string): string {
    return this.readPathsReady || !READ_PATH_INDEX_NAMES.has(name) ? `INDEXED BY ${name}` : '';
  }

  /** The build's merge-page budget, carried from one round of merges to the next. */
  private mergePages = MERGE_PAGES;

  /** Merge the levels the build's last step filled, in steps, until none needs it (levelMergeStep). */
  private async levelMerges(): Promise<void> {
    while (!this.closing) {
      await yieldToRequests();
      await this.beforeWriteStep();
      const started = performance.now();
      const written = this.orStandDown(() => levelMergeStep(this.db, this.mergePages), 0);
      if (written === 0) return;
      this.mergePages = nextStepSize(Math.min(this.mergePages, written), performance.now() - started, MERGE_PAGES_RANGE);
    }
  }

  /**
   * Store a risk estimate for every evaluation that has none under this
   * build's key version (migration 018 says why it is stored), after the
   * start and never during it. The same steps as the index build: each
   * sized to about STEP_TARGET_MS under one write lock, its commit
   * included, yielding between them. A read never waits for it: an evaluation the
   * fill has not reached is computed on read, as before. A step that fails
   * stops the fill until the next start, which is only slower reads.
   */
  private async fillRiskEstimates(): Promise<void> {
    await yieldToRequests();
    // No write step while an index is built after the start: it holds the write lock, and a step would wait for it on the event loop.
    if (this.filterIndex || this.readPaths) await this.indexesAfterStart();
    try {
      // The rows still to fill, found through idx_eval_results_risk_version: once every row is filled, a start reads nothing.
      const [unversioned, below, above] = RISK_FILL_QUERIES.map((sql) => this.db.prepare(sql));
      const next = (limit: number): Array<Record<string, unknown>> => {
        for (const [query, params] of [[unversioned, [limit]], [below, [RISK_KEY_VERSION, limit]], [above, [RISK_KEY_VERSION, limit]]] as const) {
          const rows = query.all(...params) as Array<Record<string, unknown>>;
          if (rows.length > 0) return rows;
        }
        return [];
      };
      // The verdict's state beside the estimate (migration 021): the row is composed here anyway, and a count then reads the state without composing.
      const store = this.db.prepare('UPDATE eval_results SET risk_estimate = ?, risk_version = ?, verdict_state = COALESCE(?, verdict_state) WHERE rowid = ?');
      let unreadable = 0;
      const step = this.db.transaction((max: number): number => {
        let written = 0;
        while (written < max) {
          const rows = next(max - written);
          if (rows.length === 0) break;
          for (const row of rows) {
            /*
             * A row that cannot be read (provenance that is not JSON) is
             * marked as visited with nothing stored. Left unmarked it was
             * the first row of every later step, so one bad row stopped
             * the fill there on every start and every row after it kept
             * computing its estimate on read.
             */
            let estimate: string | null = null;
            let version: string | null = RISK_KEY_VERSION;
            let state: VerdictState | null = null;
            try {
              const result = this.rowToEvalResult(row);
              [estimate, version] = riskColumns(result);
              state = row.verdict_state == null ? filledState(row, result) : null;
            } catch {
              unreadable += 1;
            }
            store.run(estimate, version, state, row.rid);
            written += 1;
          }
        }
        return written;
      });
      if (next(1).length === 0) return;
      /*
       * Its steps rewrite every row they fill: on a large backlog, without
       * the worker, this connection's own checkpoints land in them. So a
       * fill of RISK_FILL_WORKER_ROWS or more starts the worker and begins
       * once it is up (or could not start, or the store is closing). A small
       * one does neither: a start that has a few rows to fill and nothing to
       * write starts no thread, as before.
       */
      const backlog = RISK_FILL_QUERIES.reduce((n, sql, i) => {
        if (n >= RISK_FILL_WORKER_ROWS) return n;
        const count = `SELECT COUNT(*) AS n FROM (${sql.replace('SELECT rowid AS rid, *', 'SELECT 1')})`;
        const params = i === 0 ? [RISK_FILL_WORKER_ROWS] : [RISK_KEY_VERSION, RISK_FILL_WORKER_ROWS];
        return n + Number((this.db.prepare(count).get(...params) as { n: number }).n);
      }, 0);
      if (backlog >= RISK_FILL_WORKER_ROWS) {
        this.ensureCheckpointer();
        if (this.checkpointer) await Promise.race([this.checkpointer.whenStarted(), this.closingNow]);
        if (this.closing) return;
      }
      let rows = RISK_FILL_ROWS;
      while (!this.closing) {
        await this.beforeWriteStep();
        const started = performance.now();
        // IMMEDIATE: it reads the rows it rewrites, and the write lock is taken before that read.
        const written = step.immediate(rows);
        // Fewer than asked for: none are left.
        if (written < rows) break;
        rows = nextStepSize(written, performance.now() - started, RISK_FILL_ROWS_RANGE);
        await yieldToRequests();
      }
      if (unreadable > 0) this.log('warn', `${unreadable} stored evaluation${unreadable === 1 ? '' : 's'} could not be read while storing risk estimates and ${unreadable === 1 ? 'was' : 'were'} passed over.`);
    } catch (err) {
      this.log('warn', `Storing risk estimates for older evaluations stopped (${err instanceof Error ? err.message : String(err)}); those evaluations compute theirs on read until the next start.`);
    } finally {
      this.riskFill = undefined;
    }
  }

  /** Resolves when the background fill of risk estimates has finished; for tests and the benchmark. */
  whenRiskEstimatesStored(): Promise<void> {
    return this.riskFill ?? Promise.resolve();
  }

  /** Whether this store keeps a search index: FTS5 here and storage.searchIndex on. */
  private get indexKept(): boolean {
    return this.searchIndex === 'ready' || this.searchIndex === 'building';
  }

  /**
   * Whether this store keeps the index, read from the file in the caller's
   * transaction: false, and the store stands down (standDown), once
   * another process has forfeited it (search-index.ts, an index no process
   * here can keep).
   */
  private indexStillKept(): boolean {
    if (!this.indexKept) return false;
    if (indexKeptInFile(this.db)) return true;
    this.standDown();
    return false;
  }

  /** Run an index step: one refused because another process forfeited the index (IndexForfeitedError) stands this store down and gives `otherwise`. */
  private orStandDown<T>(step: () => T, otherwise: T): T {
    try {
      return step();
    } catch (err) {
      if (!(err instanceof IndexForfeitedError)) throw err;
      this.standDown();
      return otherwise;
    }
  }

  /**
   * Another process opened this database with a SQLite that has no FTS5
   * and forfeited the index: this store stops keeping it. Its searches
   * read the traces (the same results, slower, and on a large store one can
   * stop at its time budget, which it says), its writes leave the index
   * alone, what is left of the index is erased in the background, and the
   * next start builds a new one.
   */
  private standDown(): void {
    if (!this.indexKept) return;
    this.searchIndex = 'unavailable';
    this.log('warn', 'Search index: another process opened this database with a SQLite that has no FTS5 and set the index aside, so its words are erased and this server keeps no index until its next start; a search reads the traces (the same results, slower, and on a large store it can stop at its time budget, which the answer says)');
    this.eraseForfeited();
  }

  /**
   * Erase an index no process here keeps, in steps after the start (search-index.ts,
   * eraseForfeitedStep), then checkpoint, so the write-ahead log keeps none
   * of it. One at a time. A store that closes before it ends leaves the rest to the
   * next start, which carries on with or without FTS5.
   */
  private eraseForfeited(): void {
    this.forfeitErase ??= (async (): Promise<void> => {
      await yieldToRequests();
      this.ensureCheckpointer();
      /*
       * Its steps start once the checkpoint thread has: until then a step's
       * commit can run a checkpoint of the write-ahead log on this
       * connection, on the event loop. At 100,000 traces, steps measured
       * at up to 52 ms with no checkpoint in their commit, and one at 574
       * ms with one.
       */
      if (this.checkpointer) await Promise.race([this.checkpointer.whenStarted(), this.closingNow]);
      const began = performance.now();
      try {
        if (this.filterIndex || this.readPaths) await this.indexesAfterStart();
        let rows = ERASE_ROWS;
        let erased = false;
        let outcome: 'erased' | 'done' | 'stopped' = 'erased';
        while (!this.closing) {
          await this.beforeWriteStep();
          const started = performance.now();
          outcome = eraseForfeitedStep(this.db, rows);
          if (outcome !== 'erased') break;
          if (!erased) this.log('info', 'Search index: no process here keeps the index this database holds (this SQLite has no FTS5, or another process\'s has none), so it is being erased in the background; a search reads the traces, and a start with FTS5 builds a new one');
          erased = true;
          rows = nextStepSize(rows, performance.now() - started, ERASE_ROWS_RANGE);
          await yieldToRequests();
        }
        if (!erased || this.closing) return;
        const took = ((performance.now() - began) / 1000).toFixed(1);
        // A start with FTS5 put the index back part way: it retired what was left, and erases it as it builds the new one.
        if (outcome === 'stopped') {
          this.log('info', `Search index: a start with FTS5 put an index back ${took} s into the erasure; what was left of the old one is erased by that start, as it builds the new one`);
          return;
        }
        // The freed pages leave iris.db with the checkpoint; a process reading the file holds them there until its read ends, and the checkpoint is tried again until then (eraseFromFile).
        const cleared = await this.eraseFromFile(true);
        this.log('info', cleared ? `Search index erased in ${took} s` : `Search index erased in ${took} s; a read open on the file holds the freed pages in iris.db until it ends, and they leave it then`);
      } catch (err) {
        this.log('warn', `Erasing the search index stopped (${err instanceof Error ? err.message : String(err)}); the next start carries on.`);
      } finally {
        this.forfeitErase = undefined;
      }
    })();
  }

  /**
   * Make a write of a trace or a span. On a SQLite without FTS5, a process
   * with FTS5 that started on this file since then has put the index's
   * triggers back, and this SQLite cannot run them: the write fails on "no
   * such module" before it changes anything. The index is forfeited again
   * (search-index.ts, an index no process here can keep), and the write is
   * made once more.
   */
  private async writeOrForfeit<T>(write: () => Promise<T>): Promise<T> {
    try {
      return await write();
    } catch (err) {
      if (!this.forfeitAgain(err)) throw err;
      return write();
    }
  }

  /** writeOrForfeit, for a write made in this turn. */
  private writeNowOrForfeit<T>(write: () => T): T {
    try {
      return write();
    } catch (err) {
      if (!this.forfeitAgain(err)) throw err;
      return write();
    }
  }

  /** Whether `err` was this SQLite refusing the index's triggers, which are now dropped again (writeOrForfeit). */
  private forfeitAgain(err: unknown): boolean {
    if (this.searchIndex !== 'unavailable' || !isNoFts5Module(err)) return false;
    this.db.transaction(() => forfeitIndex(this.db)).immediate();
    this.log('warn', "Search index: a process with FTS5 opened this database and put the index back, which this SQLite cannot keep (it has no FTS5), so it is set aside again and its words erased; that process's searches read the traces until its next start");
    this.eraseForfeited();
    return true;
  }

  /** The index a store kept before storage.searchIndex was turned off, erased in steps after the start. */
  private async eraseIndexTurnedOff(): Promise<SearchIndexState> {
    await yieldToRequests();
    this.ensureCheckpointer();
    const began = performance.now();
    try {
      this.log('info', 'Search index: off (storage.searchIndex), so the index this database kept is being erased in the background; a search reads the traces');
      await this.eraseRetiredIndex();
      if (this.closing) return this.searchIndex;
      await yieldToRequests();
      dropSearchFilterIndex(this.db);
      this.log('info', `Search index erased in ${((performance.now() - began) / 1000).toFixed(1)} s`);
    } catch (err) {
      this.log('warn', `Erasing the search index stopped (${err instanceof Error ? err.message : String(err)}); the next start carries on.`);
    } finally {
      this.searchBuild = undefined;
    }
    return this.searchIndex;
  }

  /** Erase the index retired at the start, if there is one, in steps (search-index.ts, retiring an index). */
  private async eraseRetiredIndex(): Promise<void> {
    let rows = ERASE_ROWS;
    let oneStatement = false;
    while (!this.closing && retiredRemain(this.db)) {
      await this.beforeWriteStep();
      const started = performance.now();
      try {
        if (!eraseRetiredStep(this.db, rows, oneStatement)) return;
      } catch (err) {
        if (oneStatement || !isShadowWriteRefused(err)) throw err;
        this.log('warn', "This SQLite connection refuses writes to the search index's own tables, so the previous index is dropped in one statement; requests wait for it.");
        oneStatement = true;
        continue;
      }
      rows = nextStepSize(rows, performance.now() - started, ERASE_ROWS_RANGE);
      await yieldToRequests();
    }
  }

  /**
   * Run the merge a sweep owes to its end, in steps (search-index.ts, the
   * retention sweep). One at a time: a second caller waits for the one in
   * progress, which merges whatever is owed when each step runs.
   *
   * A step is one transaction, so one that throws (a lock another process
   * held past the busy timeout, a full disk) changed nothing and can run
   * again: it is tried MERGE_STEP_ATTEMPTS times, with a pause between,
   * before the merge stops. Resolves with the error that stopped it, or
   * undefined when it ran to its end or the store closed; it never rejects,
   * since close() and whenIdle() wait on it.
   */
  private settleOwedMerge(): Promise<Error | undefined> {
    this.merging ??= (async (): Promise<Error | undefined> => {
      await yieldToRequests();
      this.ensureCheckpointer();
      try {
        if (this.filterIndex || this.readPaths) await this.indexesAfterStart();
        let pages = MERGE_PAGES;
        let failed = 0;
        let padded = 0;
        while (!this.closing) {
          await this.beforeWriteStep();
          const started = performance.now();
          let step: { owed: boolean; written: number; padded: number };
          try {
            step = mergeOwedStep(this.db, pages);
          } catch (err) {
            // Forfeited by another process: nothing is left to merge (standDown), and no attempt again can change that.
            if (err instanceof IndexForfeitedError || ++failed >= MERGE_STEP_ATTEMPTS) throw err;
            await new Promise((resolve) => setTimeout(resolve, MERGE_RETRY_MS * failed));
            continue;
          }
          failed = 0;
          if (!step.owed) break;
          // Each pad makes the next merge one into the oldest segment (search-index.ts, padForOldestMerge), MAX_PADS at most for each of the two indexes: one that does not settle is an error, not a loop.
          if ((padded += step.padded) > 2 * MAX_PADS) throw new Error(`the search index was still not one segment on its last level after ${padded} merges into its oldest`);
          // Sized by what it did: its budget, or less when the merge finished early (the rows it wrote), never a budget it did not use.
          if (step.written > 0) pages = nextStepSize(Math.min(pages, step.written), performance.now() - started, MERGE_PAGES_RANGE);
          await yieldToRequests();
        }
        return undefined;
      } catch (err) {
        if (err instanceof IndexForfeitedError) {
          this.standDown();
          return undefined;
        }
        const error = err instanceof Error ? err : new Error(String(err));
        this.log('warn', `Merging the search index after a retention sweep stopped (${error.message}); the next sweep or start carries it on. Until then the swept traces' words are still in the index's pages, though no search finds them.`);
        return error;
      } finally {
        this.merging = undefined;
      }
    })();
    return this.merging;
  }

  private maxTraceRowid(): number {
    return Number((this.db.prepare('SELECT COALESCE(MAX(rowid), 0) AS m FROM traces').get() as { m: number }).m);
  }

  /*
   * Traces another process stored without indexing them. Every writer from
   * this release on indexes its own inserts in the transaction that stores
   * them, or queues them there for its indexer (#729; a queued trace is not
   * missing: the search indexes the queue first); a trace inserted any other way — by hand, or by a release from
   * before the index — has no docs row, and a search that trusted the index
   * would miss it until the next start rebuilt it (reconcileSearchIndex).
   * Before each search on a ready index, the traces added since the last
   * check are looked for in the index: a lookup of the table's last rowid,
   * and of each new row's id in the docs table's unique index. If any is
   * missing, the index goes back to building, so this search and the next
   * read the traces, and the background build indexes the stragglers.
   */
  private catchUpOtherWriters(): void {
    const max = this.maxTraceRowid();
    if (max <= this.indexedThrough) {
      // Rows deleted from the end, or renumbered by a purge's VACUUM: the mark follows them down.
      this.indexedThrough = max;
      return;
    }
    const missing =
      this.db.prepare(`SELECT 1 FROM traces WHERE rowid > ? AND trace_id NOT IN (SELECT trace_id FROM ${SEARCH_DOCS_TABLE}) AND trace_id NOT IN (SELECT trace_id FROM ${QUEUE_TABLE}) LIMIT 1`).get(this.indexedThrough) !== undefined;
    if (!missing) {
      this.indexedThrough = max;
      return;
    }
    this.searchIndex = 'building';
    this.searchBuild ??= this.buildSearchIndex();
  }

  async insertTrace(tenantId: TenantId, trace: Trace): Promise<void> {
    return this.insertTraces(tenantId, [trace]);
  }

  async insertTraces(tenantId: TenantId, traces: Trace[]): Promise<void> {
    return this.writeOrForfeit(() => this.insertTracesOnce(tenantId, traces));
  }

  /** insertTraces, once (writeOrForfeit). */
  private async insertTracesOnce(tenantId: TenantId, traces: Trace[]): Promise<void> {
    assertTenant(tenantId);
    this.ensureCheckpointer();
    /*
     * After any TRUNCATE in flight on the checkpoint worker, off the event
     * loop, as deleteTrace and the background steps do. A TRUNCATE takes the
     * write lock without waiting, so a write of this connection's that lands
     * in that instant turns it away. Under steady writes it was turned away
     * at every try: with the adapter's own attempt held off by the worker's
     * copy, 8 to 11 of 20 deletes returned with the deleted text still in
     * the file, on both drivers. So every write of this connection waits
     * here, and only a reader or another process can hold a delete's
     * erasure off. Nothing is in flight almost always, and then the write
     * runs at once, in this turn; the check and the write run in the same
     * turn, so nothing can start a TRUNCATE between them.
     */
    while (this.checkpointer?.truncateInProgress) await this.checkpointer.whenTruncated();
    const insertTraceStmt = this.db.prepare(`
      INSERT INTO traces (tenant_id, trace_id, agent_name, framework, input, output, tool_calls, latency_ms, token_usage, cost_usd, metadata, timestamp, tools, tools_hash, run_id, case_key, source, session_id, cost_source, cost_estimate, capture)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `);
    // What each run of a case did, kept small beside it (migration 023): the case-history rules read these rows, never the traces.
    const insertCaseRunStmt = this.db.prepare('INSERT INTO case_runs (trace_id, tenant_id, case_key, agent_name, tools) VALUES (?, ?, ?, ?, ?)');
    // Compiling this insert compiles the six span triggers of the search index: a batch without spans never asks for it.
    const insertSpanStmt = traces.some((t) => t.spans?.length)
      ? this.db.prepare(`
      INSERT INTO spans (tenant_id, span_id, trace_id, parent_span_id, name, kind, status_code, status_message, start_time, end_time, attributes, events)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `)
      : undefined;

    /** Inserts the trace and its spans; whether any of its text could hold CJK (search-index.ts, the CJK stream). */
    const insertOne = (raw: Trace): boolean => {
      /*
       * The cost settled on write. Every door settles it before it stores
       * (so its evaluation reads the same number); this is the backstop for
       * a door that does not, and a no-op on a trace already settled.
       */
      const t = resolveTraceCost(raw);
      const caseKey = resolveCaseKey(t.case_key, t.input);
      // Every value stored as JSON text through the writer, which refuses one nested deeper than the store reads back (stored-depth.ts).
      const json = (value: unknown): string | null => (value ? writeStoredJson(value, t.trace_id) : null);
      const toolCalls = json(t.tool_calls);
      const metadata = json(t.metadata);
      let cjk = mayHoldCjk(t.input) || mayHoldCjk(t.output) || mayHoldCjk(toolCalls) || mayHoldCjk(metadata);
      insertTraceStmt.run(
        tenantId,
        t.trace_id,
        t.agent_name,
        t.framework ?? null,
        t.input ?? null,
        t.output ?? null,
        toolCalls,
        t.latency_ms ?? null,
        json(t.token_usage),
        t.cost_usd ?? null,
        metadata,
        t.timestamp,
        json(t.tools),
        // Derived on write so "same toolset?" is an indexed question rather
        // than a parse of every stored blob. Hashes only what a rule reads.
        toolsHash(t.tools) ?? null,
        t.run_id ?? null,
        /*
         * Derived on write when the caller sent none, so pairing works for
         * a caller who never heard of case keys. Storing it (rather than
         * deriving on read) is what lets a caller who DOES know its case
         * identity overrule the hash — see src/eval/case-key.ts.
         */
        caseKey,
        t.source ?? null,
        t.session_id ?? null,
        t.cost_source ?? null,
        json(t.cost_estimate),
        // Never on a trace the agent logged itself: a record cannot vouch for itself (src/eval/evidence.ts).
        t.source !== 'tool' ? json(t.capture) : null,
      );

      if (t.spans && insertSpanStmt) {
        for (const span of t.spans) {
          const attributes = json(span.attributes);
          const events = json(span.events);
          cjk ||= mayHoldCjk(attributes) || mayHoldCjk(events);
          insertSpanStmt.run(
            tenantId,
            span.span_id,
            t.trace_id,
            span.parent_span_id ?? null,
            span.name,
            span.kind,
            span.status_code,
            span.status_message ?? null,
            span.start_time,
            span.end_time ?? null,
            attributes,
            events,
          );
        }
      }
      if (caseKey !== null) {
        // Derived from the trace as stored, spans included, and never changed after: a trace's calls do not change.
        const run = caseRunOf({ tool_calls: t.tool_calls, spans: t.spans });
        insertCaseRunStmt.run(t.trace_id, tenantId, caseKey, t.agent_name, run.tools === null ? null : JSON.stringify(run.tools));
      }
      return cjk;
    };

    const insertAll = this.db.transaction((batch: Trace[]) => {
      const mayBeCjk = batch.filter((t) => insertOne(t)).map((t) => t.trace_id);
      if (!this.indexStillKept()) return;
      const ids = batch.map((t) => t.trace_id);
      if (batch.length < INDEX_INLINE_MIN) {
        // Queued for the search index in the same transaction, and indexed after it (#729; search-index.ts, the queue).
        enqueueTraces(this.db, ids);
        return;
      }
      // A batch this large is already the batch the indexer would write: indexed here, in the transaction that stores it, after its spans (search-index.ts says why).
      indexInsertedTraces(this.db, tenantId, ids);
      // Only traces whose text could hold CJK are read back and streamed; the rest cost that one check.
      if (mayBeCjk.length > 0) indexCjk(this.db, this.docIds(mayBeCjk));
    });
    insertAll(traces);
    if (this.indexKept && traces.length < INDEX_INLINE_MIN) {
      this.scheduleIndexing(traces.length);
      // Past the bound only while writes outrun the indexer: then this write indexes some of the queue first.
      if (this.queuedSinceDrain > INDEX_BACKLOG_TRACES) await this.holdBackForIndex();
    }
  }

  /**
   * While the queue holds more than INDEX_BACKLOG_TRACES, a write indexes some
   * of it before it returns: writes that outrun the index proceed at its
   * pace, so the queue, and what a search after them indexes first, stays
   * bounded. Never longer than BUSY_TIMEOUT_MS, the wait a write already
   * accepts for a lock.
   */
  private async holdBackForIndex(): Promise<void> {
    const depth = () => Number((this.db.prepare(`SELECT COUNT(*) AS n FROM ${QUEUE_TABLE}`).get() as { n: number }).n);
    const deadline = Date.now() + BUSY_TIMEOUT_MS;
    // Between steps, the requests waiting behind this one run (indexStep).
    while (!this.closing && depth() > INDEX_BACKLOG_TRACES && Date.now() < deadline) if ((await this.indexStep()) === null) break;
  }

  async getTrace(tenantId: TenantId, traceId: string): Promise<Trace | null> {
    assertTenant(tenantId);
    const row = this.db
      .prepare('SELECT * FROM traces WHERE tenant_id = ? AND trace_id = ?')
      .get(tenantId, traceId) as Record<string, unknown> | undefined;
    if (!row) return null;
    return this.rowToTrace(row);
  }

  async updateTraceMetadata(tenantId: TenantId, traceId: string, patch: Record<string, unknown>): Promise<boolean> {
    return this.writeOrForfeit(() => this.updateTraceMetadataOnce(tenantId, traceId, patch));
  }

  /** updateTraceMetadata, once (writeOrForfeit). */
  private async updateTraceMetadataOnce(tenantId: TenantId, traceId: string, patch: Record<string, unknown>): Promise<boolean> {
    assertTenant(tenantId);
    this.ensureCheckpointer();
    // After any TRUNCATE in flight (insertTraces says why).
    while (this.checkpointer?.truncateInProgress) await this.checkpointer.whenTruncated();
    // Read-then-write under IMMEDIATE, so a concurrent writer waits instead of failing the snapshot.
    const write = this.db.transaction((): boolean => {
      const row = this.db.prepare('SELECT metadata FROM traces WHERE tenant_id = ? AND trace_id = ?').get(tenantId, traceId) as { metadata?: string | null } | undefined;
      if (!row) return false;
      // Read and written through the store's reader and writer (stored-depth.ts): metadata nested too deep to read back is refused by name, and nothing is written.
      const current = row.metadata ? (readStoredJson(row.metadata, traceId) as Record<string, unknown>) : {};
      this.db.prepare('UPDATE traces SET metadata = ? WHERE tenant_id = ? AND trace_id = ?').run(writeStoredJson({ ...current, ...patch }, traceId), tenantId, traceId);
      this.streamCjkQueued(traceId);
      return true;
    });
    return write.immediate();
  }

  async queryTraces(tenantId: TenantId, options: TraceQueryOptions): Promise<TraceQueryResult> {
    assertTenant(tenantId);
    if (byScore(options.filter)) await this.finished.look();
    const plan = this.planTraceQuery(tenantId, options);
    if (plan.search) {
      return await this.searchTraces(tenantId, plan.search, plan);
    }
    const { whereClause, params, sortBy, sortOrder, limit, offset } = plan;
    const { countIndex, pageIndex } = traceIndexes(options.filter);
    const countRow = this.db
      .prepare(`SELECT COUNT(*) as count FROM traces ${this.pinned(countIndex)} ${whereClause}`)
      .get(...params) as { count: number };

    const rows = this.db
      .prepare(`SELECT * FROM traces ${this.pinned(pageIndex)} ${whereClause} ORDER BY ${sortBy} ${sortOrder} LIMIT ? OFFSET ?`)
      .all(...params, limit, offset) as Array<Record<string, unknown>>;

    const page = this.readTraceRows(rows);
    return {
      traces: rows.flatMap((row) => page.traces.get(row.trace_id as string) ?? []),
      total: countRow.count,
      limit,
      offset,
      ...(page.heldBack.length > 0 ? { held_back: page.heldBack } : {}),
    };
  }

  /**
   * Every trace a query matches, in the order its pages show them, a batch
   * at a time: the trace, its spans and its evaluations — what
   * GET /api/v1/traces/:id answers for one. The dashboard's export streams
   * from this.
   *
   * Memory is bounded by the batch, not by the store, and the generator
   * yields to the event loop before every batch so the server keeps
   * answering while an export runs. No statement stays open across a
   * yield (better-sqlite3 refuses other statements on a connection while
   * one iterates), so each batch is its own read:
   *
   *   - In time order (the list's default, and every export the dashboard
   *     makes without a search), the ids come a batch at a time by keyset
   *     on (timestamp, rowid), through the index the list's page reads
   *     (traceIndexes): an index range per batch, nothing held between
   *     batches.
   *   - Ranked by a search, the order is only known once every match is
   *     scored: the search is matched as the list's is (on the search
   *     worker when the store has one), with no time budget and no
   *     snippets, and the rows are then read a batch at a time.
   *   - Sorted by latency or cost, the ids are read in one statement first,
   *     then the rows a batch at a time.
   *
   * Either way the export's membership is fixed when it starts: a trace
   * stored after that is not included (the keyset read is bounded by the
   * largest rowid at the start), and one deleted part-way is skipped.
   */
  async *exportTraces(tenantId: TenantId, options: TraceExportOptions, batchSize = EXPORT_BATCH): AsyncGenerator<TraceRecord[]> {
    assertTenant(tenantId);
    if (byScore(options.filter)) await this.finished.look();
    const plan = this.planTraceQuery(tenantId, { ...options, limit: Infinity, offset: 0 });
    const { pageIndex } = traceIndexes(options.filter);
    let pages: Generator<string[]>;
    if (plan.search) {
      if (this.searchIndex === 'ready') this.catchUpOtherWriters();
      const index: 'fts5' | 'scan' = this.searchIndex === 'ready' ? 'fts5' : 'scan';
      // Traces stored a moment ago wait on the queue (#729): every one of them first, however long it takes, as the search below.
      if (index === 'fts5') {
        const upTo = this.maxTraceRowid();
        if (queuedUpTo(this.db, upTo) && !(await this.drainQueue(Infinity, upTo))) throw new Error('The store closed before the export started; try again.');
      }
      // Every match, however long it takes: an export that stopped at the list's budget would be a cut-off file.
      const { pageIds, complete } = await this.match({ tenantId, parsed: plan.search, plan, index, budgetMs: Infinity, snippets: false });
      // A search thread that failed answers as stopped with nothing read: an error here, never an empty or partial file.
      if (!complete) throw new Error('The search stopped before it read every match, so the export was not started; try again.');
      pages = chunks(pageIds, batchSize);
    } else if (plan.sortBy !== 'timestamp') {
      pages = chunks(
        (this.db
          .prepare(`SELECT trace_id FROM traces ${this.pinned(pageIndex)} ${plan.whereClause} ORDER BY ${plan.sortBy} ${plan.sortOrder}, rowid ${plan.sortOrder}`)
          .all(...plan.params) as Array<{ trace_id: string }>).map((r) => r.trace_id),
        batchSize,
      );
    } else {
      pages = this.keysetIds(`traces ${this.pinned(pageIndex)}`, 'traces', 'trace_id', 'timestamp', plan.whereClause, plan.params, plan.sortOrder, batchSize);
    }

    for (;;) {
      // Before every batch, the first included: whatever read came before was synchronous.
      await yieldToRequests();
      const next = pages.next();
      if (next.done) return;
      const chunk = next.value;
      const marks = chunk.map(() => '?').join(', ');
      // By primary key, named: a few hundred bound ids otherwise tempt the planner onto a (tenant_id, ...) index, which reads the whole tenant per batch.
      const rows = this.db
        .prepare(`SELECT * FROM traces INDEXED BY sqlite_autoindex_traces_1 WHERE tenant_id = ? AND trace_id IN (${marks})`)
        .all(tenantId, ...chunk) as Array<Record<string, unknown>>;
      const { traces, heldBack: held } = this.readTraceRows(rows);
      const heldBy = new Map(held.map((h) => [h.trace_id, h]));
      const spans = new Map<string, Span[]>();
      const spanRows = this.db
        .prepare(`SELECT * FROM spans INDEXED BY idx_spans_tenant_trace WHERE tenant_id = ? AND trace_id IN (${marks}) ORDER BY trace_id, start_time`)
        .all(tenantId, ...chunk) as Array<Record<string, unknown>>;
      for (const row of spanRows) {
        const traceId = row.trace_id as string;
        const trace = traces.get(traceId);
        if (!trace) continue;
        let span: Span;
        try {
          span = this.rowToSpan(row);
        } catch (err) {
          // A span nested too deep to read back holds its trace back, as the trace's own columns would.
          if (!(err instanceof StoredValueTooDeepError)) throw err;
          traces.delete(traceId);
          spans.delete(traceId);
          heldBy.set(traceId, heldBack({ trace_id: traceId, agent_name: trace.agent_name, timestamp: trace.timestamp }, err));
          continue;
        }
        const list = spans.get(traceId);
        if (list) list.push(span);
        else spans.set(traceId, [span]);
      }
      const evals = await this.getEvalsByTraceIds(tenantId, chunk);
      /*
       * Each trace in its place. One held back is reported to onHeldBack at
       * its place in the order: the traces before it are yielded first, so
       * a reader that writes a note for it in between (withHeldBackNotes,
       * export/format.ts) keeps the export's order.
       */
      let batch: TraceRecord[] = [];
      for (const id of chunk) {
        const trace = traces.get(id);
        if (trace) {
          batch.push({ trace, spans: spans.get(id) ?? [], evals: evals.get(id) ?? [] });
          continue;
        }
        const note = heldBy.get(id);
        if (note === undefined || options.onHeldBack === undefined) continue;
        if (batch.length > 0) {
          yield batch;
          batch = [];
        }
        options.onHeldBack(note);
      }
      if (batch.length > 0) yield batch;
    }
  }

  /**
   * The ids a filter admits, ordered by a NOT NULL column with rowid
   * breaking ties, `size` at a time: each read starts after the previous
   * one's last (column, rowid), so it is an index range however deep into
   * the store the export has got. `from` names the table and the index to
   * walk. Bounded by the largest rowid when it starts, so rows written
   * meanwhile are not picked up.
   */
  private *keysetIds(
    from: string,
    table: 'traces' | 'eval_results',
    idColumn: 'trace_id' | 'id',
    column: 'timestamp' | 'created_at',
    whereClause: string,
    params: unknown[],
    sortOrder: string,
    size: number,
  ): Generator<string[]> {
    const ceiling = Number((this.db.prepare(`SELECT MAX(rowid) AS m FROM ${table}`).get() as { m: number | null }).m ?? 0);
    const desc = sortOrder === 'desc';
    const [edge, strict] = desc ? ['<=', '<'] : ['>=', '>'];
    const dir = desc ? 'DESC' : 'ASC';
    let last: { key: string; rowid: number } | undefined;
    for (;;) {
      const after = last ? ` AND ${column} ${edge} ? AND (${column} ${strict} ? OR rowid ${strict} ?)` : '';
      const rows = this.db
        .prepare(`SELECT rowid AS rid, ${idColumn} AS id, ${column} AS k FROM ${from} ${whereClause} AND rowid <= ?${after} ORDER BY ${column} ${dir}, rowid ${dir} LIMIT ?`)
        .all(...params, ceiling, ...(last ? [last.key, last.key, last.rowid] : []), size) as Array<{ rid: number; id: string; k: string }>;
      if (rows.length === 0) return;
      yield rows.map((r) => r.id);
      if (rows.length < size) return;
      const tail = rows[rows.length - 1];
      last = { key: tail.k, rowid: Number(tail.rid) };
    }
  }

  /**
   * A query's filters as SQL, its search parsed and its order checked —
   * shared by the page (queryTraces) and the export (exportTraces), so the
   * two cannot disagree about which traces a filter admits or in what order.
   */
  private planTraceQuery(tenantId: TenantId, options: TraceQueryOptions): SearchPlan & { search?: ParsedSearch } {
    const conditions: string[] = ['tenant_id = ?'];
    const params: unknown[] = [tenantId];
    const filter = options.filter;

    if (filter?.agent_name) {
      conditions.push('agent_name = ?');
      params.push(filter.agent_name);
    }
    if (filter?.framework) {
      conditions.push('framework = ?');
      params.push(filter.framework);
    }
    if (filter?.session_id !== undefined) {
      conditions.push('session_id = ?');
      params.push(filter?.session_id);
    }
    if (filter?.since) {
      conditions.push('timestamp >= ?');
      params.push(filter.since);
    }
    if (filter?.until) {
      conditions.push('timestamp <= ?');
      params.push(filter.until);
    }
    if (filter?.min_score !== undefined || filter?.max_score !== undefined) {
      /*
       * Both bounds apply to the LATEST eval per trace (created_at DESC,
       * rowid breaking ties within the same millisecond) — the semantics
       * the get_traces description promises. These used to be two
       * INDEPENDENT EXISTS subqueries, so a trace with evals at 0.95 and
       * 0.05 matched min_score=0.4 + max_score=0.6: each bound was
       * satisfied by a different eval even though no single eval — let
       * alone the latest — was in range (#332).
       *
       * The latest eval is found through the (tenant, trace) index, named
       * (#711): left to the planner, it walked the tenant's evaluations by
       * time for every trace, to skip a sort of the one or two a trace has
       * — more than 20 s for one page at 100,000 evaluated traces. A verdict
       * that finished another is placed as that one is (standingFirst); in
       * a store where none did, which is most, each is placed by its own
       * date, and the index alone orders them.
       */
      const scoreBounds: string[] = [];
      if (filter.min_score !== undefined) {
        scoreBounds.push('e.score >= ?');
      }
      if (filter.max_score !== undefined) {
        scoreBounds.push('e.score <= ?');
      }
      conditions.push(
        'EXISTS (SELECT 1 FROM eval_results e WHERE e.rowid = ' +
          '(SELECT e2.rowid FROM eval_results e2 INDEXED BY idx_eval_results_tenant_trace WHERE e2.tenant_id = traces.tenant_id AND e2.trace_id = traces.trace_id ' +
          (this.finished.now().holds(tenantId)
            ? `ORDER BY ${placedAt('e2')} DESC, ` +
              `CASE WHEN instr(e2.provenance, '${FINISHES_AS_STORED}') > 0 THEN COALESCE((SELECT f.rowid FROM eval_results f WHERE f.id = json_extract(e2.provenance, '$.finishes.evalId')), e2.rowid) ELSE e2.rowid END DESC, e2.rowid DESC LIMIT 1) `
            : 'ORDER BY e2.created_at DESC, e2.rowid DESC LIMIT 1) ') +
          `AND ${scoreBounds.join(' AND ')})`,
      );
      if (filter.min_score !== undefined) params.push(filter.min_score);
      if (filter.max_score !== undefined) params.push(filter.max_score);
    }

    const whereClause = `WHERE ${conditions.join(' AND ')}`;
    const search = options.search !== undefined && options.search.trim() !== '' ? parseSearch(options.search) : undefined;
    // Both request paths refuse these first, with the same words; this keeps any other caller to the same limits.
    const refused = search ? searchRefusal(search) : undefined;
    if (refused !== undefined) throw new Error(`Invalid search: ${refused}`);
    // A search is ranked by relevance unless the caller chose an order.
    const sortBy = options.sort_by ?? (search ? 'relevance' : 'timestamp');
    const sortOrder = options.sort_order ?? 'desc';

    if (sortBy === 'relevance' ? !search : !ALLOWED_SORT_COLUMNS.has(sortBy)) {
      throw new Error(
        sortBy === 'relevance'
          ? 'Invalid sort column: relevance ranks a search, and this query has none (pass a search, or sort by timestamp, latency_ms or cost_usd)'
          : `Invalid sort column: ${sortBy} (allowed: ${[...ALLOWED_SORT_COLUMNS].join(', ')}, and relevance with a search)`,
      );
    }
    if (!ALLOWED_SORT_ORDERS.has(sortOrder)) {
      throw new Error(`Invalid sort order: ${sortOrder} (allowed: ${[...ALLOWED_SORT_ORDERS].join(', ')})`);
    }
    return {
      whereClause,
      params,
      filtered: conditions.length > 1,
      sortBy,
      sortOrder,
      limit: options.limit ?? 50,
      offset: options.offset ?? 0,
      ...(search ? { search } : {}),
    };

  }

  /**
   * The search half of queryTraces (#7). The filters are the same WHERE
   * clause, applied to the traces the search matched; the match itself is
   * the FTS5 index when this SQLite has it and a read of the traces when it
   * does not. Either way the page is chosen from trace ids first and the
   * full rows are read for that page only, so a query that matches most of
   * the store sorts ids and scores, not every input and output. Choosing
   * the page (search-match.ts) runs on the search worker; what is left
   * here, reading the page's rows and building their snippets, costs what
   * the page does, not what the store does.
   */
  private async searchTraces(tenantId: TenantId, parsed: ParsedSearch, q: SearchPlan): Promise<TraceQueryResult> {
    if (this.searchIndex === 'ready') this.catchUpOtherWriters();
    let index: 'fts5' | 'scan' = this.searchIndex === 'ready' ? 'fts5' : 'scan';
    let complete = true;
    const info = (): TraceSearchInfo => ({
      terms: parsed.terms.map(describeTerm),
      index,
      complete,
      ...(complete ? {} : { budget_ms: this.searchBudgetMs }),
      ...(parsed.ignored ? { ignored: parsed.ignored } : {}),
    });
    if (parsed.terms.length === 0) return { traces: [], total: 0, limit: q.limit, offset: q.offset, search: info() };

    let total: number;
    let pageIds: string[];

    /*
     * Traces stored a moment ago wait on the queue: index them before the
     * index is read, so the search misses none (#729). In steps, with other
     * requests answered between them, for at most the search's own budget;
     * with nothing queued it goes straight on, in the same turn of the
     * event loop.
     */
    const upTo = index === 'fts5' ? this.maxTraceRowid() : 0;
    const drained = index !== 'fts5' || !queuedUpTo(this.db, upTo) || (await this.drainQueue(this.searchBudgetMs, upTo));
    let matches: Array<TraceMatch | null>;
    const found = await this.match({ tenantId, parsed, plan: q, index, budgetMs: this.searchBudgetMs });
    ({ total, pageIds, matches, complete } = found);
    // Sent to an index another process set aside meanwhile: the traces were read (search-match.ts).
    if (found.forfeited) index = 'scan';
    // What another process queued and this search could not index in time is not in the answer, and the answer says so.
    if (!drained) complete = false;

    // The snippets came with the page (search-match.ts builds them where it chose it); only the rows are read here.
    const rows =
      pageIds.length > 0
        ? (this.db
            .prepare(`SELECT * FROM traces WHERE tenant_id = ? AND trace_id IN (${pageIds.map(() => '?').join(', ')})`)
            .all(tenantId, ...pageIds) as Array<Record<string, unknown>>)
        : [];
    const page = this.readTraceRows(rows);
    const traces = pageIds.flatMap((id, i) => {
      const trace = page.traces.get(id);
      if (!trace) return [];
      const match = matches[i];
      return [match ? { ...trace, match } : trace];
    });
    // In page order, as the traces are.
    const held = pageIds.flatMap((id) => page.heldBack.filter((h) => h.trace_id === id));
    return { traces, total, limit: q.limit, offset: q.offset, search: info(), ...(held.length > 0 ? { held_back: held } : {}) };
  }

  async insertSpan(tenantId: TenantId, span: Span): Promise<void> {
    return this.writeOrForfeit(() => this.insertSpanOnce(tenantId, span));
  }

  /** insertSpan, once (writeOrForfeit). */
  private async insertSpanOnce(tenantId: TenantId, span: Span): Promise<void> {
    assertTenant(tenantId);
    this.ensureCheckpointer();
    // After any TRUNCATE in flight (insertTraces says why).
    while (this.checkpointer?.truncateInProgress) await this.checkpointer.whenTruncated();
    const insert = this.db.prepare(`
      INSERT INTO spans (tenant_id, span_id, trace_id, parent_span_id, name, kind, status_code, status_message, start_time, end_time, attributes, events)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `);
    this.db.transaction(() => {
      // A span added to a trace already in the search index re-indexes it, by trigger (search-index.ts).
      insert.run(
        tenantId,
        span.span_id,
        span.trace_id,
        span.parent_span_id ?? null,
        span.name,
        span.kind,
        span.status_code,
        span.status_message ?? null,
        span.start_time,
        span.end_time ?? null,
        span.attributes ? writeStoredJson(span.attributes, span.trace_id) : null,
        span.events ? writeStoredJson(span.events, span.trace_id) : null,
      );
      this.streamCjkQueued(span.trace_id);
    })();
  }

  /** The search index's doc ids of these traces. */
  private docIds(traceIds: readonly string[]): number[] {
    const out: number[] = [];
    for (let i = 0; i < traceIds.length; i += 500) {
      const chunk = traceIds.slice(i, i + 500);
      const rows = this.db.prepare(`SELECT doc_id FROM ${SEARCH_DOCS_TABLE} WHERE trace_id IN (${chunk.map(() => '?').join(', ')})`).all(...chunk) as Array<{ doc_id: number }>;
      for (const r of rows) out.push(Number(r.doc_id));
    }
    return out;
  }

  /** A write of the adapter's own queued the trace for its CJK stream (by trigger): stream it now, in the caller's transaction. */
  private streamCjkQueued(traceId: string): void {
    if (!this.indexStillKept()) return;
    const queued = this.db.prepare(`SELECT p.doc_id FROM ${CJK_PENDING_TABLE} p JOIN ${SEARCH_DOCS_TABLE} d ON d.doc_id = p.doc_id WHERE d.trace_id = ?`).get(traceId) as { doc_id: number } | undefined;
    if (queued) indexCjk(this.db, [Number(queued.doc_id)]);
  }

  async getSpansByTraceId(tenantId: TenantId, traceId: string): Promise<Span[]> {
    assertTenant(tenantId);
    const rows = this.db
      .prepare('SELECT * FROM spans WHERE tenant_id = ? AND trace_id = ? ORDER BY start_time')
      .all(tenantId, traceId) as Array<Record<string, unknown>>;
    return rows.map((row) => this.rowToSpan(row));
  }

  async insertEvalResult(tenantId: TenantId, result: EvalResult): Promise<void> {
    assertTenant(tenantId);
    this.ensureCheckpointer();
    // After any TRUNCATE in flight (insertTraces says why).
    while (this.checkpointer?.truncateInProgress) await this.checkpointer.whenTruncated();
    this.writeEvalResult(tenantId, result);
    this.tellEvalListeners(tenantId, result);
  }

  /**
   * One transaction reads the latest verdict and writes this one, so of two
   * calls that finish one verdict at once, in one process or in two, the
   * later adds nothing over what the first has written: without it a verdict
   * the first had finished could stand behind one still left unfinished.
   */
  async insertEvalResultAfter(tenantId: TenantId, result: EvalResult & { trace_id: string }, after: string | null): Promise<WrittenAfter> {
    assertTenant(tenantId);
    this.ensureCheckpointer();
    // After any TRUNCATE in flight (insertTraces says why).
    while (this.checkpointer?.truncateInProgress) await this.checkpointer.whenTruncated();
    const write = this.db.transaction((): WrittenAfter => {
      const own = (this.db.prepare('SELECT run_id FROM traces WHERE tenant_id = ? AND trace_id = ?').get(tenantId, result.trace_id) as { run_id: string | null } | undefined)?.run_id ?? null;
      const latest = this.db
        .prepare(
          `SELECT e.id AS id FROM eval_results e INDEXED BY idx_eval_results_tenant_trace
            WHERE e.tenant_id = ? AND e.trace_id = ? AND COALESCE(e.run_id, ?) IS ?
            ORDER BY ${standingFirst('e')} LIMIT 1`,
        )
        .get(tenantId, result.trace_id, own, result.run_id ?? own) as { id: string } | undefined;
      if ((latest?.id ?? null) !== after) return { written: false, latest: latest?.id ?? null };
      this.writeEvalResult(tenantId, result);
      return { written: true };
    });
    const outcome = write.immediate();
    if (outcome.written) this.tellEvalListeners(tenantId, result);
    return outcome;
  }

  /** The row itself, inside whatever transaction the caller holds. */
  private writeEvalResult(tenantId: TenantId, result: EvalResult): void {
    /*
     * created_at is written EXPLICITLY as ISO-8601. Leaving it to the
     * column DEFAULT (datetime('now')) stored "2026-08-09 15:00:00", which
     * every period query then compared as a string against a JS
     * toISOString() boundary — and ' ' sorts before 'T', so any eval whose
     * calendar date matched the boundary's date was dropped from the
     * window. Migration 005 rewrites rows written before this line existed.
     */
    /*
     * critical_failures is PERSISTED (migration 006) because the veto is a
     * verdict, not a presentation detail. It used to live only in the live
     * tool response, so the moment an evaluation was stored a vetoed eval
     * became indistinguishable from one that merely scored below threshold —
     * no surface could filter, count, or explain the release's flagship
     * behaviour. NULL when nothing vetoed.
     */
    /*
     * Provenance (migration 007) is the part of the receipt a row cannot
     * reconstruct: the release, the ruleset and config hashes, the threshold.
     * verdict / coverage / critical_skipped are derived on every read from
     * rule_results plus that threshold, so they are not columns.
     */
    this.db.prepare(`
      INSERT INTO eval_results (tenant_id, id, trace_id, eval_type, output_text, expected_text, score, passed, rule_results, suggestions, rules_evaluated, rules_skipped, insufficient_data, critical_failures, created_at, provenance, engine_version, ruleset_hash, config_hash, threshold, eval_cost_usd, eval_tokens, run_id, risk_estimate, risk_version, reference_trace_id, verdict_state)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(
      tenantId,
      result.id,
      result.trace_id ?? null,
      result.eval_type,
      this.storedOutputText(tenantId, result),
      result.expected_text ?? null,
      result.score,
      result.passed ? 1 : 0,
      JSON.stringify(result.rule_results),
      // The `suggestions` column outlived the field (0.16.0 removed it for
      // interpretations[]). It is written as an empty array rather than
      // dropped so a database this version writes still opens — and reads
      // back without a crash — on 0.15.0, which parses this column.
      '[]',
      result.rules_evaluated ?? null,
      result.rules_skipped ?? null,
      result.insufficient_data ? 1 : 0,
      result.critical_failures?.length ? JSON.stringify(result.critical_failures) : null,
      /*
       * EvalResult has declared `created_at` since the type existed and this
       * insert discarded it, so an imported or backdated evaluation silently
       * became "now" — the same accepted-and-dropped shape as log_trace's
       * tools catalogue. Honoured when supplied, and still defaulted to now,
       * which is what every caller in this package relies on.
       */
      result.created_at ?? new Date().toISOString(),
      result.provenance ? JSON.stringify(result.provenance) : null,
      result.provenance?.irisVersion ?? null,
      result.provenance?.rulesetHash ?? null,
      result.provenance?.configHash ?? null,
      result.provenance?.thresholds.default ?? null,
      result.eval_cost_usd ?? null,
      result.eval_tokens ?? null,
      // Set only by a re-evaluation. Left null, the evaluation belongs to
      // whatever run its trace does — which is right for every normal call.
      result.run_id ?? null,
      // The risk estimate the verdict was composed from, so reading the row back does not run the draws again (migration 018).
      ...riskColumns(result),
      // The trace it was made beside, when it is not that trace's verdict (migration 020). Never both: a row is one or the other.
      result.trace_id ? null : (result.reference_trace_id ?? null),
      // Which of the three states the caller was given (migration 021).
      stateColumn(result),
    );
  }

  /** The row is durable; tell whoever asked. A listener's failure is its own. */
  private tellEvalListeners(tenantId: TenantId, result: EvalResult): void {
    for (const listener of this.evalListeners) {
      try {
        listener(tenantId, result);
      } catch {
        /* never the write's problem */
      }
    }
  }

  /*
   * Every evaluation about a trace: its verdicts (`trace_id`) and the ones
   * made beside it (`reference_trace_id`, migration 020), newest first. Two
   * reads, one per index, rather than an OR the planner would answer with a
   * scan. A caller that wants the trace's VERDICT takes the first row that
   * carries `trace_id` (verdictOfRecord, eval/of-record.ts), never `[0]`. A
   * verdict that finished another stands in its place (inPlace).
   */
  async getEvalsByTraceId(tenantId: TenantId, traceId: string): Promise<EvalResult[]> {
    assertTenant(tenantId);
    const rows = this.db
      .prepare('SELECT * FROM eval_results WHERE tenant_id = ? AND trace_id = ? ORDER BY created_at DESC')
      .all(tenantId, traceId) as Array<Record<string, unknown>>;
    const beside = this.db
      .prepare('SELECT * FROM eval_results WHERE tenant_id = ? AND reference_trace_id = ? ORDER BY created_at DESC')
      .all(tenantId, traceId) as Array<Record<string, unknown>>;
    const all = [...rows, ...beside].map((row) => this.rowToEvalResult(row));
    return [...inPlace(beside.length === 0 ? all : all.sort(newestFirst), placeOfResult)];
  }

  async getEvalsByTraceIds(tenantId: TenantId, traceIds: readonly string[]): Promise<Map<string, EvalResult[]>> {
    assertTenant(tenantId);
    const out = new Map<string, EvalResult[]>();
    // SQLite binds at most 32766 variables; a page is at most a few hundred ids, chunked anyway.
    const CHUNK = 500;
    const ids = [...new Set(traceIds)];
    for (let i = 0; i < ids.length; i += CHUNK) {
      const chunk = ids.slice(i, i + CHUNK);
      const marks = chunk.map(() => '?').join(', ');
      const rows = this.db
        // Named, as the export's other batch reads are: the planner chooses this index today, and nothing else would hold it there.
        .prepare(`SELECT * FROM eval_results INDEXED BY idx_eval_results_tenant_trace WHERE tenant_id = ? AND trace_id IN (${marks}) ORDER BY trace_id, created_at DESC`)
        .all(tenantId, ...chunk) as Array<Record<string, unknown>>;
      for (const row of rows) {
        const result = this.rowToEvalResult(row);
        const key = result.trace_id ?? '';
        const list = out.get(key);
        if (list) list.push(result);
        else out.set(key, [result]);
      }
      // The evaluations made beside these traces (migration 020), merged into each list in time order.
      const beside = this.db
        .prepare(`SELECT * FROM eval_results WHERE tenant_id = ? AND reference_trace_id IN (${marks}) ORDER BY reference_trace_id, created_at DESC`)
        .all(tenantId, ...chunk) as Array<Record<string, unknown>>;
      const touched = new Set<string>();
      for (const row of beside) {
        const result = this.rowToEvalResult(row);
        const key = result.reference_trace_id ?? '';
        const list = out.get(key);
        if (list) list.push(result);
        else out.set(key, [result]);
        touched.add(key);
      }
      for (const key of touched) out.get(key)!.sort(newestFirst);
    }
    for (const [key, list] of out) out.set(key, [...inPlace(list, placeOfResult)]);
    return out;
  }

  /**
   * Every evaluation in a run, one per trace, newest first.
   *
   * A trace can be evaluated more than once — re-run the rules and there
   * are two rows for one execution. Counting both would double a case and
   * quietly weight it twice in a pass rate, so this keeps the MOST RECENT
   * evaluation per trace and says how many it collapsed. That number is
   * reported rather than hidden: a run whose traces were each evaluated
   * three times is a run somebody re-ran, and a reader comparing it to
   * another should know.
   *
   * The run of an evaluation is `eval_results.run_id` when set, and the
   * run of its TRACE otherwise. Both exist for a reason: an ordinary
   * evaluation belongs to whatever batch its execution belonged to, and
   * deriving that from the trace keeps one source of truth. A
   * RE-EVALUATION belongs to a batch its trace never saw, and that is the
   * case the column exists for.
   */
  /**
   * Register (or update) a run. Only the two facts that cannot be derived
   * are written: the caller's label and, for a re-evaluation, what it re-ran.
   * Everything else a reader wants about a run is counted from its rows.
   */
  async upsertRun(
    tenantId: TenantId,
    run: { runId: string; label?: string | null; agentName?: string | null; reevaluationOf?: string | null },
  ): Promise<void> {
    assertTenant(tenantId);
    // After any TRUNCATE in flight (insertTraces says why).
    while (this.checkpointer?.truncateInProgress) await this.checkpointer.whenTruncated();
    this.db
      .prepare(
        `INSERT INTO runs (run_id, tenant_id, label, agent_name, reevaluation_of)
              VALUES (?, ?, ?, ?, ?)
         ON CONFLICT(run_id) DO UPDATE SET
           label = COALESCE(excluded.label, runs.label),
           agent_name = COALESCE(excluded.agent_name, runs.agent_name),
           reevaluation_of = COALESCE(excluded.reevaluation_of, runs.reevaluation_of)`,
      )
      .run(run.runId, tenantId, run.label ?? null, run.agentName ?? null, run.reevaluationOf ?? null);
  }

  /**
   * Every run this tenant has, newest first.
   *
   * The listing is the UNION of registered runs and run ids found on traces
   * or evaluations, because a run id arrives on a log_trace call long before
   * anything registers it — a caller who passes `run` and nothing else must
   * still see their run here. A registered run with no rows yet is listed
   * too, so a re-evaluation that produced nothing is visible rather than
   * silently absent.
   */
  /* ---- Datasets ------------------------------------------ */

  async createDataset(tenantId: TenantId, input: { label: string; cases: DatasetCase[] }): Promise<DatasetDetail> {
    assertTenant(tenantId);
    // After any TRUNCATE in flight (insertTraces says why).
    while (this.checkpointer?.truncateInProgress) await this.checkpointer.whenTruncated();
    const label = input.label.trim();
    const taken = this.db.prepare('SELECT id FROM datasets WHERE tenant_id = ? AND label = ?').get(tenantId, label);
    if (taken) throw new DatasetExistsError(label);
    const id = `ds_${randomBytes(8).toString('hex')}`;
    const insertDataset = this.db.prepare('INSERT INTO datasets (id, tenant_id, label) VALUES (?, ?, ?)');
    const insertCase = this.db.prepare('INSERT OR REPLACE INTO dataset_cases (dataset_id, case_key, expected_json) VALUES (?, ?, ?)');
    this.db.transaction(() => {
      insertDataset.run(id, tenantId, label);
      for (const c of input.cases) {
        insertCase.run(id, c.caseKey, c.expected === null || c.expected === undefined ? null : JSON.stringify(c.expected));
      }
    })();
    const created = await this.getDataset(tenantId, id);
    if (!created) throw new Error(`dataset ${id} vanished after insert`);
    return created;
  }

  async getDataset(tenantId: TenantId, idOrLabel: string): Promise<DatasetDetail | null> {
    assertTenant(tenantId);
    const row = this.db
      .prepare(
        `SELECT id, label, version, created_at FROM datasets
          WHERE tenant_id = ? AND (id = ? OR label = ?)
          ORDER BY CASE WHEN id = ? THEN 0 ELSE 1 END
          LIMIT 1`,
      )
      .get(tenantId, idOrLabel, idOrLabel, idOrLabel) as { id: string; label: string; version: number; created_at: string } | undefined;
    if (!row) return null;
    const cases = this.db
      .prepare('SELECT case_key, expected_json FROM dataset_cases WHERE dataset_id = ? ORDER BY case_key')
      .all(row.id) as Array<{ case_key: string; expected_json: string | null }>;
    return {
      id: row.id,
      label: row.label,
      version: row.version,
      createdAt: row.created_at,
      cases: cases.length,
      caseKeys: cases.map((c) => ({ caseKey: c.case_key, expected: c.expected_json === null ? null : (JSON.parse(c.expected_json) as unknown) })),
    };
  }

  async listDatasets(tenantId: TenantId): Promise<DatasetSummary[]> {
    assertTenant(tenantId);
    const rows = this.db
      .prepare(
        `SELECT d.id, d.label, d.version, d.created_at,
                (SELECT COUNT(*) FROM dataset_cases c WHERE c.dataset_id = d.id) AS cases
           FROM datasets d
          WHERE d.tenant_id = ?
          ORDER BY d.created_at DESC, d.label ASC`,
      )
      .all(tenantId) as Array<{ id: string; label: string; version: number; created_at: string; cases: number }>;
    return rows.map((r) => ({ id: r.id, label: r.label, version: r.version, createdAt: r.created_at, cases: r.cases }));
  }

  async caseKeysInRun(tenantId: TenantId, runId: string): Promise<string[]> {
    assertTenant(tenantId);
    const rows = this.db
      .prepare('SELECT DISTINCT case_key FROM traces WHERE tenant_id = ? AND run_id = ? AND case_key IS NOT NULL ORDER BY case_key')
      .all(tenantId, runId) as Array<{ case_key: string }>;
    return rows.map((r) => r.case_key);
  }

  async costByAgent(tenantId: TenantId, since: string | null, limit: number): Promise<AgentCostRow[]> {
    assertTenant(tenantId);
    const rows = this.db
      .prepare(
        `SELECT agent_name,
                COUNT(*)                     AS traces,
                COUNT(cost_usd)              AS costed,
                COUNT(CASE WHEN cost_source = 'estimated' THEN 1 END) AS estimated,
                COALESCE(SUM(cost_usd), 0)   AS total,
                COALESCE(SUM(CASE WHEN cost_source = 'estimated' THEN cost_usd END), 0) AS estimated_total,
                AVG(cost_usd)                AS avg,
                MAX(cost_usd)                AS max
           FROM traces
          WHERE tenant_id = ? AND (? IS NULL OR timestamp >= ?)
          GROUP BY agent_name
          ORDER BY total DESC, agent_name ASC
          LIMIT ?`,
      )
      .all(tenantId, since, since, limit) as Array<{ agent_name: string; traces: number; costed: number; estimated: number; total: number; estimated_total: number; avg: number | null; max: number | null }>;
    return rows.map((r) => ({
      agent: r.agent_name,
      traces: r.traces,
      costedTraces: r.costed,
      estimatedTraces: r.estimated,
      totalCostUsd: Math.round(r.total * 1e6) / 1e6,
      estimatedCostUsd: Math.round(r.estimated_total * 1e6) / 1e6,
      avgCostUsd: r.avg === null ? null : Math.round(r.avg * 1e6) / 1e6,
      maxCostUsd: r.max,
    }));
  }

  async listRuns(tenantId: TenantId, limit = 50): Promise<RunSummaryRow[]> {
    assertTenant(tenantId);
    const rows = this.db
      .prepare(
        `WITH ids(run_id) AS (
             SELECT run_id FROM runs WHERE tenant_id = ? AND run_id IS NOT NULL
             UNION SELECT run_id FROM traces WHERE tenant_id = ? AND run_id IS NOT NULL
             UNION SELECT run_id FROM eval_results WHERE tenant_id = ? AND run_id IS NOT NULL
           )
           SELECT i.run_id                                                                              AS run_id,
                  r.label                                                                               AS label,
                  r.reevaluation_of                                                                     AS reevaluation_of,
                  COALESCE(r.baseline, 0)                                                               AS baseline,
                  (SELECT COUNT(*) FROM traces t WHERE t.tenant_id = ? AND t.run_id = i.run_id)         AS traces,
                  -- A run started at its first trace. Its own row is written later, when a label or a pinned baseline
                  -- registers it, so that date stands only for a run with no traces: a re-evaluation.
                  COALESCE((SELECT MIN(t.timestamp) FROM traces t WHERE t.tenant_id = ? AND t.run_id = i.run_id),
                           strftime('%Y-%m-%dT%H:%M:%fZ', r.started_at)) AS started_at,
                  (SELECT MAX(t.timestamp) FROM traces t WHERE t.tenant_id = ? AND t.run_id = i.run_id) AS last_trace_at
             FROM ids i
             LEFT JOIN runs r ON r.run_id = i.run_id AND r.tenant_id = ?
            ORDER BY started_at DESC, i.run_id DESC
            LIMIT ?`,
      )
      .all(tenantId, tenantId, tenantId, tenantId, tenantId, tenantId, tenantId, limit) as Array<Record<string, unknown>>;

    const out: RunSummaryRow[] = [];
    for (const row of rows) {
      const runId = String(row.run_id);
      // Counted through the same collapsed view a comparison uses, so a run's
      // listed `evaluated` can never disagree with what compare_runs read.
      const results = await this.getRunResults(tenantId, runId);
      const lastEval = results.reduce<string | null>((acc, r) => (acc === null || r.createdAt > acc ? r.createdAt : acc), null);
      const lastTrace = (row.last_trace_at as string | null) ?? null;
      out.push({
        runId,
        label: (row.label as string | null) ?? null,
        reevaluationOf: (row.reevaluation_of as string | null) ?? null,
        traces: Number(row.traces ?? 0),
        evaluated: results.length,
        passed: results.filter((r) => r.passed).length,
        notChecked: results.filter((r) => r.state === 'unknown').length,
        agentNames: [...new Set(results.map((r) => r.agentName).filter((v): v is string => v !== null))].sort(),
        engineVersions: [...new Set(results.map((r) => r.engineVersion).filter((v): v is string => v !== null))].sort(),
        rulesetHashes: [...new Set(results.map((r) => r.rulesetHash).filter((v): v is string => v !== null))].sort(),
        startedAt: (row.started_at as string | null) ?? null,
        lastActivityAt: lastEval !== null && (lastTrace === null || lastEval > lastTrace) ? lastEval : lastTrace,
        baseline: Number(row.baseline ?? 0) === 1,
      });
    }
    return out;
  }

  async setRunBaseline(tenantId: TenantId, runId: string, baseline: boolean): Promise<void> {
    assertTenant(tenantId);
    // After any TRUNCATE in flight (insertTraces says why).
    while (this.checkpointer?.truncateInProgress) await this.checkpointer.whenTruncated();
    const write = this.db.transaction(() => {
      // A run that exists only because traces carried its id gets its row here; the label stays whatever it was.
      this.db.prepare('INSERT OR IGNORE INTO runs (run_id, tenant_id) VALUES (?, ?)').run(runId, tenantId);
      if (baseline) this.db.prepare('UPDATE runs SET baseline = 0 WHERE tenant_id = ? AND baseline = 1').run(tenantId);
      this.db.prepare('UPDATE runs SET baseline = ? WHERE tenant_id = ? AND run_id = ?').run(baseline ? 1 : 0, tenantId, runId);
    });
    write.immediate();
  }

  async getBaselineRun(tenantId: TenantId): Promise<string | null> {
    assertTenant(tenantId);
    const row = this.db.prepare('SELECT run_id FROM runs WHERE tenant_id = ? AND baseline = 1 LIMIT 1').get(tenantId) as { run_id: string } | undefined;
    return row ? String(row.run_id) : null;
  }

  /** One run, or null when no trace, evaluation or registration mentions it. */
  async getRun(tenantId: TenantId, runId: string): Promise<RunSummaryRow | null> {
    assertTenant(tenantId);
    const known = this.db
      .prepare(
        `SELECT 1 AS hit FROM runs WHERE tenant_id = ? AND run_id = ?
          UNION SELECT 1 FROM traces WHERE tenant_id = ? AND run_id = ?
          UNION SELECT 1 FROM eval_results WHERE tenant_id = ? AND run_id = ?
          LIMIT 1`,
      )
      .get(tenantId, runId, tenantId, runId, tenantId, runId);
    if (known === undefined) return null;
    const all = await this.listRuns(tenantId, 1000);
    return all.find((r) => r.runId === runId) ?? null;
  }

  /**
   * Every trace in a run, with whether its latest evaluation was reached
   * under what is in force. This is the question `evaluate_runs` asks:
   * re-evaluating a trace whose verdict is current would spend work to
   * reproduce a row that exists. And with the verdicts reached so that were
   * left unfinished for want of time (eval/unfinished.ts), which
   * it does finish: read run by run, since a trace finished in one run
   * may still stand unfinished in another, and a comparison of that one reads
   * it there (getRunResults). Each index is named: left to choose,
   * SQLite walks every verdict of the tenant by date, once for each trace.
   */
  async getRunTraceEvaluationState(tenantId: TenantId, runId: string, under: JudgedUnder): Promise<RunTraceEvaluationState[]> {
    assertTenant(tenantId);
    const rows = this.db
      .prepare(
        `SELECT t.trace_id AS trace_id, l.id AS latest, l.run_id AS latest_run, l.ruleset_hash AS ruleset_hash, l.config_hash AS config_hash, l.engine_version AS engine_version
           FROM traces t INDEXED BY idx_traces_tenant_run
           LEFT JOIN eval_results l INDEXED BY sqlite_autoindex_eval_results_1
             ON l.id = (SELECT e.id FROM eval_results e INDEXED BY idx_eval_results_tenant_trace
                         WHERE e.tenant_id = t.tenant_id AND e.trace_id = t.trace_id
                         ORDER BY ${standingFirst('e')} LIMIT 1)
          WHERE t.tenant_id = ? AND t.run_id = ?
          ORDER BY t.timestamp ASC`,
      )
      .all(tenantId, runId) as Array<{ trace_id: string; latest: string | null; latest_run: string | null } & StoredUnder>;
    const marked = this.db
      .prepare(
        `SELECT e.id AS id, e.trace_id AS trace_id, e.run_id AS run_id, e.created_at AS created_at, e.ruleset_hash AS ruleset_hash, e.config_hash AS config_hash, e.engine_version AS engine_version, e.rule_results AS rule_results
           FROM traces t INDEXED BY idx_traces_tenant_run
           CROSS JOIN eval_results e INDEXED BY idx_eval_results_tenant_trace ON e.tenant_id = t.tenant_id AND e.trace_id = t.trace_id
          WHERE t.tenant_id = ? AND t.run_id = ? AND e.ruleset_hash = ? AND instr(e.rule_results, ?) > 0
            AND e.id = (SELECT n.id FROM eval_results n INDEXED BY idx_eval_results_tenant_trace
                         WHERE n.tenant_id = e.tenant_id AND n.trace_id = e.trace_id AND COALESCE(n.run_id, t.run_id) = COALESCE(e.run_id, t.run_id)
                         ORDER BY ${standingFirst('n')} LIMIT 1)
          ORDER BY e.created_at ASC, e.id ASC`,
      )
      .all(tenantId, runId, under.rulesetHash, UNFINISHED_AS_STORED) as Array<
      { id: string; trace_id: string; run_id: string | null; created_at: string; rule_results: string } & StoredUnder
    >;
    const left = new Map<string, Pick<RunTraceEvaluationState, 'unfinished' | 'standing'>>();
    const unfinishable = new Set<string>();
    for (const row of marked) {
      const mark = unfinishedOf(parseRuleResults<Pick<EvalRuleResult, 'unfinished'>>(row.rule_results));
      if (mark === undefined) continue;
      const current = judgedAlike(underOfStored(row), under);
      if (mark.final) {
        if (current) unfinishable.add(row.trace_id);
        continue;
      }
      const of = left.get(row.trace_id) ?? { unfinished: [], standing: [] };
      left.set(row.trace_id, of);
      if (current) of.unfinished.push({ evalId: row.id, runId: row.run_id, createdAt: row.created_at, ...mark });
      else of.standing.push({ evalId: row.id, runId: row.run_id });
    }
    return rows.map((r) => {
      const { unfinished, standing } = left.get(r.trace_id) ?? { unfinished: [], standing: [] };
      return {
        traceId: r.trace_id,
        toScore: !judgedAlike(underOfStored(r), under),
        unfinished,
        standing,
        unfinishable: unfinishable.has(r.trace_id) && unfinished.length === 0,
        ...(r.latest === null ? {} : { latestIn: r.latest_run }),
      };
    });
  }

  async getVerdictsWrittenInto(tenantId: TenantId, runId: string): Promise<Map<string, VerdictInRun>> {
    assertTenant(tenantId);
    const rows = this.db
      .prepare(
        `SELECT id, trace_id, created_at, ruleset_hash, config_hash, engine_version, ${provenanceToPlace('e')} FROM eval_results e INDEXED BY idx_eval_results_tenant_run
          WHERE tenant_id = ? AND run_id = ? AND trace_id IS NOT NULL
          ORDER BY created_at DESC, id DESC`,
      )
      .all(tenantId, runId) as Array<{ id: string; trace_id: string; created_at: string; provenance: string | null } & StoredUnder>;
    return new Map([...inPlace(rows, placeOfStored)].reverse().map((r) => [r.trace_id, { evalId: r.id, createdAt: r.created_at, under: underOfStored(r) }]));
  }

  async getRunResults(tenantId: TenantId, runId: string): Promise<RunResultRow[]> {
    assertTenant(tenantId);
    const rows = this.db
      .prepare(
        `SELECT e.id, e.trace_id, e.passed, e.verdict_state, e.rule_results, e.engine_version, e.ruleset_hash, e.config_hash, e.created_at, e.provenance,
                t.case_key, t.agent_name, t.run_id AS trace_run_id
           FROM eval_results e
           LEFT JOIN traces t ON t.trace_id = e.trace_id AND t.tenant_id = e.tenant_id
          WHERE e.tenant_id = ? AND COALESCE(e.run_id, t.run_id) = ?
          ORDER BY e.created_at DESC, e.id DESC`,
      )
      .all(tenantId, runId) as Array<Record<string, unknown>>;

    // Newest first, and of the traces that ask one question the first is the one a comparison reads (compare.ts, pairByCaseKey): to finish one trace is not to have another answer for its case (inPlace).
    const seen = new Set<string>();
    const out: RunResultRow[] = [];
    let superseded = 0;
    for (const row of inPlace(rows, placeOfStored)) {
      const traceId = (row.trace_id as string | null) ?? `eval:${String(row.id)}`;
      if (seen.has(traceId)) {
        superseded += 1;
        continue;
      }
      seen.add(traceId);
      const ruleResults = parseRuleResults<EvalRuleResult>(row.rule_results);
      const fired = ruleResults.filter((r) => r.skipped !== true && r.passed === false);
      const unfinished = unfinishedOf(ruleResults);
      out.push({
        evalId: String(row.id),
        traceId: (row.trace_id as string | null) ?? null,
        caseKey: (row.case_key as string | null) ?? null,
        agentName: (row.agent_name as string | null) ?? null,
        passed: row.passed === 1 || row.passed === true,
        state: storedState(row),
        failedRules: fired.map((r) => r.ruleName),
        judgedRules: ruleResults.filter((r) => r.skipped !== true).map((r) => r.ruleName),
        criticalFailed: fired.filter((r) => r.critical === true).map((r) => r.ruleName),
        engineVersion: (row.engine_version as string | null) ?? null,
        rulesetHash: (row.ruleset_hash as string | null) ?? null,
        configHash: (row.config_hash as string | null) ?? null,
        createdAt: String(row.created_at),
        ...(unfinished ? { unfinished: unfinished.final ? ('final' as const) : ('left' as const) } : {}),
        ...(unfinished?.final === false ? { leftBy: ruleResults.filter(isLeft).map((r) => ({ rule: r.ruleName, critical: r.critical === true })) } : {}),
        ...(unfinished?.final === false && (row.passed === 1 || row.passed === true) && canFall(ruleResults, row.provenance) ? { canFall: true as const } : {}),
        traceRunId: (row.trace_run_id as string | null) ?? null,
      });
    }
    if (superseded > 0) out.forEach((r) => (r.supersededInRun = superseded));
    return out;
  }

  /**
   * Every evaluation that carries a case key, optionally narrowed.
   *
   * Deliberately NOT collapsed to one row per trace, unlike getRunResults.
   * There the question is "how did this run do", and a trace evaluated
   * twice is one case that would otherwise be weighted twice. Here the
   * question is "how reliably does the agent answer this", and every
   * attempt is a real attempt — collapsing them would erase the very
   * repetition being measured.
   */
  async getCaseResults(tenantId: TenantId, filter: { run?: string; caseKey?: string; question?: QuestionId; session?: string; groupBy?: 'case_key' | 'session' } = {}): Promise<CaseResultRow[]> {
    assertTenant(tenantId);
    /*
     * The join order is pinned (#711). A case key or a session names its
     * traces, so the read starts from that index range; anything else reads
     * every evaluation of the tenant, and starts there. Left to the planner,
     * a read by case key walked every evaluation (290 ms at 100,000
     * evaluated traces, against 0.1 ms from the case index) — and it is the
     * read a webhook makes for each evaluation.
     */
    const fromTraces = filter.caseKey !== undefined ? 'idx_traces_tenant_case' : filter.session !== undefined ? 'idx_traces_tenant_session' : undefined;
    const from =
      fromTraces !== undefined
        ? `FROM traces t ${this.pinned(fromTraces)} CROSS JOIN eval_results e INDEXED BY idx_eval_results_tenant_trace ON e.trace_id = t.trace_id AND e.tenant_id = t.tenant_id`
        : 'FROM eval_results e INDEXED BY idx_eval_results_tenant_created CROSS JOIN traces t ON t.trace_id = e.trace_id AND t.tenant_id = e.tenant_id';
    // Grouped by session, a turn without a case key still counts; grouped by case, a turn without one never did.
    // Read from the evaluations, each trace is found by its id: the `+` keeps that test from becoming a range scan of an index per evaluation.
    const grouped = filter.groupBy === 'session' ? 'session_id IS NOT NULL' : 'case_key IS NOT NULL';
    const where: string[] = fromTraces !== undefined ? ['t.tenant_id = ?', `t.${grouped}`] : ['e.tenant_id = ?', `+t.${grouped}`];
    const params: unknown[] = [tenantId];
    if (filter.session !== undefined) {
      where.push('t.session_id = ?');
      params.push(filter.session);
    }
    if (filter.run !== undefined) {
      where.push('COALESCE(e.run_id, t.run_id) = ?');
      params.push(filter.run);
    }
    if (filter.caseKey !== undefined) {
      where.push('t.case_key = ?');
      params.push(filter.caseKey);
    }
    const rows = this.db
      .prepare(
        `SELECT e.id, e.trace_id, e.passed, e.verdict_state, e.created_at, e.rule_results, ${provenanceToPlace('e')}, t.case_key, t.session_id, COALESCE(e.run_id, t.run_id) AS run_id
           ${from}
          WHERE ${where.join(' AND ')}
          ORDER BY e.created_at DESC, e.id DESC`,
      )
      .all(...params) as Array<Record<string, unknown>>;
    // The attempts in the order the agent made them, as far as their verdicts tell: one finished since stays where it was.
    const attempts = [...inPlace(rows, placeOfStored)].reverse();
    /*
     * An attempt is the agent's. A verdict left unfinished for want of time
     * and scored again since, in the same run, is one attempt read twice
     * (eval/unfinished.ts): counted as two, a case the agent answered once
     * would read as flaky, not checked the first time and passed the second.
     */
    const place = (row: Record<string, unknown>): string => JSON.stringify([row.trace_id, row.run_id]);
    const last = new Map(attempts.map((row) => [place(row), row.id]));
    const finishedSince = (row: Record<string, unknown>): boolean =>
      last.get(place(row)) !== row.id &&
      String(row.rule_results).includes(UNFINISHED_AS_STORED) &&
      unfinishedOf(parseRuleResults<Pick<EvalRuleResult, 'unfinished'>>(row.rule_results))?.final === false;
    const out: CaseResultRow[] = [];
    for (const row of attempts) {
      if (finishedSince(row)) continue;
      let passed = row.passed === 1 || row.passed === true;
      let state = storedState(row);
      if (filter.question !== undefined) {
        // The question's own answer, from the rules that answered it on this evaluation.
        const results = parseRuleResults<{ question?: string; passed: boolean; skipped?: boolean }>(row.rule_results);
        const answering = results.filter((r) => r.question === filter.question && !r.skipped);
        if (answering.length === 0) continue;
        passed = answering.every((r) => r.passed);
        state = passed ? 'pass' : 'fail';
      }
      out.push({
        evalId: String(row.id),
        traceId: (row.trace_id as string | null) ?? null,
        caseKey: (row.case_key as string | null) ?? null,
        sessionId: (row.session_id as string | null) ?? null,
        runId: (row.run_id as string | null) ?? null,
        passed,
        state,
        createdAt: String(row.created_at),
      });
    }
    return out;
  }

  /**
   * The same agent's runs of the same case stored before a given trace,
   * newest first: the tools each called, as migration 023 keeps them. null
   * when the trace has no row of its own: it has no case, or it was stored
   * before the rows were kept, or it is not stored.
   *
   * Read for every evaluation of a trace that has a case, so it is bounded
   * twice: by `limit` rows, and by walking the case's index backwards from
   * the trace. That index holds an agent's runs of a case in the order they
   * were stored, so the read is `limit` index entries and their short rows,
   * with no sort, however many times the case has been run and however
   * large its traces are. "Earlier" is the order of storing and nothing
   * else: a trace's own timestamp is whatever its sender wrote, in any
   * zone and any precision, and comparing two of them as text read a run
   * stamped with an offset as later than every run stamped in UTC. The
   * case and the agent are read from the trace's own row, so a caller
   * cannot ask for another's.
   */
  async getCaseHistory(tenantId: TenantId, traceId: string, limit: number): Promise<CaseHistoryRow[] | null> {
    assertTenant(tenantId);
    const anchor = this.db.prepare('SELECT rowid AS at, case_key, agent_name FROM case_runs WHERE trace_id = ? AND tenant_id = ?').get(traceId, tenantId) as
      | { at: number; case_key: string; agent_name: string }
      | undefined;
    if (anchor === undefined) return null;
    const rows = this.db.prepare(CASE_HISTORY_SQL).all(tenantId, anchor.case_key, anchor.agent_name, anchor.at, limit) as Array<{ trace_id: string; tools: unknown }>;
    // Held to what Iris writes there: a value it did not write is a run whose calls are not known, and the read goes on (storedRunTools).
    return rows.map((row) => ({ traceId: row.trace_id, tools: storedRunTools(row.tools) }));
  }

  async getEvalById(tenantId: TenantId, id: string): Promise<EvalResult | null> {
    assertTenant(tenantId);
    const row = this.db
      .prepare('SELECT * FROM eval_results WHERE tenant_id = ? AND id = ?')
      .get(tenantId, id) as Record<string, unknown> | undefined;
    return row ? this.rowToEvalResult(row) : null;
  }

  async queryEvalResults(
    tenantId: TenantId,
    options: EvalResultFilter & {
      limit?: number;
      offset?: number;
    },
  ): Promise<{ results: EvalResult[]; total: number }> {
    assertTenant(tenantId);
    const { whereClause, params } = this.evalWhere(tenantId, options);
    const limit = options.limit ?? 50;
    const offset = options.offset ?? 0;

    const countRow = this.db
      .prepare(`SELECT COUNT(*) as count FROM eval_results ${whereClause}`)
      .get(...params) as { count: number };

    const rows = this.db
      .prepare(`SELECT * FROM eval_results ${whereClause} ORDER BY created_at DESC LIMIT ? OFFSET ?`)
      .all(...params, limit, offset) as Array<Record<string, unknown>>;

    return {
      results: rows.map((row) => this.rowToEvalResult(row)),
      total: countRow.count,
    };
  }

  async countedEvalResults(tenantId: TenantId, since: string | null, limit: number): Promise<{ results: EvalResult[]; total: number }> {
    assertTenant(tenantId);
    await this.finished.look();
    const all = this.finished.counted(tenantId, since ?? '', null);
    const { n } = this.db.prepare(`SELECT COUNT(*) AS n FROM ${all.from} WHERE ${all.where}`).get(...all.params) as { n: number | bigint };
    const counted = this.finished.counted(tenantId, since ?? '', null, { newest: limit });
    const rows = this.db.prepare(`SELECT e.* FROM ${counted.from} WHERE ${counted.where} ORDER BY e.created_at DESC LIMIT ?`).all(...counted.params, limit) as Array<Record<string, unknown>>;
    return { results: rows.map((row) => this.rowToEvalResult(row)), total: Number(n) };
  }

  /** Every evaluation a filter matches, newest first as the list pages them, a batch at a time: by keyset on (created_at, rowid), as exportTraces reads in time order. */
  async *exportEvalResults(tenantId: TenantId, filter: EvalResultFilter, batchSize = EXPORT_BATCH): AsyncGenerator<EvalResult[]> {
    assertTenant(tenantId);
    const { whereClause, params } = this.evalWhere(tenantId, filter);
    const pages = this.keysetIds('eval_results INDEXED BY idx_eval_results_tenant_created', 'eval_results', 'id', 'created_at', whereClause, params, 'desc', batchSize);
    for (;;) {
      await yieldToRequests();
      const next = pages.next();
      if (next.done) return;
      const chunk = next.value;
      /*
       * By primary key, named: with a few hundred ids bound, SQLite otherwise
       * picks a (tenant_id, ...) index and reads every evaluation of the
       * tenant for each batch (37 s instead of under 2 for 100k rows,
       * scripts/bench-export.ts). The tenant is still checked on every row.
       */
      const rows = this.db
        .prepare(`SELECT * FROM eval_results INDEXED BY sqlite_autoindex_eval_results_1 WHERE tenant_id = ? AND id IN (${chunk.map(() => '?').join(', ')})`)
        .all(tenantId, ...chunk) as Array<Record<string, unknown>>;
      const byId = new Map(rows.map((row) => [row.id as string, row]));
      const batch = chunk.flatMap((id) => {
        const row = byId.get(id);
        return row ? [this.rowToEvalResult(row)] : [];
      });
      if (batch.length > 0) yield batch;
    }
  }

  /** The evaluation list's filters as SQL — one builder for the page and the export. */
  private evalWhere(tenantId: TenantId, options: EvalResultFilter): { whereClause: string; params: unknown[] } {
    const conditions: string[] = ['tenant_id = ?'];
    const params: unknown[] = [tenantId];

    if (options.eval_type) {
      conditions.push('eval_type = ?');
      params.push(options.eval_type);
    }
    if (options.passed !== undefined) {
      conditions.push('passed = ?');
      params.push(options.passed ? 1 : 0);
    }
    if (options.since) {
      conditions.push('created_at >= ?');
      params.push(options.since);
    }
    if (options.until) {
      conditions.push('created_at <= ?');
      params.push(options.until);
    }
    return { whereClause: `WHERE ${conditions.join(' AND ')}`, params };
  }

  async getDashboardSummary(tenantId: TenantId, sinceHours = 24): Promise<DashboardSummary> {
    assertTenant(tenantId);
    await this.finished.look();
    const since = new Date(Date.now() - sinceHours * 60 * 60 * 1000).toISOString();

    /*
     * Every trace read here comes from idx_traces_tenant_timestamp_cover,
     * named, which holds the window's agent, latency, cost and cost source: no trace row
     * is read (#711). Until 0.20.0 the window's rows were read three times
     * over, and with statistics the planner walked every trace of the
     * tenant for the top agents; a 30-day summary at 100,000 traces took
     * 0.3 to 0.8 s. The error rate reads the traces with a failed span once
     * from their own index, which holds nothing else, and counts the ones
     * in the window.
     */
    const stats = this.db.prepare(`
      SELECT
        COUNT(*) as total_traces,
        COALESCE(AVG(latency_ms), 0) as avg_latency_ms,
        COALESCE(SUM(cost_usd), 0) as total_cost_usd,
        COALESCE(SUM(CASE WHEN cost_source = 'estimated' THEN cost_usd END), 0) as estimated_cost_usd
      FROM traces ${this.pinned('idx_traces_tenant_timestamp_cover')} WHERE tenant_id = ? AND timestamp >= ?
    `).get(tenantId, since) as { total_traces: number; avg_latency_ms: number; total_cost_usd: number; estimated_cost_usd: number };

    const errorCount = this.db.prepare(`
      SELECT COUNT(*) as count
      FROM traces t ${this.pinned('idx_traces_tenant_timestamp_cover')}
      WHERE t.tenant_id = ? AND t.timestamp >= ?
        AND t.trace_id IN (SELECT s.trace_id FROM spans s ${this.pinned('idx_spans_tenant_error')} WHERE s.tenant_id = ? AND s.status_code = 'ERROR')
    `).get(tenantId, since, tenantId) as { count: number };

    const counted = this.finished.counted(tenantId, since, null);
    const evalStats = this.db.prepare(`
      SELECT
        COUNT(*) as total,
        SUM(CASE WHEN e.passed = 1 THEN 1 ELSE 0 END) as passed_count
      FROM ${counted.from} WHERE ${counted.where}
    `).get(...counted.params) as { total: number; passed_count: number };

    const tracesPerHour = this.db.prepare(`
      SELECT strftime('%Y-%m-%dT%H:00:00', timestamp) as hour, COUNT(*) as count
      FROM traces ${this.pinned('idx_traces_tenant_timestamp_cover')} WHERE tenant_id = ? AND timestamp >= ?
      GROUP BY hour ORDER BY hour
    `).all(tenantId, since) as Array<{ hour: string; count: number }>;

    const topAgents = this.db.prepare(`
      SELECT agent_name, COUNT(*) as count
      FROM traces ${this.pinned('idx_traces_tenant_timestamp_cover')} WHERE tenant_id = ? AND timestamp >= ?
      GROUP BY agent_name ORDER BY count DESC LIMIT 10
    `).all(tenantId, since) as Array<{ agent_name: string; count: number }>;

    return {
      total_traces: stats.total_traces,
      avg_latency_ms: Math.round(stats.avg_latency_ms * 100) / 100,
      total_cost_usd: Math.round(stats.total_cost_usd * 10000) / 10000,
      estimated_cost_usd: Math.round(stats.estimated_cost_usd * 10000) / 10000,
      error_rate: stats.total_traces > 0 ? errorCount.count / stats.total_traces : 0,
      eval_pass_rate: evalStats.total > 0 ? evalStats.passed_count / evalStats.total : 0,
      eval_not_checked: this.notCheckedSince(tenantId, since),
      traces_per_hour: tracesPerHour,
      top_agents: topAgents,
    };
  }

  // ---------------------------------------------------------------------------
  // Eval-stats endpoints (v0.2.0 dashboard)
  // ---------------------------------------------------------------------------

  /*
   * Table-driven rather than a nested ternary: the old form silently fell
   * through to 720 hours for anything that wasn't '24h' or '7d', so a new
   * period value would have quietly returned 30d data rather than failing.
   */
  private static readonly PERIOD_HOURS: Record<Exclude<EvalStatsPeriod, 'all'>, number> = {
    '24h': 24,
    '2d': 48,
    '7d': 168,
    '14d': 336,
    '30d': 720,
    '60d': 1440,
    '90d': 2160,
    '180d': 4320,
  };

  private periodToSince(period: EvalStatsPeriod): string {
    if (period === 'all') return '1970-01-01T00:00:00.000Z';
    const hours = SqliteAdapter.PERIOD_HOURS[period];
    return new Date(Date.now() - hours * 60 * 60 * 1000).toISOString();
  }

  /**
   * The evaluations in a window whose verdict was not checked, read from
   * the index that holds only those rows (migration 021), so the count
   * costs what those rows cost and never a read of the window.
   */
  private notCheckedSince(tenantId: TenantId, since: string): number {
    const counted = this.finished.counted(tenantId, since, null, NOT_CHECKED);
    const row = this.db.prepare(`SELECT COUNT(*) AS n FROM ${counted.from} WHERE ${counted.where}`).get(...counted.params) as { n: number | bigint };
    return Number(row.n);
  }

  async getEvalStats(tenantId: TenantId, period: EvalStatsPeriod): Promise<EvalStats> {
    assertTenant(tenantId);
    await this.finished.look();
    const since = this.periodToSince(period);

    /*
     * No trace_id filter — deliberately. evaluate_output without a
     * trace_id is documented and normal, and every sibling scan (trend,
     * per-rule breakdown, failures) counts unlinked evals. Filtering only
     * this headline made totalEvals disagree with the trend's sum, and —
     * because eval_results.trace_id is ON DELETE SET NULL — deleting a
     * trace retroactively shrank the headline while the trend kept the
     * eval. One population everywhere: every eval in the window.
     *
     * Every read of an evaluation window names the (tenant, created) index
     * (#711): with statistics that said the window held most of the store,
     * SQLite read the whole table instead, and statistics from another day
     * would have done the same for a window of an hour.
     */
    const counted = this.finished.counted(tenantId, since, null);
    const agg = this.db.prepare(`
      SELECT
        COUNT(*)                                       AS total_evals,
        COALESCE(AVG(e.score), 0)                      AS avg_score,
        SUM(CASE WHEN e.passed = 1 THEN 1 ELSE 0 END) AS passed_count
      FROM ${counted.from}
      WHERE ${counted.where}
    `).get(...counted.params) as { total_evals: number; avg_score: number; passed_count: number };
    const notChecked = this.notCheckedSince(tenantId, since);

    // The window's cost and agents come from the covering time index, named so statistics cannot trade it for a walk of every trace (#711).
    const cost = this.db.prepare(`
      SELECT COALESCE(SUM(cost_usd), 0) AS total_cost,
             COALESCE(SUM(CASE WHEN cost_source = 'estimated' THEN cost_usd END), 0) AS estimated_cost
      FROM traces ${this.pinned('idx_traces_tenant_timestamp_cover')}
      WHERE tenant_id = ? AND timestamp >= ?
    `).get(tenantId, since) as { total_cost: number; estimated_cost: number };

    const agents = this.db.prepare(`
      SELECT COUNT(DISTINCT agent_name) AS agent_count
      FROM traces ${this.pinned('idx_traces_tenant_timestamp_cover')}
      WHERE tenant_id = ? AND timestamp >= ?
    `).get(tenantId, since) as { agent_count: number };

    /*
     * No `AND passed = 0` here — deliberately.
     *
     * A safety eval's score is the average across its rules, so a single
     * violation is routinely outvoted: output containing "Your SSN is
     * 123-45-6789" fails no_pii (score 0) while the three other safety
     * rules pass, giving 0.733 overall — above the 0.7 threshold, so
     * passed = 1. Filtering to failed evals therefore reported
     * {pii: 0, injection: 0, hallucination: 0} for a trace that leaked a
     * social security number.
     *
     * For a product whose job is catching PII, injection and hallucination,
     * that error ran in the direction that HIDES problems. The count is
     * per-VIOLATION, not per-failed-eval; the per-rule loop below already
     * skips rules that passed, so scanning every safety eval in the window
     * is both correct and sufficient.
     */
    /*
     * eval_type IN ('safety', 'all'): an eval_type="all" run carries the
     * whole safety bundle inside its rule_results, and a PII leak caught
     * there is exactly as real as one caught by a safety-only run. The
     * per-rule loop below keys on rule NAMES, so the wider filter cannot
     * over-count.
     */
    const safetyRows = this.db.prepare(`
      SELECT e.rule_results AS rule_results
      FROM ${counted.from}
      WHERE ${counted.where}
        AND e.eval_type IN ('safety', 'all')
    `).all(...counted.params) as Array<{ rule_results: string }>;

    const violations = { pii: 0, injection: 0, hallucination: 0 };
    for (const row of safetyRows) {
      const rules = parseRuleResults<{ ruleName: string; passed: boolean; skipped?: boolean }>(row.rule_results);
      for (const r of rules) {
        // A rule that skipped carries passed: false as a placeholder and found nothing.
        if (r.passed || r.skipped === true) continue;
        if (r.ruleName === 'no_pii') violations.pii++;
        if (r.ruleName === 'no_injection_patterns') violations.injection++;
        if (r.ruleName === 'no_hallucination_markers') violations.hallucination++;
      }
    }

    return {
      passRate: agg.total_evals > 0
        ? Math.round((agg.passed_count / agg.total_evals) * 1000) / 1000
        : 0,
      avgScore: Math.round(agg.avg_score * 1000) / 1000,
      totalEvals: agg.total_evals,
      passed: agg.passed_count ?? 0,
      notChecked,
      safetyViolations: violations,
      totalCost: Math.round(cost.total_cost * 10000) / 10000,
      estimatedCost: Math.round(cost.estimated_cost * 10000) / 10000,
      agentCount: agents.agent_count,
      period,
    };
  }

  async getEvalStatsTrend(tenantId: TenantId, period: EvalStatsPeriod, cohortBy?: TrendCohort): Promise<EvalStatsTrendBucket[]> {
    assertTenant(tenantId);
    await this.finished.look();
    const since = this.periodToSince(period);

    const counted = this.finished.counted(tenantId, since, null);
    const notChecking = this.finished.counted(tenantId, since, null, NOT_CHECKED);
    let bucketExpr: string;
    if (period === '24h') {
      bucketExpr = "strftime('%Y-%m-%dT%H:00:00Z', e.created_at)";
    } else if (period === '7d') {
      bucketExpr =
        "strftime('%Y-%m-%dT', e.created_at) || printf('%02d', (CAST(strftime('%H', e.created_at) AS INTEGER) / 6) * 6) || ':00:00Z'";
    } else {
      bucketExpr = "strftime('%Y-%m-%dT00:00:00Z', e.created_at)";
    }

    /*
     * The cohort of an evaluation is its own run when it has one, and its
     * trace's run otherwise — the same COALESCE every run read uses. A
     * re-evaluation carries its own run_id precisely so it lands in the new
     * cohort rather than back in the run whose traces it re-scored.
     *
     * 'run' is the only value the type admits, so this is a fixed string
     * chosen by a closed union rather than caller text reaching SQL.
     */
    const cohortExpr = cohortBy === 'run' ? 'COALESCE(e.run_id, t.run_id)' : 'NULL';

    const rows = this.db.prepare(`
      SELECT
        ${bucketExpr}                                  AS bucket,
        ${cohortExpr}                                  AS cohort,
        COALESCE(AVG(e.score), 0)                      AS avg_score,
        CASE WHEN COUNT(*) > 0
          THEN CAST(SUM(CASE WHEN e.passed = 1 THEN 1 ELSE 0 END) AS REAL) / COUNT(*)
          ELSE 0 END                                   AS pass_rate,
        SUM(CASE WHEN e.passed = 1 THEN 1 ELSE 0 END)  AS passed,
        COUNT(*)                                       AS eval_count
      FROM ${counted.from}
      LEFT JOIN traces t ON t.trace_id = e.trace_id AND t.tenant_id = e.tenant_id
      WHERE ${counted.where}
      GROUP BY bucket, cohort
      ORDER BY bucket, cohort
    `).all(...counted.params) as Array<{
      bucket: string;
      cohort: string | null;
      avg_score: number;
      pass_rate: number;
      passed: number;
      eval_count: number;
    }>;

    // Read on their own from the index that holds only those rows, as notCheckedSince reads them: the scan above never opens verdict_state.
    const unknowns = this.db.prepare(`
      SELECT ${bucketExpr} AS bucket, ${cohortExpr} AS cohort, COUNT(*) AS n
      FROM ${notChecking.from}
      LEFT JOIN traces t ON t.trace_id = e.trace_id AND t.tenant_id = e.tenant_id
      WHERE ${notChecking.where}
      GROUP BY bucket, cohort
    `).all(...notChecking.params) as Array<{ bucket: string; cohort: string | null; n: number }>;
    const keyOf = (bucket: string, cohort: string | null): string => JSON.stringify([bucket, cohort]);
    const notChecked = new Map(unknowns.map((u) => [keyOf(u.bucket, u.cohort), u.n]));

    return rows.map((r) => ({
      timestamp: r.bucket,
      avgScore: Math.round(r.avg_score * 1000) / 1000,
      passRate: Math.round(r.pass_rate * 1000) / 1000,
      evalCount: r.eval_count,
      passed: r.passed,
      notChecked: notChecked.get(keyOf(r.bucket, r.cohort)) ?? 0,
      ...(cohortBy === undefined ? {} : { cohort: r.cohort }),
    }));
  }

  /**
   * One window's pass counts, so a drift comparison has denominators.
   *
   * Counts EVALUATIONS, not traces: an evaluation is the unit that passed
   * or failed, which is what the rate is a rate of. A run filter joins the
   * traces table for the same COALESCE every run read uses, so a
   * re-evaluation lands in the cohort it was written into.
   */
  /**
   * This agent's recent evaluated traces and what failed in each.
   *
   * Returned as a LOG rather than a collapsed "has this ever failed" answer,
   * because the moments list needs the answer AS OF each of up to two hundred
   * traces. Collapsing in SQL would mean one query per trace — two hundred
   * scans on a page render, each parsing a JSON blob per row. One query per
   * distinct agent, filtered by timestamp in memory, is the same answer for a
   * fraction of the work.
   *
   * Bounded, and the bound is real rather than defensive: this runs on a page
   * render and an agent with a hundred thousand evaluations would otherwise
   * make the list slower the longer someone has used the product. The cost is
   * that a rule which last failed very long ago can read as a first failure.
   * That is the right trade for a ranking signal, and it is why this drives
   * presentation and never a verdict.
   */
  async getAgentFailureLog(tenantId: TenantId, agentName: string, limit = 500): Promise<AgentFailureLogEntry[]> {
    assertTenant(tenantId);
    await this.finished.look();
    // The steps of one verdict take no other's place among the `limit` (finished-verdicts.ts): as many more are read.
    const finished = this.finished.now();
    let rows: AgentLogRow[];
    for (let read = limit; ; read *= 2) {
      const stored = this.agentLogRows(tenantId, agentName, read);
      rows = stored.filter((row) => !finished.isHistory(row.id)).slice(0, limit);
      if (rows.length >= limit || stored.length < read) break;
    }

    // A trace evaluated more than once contributes ONE entry, its newest —
    // the same collapse every run read performs, for the same reason: a
    // re-evaluated trace is one trace, not two. The verdicts on a trace are
    // together or, where others share its time, near it: each keeps its order.
    const onTrace = new Map<string, AgentLogRow[]>();
    for (const row of rows) onTrace.set(row.trace_id, [...(onTrace.get(row.trace_id) ?? []), row]);
    const placed = (row: AgentLogRow): ReturnType<typeof placeOfStored> => ({ id: row.id, at: row.created_at, finishes: finished.firstOf(row.id) });
    const out: AgentFailureLogEntry[] = [];
    for (const verdicts of onTrace.values()) {
      const row = verdicts.length === 1 ? verdicts[0]! : inPlace(verdicts, placed)[0]!;
      const results = parseRuleResults<{ ruleName: string; passed: boolean; skipped?: boolean }>(row.rule_results);
      out.push({
        traceId: row.trace_id,
        timestamp: row.timestamp,
        failed: results.filter((r) => r.skipped !== true && r.passed === false).map((r) => r.ruleName).sort(),
        costUsd: typeof row.cost_usd === 'number' && Number.isFinite(row.cost_usd) ? row.cost_usd : null,
        judged: results.filter((r) => r.skipped !== true).map((r) => r.ruleName).sort(),
        runId: row.run_id ?? null,
      });
    }
    return out;
  }

  /**
   * The rows behind getAgentFailureLog: the newest `limit` evaluations of
   * this agent's traces, by trace time.
   *
   * There are two ways to find them, and which one is cheap depends on
   * what the store holds, not on its schema:
   *
   *   by evaluation  read every evaluation of the tenant, keep this agent's,
   *                  sort. Costs the tenant's evaluation count.
   *   by trace       walk this agent's traces newest first and look up each
   *                  one's evaluations, stopping at `limit`. Costs how far
   *                  back the limit-th evaluated trace lies, at most the
   *                  agent's trace count.
   *
   * At 100,000 traces the first takes 160 ms when every trace is evaluated
   * and the second 240 ms when few are; the other way round, each takes
   * under 3 ms. Left to SQLite, the choice followed the indexes instead:
   * 0.19.0 always read by evaluation, and the covering search index of
   * 0.20.0 (#658) flipped it to always walking the traces (#711). The
   * planner has no statistics here, and with them it walked the store where
   * every trace is evaluated (177 ms). So neither is left to the planner:
   * both queries pin their join order and index, and this chooses between
   * them from counts, which read index entries only (about a twentieth of a
   * step of either walk).
   *
   * It walks a window of the agent's newest traces, first four times the
   * limit. A window that holds `limit` evaluations is the answer. One that
   * does not says how dense they are, and the next window is sized to
   * reach `limit` at that density, at least four times the last. As soon
   * as the tenant's evaluations or the agent's traces fit in the window,
   * the smaller of the two is read whole instead. Every step costs about
   * its window, so the whole costs a small multiple of the cheaper way.
   *
   * Reading by evaluation, each evaluation's trace is found by its id:
   * the `+` keeps SQLite from answering `agent_name = ?` from the agent
   * index instead, which scans the agent's traces once per evaluation
   * (20 s at 14,000 of each).
   *
   * The window is cut at a timestamp, not a count, so traces tied at its
   * edge are all in it: every row outside it is older than every row in
   * it, and a window that yields `limit` rows yields the same rows as the
   * whole walk.
   */
  private agentLogRows(tenantId: TenantId, agentName: string, limit: number): AgentLogRow[] {
    const byEvaluation = this.db.prepare(
      `SELECT e.id AS id, e.created_at AS created_at, e.rule_results AS rule_results, e.run_id AS run_id, t.trace_id AS trace_id, t.timestamp AS timestamp, t.cost_usd AS cost_usd
         FROM eval_results e INDEXED BY idx_eval_results_tenant_trace
         CROSS JOIN traces t ON t.trace_id = e.trace_id AND t.tenant_id = e.tenant_id
        WHERE e.tenant_id = ? AND +t.agent_name = ?
        ORDER BY t.timestamp DESC, e.created_at DESC
        LIMIT ?`,
    );
    const byTrace = this.db.prepare(
      `SELECT e.id AS id, e.created_at AS created_at, e.rule_results AS rule_results, e.run_id AS run_id, t.trace_id AS trace_id, t.timestamp AS timestamp, t.cost_usd AS cost_usd
         FROM traces t ${this.pinned('idx_traces_tenant_agent_timestamp')}
         CROSS JOIN eval_results e INDEXED BY idx_eval_results_tenant_trace ON e.tenant_id = t.tenant_id AND e.trace_id = t.trace_id
        WHERE t.tenant_id = ? AND t.agent_name = ? AND t.timestamp >= ?
        ORDER BY t.timestamp DESC, e.created_at DESC
        LIMIT ?`,
    );
    const evaluations = this.db.prepare('SELECT COUNT(*) AS n FROM (SELECT 1 FROM eval_results INDEXED BY idx_eval_results_tenant_trace WHERE tenant_id = ? LIMIT ?)');
    const windowEdge = this.db.prepare(
      `SELECT timestamp FROM traces ${this.pinned('idx_traces_tenant_agent_timestamp')} WHERE tenant_id = ? AND agent_name = ? ORDER BY timestamp DESC LIMIT 1 OFFSET ?`,
    );
    const agentTraces = this.db.prepare(
      `SELECT COUNT(*) AS n FROM (SELECT 1 FROM traces ${this.pinned('idx_traces_tenant_agent_timestamp')} WHERE tenant_id = ? AND agent_name = ? LIMIT ?)`,
    );
    let window = 4 * Math.max(limit, 1);
    for (;;) {
      const evaluated = Number((evaluations.get(tenantId, window) as { n: number }).n);
      const traced = Number((agentTraces.get(tenantId, agentName, window) as { n: number }).n);
      if (evaluated < window || traced < window) {
        // One side fits in the window whole: read the smaller side (the walk by trace may stop sooner still).
        return traced <= evaluated ? (byTrace.all(tenantId, agentName, '', limit) as AgentLogRow[]) : (byEvaluation.all(tenantId, agentName, limit) as AgentLogRow[]);
      }
      const edge = windowEdge.get(tenantId, agentName, window - 1) as { timestamp: string };
      const rows = byTrace.all(tenantId, agentName, edge.timestamp, limit) as AgentLogRow[];
      if (rows.length >= limit) return rows;
      // At the rate this window held evaluations, `limit` of them lie about limit × window ÷ found traces back.
      window = Math.max(4 * window, Math.ceil((limit * window) / Math.max(rows.length, 1)));
    }
  }

  /*
   * Labels on the user's own traffic.
   *
   * One opinion per (evaluation, rule): labelling a fire that already
   * carries a label REPLACES it. A reader who changes their mind has one
   * current judgement, and counting both would weigh one fire twice in the
   * precision every verdict then reads. The steps a verdict was finished in
   * carry the same fire, so a label on one of them is on them all.
   */
  async insertVerdictLabel(tenantId: TenantId, label: Omit<VerdictLabel, 'labelledAt'> & { labelledAt?: string; rowOrigin?: string | null }): Promise<VerdictLabel> {
    assertTenant(tenantId);
    await this.finished.look();
    // After any TRUNCATE in flight (insertTraces says why).
    while (this.checkpointer?.truncateInProgress) await this.checkpointer.whenTruncated();
    const labelledAt = label.labelledAt ?? new Date().toISOString();
    const write = this.db.transaction(() => {
      const replace = this.db.prepare('DELETE FROM verdict_labels WHERE tenant_id = ? AND eval_id = ? AND rule_name IS ?');
      for (const step of this.finished.now().stepsOf(label.evalId)) replace.run(tenantId, step, label.ruleName);
      // Whose row the label stands on, kept with it (migration 024): the tally reads it after the evaluation is swept.
      this.db
        .prepare('INSERT INTO verdict_labels (id, tenant_id, eval_id, rule_name, label, note, labelled_at, row_origin) VALUES (?, ?, ?, ?, ?, ?, ?, ?)')
        .run(label.id, tenantId, label.evalId, label.ruleName, label.label, label.note, labelledAt, label.rowOrigin ?? null);
    });
    write();
    this.labelStamp = undefined;
    return { id: label.id, evalId: label.evalId, ruleName: label.ruleName, label: label.label, note: label.note, labelledAt };
  }

  async getLabelsForEval(tenantId: TenantId, evalId: string): Promise<VerdictLabel[]> {
    assertTenant(tenantId);
    await this.finished.look();
    const rows = this.db
      .prepare('SELECT id, eval_id, rule_name, label, note, labelled_at FROM verdict_labels WHERE tenant_id = ? AND eval_id IN (SELECT value FROM json_each(?)) ORDER BY labelled_at DESC')
      .all(tenantId, JSON.stringify(this.finished.now().stepsOf(evalId))) as Array<{ id: string; eval_id: string; rule_name: string | null; label: 'right' | 'wrong'; note: string | null; labelled_at: string }>;
    return rows.map((r) => ({ id: r.id, evalId: r.eval_id, ruleName: r.rule_name, label: r.label, note: r.note, labelledAt: r.labelled_at }));
  }

  async labelTallies(tenantId: TenantId, shipped: readonly string[] = []): Promise<LabelTallyRow[]> {
    assertTenant(tenantId);
    /*
     * A label was written on the first row of its name in the evaluation
     * (routes/labels.ts). Under a name in `shipped`, a label whose row was a
     * custom rule's is left out of the tally: it was written on the fire of
     * a custom rule that carried the name of a rule Iris ships, and would
     * weigh that rule's fires. Whose row it was is kept on the label
     * (`row_origin`, migration 024), so it holds after the retention sweep
     * deletes the evaluation. The column is empty for a label on the row of
     * a rule Iris ships, and for one a release before 0.22.0 wrote after the
     * upgrade (it names the columns it knows); such a label is read from the
     * stored evaluation while it is held (label-rows.ts), and is counted
     * where neither says, which leaves the second kind counted once its
     * evaluation is gone (#1072).
     */
    const rows = this.db
      .prepare(
        `SELECT l.rule_name AS rule_name, SUM(CASE WHEN l.label = 'right' THEN 1 ELSE 0 END) AS right, SUM(CASE WHEN l.label = 'wrong' THEN 1 ELSE 0 END) AS wrong
           FROM verdict_labels l
          WHERE l.tenant_id = ? AND l.rule_name IS NOT NULL
            AND NOT (
              l.rule_name IN (SELECT value FROM json_each(?))
              AND COALESCE(l.row_origin, (${storedRowOriginSql('l')}), '') = 'custom'
            )
          GROUP BY l.rule_name
          ORDER BY l.rule_name`,
      )
      .all(tenantId, JSON.stringify(shipped)) as Array<{ rule_name: string; right: number; wrong: number }>;
    return rows.map((r) => ({ ruleName: r.rule_name, right: Number(r.right), wrong: Number(r.wrong) }));
  }

  /*
   * `PRAGMA data_version` moves when another connection commits to the
   * database and stays put for this connection's own writes, so it answers
   * "did someone else write?" for the price of reading one counter. The
   * stamp is computed again only then, and after this connection's own
   * label write.
   */
  private labelStamp: { tenantId: TenantId; version: number; stamp: string } | undefined;

  async labelsStamp(tenantId: TenantId): Promise<string> {
    assertTenant(tenantId);
    const version = Number((this.db.prepare('PRAGMA data_version').get() as { data_version: number | bigint }).data_version);
    const held = this.labelStamp;
    if (held !== undefined && held.tenantId === tenantId && held.version === version) return held.stamp;
    const row = this.db.prepare('SELECT COUNT(*) AS n, MAX(labelled_at) AS newest FROM verdict_labels WHERE tenant_id = ?').get(tenantId) as { n: number | bigint; newest: string | null };
    const stamp = `${Number(row.n)}:${row.newest ?? ''}`;
    this.labelStamp = { tenantId, version, stamp };
    return stamp;
  }

  /** The newest `window` evaluations' rule results, each with its id, time and agent — the one scan the fire rate and the issues share. */
  private recentRuleResults(
    tenantId: TenantId,
    window: number,
  ): Array<{ id: string; traceId: string | null; createdAt: string; agent: string | null; results: Array<{ ruleName: string; passed: boolean; skipped?: boolean; evidence?: unknown[]; message?: string }> }> {
    const newest = Math.max(1, Math.floor(window));
    const counted = this.finished.counted(tenantId, '', null, { newest });
    const rows = this.db
      .prepare(
        `SELECT e.id AS id, e.trace_id AS trace_id, e.rule_results AS rule_results, e.created_at AS created_at, t.agent_name AS agent_name
           FROM ${counted.from}
           LEFT JOIN traces t ON t.trace_id = e.trace_id AND t.tenant_id = e.tenant_id
          WHERE ${counted.where}
          ORDER BY e.created_at DESC
          LIMIT ?`,
      )
      .all(...counted.params, newest) as Array<{ id: string; trace_id: string | null; rule_results: string | null; created_at: string; agent_name: string | null }>;
    return rows.map((row) => ({
      id: row.id,
      traceId: row.trace_id,
      createdAt: row.created_at,
      agent: row.agent_name,
      results: parseRuleResults<{ ruleName: string; passed: boolean; skipped?: boolean; evidence?: unknown[]; message?: string }>(row.rule_results),
    }));
  }

  async ruleFireStats(tenantId: TenantId, window: number): Promise<RuleFireStat[]> {
    assertTenant(tenantId);
    await this.finished.look();
    const stats = new Map<string, RuleFireStat>();
    for (const row of this.recentRuleResults(tenantId, window)) {
      for (const r of row.results) {
        if (r.skipped === true) continue;
        const s = stats.get(r.ruleName) ?? { ruleName: r.ruleName, judged: 0, fired: 0 };
        s.judged += 1;
        if (r.passed === false) s.fired += 1;
        stats.set(r.ruleName, s);
      }
    }
    return [...stats.values()].sort((a, b) => a.ruleName.localeCompare(b.ruleName));
  }

  async listIssues(tenantId: TenantId, window: number, options: { rule?: string; limit?: number } = {}): Promise<IssueGroup[]> {
    assertTenant(tenantId);
    await this.finished.look();
    const finished = this.finished.now();
    const fire = (evalId: string, rule: string): string => `${finished.firstOf(evalId)?.evalId ?? evalId}|${rule}`;
    const labels = new Map<string, 'right' | 'wrong'>();
    for (const l of this.db
      .prepare("SELECT eval_id, rule_name, label FROM verdict_labels WHERE tenant_id = ? AND rule_name IS NOT NULL")
      .all(tenantId) as Array<{ eval_id: string; rule_name: string; label: 'right' | 'wrong' }>) {
      labels.set(fire(l.eval_id, l.rule_name), l.label);
    }
    const groups = new Map<string, IssueGroup>();
    // Rows arrive newest first, so the first sighting of a group is its lastSeen and every later one pushes firstSeen back.
    for (const row of this.recentRuleResults(tenantId, window)) {
      for (const r of row.results) {
        if (r.skipped === true || r.passed !== false) continue;
        if (options.rule !== undefined && r.ruleName !== options.rule) continue;
        const signature = evidenceSignature({ evidence: r.evidence as never, message: r.message ?? '' });
        const key = issueKey(r.ruleName, signature);
        const g: IssueGroup = groups.get(key) ?? { key, ruleName: r.ruleName, signature, count: 0, agents: [], firstSeen: row.createdAt, lastSeen: row.createdAt, exampleEvalIds: [], exampleTraceIds: [], labelled: { right: 0, wrong: 0 } };
        g.count += 1;
        g.firstSeen = row.createdAt;
        if (row.agent !== null && !g.agents.includes(row.agent)) g.agents.push(row.agent);
        if (g.exampleEvalIds.length < 5) {
          g.exampleEvalIds.push(row.id);
          g.exampleTraceIds.push(row.traceId);
        }
        const l = labels.get(fire(row.id, r.ruleName));
        if (l === 'right') g.labelled.right += 1;
        else if (l === 'wrong') g.labelled.wrong += 1;
        groups.set(key, g);
      }
    }
    const out = [...groups.values()].sort((a, b) => b.count - a.count || b.lastSeen.localeCompare(a.lastSeen) || a.key.localeCompare(b.key));
    return options.limit !== undefined ? out.slice(0, Math.max(0, options.limit)) : out;
  }

  async getDriftWindow(tenantId: TenantId, since: string, until: string | null, run?: string): Promise<DriftWindow> {
    assertTenant(tenantId);
    await this.finished.look();
    const ofRun = run === undefined ? '' : ' AND COALESCE(e.run_id, t.run_id) = ?';
    const runParam = run === undefined ? [] : [run];
    const counted = this.finished.counted(tenantId, since, until);
    const row = this.db
      .prepare(
        `SELECT COUNT(*) AS evaluated,
                SUM(CASE WHEN e.passed = 1 THEN 1 ELSE 0 END) AS passed
           FROM ${counted.from}
           LEFT JOIN traces t ON t.trace_id = e.trace_id AND t.tenant_id = e.tenant_id
          WHERE ${counted.where}${ofRun}`,
      )
      .get(...counted.params, ...runParam) as { evaluated: number; passed: number | null };
    /*
     * The not-checked verdicts of the same window, in a statement of their
     * own that starts from the index holding only those rows (migration
     * 021). Counted in the statement above, the state would be read from
     * the end of every row in the window, past its rule results.
     */
    const notChecking = this.finished.counted(tenantId, since, until, NOT_CHECKED);
    const unchecked = this.db
      .prepare(
        `SELECT COUNT(*) AS n
           FROM ${notChecking.from}
           LEFT JOIN traces t ON t.trace_id = e.trace_id AND t.tenant_id = e.tenant_id
          WHERE ${notChecking.where}${ofRun}`,
      )
      .get(...notChecking.params, ...runParam) as { n: number | bigint };

    const evaluated = Number(row.evaluated ?? 0);
    const passed = Number(row.passed ?? 0);
    return {
      since,
      until,
      evaluated,
      passed,
      notChecked: Number(unchecked.n),
      // "0 of 0" is unknown, not zero. A window with nothing in it that
      // reported a rate of 0 would draw a cliff on the chart.
      passRate: evaluated > 0 ? passed / evaluated : null,
    };
  }

  async getEvalStatsRules(tenantId: TenantId, period: EvalStatsPeriod): Promise<EvalStatsRuleBreakdown[]> {
    assertTenant(tenantId);
    await this.finished.look();
    const since = this.periodToSince(period);

    const counted = this.finished.counted(tenantId, since, null);
    const rows = this.db.prepare(`
      SELECT e.rule_results AS rule_results
      FROM ${counted.from}
      WHERE ${counted.where}
    `).all(...counted.params) as Array<{ rule_results: string }>;

    const ruleMap = new Map<string, { totalRun: number; failCount: number }>();

    for (const row of rows) {
      const rules = parseRuleResults<{ ruleName: string; passed: boolean; skipped?: boolean }>(row.rule_results);
      for (const r of rules) {
        if (r.skipped) continue;
        const entry = ruleMap.get(r.ruleName) ?? { totalRun: 0, failCount: 0 };
        entry.totalRun++;
        if (!r.passed) entry.failCount++;
        ruleMap.set(r.ruleName, entry);
      }
    }

    const result: EvalStatsRuleBreakdown[] = [];
    for (const [rule, stats] of ruleMap) {
      result.push({
        rule,
        passRate: stats.totalRun > 0
          ? Math.round(((stats.totalRun - stats.failCount) / stats.totalRun) * 1000) / 1000
          : 0,
        totalRun: stats.totalRun,
        failCount: stats.failCount,
      });
    }

    result.sort((a, b) => a.passRate - b.passRate);

    return result;
  }

  async getEvalStatsFailures(tenantId: TenantId, period: EvalStatsPeriod, limit: number): Promise<EvalStatsFailure[]> {
    assertTenant(tenantId);
    await this.finished.look();
    const since = this.periodToSince(period);

    const counted = this.finished.counted(tenantId, since, null, { only: (e) => `${e}.passed = 0 AND ${e}.verdict_state IS NOT 'unknown'`, newest: limit });
    const rows = this.db.prepare(`
      SELECT
        e.trace_id,
        COALESCE(t.agent_name, 'unknown') AS agent_name,
        e.rule_results,
        e.score,
        e.output_text,
        e.created_at AS created_at
      FROM ${counted.from}
      LEFT JOIN traces t ON t.tenant_id = e.tenant_id AND t.trace_id = e.trace_id
      WHERE ${counted.where}
      ORDER BY e.created_at DESC
      LIMIT ?
    `).all(...counted.params, limit) as Array<{
      trace_id: string | null;
      agent_name: string;
      rule_results: string;
      score: number;
      output_text: string;
      created_at: string;
    }>;

    return rows.map((r) => {
      const rules = parseRuleResults<{ ruleName: string; passed: boolean; skipped?: boolean; critical?: boolean; role?: string }>(r.rule_results);
      // A rule that fired, never one that only skipped; and of those the one that can decide a verdict, before a measurement that only advises.
      const fired = rules.filter((rule) => !rule.passed && rule.skipped !== true);
      const failingRule = fired.find((rule) => rule.critical === true) ?? fired.find((rule) => rule.role === 'gate' || rule.role === 'veto' || rule.role === 'risk') ?? fired[0];

      return {
        traceId: r.trace_id ?? '',
        agent: r.agent_name,
        rule: failingRule?.ruleName ?? 'unknown',
        score: Math.round(r.score * 1000) / 1000,
        output: r.output_text.length > 200 ? r.output_text.slice(0, 200) + '...' : r.output_text,
        timestamp: r.created_at,
      };
    });
  }

  /** Run a sweep so close() can wait for it to stop at its next step. */
  private async tracked<T>(sweep: Promise<T>): Promise<T> {
    this.sweeps.add(sweep);
    try {
      return await sweep;
    } finally {
      this.sweeps.delete(sweep);
    }
  }

  /**
   * The retention sweep of traces, in steps: a few traces per transaction,
   * sized to stay under BUILD_STEP_MS from the last step's work and time, with the
   * event loop free between steps, so the server answers while it runs. It
   * was one transaction, and at 100,000 agent-loop traces a sweep of 3% held
   * the event loop for seconds (search-index.ts, the retention sweep, says
   * how each step erases the index). Resumable: a closing server stops it at
   * its next step, and the next sweep deletes what is still past the window.
   * Resolves when the swept traces are erased from the index too.
   *
   * The pinned baseline run is kept. A baseline is the `before` every later
   * run is compared against, pinned on purpose, and the sweep used to delete
   * it like any other trace: a run pinned 31 days ago compared against
   * nothing. Each step reads which run is pinned inside its own
   * transaction, so a pin made while a sweep runs is honoured from the next
   * step. Unpinning the run, `delete_trace` and `--purge` still remove it.
   */
  async deleteTracesOlderThan(tenantId: TenantId, days: number): Promise<number> {
    assertTenant(tenantId);
    const cutoff = new Date(Date.now() - days * 24 * 60 * 60 * 1000).toISOString();
    return this.tracked(this.sweepTraces(tenantId, cutoff));
  }

  private async sweepTraces(tid: TenantId, cut: string): Promise<number> {
    if (this.closing) return 0;
    this.ensureCheckpointer();
    if (this.filterIndex || this.readPaths) await this.indexesAfterStart();
    // Read from the file: another process may have forfeited the index (and each merge-mode step checks again, in its transaction).
    const indexing = this.indexStillKept();
    // Keeping none, and the forfeited index holds rows again (an older release with FTS5 still writes it): erased again, and the sweep returns once that is done.
    if (!indexing && this.searchIndex === 'unavailable' && forfeitedRemain(this.db)) this.eraseForfeited();
    const mode = indexing
      ? sweepEraseMode(
          Number((this.db.prepare(`SELECT COUNT(*) AS n FROM ${SEARCH_DOCS_TABLE} d JOIN traces t ON t.trace_id = d.trace_id WHERE t.tenant_id = ? AND t.timestamp < ? AND ${NOT_THE_BASELINE_RUN('t.run_id')}`).get(tid, cut, tid) as { n: number }).n),
          Number((this.db.prepare(`SELECT COUNT(*) AS n FROM ${SEARCH_DOCS_TABLE}`).get() as { n: number }).n),
        )
      : 'rows';
    /*
     * Oldest first, from where the last step stopped. Without the cursor
     * every step would walk past the kept baseline traces again before it
     * found one to delete. `>=` because a step can stop inside a group of
     * traces that share one timestamp.
     */
    const pick = this.db.prepare(
      `SELECT rowid AS r, trace_id, timestamp FROM traces WHERE tenant_id = ? AND timestamp >= ? AND timestamp < ? AND ${NOT_THE_BASELINE_RUN('traces.run_id')} ORDER BY timestamp LIMIT ?`,
    );
    // Compiled with the index's triggers, which a SQLite without FTS5 cannot run where another process put them back (writeOrForfeit).
    const remove = this.writeNowOrForfeit(() => this.db.prepare('DELETE FROM traces WHERE rowid IN (SELECT value FROM json_each(?))'));
    let from = '';
    const step = this.db.transaction((max: number): number => {
      const rows = pick.all(tid, from, cut, tid, max) as Array<{ r: number; trace_id: string; timestamp: string }>;
      if (rows.length === 0) return 0;
      // Same erasure as deleteTrace: an evaluation younger than the window
      // whose trace is swept keeps its verdict and loses its text.
      this.eraseEvaluationsOfTraces(tid, rows.map((r) => r.trace_id));
      const run = () => remove.run(JSON.stringify(rows.map((r) => Number(r.r)))).changes;
      const n = indexing && mode === 'merge' && this.indexStillKept() ? deleteOwingMerge(this.db, run) : run();
      // Moved on once the batch is deleted: a step that failed (writeNowOrForfeit) is made again from where it began.
      from = String(rows[rows.length - 1].timestamp);
      return n;
    });
    let deleted = 0;
    let batch = SWEEP_BATCH;
    while (!this.closing) {
      await this.beforeWriteStep();
      const started = performance.now();
      const n = this.writeNowOrForfeit(() => step.immediate(batch));
      if (n === 0) break;
      deleted += n;
      batch = nextStepSize(batch, performance.now() - started, SWEEP_BATCH_RANGE);
      await yieldToRequests();
    }
    /*
     * The sweep returns once the merge it owes is done, and not before: a
     * merge that stopped on an error fails the sweep, which is then never
     * reported as done while the swept words are still in the index's
     * pages. A closing store stops it at its next step; the next start
     * carries it on, as it does the deletes.
     */
    while (indexing && this.indexKept && !this.closing && mergeOwed(this.db)) {
      const failed = await this.settleOwedMerge();
      if (failed) {
        throw new Error(
          `the sweep deleted ${deleted} trace(s), but merging the search index after it failed (${failed.message}). Their words stay in the index's pages, where no search finds them, until the next sweep or start finishes the merge.`,
        );
      }
    }
    // Including one a step started (writeNowOrForfeit): the index it erases held the swept traces' words too.
    await this.forfeitErase;
    return deleted;
  }

  async deleteEvalResultsOlderThan(tenantId: TenantId, days: number): Promise<number> {
    assertTenant(tenantId);
    const cutoff = new Date(Date.now() - days * 24 * 60 * 60 * 1000).toISOString();
    return this.tracked(this.sweepEvalResults(tenantId, cutoff));
  }

  /** The evaluation sweep, in steps like the trace sweep. */
  private async sweepEvalResults(tid: TenantId, cut: string): Promise<number> {
    /*
     * created_at, not the linked trace's timestamp: an unlinked eval has
     * no trace, and a linked one whose trace was already swept has a NULL
     * trace_id — either way the eval's own age is the only age it has.
     * Rows are ISO-8601 here (write path + migration 005), so the string
     * comparison against an ISO cutoff is exact.
     */
    /*
     * The pinned baseline run's evaluations are kept with its traces. The
     * run of an evaluation is its own run_id when set and its trace's
     * otherwise (listRuns says why), so both are read.
     */
    const pick = this.db.prepare(
      `SELECT e.rowid AS r, e.created_at AS c FROM eval_results e
        WHERE e.tenant_id = ? AND e.created_at >= ? AND e.created_at < ?
          AND ${NOT_THE_BASELINE_RUN('COALESCE(e.run_id, (SELECT t.run_id FROM traces t WHERE t.tenant_id = e.tenant_id AND t.trace_id = e.trace_id))')}
        ORDER BY e.created_at LIMIT ?`,
    );
    const remove = this.db.prepare('DELETE FROM eval_results WHERE rowid IN (SELECT value FROM json_each(?))');
    // Oldest first, from where the last step stopped (sweepTraces says why).
    let from = '';
    const step = this.db.transaction((max: number): number => {
      const rows = pick.all(tid, from, cut, tid, max) as Array<{ r: number; c: string }>;
      if (rows.length === 0) return 0;
      from = String(rows[rows.length - 1].c);
      return remove.run(JSON.stringify(rows.map((r) => Number(r.r)))).changes;
    });
    let deleted = 0;
    let batch = EVAL_SWEEP_BATCH;
    while (!this.closing) {
      await this.beforeWriteStep();
      const started = performance.now();
      const n = step.immediate(batch);
      if (n === 0) break;
      deleted += n;
      batch = nextStepSize(batch, performance.now() - started, EVAL_SWEEP_BATCH_RANGE);
      await yieldToRequests();
    }
    return deleted;
  }

  async keptPastRetention(tenantId: TenantId, days: number): Promise<{ runId: string; traces: number; evaluations: number } | null> {
    assertTenant(tenantId);
    const runId = await this.getBaselineRun(tenantId);
    if (runId === null) return null;
    const cutoff = new Date(Date.now() - days * 24 * 60 * 60 * 1000).toISOString();
    const traces = Number((this.db.prepare('SELECT COUNT(*) AS n FROM traces WHERE tenant_id = ? AND timestamp < ? AND run_id = ?').get(tenantId, cutoff, runId) as { n: number }).n);
    const evaluations = Number(
      (
        this.db
          .prepare(
            `SELECT COUNT(*) AS n FROM eval_results e
              WHERE e.tenant_id = ? AND e.created_at < ?
                AND COALESCE(e.run_id, (SELECT t.run_id FROM traces t WHERE t.tenant_id = e.tenant_id AND t.trace_id = e.trace_id)) = ?`,
          )
          .get(tenantId, cutoff, runId) as { n: number }
      ).n,
    );
    return traces + evaluations > 0 ? { runId, traces, evaluations } : null;
  }

  async purge(tenantId: TenantId): Promise<{ traces: number; evalResults: number }> {
    return this.writeOrForfeit(() => this.purgeOnce(tenantId));
  }

  /** purge, once (writeOrForfeit). */
  private async purgeOnce(tenantId: TenantId): Promise<{ traces: number; evalResults: number }> {
    assertTenant(tenantId);
    // After any TRUNCATE in flight (insertTraces says why).
    while (this.checkpointer?.truncateInProgress) await this.checkpointer.whenTruncated();
    const deleteAll = this.db.transaction(() => {
      const evalResults = this.db.prepare('DELETE FROM eval_results WHERE tenant_id = ?').run(tenantId).changes;
      // spans cascade (FK ON DELETE CASCADE).
      const remove = () => this.db.prepare('DELETE FROM traces WHERE tenant_id = ?').run(tenantId).changes;
      const kept = this.indexStillKept();
      const indexed = kept ? Number((this.db.prepare(`SELECT COUNT(*) AS n FROM ${SEARCH_DOCS_TABLE} WHERE tenant_id = ?`).get(tenantId) as { n: number }).n) : 0;
      const traces = kept ? bulkIndexDelete(this.db, indexed, remove) : remove();
      // A retired or forfeited index holds this tenant's words with every other's, and is out of use: erased whole (purgeEveryTenant says why here).
      this.eraseIndexNotKept();
      return { traces, evalResults };
    });
    const counts = deleteAll();
    await this.compactAfterPurge();
    return counts;
  }

  /**
   * What `--purge` runs: the delete purge makes for one tenant, made for
   * every tenant in the file, in one transaction, and the file compacted
   * once after it. Every indexed trace is going, so bulkIndexDelete empties
   * the search index outright ('delete-all'); spans and case_runs cascade
   * with their traces, and the index's triggers take a queued trace off the
   * queue.
   */
  async purgeEveryTenant(): Promise<PurgeEveryTenantResult> {
    return this.writeOrForfeit(() => this.purgeEveryTenantOnce());
  }

  /** purgeEveryTenant, once (writeOrForfeit). */
  private async purgeEveryTenantOnce(): Promise<PurgeEveryTenantResult> {
    // After any TRUNCATE in flight (insertTraces says why).
    while (this.checkpointer?.truncateInProgress) await this.checkpointer.whenTruncated();
    const deleteAll = this.db.transaction((): PurgeEveryTenantResult => {
      // Counted before anything goes. A span carries its own tenant_id, which need not be its trace's.
      const tenants = Number(
        (this.db.prepare('SELECT COUNT(*) AS n FROM (SELECT tenant_id FROM traces UNION SELECT tenant_id FROM spans UNION SELECT tenant_id FROM eval_results)').get() as { n: number }).n,
      );
      const evalResults = this.db.prepare('DELETE FROM eval_results').run().changes;
      // spans and case_runs cascade (FK ON DELETE CASCADE).
      const remove = () => this.db.prepare('DELETE FROM traces').run().changes;
      const kept = this.indexStillKept();
      const indexed = kept ? Number((this.db.prepare(`SELECT COUNT(*) AS n FROM ${SEARCH_DOCS_TABLE}`).get() as { n: number }).n) : 0;
      const traces = kept ? bulkIndexDelete(this.db, indexed, remove) : remove();
      /*
       * An index retired when storage.searchIndex was turned off, or when a
       * rebuild replaced it, holds the words of every trace it indexed, and
       * so does one forfeited on a SQLite without FTS5. The start erases
       * either in steps, after it, and a --purge exits before that is done.
       * Erased here, in this transaction, so the commit that deletes the
       * traces is the one that removes their words: a kill at any point
       * leaves both or neither.
       */
      this.eraseIndexNotKept();
      return { traces, evalResults, tenants };
    });
    const counts = deleteAll();
    await this.compactAfterPurge();
    return counts;
  }

  /**
   * What a purge does, in its transaction, to an index this store does not
   * keep: a retired one is dropped where FTS5 is here, and one forfeited
   * (search-index.ts, an index no process here can keep) has every row
   * deleted, which needs no FTS5.
   */
  private eraseIndexNotKept(): void {
    if (fts5Available(this.db)) dropRetiredIndex(this.db);
    if (!this.indexKept) emptyForfeitedIndex(this.db);
  }

  /*
   * VACUUM rebuilds the file from the rows that are left, so the freed
   * pages (already zeroed by secure_delete) are dropped rather than kept as
   * free-list slack, and the TRUNCATE checkpoint then folds the WAL into
   * the main file and cuts it to zero bytes, so neither iris.db nor
   * iris.db-wal keeps a copy of what was just deleted. Skipped for
   * :memory: (nothing on disk to clean).
   */
  private async compactAfterPurge(): Promise<void> {
    if (this.dbPath !== ':memory:') {
      this.db.exec('VACUUM');
    }
    await this.checkpoint();
  }

  /**
   * Copy the WAL into iris.db and empty it, so deleted rows survive in
   * neither (the retention sweep and --purge call this after they delete).
   * The same route as delete_trace's, tried now and, while a reader holds
   * it off, again until nothing is reading (eraseFromFile); on the
   * checkpoint worker's connection when it runs, since after a sweep the
   * log can be large and copying it is not a delete's few pages.
   */
  async checkpoint(): Promise<void> {
    // What waits on the search index queue is written first (#729), so the indexer's next step does not refill the log this empties.
    if (this.indexKept && !this.closing) await this.drainQueue(Infinity);
    await this.eraseFromFile(true);
  }

  /**
   * Rewrite iris.db from the rows it keeps, then copy the log into it and
   * empty it (#758): what the retention sweep runs after it deleted rows
   * (src/retention.ts, retention.rewriteAfterSweep).
   *
   * secure_delete zeroes a row where it is when it is deleted. But SQLite's
   * b-tree moves rows between pages as pages fill and empty, and a page a
   * row left can keep the old copy in its unused space, readable with
   * `strings`, for as long as that page holds other rows. No delete reaches
   * that copy. VACUUM builds the file again from the live rows, so no
   * such copy is carried over, and the TRUNCATE checkpoint after it puts the
   * rebuilt pages over the old ones and empties iris.db-wal.
   *
   * It runs once the store's own background writes are done (the index
   * build, the risk fill, a merge the sweep owed), on the checkpoint
   * worker's connection, so the event loop is free while it runs. It holds
   * the write lock from start to end and counts as a TRUNCATE in flight
   * (checkpointer.ts, vacuum), so every write of this process that waits
   * for a TRUNCATE (log_trace, an ingest batch, delete_trace, the
   * background steps) waits for it the same way, off the event loop, and
   * cannot time out on the lock. A writer that does not wait there, another
   * process or the judge's spend ledger, waits in its busy handler, at most
   * BUSY_TIMEOUT_MS: retention.rewriteMaxMB is set from what a rewrite
   * takes, so that one ends well inside that. Without a worker, it runs on
   * this connection and holds the event loop for its length, as the
   * upgrade's copy does without one.
   *
   * VACUUM keeps a rowid where the table has an INTEGER PRIMARY KEY or an
   * index, and every rowid table here has one or the other (a test reads
   * the schema for it), so the rowids the search index walks are the same
   * after it.
   */
  async rewriteFile(maxBytes: number): Promise<FileRewrite> {
    if (this.dbPath === ':memory:') return { rewritten: false, reason: 'in-memory' };
    if (this.closing) return { rewritten: false, reason: 'closing' };
    const bytes = this.fileBytes();
    if (bytes > maxBytes) return { rewritten: false, reason: 'over-size', bytes };
    return this.tracked(this.rewriteNow(bytes));
  }

  private async rewriteNow(bytesBefore: number): Promise<FileRewrite> {
    const began = performance.now();
    while (this.filterIndex || this.readPaths || this.searchBuild || this.merging || this.riskFill) await Promise.all([this.filterIndex, this.readPaths, this.searchBuild, this.merging, this.riskFill]);
    this.ensureCheckpointer();
    const worker = this.checkpointer;
    const onWorker = worker !== undefined && (await worker.whenStarted()) && worker.active;
    if (this.closing) return { rewritten: false, reason: 'closing' };
    let on: 'worker' | 'connection' = 'connection';
    if (onWorker) {
      try {
        await worker.vacuum();
        on = 'worker';
      } catch (err) {
        // Refused there: thrown as SQLite said it. A worker that stopped mid-way rolled its VACUUM back, and this connection runs it instead.
        if (worker.active) throw err;
      }
    }
    if (on === 'connection') {
      // After any TRUNCATE in flight (insertTraces says why).
      while (this.checkpointer?.truncateInProgress) await this.checkpointer.whenTruncated();
      this.db.exec('VACUUM');
    }
    const logEmptied = await this.eraseFromFile(true);
    return { rewritten: true, ms: performance.now() - began, bytesBefore, bytesAfter: this.fileBytes(), on, logEmptied };
  }

  /** The file's size as this connection reads it: its pages times the page size. */
  private fileBytes(): number {
    const out = this.db.pragma('page_count') as Array<{ page_count: number }> | { page_count: number };
    return Number((Array.isArray(out) ? out[0] : out).page_count) * this.pageBytes();
  }

  async deleteTrace(tenantId: TenantId, traceId: string): Promise<boolean> {
    return this.writeOrForfeit(() => this.deleteTraceOnce(tenantId, traceId));
  }

  /** deleteTrace, once (writeOrForfeit). */
  private async deleteTraceOnce(tenantId: TenantId, traceId: string): Promise<boolean> {
    assertTenant(tenantId);
    // Tenant-scoped: a trace id owned by a different tenant is
    // untouchable from this call. Cross-tenant deletions are not just
    // denied — they're invisible (no indication the id even exists).
    //
    // The right-to-erasure fix: eval_results.trace_id is ON DELETE SET
    // NULL, so the delete alone left every linked evaluation behind with
    // output_text verbatim — including what no_pii had flagged — orphaned
    // and readable. The text is erased in the same transaction, BEFORE the
    // FK can orphan the rows.
    const run = this.db.transaction((tid: TenantId, id: string): number => {
      // Under the write lock: an index another process set aside stands this store down here, and its erasure starts, whether or not the store searches again.
      this.indexStillKept();
      const exists = this.db.prepare('SELECT 1 FROM traces WHERE tenant_id = ? AND trace_id = ?').get(tid, id);
      if (!exists) return 0;
      this.eraseEvaluationsOfTraces(tid, [id]);
      return this.db.prepare('DELETE FROM traces WHERE tenant_id = ? AND trace_id = ?').run(tid, id).changes;
    });
    /*
     * Read-then-write under IMMEDIATE, so the write lock is taken before the
     * read. Deferred, a TRUNCATE the checkpoint worker ran between the read
     * and the write (an erasure it was just asked for) moved the log under
     * the read's snapshot, and the delete failed with "database is locked"
     * at once, without waiting: the stress test hit it 3 times in 26
     * runs. A TRUNCATE already in flight is waited out here, off the event
     * loop, rather than in the busy handler, on it.
     */
    while (this.checkpointer?.truncateInProgress) await this.checkpointer.whenTruncated();
    const deleted = run.immediate(tenantId, traceId) > 0;
    /*
     * secure_delete zeroes the freed pages, but in WAL mode the zeroed
     * pages go to the WAL and iris.db keeps the old ones, with the trace's
     * text on them, until a checkpoint copies them back (#703). The
     * retention sweep and --purge checkpoint after they delete; so does
     * this, so the text is gone from the file when the call returns, not at
     * some later checkpoint. TRUNCATE also empties the WAL, which held the
     * text again if the trace was written since the last checkpoint.
     */
    if (deleted) await this.eraseFromFile();
    return deleted;
  }

  /**
   * Copy freed pages into iris.db and empty the WAL, now if nothing is
   * reading the file, else as soon as nothing is. A TRUNCATE checkpoint
   * waits for every reader that started before it, and the search worker
   * is one: waiting here held the event loop for the rest of that search
   * (500 to 600 ms for the costliest at 100,000 traces, measured on the
   * machine in the changelog). So it is tried without waiting, and while a
   * reader holds it off, tried again every ERASE_RETRY_MS, off the event
   * loop's back; close() makes the last try, after the worker has closed.
   * Whether the WAL was emptied before it returned.
   */
  private async eraseFromFile(onWorker = false): Promise<boolean> {
    if (this.dbPath === ':memory:' || this.closing) return false;
    if (await this.truncateCheckpointNow(onWorker)) return true;
    /*
     * Held off. The checkpoint worker's own work can do that: its
     * connection opening (it starts at the store's first write, so a delete
     * straight after that write meets it) or a copy in progress. Both are
     * short, and a TRUNCATE sent to the worker runs as soon as they end, so
     * the worker is waited for and asked before anything is treated as a
     * reader to wait out. On a Windows CI runner with the built-in driver,
     * two erasures met the worker still opening its connection.
     */
    const worker = this.checkpointer;
    if (worker && !this.closing && (await worker.whenStarted())) {
      /*
       * And for up to ERASE_WAIT_MS more, tried again on the worker every
       * ERASE_RETRY_MS, with the event loop free: under the stress test a
       * hold on the file that neither connection's attempt names outlasted
       * the first try by tens of milliseconds (both TRUNCATEs busy, 10 ms
       * apart, and the retry succeeding later), on Linux with the built-in
       * driver. A reader that holds the file longer, a search, is left to
       * the retry below, as before.
       */
      const until = performance.now() + ERASE_WAIT_MS;
      for (;;) {
        if (this.closing) break;
        if (await this.truncateCheckpointNow(true)) return true;
        if (performance.now() + ERASE_RETRY_MS > until) break;
        await new Promise((r) => setTimeout(r, ERASE_RETRY_MS));
      }
    }
    let trying = false;
    this.eraseRetry ??= setInterval(() => {
      if (trying) return;
      trying = true;
      void this.truncateCheckpointNow(onWorker).then((done) => {
        trying = false;
        if (!done && !this.closing) return;
        clearInterval(this.eraseRetry);
        this.eraseRetry = undefined;
      });
    }, ERASE_RETRY_MS).unref();
    return false;
  }

  /**
   * A TRUNCATE checkpoint that gives up at once rather than wait for a
   * reader; whether it emptied the WAL. `onWorker`: on the checkpoint
   * worker's connection when it runs (checkpointer.ts), so copying a large
   * log never holds the event loop. A delete's own erasure is tried on this
   * connection first: its log is a few pages, and it should not wait behind
   * the worker's periodic checkpoint for its answer unless this connection
   * was held off (eraseFromFile).
   */
  private async truncateCheckpointNow(onWorker = false): Promise<boolean> {
    if (onWorker && this.checkpointer?.active) {
      try {
        return await this.checkpointer.truncate();
      } catch {
        // The worker stopped mid-request: this connection takes over, below.
      }
    }
    return this.truncateCheckpointHere();
  }

  private truncateCheckpointHere(): boolean {
    this.db.pragma('busy_timeout = 0');
    try {
      const out = this.db.pragma('wal_checkpoint(TRUNCATE)') as { busy: number } | Array<{ busy: number }> | undefined;
      const row = Array.isArray(out) ? out[0] : out;
      return row !== undefined && Number(row.busy) === 0;
    } catch {
      return false;
    } finally {
      this.db.pragma(`busy_timeout = ${BUSY_TIMEOUT_MS}`);
    }
  }

  /**
   * Blank every text field of the evaluations linked to these traces and
   * stamp erased_at (migration 007). Verdict, scores, criticality and the
   * evidence OFFSETS stay — they carry no text — so history and drift
   * analytics keep working over an erased row.
   */
  private eraseEvaluationsOfTraces(tenantId: TenantId, traceIds: readonly string[]): number {
    if (traceIds.length === 0) return 0;
    const now = new Date().toISOString();
    const select = this.db.prepare('SELECT id, rule_results FROM eval_results WHERE tenant_id = ? AND trace_id = ?');
    /*
     * And the evaluations made beside the trace (migration 020). They hold
     * text a caller passed about this trace, often the same text, and no
     * foreign key reaches them: left out, deleting a trace would leave what
     * no_pii had flagged readable in a row that still names the trace.
     */
    const selectBeside = this.db.prepare('SELECT id, rule_results FROM eval_results WHERE tenant_id = ? AND reference_trace_id = ?');
    const update = this.db.prepare(
      'UPDATE eval_results SET output_text = ?, expected_text = NULL, suggestions = ?, rule_results = ?, erased_at = ? WHERE tenant_id = ? AND id = ?',
    );
    let erased = 0;
    for (const traceId of traceIds) {
      const linked = [...select.all(tenantId, traceId), ...selectBeside.all(tenantId, traceId)] as Array<{ id: string; rule_results: string }>;
      for (const row of linked) {
        const rules = parseRuleResults<EvalRuleResult>(row.rule_results);
        const erasedRules = rules.map((r) => ({
          ...r,
          message: ERASED_MESSAGE,
          ...(r.skipReason ? { skipReason: ERASED_MESSAGE } : {}),
        }));
        update.run('', '[]', JSON.stringify(erasedRules), now, tenantId, row.id);
        erased += 1;
      }
    }
    return erased;
  }

  /**
   * The steps of the trace a stored verdict scored, for the verdict's words
   * to read a tool's reason from where its evidence holds none of the tool's
   * text (eval/next-step.ts). Read when the words first ask, once per row:
   * the record's tool calls, or its TOOL spans where it has none, as the
   * rules read them (toSteps). A row made beside a trace carries
   * reference_trace_id and no trace_id, and a deleted trace leaves none:
   * their words say where the reason is instead.
   */
  private scoredStepsOf(row: Record<string, unknown>): ((index: number) => Step | undefined) | undefined {
    const traceId = row.trace_id;
    const tenantId = row.tenant_id;
    if (typeof traceId !== 'string' || typeof tenantId !== 'string') return undefined;
    let steps: readonly Step[] | null | undefined;
    return (index) => {
      steps ??= this.readScoredSteps(tenantId, traceId);
      return steps?.[index];
    };
  }

  private readScoredSteps(tenantId: string, traceId: string): readonly Step[] | null {
    try {
      const trace = this.db.prepare('SELECT tool_calls FROM traces WHERE tenant_id = ? AND trace_id = ?').get(tenantId, traceId) as { tool_calls?: string | null } | undefined;
      if (trace === undefined) return null;
      const toolCalls = trace.tool_calls ? (readStoredJson(trace.tool_calls, traceId) as ToolCallRecord[]) : undefined;
      if (Array.isArray(toolCalls) && toolCalls.length > 0) return toSteps({ toolCalls });
      const spans = (this.db.prepare('SELECT * FROM spans WHERE tenant_id = ? AND trace_id = ? ORDER BY start_time').all(tenantId, traceId) as Array<Record<string, unknown>>).map((r) => this.rowToSpan(r));
      return toSteps({ spans });
    } catch {
      // A trace the store cannot read back (StoredValueTooDeepError) gives no reason: the words point at it.
      return null;
    }
  }

  /** Whether storedOutputText cut spans from this row's text under storage.redact, so offsets into the output as sent are moved past each cut to read it. */
  private cutFrom(result: Pick<EvalResult, 'rule_results'>): boolean {
    if (this.redact !== 'critical_spans') return false;
    return result.rule_results.some((r) => r.critical === true && !r.passed && !r.skipped && (r.evidence ?? []).some((e) => e.type === 'span' && e.source === 'output'));
  }

  /**
   * storage.redact = 'critical_spans': the spans a critical detector fired
   * on are replaced in the STORED text by [REDACTED:<pattern>]. The
   * evidence offsets are left as computed — they index the text the caller
   * saw, which is what a reader of the evidence needs — and the option's
   * documentation says so.
   *
   * ONLY spans into the agent's own output, and from 0.11.0 that is a
   * decision rather than an accident. `no_injection_compliance` is the first
   * rule to report a span whose source is `tool_outputs[i]`, and those
   * offsets index a TOOL RESULT, not this text — splicing them here would
   * corrupt stored output at meaningless positions. The filter below is what
   * stops that, and the test in tests/unit/storage/redact.test.ts is what
   * keeps it stopped.
   *
   * The trace itself is deliberately NOT redacted, and this is a stated
   * non-goal rather than an omission: an injected payload inside a stored
   * tool result is the RECORD OF THE ATTACK. Stripping it would destroy the
   * evidence that the verdict points at, leaving a finding whose subject no
   * longer exists. A deployment that must not retain such text deletes the
   * trace, which erases it.
   *
   * A verdict that finished another (Provenance.finishes) carries the text
   * that one was stored with, by whichever process stored it. Where spans were
   * cut from it already these offsets no longer index it, and it is kept as it
   * is; where it is the trace's own still, it is cut here like any other.
   */
  private storedOutputText(tenantId: TenantId, result: EvalResult): string | null {
    const text = result.output_text;
    if (this.redact !== 'critical_spans' || !text) return text ?? null;
    const spans = result.rule_results
      .filter((r) => r.critical === true && !r.passed && !r.skipped)
      // `source === 'output'` is load-bearing: see the note above.
      .flatMap((r) => (r.evidence ?? []).filter((e): e is Extract<Evidence, { type: 'span' }> => e.type === 'span' && e.source === 'output'));
    if (spans.length === 0) return text;
    if (result.provenance?.finishes !== undefined) {
      const trace = this.db.prepare('SELECT output FROM traces WHERE tenant_id = ? AND trace_id = ?').get(tenantId, result.trace_id ?? null) as { output: string | null } | undefined;
      if (trace?.output !== text) return text;
    }
    const seen = new Set<string>();
    let out = text;
    for (const s of [...spans].sort((a, b) => b.start - a.start)) {
      const key = `${s.start}:${s.end}`;
      if (seen.has(key) || s.start >= s.end || s.end > out.length) continue;
      seen.add(key);
      out = `${out.slice(0, s.start)}[REDACTED:${s.label}]${out.slice(s.end)}`;
    }
    return out;
  }

  async getDistinctValues(tenantId: TenantId, column: string): Promise<string[]> {
    assertTenant(tenantId);
    /*
     * A skip scan of the (tenant, column) index: seek the smallest value,
     * then the smallest value above it, and so on — one index seek per
     * distinct value, however many traces carry each (#711). SELECT
     * DISTINCT read every trace of the tenant instead: 0.2 to 0.4 s at
     * 100,000 traces for seven agents and two frameworks, on every
     * dashboard load.
     */
    const indexes: Record<string, string> = {
      agent_name: 'idx_traces_tenant_agent_timestamp',
      framework: 'idx_traces_tenant_framework',
    };
    const index = indexes[column];
    if (!index) {
      throw new Error(`Column '${column}' is not queryable (allowed: ${Object.keys(indexes).join(', ')})`);
    }
    const rows = this.db
      .prepare(
        `WITH RECURSIVE v(value) AS (
           SELECT MIN(${column}) FROM traces ${this.pinned(index)} WHERE tenant_id = ? AND ${column} IS NOT NULL
           UNION ALL
           SELECT (SELECT MIN(${column}) FROM traces ${this.pinned(index)} WHERE tenant_id = ? AND ${column} > v.value) FROM v WHERE v.value IS NOT NULL
         )
         SELECT value FROM v WHERE value IS NOT NULL ORDER BY value`,
      )
      .all(tenantId, tenantId) as Array<{ value: string }>;
    return rows.map((row) => row.value);
  }

  /**
   * Rows read back as traces, by id, and a note for each row that holds a
   * value nested too deep to read back (stored-depth.ts): a list leaves
   * such a trace out and says so, and answers every other one.
   */
  private readTraceRows(rows: ReadonlyArray<Record<string, unknown>>): { traces: Map<string, Trace>; heldBack: HeldBackTrace[] } {
    const traces = new Map<string, Trace>();
    const held: HeldBackTrace[] = [];
    for (const row of rows) {
      try {
        traces.set(row.trace_id as string, this.rowToTrace(row));
      } catch (err) {
        if (!(err instanceof StoredValueTooDeepError)) throw err;
        held.push(heldBack(row, err));
      }
    }
    return { traces, heldBack: held };
  }

  /** A stored row as a trace. Its JSON columns are read through the store's reader, which refuses a value nested deeper than the store reads back (StoredValueTooDeepError, stored-depth.ts). */
  private rowToTrace(row: Record<string, unknown>): Trace {
    const json = (column: unknown): unknown => (column ? readStoredJson(column as string, row.trace_id as string) : undefined);
    return {
      trace_id: row.trace_id as string,
      agent_name: row.agent_name as string,
      framework: row.framework as string | undefined,
      input: row.input as string | undefined,
      output: row.output as string | undefined,
      tool_calls: json(row.tool_calls) as Trace['tool_calls'],
      latency_ms: row.latency_ms as number | undefined,
      token_usage: json(row.token_usage) as Trace['token_usage'],
      cost_usd: row.cost_usd as number | undefined,
      metadata: json(row.metadata) as Trace['metadata'],
      timestamp: row.timestamp as string,
      created_at: row.created_at as string,
      tools: json(row.tools) as Trace['tools'],
      run_id: (row.run_id as string | null) ?? undefined,
      case_key: (row.case_key as string | null) ?? undefined,
      ...(row.session_id != null ? { session_id: row.session_id as string } : {}),
      ...(row.source != null ? { source: row.source as Trace['source'] } : {}),
      /*
       * A cost stored before migration 016 has no source column value, and
       * was reported: no version before 0.20.0 estimated one. Read so,
       * rather than rewritten at upgrade (016 says why).
       */
      ...(row.cost_source != null ? { cost_source: row.cost_source as Trace['cost_source'] } : row.cost_usd != null ? { cost_source: 'reported' as const } : {}),
      ...(row.cost_estimate != null ? { cost_estimate: readStoredJson(row.cost_estimate as string, row.trace_id as string) as Trace['cost_estimate'] } : {}),
      ...(row.capture != null ? { capture: readStoredJson(row.capture as string, row.trace_id as string) as TraceCapture } : {}),
    };
  }

  /** A stored span row as a span, its JSON columns read as rowToTrace reads a trace's. */
  private rowToSpan(row: Record<string, unknown>): Span {
    const json = (column: unknown): unknown => (column ? readStoredJson(column as string, row.trace_id as string) : undefined);
    return {
      span_id: row.span_id as string,
      trace_id: row.trace_id as string,
      parent_span_id: row.parent_span_id as string | undefined,
      name: row.name as string,
      kind: row.kind as Span['kind'],
      status_code: row.status_code as Span['status_code'],
      status_message: row.status_message as string | undefined,
      start_time: row.start_time as string,
      end_time: row.end_time as string | undefined,
      attributes: json(row.attributes) as Span['attributes'],
      events: json(row.events) as Span['events'],
    };
  }

  private rowToEvalResult(row: Record<string, unknown>): EvalResult {
    const result: EvalResult = {
      id: row.id as string,
      trace_id: row.trace_id as string | undefined,
      ...(row.reference_trace_id ? { reference_trace_id: row.reference_trace_id as string } : {}),
      eval_type: row.eval_type as EvalResult['eval_type'],
      /*
       * `categories` is not a column: an eval_type="all" row carries a
       * `category` on every rule_results entry instead, so a reader can
       * regroup the per-bundle breakdown from what IS stored.
       */
      output_text: row.output_text as string,
      expected_text: (row.expected_text as string | null | undefined) ?? undefined,
      ...(row.erased_at ? { erased_at: row.erased_at as string } : {}),
      score: row.score as number,
      passed: (row.passed as number) === 1,
      rule_results: parseRuleResults(row.rule_results),
      created_at: row.created_at as string,
      rules_evaluated: row.rules_evaluated as number | undefined,
      rules_skipped: row.rules_skipped as number | undefined,
      insufficient_data: row.insufficient_data != null ? (row.insufficient_data as number) === 1 : undefined,
      /*
       * Absent, not [], when NULL. Rows written before migration 006 never
       * captured the field, and returning an empty array would assert "no
       * critical rule failed" about an evaluation that never recorded one.
       */
      ...(row.critical_failures != null
        ? { critical_failures: JSON.parse(row.critical_failures as string) as string[] }
        : {}),
      ...(row.eval_cost_usd != null ? { eval_cost_usd: row.eval_cost_usd as number } : {}),
      ...(row.eval_tokens != null ? { eval_tokens: row.eval_tokens as number } : {}),
      ...(row.provenance != null ? { provenance: JSON.parse(row.provenance as string) as Provenance } : {}),
    };
    /*
     * Derived on every read, never stored (0.9.0): the critical rules that
     * skipped (from the stamped flags — absent for rows older than those
     * flags, never []), the coverage by question, and the verdict with its
     * basis — the last only when the row carries the threshold it was judged
     * against, because a basis guessed against today's threshold would be a
     * fabrication about that day.
     */
    const criticalSkipped = deriveCriticalSkipped(result.rule_results);
    if (criticalSkipped) result.critical_skipped = criticalSkipped;
    // What the call carried, from the evidence record when the row has one (0.20.0); before it, from what the rules saw.
    const evidence = result.provenance?.evidence;
    if (result.rule_results.some((r) => r.question !== undefined)) result.coverage = deriveCoverage(result.rule_results, evidence ? new Set(evidence.carried) : undefined, evidence);
    /*
     * Read back under the SAME composer facts that wrote it, or a stored row
     * would report a different verdict than the one the caller was given.
     * Until 0.13.0 the config was not stored (only its hash), so every read
     * re-composed under the shipped defaults — a deployment with its own
     * loss ratio saw one verdict on the tool and another on the dashboard.
     * provenance.composer now carries the three facts the composer needs;
     * a row written before it exists reads back under the defaults and
     * with an empty interpretations list — absent, never fabricated.
     *
     * Two facts joined them in 0.19.0. priorMode: without it a row judged
     * under eval.priorMode "per-class" read back under the per-output
     * default and could flip from fail to pass. calibration: the confidence
     * label is re-derived only under the calibration table it was given
     * with, which this build carries for every table a release has shipped
     * since 0.20.0; a row stamped under a table it does not carry, or before
     * the stamp existed, reads back with no label and a note saying why,
     * instead of silently taking the label today's table would give.
     */
    if (result.provenance) {
      const cfg = composeConfigOf(result.provenance);
      // The estimate stored with the row (migration 018): used only if this row's inputs give the key it was stored under.
      if (typeof row.risk_estimate === 'string') {
        try {
          rememberRiskEstimate(result, JSON.parse(row.risk_estimate));
        } catch {
          // Unreadable: the estimate is computed instead.
        }
      }
      result.verdict = compose(result, cfg);
      if (result.provenance.composer) {
        // The sentences are this server's: one that names deploy_rule names it where it is registered (setToolSwitch).
        const notes = interpretations(result, result.verdict, this.deployRuleTool ? cfg : { ...cfg, deployRuleTool: false });
        if (notes.length > 0) result.interpretations = notes;
      }
      /*
       * The verdict's words, as engine.decide gives them (eval/next-step.ts),
       * quoted from the output as stored: where storage.redact cut spans from
       * it, the quote is read past each cut and shows its marker. A tool's
       * reason is read from the trace the row scored while the store holds it,
       * and the words name the trace it is the verdict of, or the one it was
       * made beside.
       */
      withNextSteps(result, {
        redacted: this.cutFrom(result),
        stepAt: this.scoredStepsOf(row),
        traceId: typeof row.trace_id === 'string' ? row.trace_id : undefined,
        besideTraceId: typeof row.reference_trace_id === 'string' ? row.reference_trace_id : undefined,
      });
    }
    return result;
  }
}
