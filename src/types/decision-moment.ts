import type { Coverage, EvalRuleResult, Interpretation, NextStep, Provenance, Verdict } from './eval.js';

/*
 * Decision Moment — the new primary unit of the Iris dashboard.
 *
 * A Decision Moment is the point at which an agent's output was scored.
 * It is derived from existing data: one trace + its aggregated eval results.
 * No schema migration — the moment is computed on read.
 *
 * The system-design reframe: not every eval is a moment. The significance
 * classifier separates moments worth a human's attention (safety violations,
 * cost spikes, first-failures, novel patterns) from operational data
 * (passing evals on the happy path).
 *
 * This is the workflow primitive that supports Make-This-A-Rule: a user
 * looking at a moment can promote the observed behavior into a new rule
 * without leaving the moment context.
 */

export type MomentVerdict = 'pass' | 'fail' | 'partial' | 'unevaluated';

/**
 * The one list every kind enumeration derives from. Three hand-typed
 * copies of this union lived in the moments route, the preferences route
 * and the preference store; a kind added to the type alone would be
 * refused by every filter. The type is derived from the array.
 */
export const MOMENT_SIGNIFICANCE_KINDS = [
  'safety-violation', // any safety rule failed — highest priority
  'cost-spike', // trace cost deviates from the agent's own baseline
  'regression-alarm', // the agent's own stream shifted: a rule's fail rate crossed its CUSUM line at this evaluation
  'first-failure', // this rule failure first observed for this agent
  'novel-pattern', // failure-rule combination not seen before for this agent
  'rule-collision', // multiple eval_types failed simultaneously
  'normal-pass', // happy path; not a moment worth dedicated attention
  'normal-fail', // a fail that doesn't elevate to one of the above
  /*
   * Nothing was judged: no evaluation recorded, every rule skipped, or
   * the verdict was unknown. Until 0.14.0 this was labelled `normal-pass`
   * with the reason "no rules fired" — a trace nobody had judged read as a
   * pass on every list. It is its own kind, and it is not a pass.
   */
  'unevaluated',
] as const;
export type MomentSignificanceKind = (typeof MOMENT_SIGNIFICANCE_KINDS)[number];

export interface MomentSignificance {
  /** Classifier kind. */
  kind: MomentSignificanceKind;
  /** 0-1; how moment-worthy this trace is. Used for visual emphasis on the timeline. */
  score: number;
  /** Short human-readable label (≤30 chars) — shown on timeline dot tooltip. */
  label: string;
  /** Longer explanation — shown in the detail surface. */
  reason: string;
}

export interface MomentRuleSnapshot {
  /** Names of rules that failed. */
  failed: string[];
  /** Names of rules that were skipped (insufficient context). */
  skipped: string[];
  /**
   * Names of rules that ran and passed. A rule in none of the three lists
   * did not run on this moment at all (another bundle was asked for), and a
   * reader counting passes must not count it: the per-rule meters once took
   * "not in failed" for a pass, and drew a rule that skipped on every
   * evaluation as "100% pass".
   */
  passed: string[];
  /** Count of rules that passed. */
  passedCount: number;
  /** Count of rules that fired total (across all eval_types). */
  totalCount: number;
}

export interface DecisionMoment {
  /** Stable id; equals the source trace_id. */
  id: string;
  /** Source trace_id (same as id; included for query convenience). */
  traceId: string;
  /** Agent that produced the output. */
  agentName: string;
  /** ISO timestamp of the trace. */
  timestamp: string;
  /** Input the agent received (may be omitted for storage-size reasons). */
  input?: string;
  /** Output the agent produced. */
  output?: string;
  /** Trace-level cost in USD. */
  costUsd?: number;
  /** Where costUsd came from: `reported` by the trace, or `estimated` by Iris from its token counts × list price. */
  costSource?: 'reported' | 'estimated';
  /** Trace-level end-to-end latency. */
  latencyMs?: number;
  /** Aggregated eval verdict across all eval_types that ran on this trace. */
  verdict: MomentVerdict;
  /** Weighted average score across all eval rules that fired (excludes skipped). */
  overallScore: number;
  /** The trace's own evaluations. One kept beside it (reference_trace_id) is not counted and does not move the verdict. */
  evalCount: number;
  /** Per-rule pass/fail/skip breakdown. */
  ruleSnapshot: MomentRuleSnapshot;
  /** Why this trace is (or isn't) moment-worthy. */
  significance: MomentSignificance;
  /** The summary of this trace's failed verdict, where a rule that decided it has words for it (Verdict.summary). */
  summary?: string;
  /** What to do about it, beside the summary (Verdict.next). */
  next?: NextStep[];
}

/**
 * Detailed view returned by the moment-detail endpoint. Includes the full
 * eval result list (with messages + scores per rule) and the source trace
 * for context.
 */
export interface DecisionMomentDetail extends DecisionMoment {
  /** Every eval recorded for this trace, with full rule result detail. */
  evals: Array<{
    id: string;
    evalType: string;
    score: number;
    passed: boolean;
    /**
     * The rule results WHOLE. Until 0.14.0 this was a six-field remap
     * — name, passed, score, message, skipped, skipReason — and the stamp
     * the engine puts on every rule since 0.9.0 (kind, role, evidence,
     * uncertainty, criticality with its source, the question, the classes)
     * was dropped before it reached the screen. The same object the tool
     * returns, so the dashboard cannot render a different rule.
     */
    ruleResults: EvalRuleResult[];
    /** The composed verdict with its basis and the rules that decided (0.10.0+; absent on older rows). */
    verdict?: Verdict;
    /** Which inputs were present and which questions were judged, with counts (0.9.0+). */
    coverage?: Coverage;
    /** Why a rule that fired did not decide, and what was not judged (0.13.0+). */
    interpretations?: Interpretation[];
    /** Version, ruleset, config and corpus the verdict was computed under. */
    provenance?: Provenance;
    /** Critical rules that could not judge — unknown, not clean. */
    criticalSkipped?: string[];
    /**
     * Rules that HARD-FAILED this evaluation — a critical safety rule
     * (no_pii / no_injection_patterns / no_blocklist_words) or a deployed
     * rule with severity high/critical. Present only when the veto fired;
     * absent means nothing vetoed, or the row predates migration 006. This
     * is what lets a surface distinguish "vetoed" from "scored low".
     */
    criticalFailures?: string[];
    createdAt?: string;
  }>;
  /** Full input (uncompressed). */
  input?: string;
  /** Full output (uncompressed). */
  output?: string;
  /** Tool-call sequence from the trace, if any. */
  toolCalls?: Array<{
    tool_name: string;
    input?: unknown;
    output?: unknown;
    latency_ms?: number;
    error?: string;
  }>;
  /** Span tree from the trace, if any. */
  spans?: Array<{
    span_id: string;
    parent_span_id?: string;
    name: string;
    kind: string;
    start_time: string;
    end_time?: string;
  }>;
}

export interface MomentQueryFilter {
  /** Filter by agent name. */
  agentName?: string;
  /** Filter by verdict. */
  verdict?: MomentVerdict;
  /** Filter to only show moments above a significance threshold. */
  minSignificance?: number;
  /** Filter by significance kind (e.g., only show safety-violations). */
  significanceKind?: MomentSignificanceKind;
  /** ISO timestamp; only moments at or after. */
  since?: string;
  /** ISO timestamp; only moments at or before. */
  until?: string;
}

export interface MomentQueryOptions {
  filter?: MomentQueryFilter;
  limit?: number;
  offset?: number;
  /** Default 'desc' (most recent first). */
  sortOrder?: 'asc' | 'desc';
}

export interface MomentQueryResult {
  moments: DecisionMoment[];
  /**
   * Exact. Unfiltered and ordered by time: the matching traces, one moment
   * each. Ranked by significance, or with a verdict or significance
   * filter: the moments in the window that pass every filter.
   */
  total: number;
  limit: number;
  offset: number;
  /** Present when the moments were ranked by significance (sort_by=significance). */
  sortBy?: 'significance';
  /** The traces a ranking or a filtered read covered. Present whenever a window was read. */
  window?: MomentRankWindow;
}

/**
 * How far a windowed read reaches: the first `size` traces that match
 * agent/since/until in the order asked for (the newest, when ranking or
 * newest first). A moment outside [oldest, newest] is not in the result
 * at all, which is why the window is stated rather than implied.
 */
export interface MomentRankWindow {
  /** Traces asked for: the `window` parameter, or its default. */
  size: number;
  /** Traces read; below `size` when fewer matched. */
  scanned: number;
  /** Every trace matching agent/since/until. Above `scanned` when the ranking did not reach the oldest. */
  tracesInRange: number;
  /** Timestamp of the newest trace read. Newest first, pass it as `until` to page without new traces shifting the window. */
  newest?: string;
  /** Timestamp of the oldest trace read. */
  oldest?: string;
}

/*
 * Ranked failure list — the dashboard's landing surface. A failure is a
 * moment with verdict fail/partial, or one flagged by the significance
 * classifier (safety-violation / cost-spike) regardless of verdict.
 * Ranking blends severity with recency; see src/eval/failure-rank.ts.
 */

export interface RankedFailure extends DecisionMoment {
  /** Severity × recency-decay blend, 0-1. Higher = shown first. */
  rankScore: number;
}

export interface FailureQueryResult {
  failures: RankedFailure[];
  /** How many recent traces were scanned to build the list. */
  scanned: number;
  /** Total traces matching the filter (pre-scan-cap). */
  total: number;
  limit: number;
}
