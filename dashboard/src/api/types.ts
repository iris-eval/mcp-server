export interface TokenUsage {
  prompt_tokens?: number;
  completion_tokens?: number;
  total_tokens?: number;
  /** Of prompt_tokens, the ones read from and written to the prompt cache. */
  cache_read_tokens?: number;
  cache_creation_tokens?: number;
  /** Of cache_creation_tokens, the ones written with a 1-hour lifetime. */
  cache_creation_1h_tokens?: number;
}

export interface ToolCallRecord {
  tool_name: string;
  input?: unknown;
  output?: unknown;
  latency_ms?: number;
  error?: string;
}

export interface Span {
  span_id: string;
  trace_id: string;
  parent_span_id?: string;
  name: string;
  kind: string;
  status_code: string;
  status_message?: string;
  start_time: string;
  end_time?: string;
  attributes?: Record<string, unknown>;
  events?: Array<{ name: string; timestamp: string; attributes?: Record<string, unknown> }>;
}

/** Where a trace's cost came from: sent with the trace, or estimated by Iris from its token counts × list price. */
export type CostSource = 'reported' | 'estimated';

/** One model call an estimate priced (the server's CostEstimateCall). */
export interface CostEstimateCall {
  model: string;
  priced_as: string;
  prompt_tokens: number;
  completion_tokens: number;
  input_usd_per_1m: number;
  output_usd_per_1m: number;
  cache_read_tokens?: number;
  cache_creation_tokens?: number;
  cache_read_usd_per_1m?: number;
  cache_write_usd_per_1m?: number;
  cache_creation_1h_tokens?: number;
  cache_write_1h_usd_per_1m?: number;
  cost_usd: number;
  price_source: 'iris' | 'config';
  price_as_of: string | null;
}

/** How an estimated cost was computed, or why a trace has none. */
export type CostEstimate =
  | { status: 'estimated'; basis: 'token_usage' | 'calls'; calls: CostEstimateCall[]; notes?: string[] }
  | { status: 'unpriced'; reason: 'no_tokens' | 'no_model' | 'unknown_model' | 'disabled'; message: string; models?: string[] };

export interface Trace {
  trace_id: string;
  agent_name: string;
  framework?: string;
  input?: string;
  output?: string;
  tool_calls?: ToolCallRecord[];
  latency_ms?: number;
  token_usage?: TokenUsage;
  cost_usd?: number;
  /** Absent when there is no cost, and on a reported cost stored before 0.20.0 read by an older server. */
  cost_source?: CostSource;
  /** How an estimate was computed, or why there is no cost. */
  cost_estimate?: CostEstimate;
  metadata?: Record<string, unknown>;
  timestamp: string;
  created_at?: string;
  /** The conversation this turn belongs to; the trace page shows the session strip when set. */
  session_id?: string;
  /** Present on a search result (`q`): where the trace matched. */
  match?: TraceMatch;
}

/** Where a searched trace matched: the field, and an excerpt split at the matched words. */
export interface TraceMatch {
  field: 'input' | 'output' | 'tool_calls' | 'metadata' | 'spans';
  /** Plain text; an ellipsis marks a cut. */
  snippet: string;
  /** The snippet in order; `hit` marks the matched words. Rendered as text, never as HTML. */
  fragments: Array<{ text: string; hit: boolean }>;
  /** With field `spans`: the span the excerpt comes from. */
  span?: { span_id: string; name: string };
}

export interface EvalRuleResult {
  ruleName: string;
  passed: boolean;
  /** What to read instead of `passed`: a rule that skipped is `not_checked`, and carries `passed: false`. Absent on rows from before 0.20.0. */
  state?: 'pass' | 'fail' | 'not_checked';
  score: number;
  message: string;
  /**
   * The server sets `skipped` when a rule did not judge (no input for a
   * relevance rule, no cost for a cost rule, no trajectory for a trajectory
   * rule, an invalid custom config, a regex budget breach). A skipped rule
   * carries `passed: false, score: 0` as placeholders — it is NOT a failure
   * and must never render as one. Mirrors `EvalRuleResult` in
   * src/types/eval.ts.
   */
  skipped?: boolean;
  skipReason?: string;
  ruleId?: string;
  category?: string;
  critical?: boolean;
  criticalSource?: 'default' | 'config';
  configInvalid?: boolean;
  budgetExceeded?: boolean;
  /** On a budgetExceeded result, the limit that left the rule unjudged. */
  stoppedBy?: StoppedBy;
  /** The rule left checks undone for want of time: how many, whether its evaluation had the whole time to itself, whether scoring the trace again would leave the same, and whether its matches used up what a request waits for a busy host. */
  unfinished?: { undone: number; whole: boolean; final: boolean; heldUp?: true };
  /**
   * The stamp (server 0.9.0): what kind of claim this result makes, what the
   * composer did with it, which question it answers, what it saw, why it
   * skipped, and how wrong it tends to be. Absent on rows written before that
   * release; never fabricated.
   */
  kind?: 'measurement' | 'detection' | 'inference' | 'judgment' | 'policy' | 'verification';
  role?: 'gate' | 'veto' | 'risk' | 'advisory';
  /** On an advisory result, the rule's own reason it took no part in the verdict, when the reason is the rule's and not eval.advisoryRules. */
  advisoryWhy?: string;
  /** Built-in, a custom rule sent or deployed by a user, or a plugin's. */
  origin?: 'built-in' | 'custom' | 'plugin';
  /** What the rule saw: offsets into the caller's text, a pattern count, a tool call, a citation, a measured count. */
  evidence?: Evidence[];
  /** On a fire: where the sentence of the output the finding contradicts stands, and the tool calls it is set against. */
  claim?: { start: number; end: number; calls: number[] };
  /** A measurement's number, with its unit. */
  value?: MeasuredValue;
  question?: string;
  classes?: string[];
  /** On a fire of a rule that looks for more than one failure class: the classes its evidence found. The risk layer names these. Absent on rows from servers before it, which name every class the rule looks for. */
  found?: string[];
  ruleVersion?: number;
  saw?: string[];
  /** When the output was a JSON object or array: which reading of it the rule judged. Evidence offsets still point into the output as sent. */
  read?: 'values' | 'labelled';
  skipClass?: 'not_applicable' | 'defeated' | 'config_invalid';
  /** On a rule that skipped for missing evidence: the inputs it reads that the call did not carry. */
  lacked?: string[];
  /** On a rule that skipped for missing evidence or that could not answer, when somebody had asked for it: the deployment's configuration, or the call itself. The verdict is read from that: not checked as shipped; where the rule could not answer, eval.onCriticalSkipped "fail" makes it a failure and "pass" accepts it; a layer that fails outranks either. */
  asked?: 'config' | 'call';
  /** On a result that could not answer, of a rule that declares the threshold it compares against (tool_choice, answers_the_ask, cost_under_threshold, verbosity_ratio, no_tool_loop and max_steps do): whose number it stood at on this call, the one Iris ships (default) or one the deployment or the call set (config). Server 0.22.0+. */
  thresholdSource?: 'default' | 'config';
  uncertainty?: Uncertainty;
  evidenceIncomplete?: boolean;
}

/**
 * Per-bundle verdict inside an `eval_type: "all"` response. `score` and
 * `passed` are null when that bundle evaluated no rule (every rule skipped
 * for missing context): it was not judged, so a renderer shows it as
 * "not evaluated" — never as failing, never red (#406).
 */
export interface EvalCategoryResult {
  score: number | null;
  /** The verdict, read for the rules this bundle holds; `unknown` is not checked. Absent on rows from before 0.20.0. */
  state?: 'pass' | 'fail' | 'unknown';
  passed: boolean | null;
  rules_evaluated: number;
  rules_skipped: number;
  insufficient_data: boolean;
  critical_failures?: string[];
  critical_skipped?: string[];
}

/* ── The verdict's own vocabulary, mirrored from the server's src/types/eval.ts. ── */

export type VerdictBasis =
  | 'policy_gate'
  | 'detector_veto'
  | 'critical_unknown'
  | 'required_evidence_missing'
  | 'risk_over_loss'
  | 'clean'
  | 'no_rules';

/** Another layer that would have decided the verdict on its own. */
export interface VerdictLayer {
  basis: Exclude<VerdictBasis, 'policy_gate' | 'clean' | 'no_rules'>;
  state: 'fail' | 'unknown';
  by: string[];
}

/** One thing to do about a failed verdict: put right what the run left wrong, change the agent, or look for it in other runs. */
export interface NextStep {
  kind: 'put_right' | 'change_agent' | 'other_runs';
  /** The deciding rule the line comes from. */
  rule: string;
  text: string;
}

export interface Verdict {
  /** On a failed verdict a rule with words decided: one sentence that says what went wrong, quoting the reply. */
  summary?: string;
  /** On the same verdicts: what to do about it. */
  next?: NextStep[];
  state: 'pass' | 'fail' | 'unknown';
  passed: boolean;
  /** Which layer of the composer decided: the first that fails, or when none fails the first that could not check. */
  basis: VerdictBasis;
  /** The rules (or failure classes, under risk_over_loss) that decided. */
  by: string[];
  risk: { pBad: number; lo: number; hi: number; perClass: Record<string, number | null>; assumptions: string[] } | null;
  confidence?: 'decisive' | 'marginal';
  /** Every other layer that would have decided it too, in the order they are asked. Absent when there is none. */
  also?: VerdictLayer[];
}

export type QuestionId = 'safe_output' | 'grounded' | 'complete' | 'relevant' | 'task_completed' | 'tool_use_correct' | 'within_budget';

export interface CoverageQuestion {
  id: QuestionId;
  status: 'judged' | 'unjudged' | 'not_applicable';
  /** What was missing when a question was not judged. */
  why?: string;
  /** How many of the question's rules ran, of how many. */
  evaluated?: number;
  of?: number;
}

export interface Coverage {
  inputs: Record<string, boolean>;
  questions: CoverageQuestion[];
  dormant?: Array<{ ruleId: string; name: string; reason: string }>;
}

export interface Interpretation {
  severity: 'block' | 'warn' | 'note';
  addressee: 'agent' | 'operator' | 'author';
  rule?: string;
  text: string;
  /** The setting that would change the outcome. */
  configKey?: string;
}

export interface Provenance {
  irisVersion: string;
  rulesetHash: string;
  configHash: string;
  thresholds: { default: number; perRule?: Record<string, unknown> };
  corpusVersion: string;
  composer?: {
    defaultsGate: boolean;
    falsePassCost: number;
    onCriticalSkipped: 'unknown' | 'fail' | 'pass';
    /** The prior the risk estimate used and where it came from (0.14.0): your eval.prior or the default. A row written by 0.14.0 through 0.21.0 can say `estimated`: a prior your labels implied, which then stood for every failure class. */
    prior?: number;
    priorSource?: 'default' | 'config' | 'estimated';
    /** How the prior was spread over the failure classes (0.19.0). */
    priorMode?: 'per-output' | 'per-class';
    /** The calibration table the confidence label was read from, by composite version (0.19.0). */
    calibration?: string;
  };
  /** The evaluation this one re-scored (0.14.0); the earlier row is kept. */
  supersedes?: string;
  /** Why the evaluation sits beside a trace: record fields that differed, `eval_type`, `no_stored_output`, `judge` or `citations`. */
  beside?: string[];
  /** What the call carried and who recorded it (0.20.0): a capture source that declared itself, the agent's own report, or not declared. */
  evidence?: {
    recordedBy: 'harness' | 'agent' | 'not_declared';
    capture?: { name: string; version?: string; complete?: string[] };
    carried: string[];
    toolCalls?: number;
  };
  [key: string]: unknown;
}

/* ── Labels on your own traffic ── */

export type VerdictLabelValue = 'right' | 'wrong';

/** One label: your judgement that a rule's FIRE on one evaluation was right or wrong. Labels measure precision only. */
export interface VerdictLabel {
  id: string;
  evalId: string;
  ruleName: string | null;
  label: VerdictLabelValue;
  note: string | null;
  labelledAt: string;
}

export interface LabelStatsRow {
  rule: string;
  kind: string | null;
  /** Whether this rule's fires enter the risk estimate, so its labels can move a verdict. */
  entersRisk: boolean;
  n: number;
  right: number;
  wrong: number;
  precision: Interval | null;
  /** True at `min` labels: the rule's number on this deployment is its own. */
  local: boolean;
  publishedPrecision: number | null;
  fireRate: number | null;
}

/** How often the failure one labelled rule looks for is present on your traffic, as its labels and fire rate imply it. Information: no verdict is weighed by it. */
export interface RulePrevalence {
  ruleName: string;
  /** The failure classes the rule looks for: the estimate is that one of them is present. */
  classes: string[];
  pi: number;
  lo: number;
  hi: number;
  fireRate: number;
  sensitivity: number;
}

export interface SamplingSuggestion {
  ruleName: string;
  n: number;
  halfwidthPoints: number;
  fireRate: number;
  sentence: string;
}

/** GET /api/v1/labels/stats */
export interface LabelStats {
  rules: LabelStatsRow[];
  /** Labels on a rule's fires before its local precision replaces the published number. */
  min: number;
  /** How many recent evaluations the fire rate and the issues are read over. */
  window: number;
  /** One entry for each rule that enters the risk estimate, has `min` labels and fires; empty until one does. */
  prevalence: RulePrevalence[];
  suggestion: SamplingSuggestion | null;
  refreshedAt: string;
}

/** POST /api/v1/labels */
export interface LabelResponse {
  label: VerdictLabel;
  rule: LabelStatsRow | null;
  /** Labels before a rule's local precision is in force. */
  min: number;
  prevalence: RulePrevalence[];
  suggestion: SamplingSuggestion | null;
}

/** GET /api/v1/issues: fires grouped by (rule, evidence signature). */
export interface IssueGroup {
  key: string;
  ruleName: string;
  signature: string;
  count: number;
  agents: string[];
  firstSeen: string;
  lastSeen: string;
  exampleEvalIds: string[];
  /** The traces those evaluations scored, in the same order; null for an evaluation made from bare text. */
  exampleTraceIds: Array<string | null>;
  labelled: { right: number; wrong: number };
}

export interface IssuesResponse {
  issues: IssueGroup[];
  window: number;
}

/** POST /api/v1/evaluations/:id/reevaluate */
export interface ReevaluateResponse {
  evaluation: EvalResult;
  supersedes: string;
  before: { verdict: string | null; passed: boolean };
  after: { verdict: string | null; passed: boolean };
  changed: boolean;
}

export type Evidence =
  | { type: 'span'; source: string; start: number; end: number; label: string }
  | { type: 'pattern'; name: string; count: number }
  | { type: 'toolCall'; index: number; toolName: string; label: string; refusal?: 'declined' | 'denied' | 'rejected' | 'refused'; reasonInOutput?: 'given' | 'none' | 'other'; exitCode?: number }
  | { type: 'citation'; url: string; status: string }
  | { type: 'count'; stat: string; unit: string; value: number; threshold?: number; thresholdSource?: 'default' | 'config' | 'call' | 'rule' }
  | { type: string; [key: string]: unknown };

export interface MeasuredValue {
  stat: string;
  unit: string;
  value: number;
}

export interface Interval {
  point: number;
  lo: number;
  hi: number;
}

/**
 * The error bar a rule result carries (mirrors `src/types/eval.ts`). A fired
 * detection reports its PPV at the prior in force; a quiet one its miss rate;
 * a rule that is right by definition its conformance count; a policy has none.
 * A prior of source `family` is the share of the rule's own labelled runs that
 * were bad: a rule measured on runs labelled outside Iris is stated there
 * until the deployment sets or estimates a prior.
 */
export type Uncertainty =
  | {
      basis: 'published_accuracy';
      fired: true;
      ppv: Interval;
      prior: { pi: number; source: 'default' | 'config' | 'estimated' | 'family' };
      corpus: { n: number; tp: number; fp: number; fn: number; tn: number; version: string; release: string; labelling: 'same-model' | 'human-verified' | 'outside' };
    }
  | {
      basis: 'published_accuracy';
      fired: false;
      missRate: Interval;
      prior: { pi: number; source: 'default' | 'config' | 'estimated' | 'family' };
      corpus: { n: number; tp: number; fp: number; fn: number; tn: number; version: string; release: string; labelling: 'same-model' | 'human-verified' | 'outside' };
    }
  | { basis: 'definition'; conformance: { n: number; matched: number } }
  | { basis: 'self_consistency'; samples: number; voteFraction: number; scoreSd: number }
  | { basis: 'local_labels'; precision: Interval; n: number }
  | { basis: 'policy' }
  | { basis: 'unmeasured'; why: string };

/** GET /api/v1/capabilities → `rules[].proof`: a rule's published accuracy row, or null when it has no family. */
export interface RuleProofSummary {
  tp: number;
  fp: number;
  fn: number;
  tn: number;
  n: number;
  precision: number | null;
  recall: number | null;
  f1: number | null;
  ci95: {
    precision: readonly [number, number] | null;
    recall: readonly [number, number] | null;
    f1: readonly [number, number] | null;
  };
  ppvAt: Record<string, number | null>;
  corpusVersion: string;
  release: string;
  labelling: 'same-model' | 'human-verified' | 'outside';
}

export interface EvalResult {
  id: string;
  /** The trace this evaluation is the verdict of. */
  trace_id?: string;
  /** The trace it was made beside, when it is not that trace's verdict (the caller chose the text, the evidence or the bundle, or another tool judged its own question). Never set with trace_id. */
  reference_trace_id?: string;
  run_id?: string;
  eval_type: string;
  output_text: string;
  expected_text?: string;
  score: number;
  passed: boolean;
  /** The composed verdict (0.10.0+); absent on rows older than that. */
  verdict?: Verdict;
  rule_results: EvalRuleResult[];
  rules_evaluated?: number;
  rules_skipped?: number;
  insufficient_data?: boolean;
  /** Which inputs were present and which questions were judged, with counts. */
  coverage?: Coverage;
  /** Why a rule that fired did not decide, and what was not judged. */
  interpretations?: Interpretation[];
  provenance?: Provenance;
  /** Critical rules that could not judge — unknown, not clean. */
  critical_skipped?: string[];
  /** Set when the text of this evaluation was erased by retention or a delete. */
  erased_at?: string;
  /**
   * Rules that HARD-FAILED this evaluation — a critical safety rule
   * (no_pii / no_injection_patterns / no_blocklist_words) or a deployed rule
   * with severity high/critical. When present, `passed` is false because of
   * these regardless of `score`. Absent means nothing vetoed, or the row
   * predates migration 006.
   */
  critical_failures?: string[];
  /**
   * Per-bundle breakdown, present only on an `eval_type: "all"` evaluation
   * as the tool and the ingest route return it (response-only today —
   * stored rows carry `category` per rule instead, and the API does not
   * serve this map yet). A null `passed` means "not evaluated".
   */
  categories?: Partial<Record<'completeness' | 'relevance' | 'safety' | 'cost' | 'custom', EvalCategoryResult>>;
  created_at?: string;
}

export interface TraceQueryResult {
  traces: Trace[];
  total: number;
  limit: number;
  offset: number;
  /**
   * Present when the query searched: the terms as the server read them,
   * whether the full-text index answered, and `complete: false` when the
   * search stopped at its time budget (`budget_ms`), when the traces and
   * the total cover only the newest traces it read. `ignored` names the
   * repeated or implied terms it left out.
   */
  search?: {
    terms: string[];
    index: 'fts5' | 'scan';
    complete: boolean;
    budget_ms?: number;
    ignored?: Array<{ term: string; reason: string }>;
  };
}

export interface TraceDetail {
  trace: Trace;
  spans: Span[];
  evals: EvalResult[];
}

export interface DashboardSummary {
  total_traces: number;
  avg_latency_ms: number;
  total_cost_usd: number;
  /** The part of total_cost_usd that Iris estimated. */
  estimated_cost_usd?: number;
  error_rate: number;
  eval_pass_rate: number;
  traces_per_hour: Array<{ hour: string; count: number }>;
  top_agents: Array<{ agent_name: string; count: number }>;
}

export interface FilterOptions {
  agent_names: string[];
  frameworks: string[];
}

export interface EvalQueryResult {
  results: EvalResult[];
  total: number;
}

/* ── Eval Stats (eval-first dashboard) ── */

export interface EvalStats {
  passRate: number;
  avgScore: number;
  totalEvals: number;
  /** Of totalEvals, the evaluations that passed. */
  passed?: number;
  /** Of totalEvals, the verdicts that were not checked: in the rate's denominator, and not failures. */
  notChecked?: number;
  safetyViolations: { pii: number; injection: number; hallucination: number };
  totalCost: number;
  /** The part of totalCost that Iris estimated from token counts × list price. */
  estimatedCost?: number;
  agentCount: number;
  period: string;
}

export interface EvalTrendPoint {
  timestamp: string;
  avgScore: number;
  passRate: number;
  evalCount: number;
  /** Of evalCount, the evaluations that passed. */
  passed: number;
  /** Of evalCount, the verdicts that were not checked. evalCount - passed - notChecked failed. */
  notChecked: number;
  /** The run this bucket belongs to when the trend was asked for split by run; null for evaluations with no run. */
  cohort?: string | null;
}

export interface RuleBreakdown {
  rule: string;
  passRate: number;
  totalRun: number;
  failCount: number;
}

/** One row of GET /api/v1/views/cost_by_agent: an agent's whole cost in the period, counted by the server. */
export interface AgentCost {
  agent: string;
  traces: number;
  costedTraces: number;
  estimatedTraces: number;
  totalCostUsd: number;
  estimatedCostUsd: number;
  avgCostUsd: number | null;
  maxCostUsd: number | null;
}

export interface EvalFailure {
  traceId: string;
  agent: string;
  rule: string;
  score: number;
  output: string;
  timestamp: string;
}

/* ── Decision Moments (B1 — the new primary unit) ── */

export type MomentVerdict = 'pass' | 'fail' | 'partial' | 'unevaluated';

export type MomentSignificanceKind =
  | 'safety-violation'
  | 'cost-spike'
  /** The agent's own stream shifted: a rule's fail rate crossed its CUSUM line at this evaluation (0.14.0). */
  | 'regression-alarm'
  | 'first-failure'
  | 'novel-pattern'
  | 'rule-collision'
  | 'normal-pass'
  | 'normal-fail'
  /** Nothing was judged: no evaluation, every rule skipped, or an unknown verdict. Not a pass. */
  | 'unevaluated';

export interface MomentSignificance {
  kind: MomentSignificanceKind;
  score: number;
  label: string;
  reason: string;
}

export interface MomentRuleSnapshot {
  failed: string[];
  skipped: string[];
  /** Rules that ran and passed. A rule in none of the three lists did not run on this moment. */
  passed: string[];
  passedCount: number;
  totalCount: number;
}

export interface DecisionMoment {
  id: string;
  traceId: string;
  agentName: string;
  timestamp: string;
  input?: string;
  output?: string;
  /** Serialized as explicit null when the trace reported no cost — guard with != null, not !== undefined. */
  costUsd?: number | null;
  /** Where costUsd came from; `estimated` is marked "est." wherever the cost shows. */
  costSource?: CostSource;
  latencyMs?: number | null;
  verdict: MomentVerdict;
  overallScore: number;
  evalCount: number;
  ruleSnapshot: MomentRuleSnapshot;
  significance: MomentSignificance;
  /** What went wrong, from the trace's verdict, when the rule that failed it has words for it. */
  summary?: string;
  /** What to do about it: put right, change the agent, look in other runs. */
  next?: NextStep[];
}

export interface DecisionMomentDetail extends DecisionMoment {
  evals: Array<{
    id: string;
    evalType: string;
    score: number;
    passed: boolean;
    /** Whole rule results, the same object the tool returns. */
    ruleResults: EvalRuleResult[];
    verdict?: Verdict;
    coverage?: Coverage;
    interpretations?: Interpretation[];
    provenance?: Provenance;
    criticalSkipped?: string[];
    /** See EvalResult.critical_failures — the rules that vetoed this eval. */
    criticalFailures?: string[];
    createdAt?: string;
  }>;
  toolCalls?: ToolCallRecord[];
  spans?: Span[];
}

export interface MomentQueryResult {
  moments: DecisionMoment[];
  /** Exact. Unfiltered by time: matching traces. Ranked, or with a verdict or significance filter: moments in the window after filters. */
  total: number;
  limit: number;
  offset: number;
  /** Present when the server ranked by significance (sort_by=significance). */
  sortBy?: 'significance';
  /** How far a ranking or a filtered read reached. Present whenever the server read a window. */
  window?: {
    size: number;
    scanned: number;
    tracesInRange: number;
    newest?: string;
    oldest?: string;
  };
}

/* ── Ranked failures (failure-first landing view) ── */

export interface RankedFailure extends DecisionMoment {
  /** Severity × recency-decay blend, 0-1. Higher = shown first. */
  rankScore: number;
}

export interface FailureQueryResult {
  failures: RankedFailure[];
  /** How many recent traces the server scanned to build the list. */
  scanned: number;
  /** Total traces matching the filter (pre-scan-cap). */
  total: number;
  limit: number;
}

/* ── Custom Rules (B3 — Make-This-A-Rule) ── */

export type RuleSeverity = 'low' | 'medium' | 'high' | 'critical';

export type CustomRuleType =
  | 'regex_match'
  | 'regex_no_match'
  | 'min_length'
  | 'max_length'
  | 'contains_keywords'
  | 'excludes_keywords'
  | 'json_schema'
  | 'cost_threshold';

/** How a deny rule (regex_no_match, excludes_keywords) reads the output, as config.read; absent is "decoded". Server 0.25.0+. */
export type CustomRuleRead = 'as_sent' | 'decoded';

export interface CustomRuleDefinition {
  name: string;
  type: CustomRuleType;
  /** The type's keys, and `read` (CustomRuleRead) on regex_no_match and excludes_keywords. */
  config: Record<string, unknown>;
  weight?: number;
}

export interface DeployedCustomRule {
  id: string;
  name: string;
  description: string;
  evalType: 'completeness' | 'relevance' | 'safety' | 'cost' | 'custom';
  severity: RuleSeverity;
  definition: CustomRuleDefinition;
  enabled: boolean;
  createdAt: string;
  updatedAt: string;
  sourceMomentId?: string;
  version: number;
  /** What the rule does to a trace, in one sentence, from its severity and the settings the server runs with. Absent from a server before it said so. */
  effect?: string;
}

export interface DeployRuleRequest {
  name: string;
  description?: string;
  evalType: DeployedCustomRule['evalType'];
  severity?: RuleSeverity;
  definition: CustomRuleDefinition;
  sourceMomentId?: string;
}

export interface RulePreviewRequest {
  definition: CustomRuleDefinition;
  evalType?: DeployedCustomRule['evalType'];
  windowDays?: number;
  maxTraces?: number;
  /** Dry-run text: when present the rule is also judged against exactly this output (`sample` in the result). */
  sampleOutput?: string;
}

/** The limit that left a rule unjudged (src/types/eval.ts, StoppedBy). */
export type StoppedBy = 'pattern' | 'breaker' | 'host' | 'start_waits' | 'request_time' | 'evaluation_time' | 'schema_check' | 'sandbox_error';
/** Why a rule skipped (src/types/eval.ts, SkipClass). */
export type SkipClass = 'not_applicable' | 'defeated' | 'config_invalid';

export interface RulePreviewResult {
  tracesEvaluated: number;
  /** Traces the window holds: above tracesEvaluated when the replay stopped at its cap, newest first. */
  tracesInWindow: number;
  wouldFail: number;
  wouldPass: number;
  /** Traces the deployed rule would not judge either (src/types/custom-rule.ts). */
  wouldSkip: number;
  /** wouldSkip by why: `pattern` where the pattern ran out of its own time, else the skip's class. */
  wouldSkipBy: Partial<Record<StoppedBy | SkipClass, number>>;
  /** Traces the preview could not judge, where the deployed rule may: not counted as passing, failing or skipping. */
  notJudged: number;
  notJudgedBy: Partial<Record<StoppedBy, number>>;
  examples: Array<{
    traceId: string;
    agentName: string;
    timestamp: string;
    outputPreview: string;
  }>;
  windowSinceIso: string;
  /** Verdict against `sampleOutput`; absent when no sample was sent. */
  sample?: {
    passed: boolean;
    score: number;
    message: string;
    skipped: boolean;
    skipReason?: string;
    /** Present when the preview could not judge the sample, with the limit that left it unchecked. */
    notJudged?: true;
    notJudgedBy?: StoppedBy;
  };
}

/**
 * A built-in rule as the engine registers it — served by
 * GET /api/v1/rules/builtin so the dashboard never has to restate the
 * name → category map by hand.
 */
export interface BuiltInRuleMeta {
  name: string;
  category: DeployedCustomRule['evalType'];
  description: string;
  weight: number;
  /** Declared from 0.9.0: the kind of claim, how it is measured, what it reads, the question it answers, the failure classes, the definition version. */
  kind?: 'measurement' | 'detection' | 'inference' | 'judgment' | 'policy' | 'verification';
  mechanism?: 'formula' | 'pattern' | 'heuristic' | 'model' | 'external';
  needs?: string[];
  question?: string;
  classes?: string[];
  version?: number;
  /**
   * A failing critical rule forces passed=false regardless of the weighted
   * score. This is the EFFECTIVE value — what this server will apply after
   * eval.criticalRules / eval.nonCriticalRules — not the rule's declaration.
   */
  critical: boolean;
  /**
   * Who decided it: 'default' is the rule's own declaration, 'config' means
   * this deployment promoted or demoted it. Rendering `critical` without
   * this would show a promotion as though it shipped that way.
   */
  criticalSource: 'default' | 'config';
}

/* ── Preferences (B8.2 — server-mediated user preferences) ── */

export interface MomentFiltersPref {
  agentName?: string;
  verdict?: 'pass' | 'fail' | 'partial' | 'unevaluated';
  significanceKind?: MomentSignificanceKind;
}

export interface Preferences {
  autoLaunch: boolean;
  firstSeen?: string;
  dismissedBanners: string[];
  theme: 'dark' | 'light' | 'system';
  momentFilters: MomentFiltersPref;
  dismissedTours: string[];
  archivedMoments: string[];
  density: 'compact' | 'comfortable';
  sidebarCollapsed: boolean;
  notificationsLastSeen?: string;
}

export interface PreferencesEnvelope {
  preferences: Preferences;
  /**
   * Where the preferences file lives, spelled without the OS username:
   * `~/.iris/preferences.json`, `$IRIS_HOME/demo-preferences.json`, … The
   * server never sends the absolute path (install-path disclosure).
   */
  displayPath?: string;
}

export type PreferencesPatch = Partial<Preferences>;

/* ── Audit log (B8.4) ── */

export type AuditAction = 'rule.deploy' | 'rule.delete' | 'rule.toggle' | 'rule.update' | 'trace.delete';

export interface AuditLogEntry {
  ts: string;
  /**
   * Which tenant the action belongs to. OSS installs always emit 'local'.
   * Cloud installs emit the tenant resolved from the authenticated session.
   *
   * Optional for backward compatibility: entries written before v0.4.0
   * don't have this field. Readers MUST treat missing tenantId as 'local'
   * so old audit logs remain queryable on upgrade.
   */
  tenantId?: string;
  action: AuditAction;
  user: string;
  /** The rule a rule.* entry is about; absent on trace.delete. */
  ruleId?: string;
  /** The trace a trace.delete entry is about. */
  traceId?: string;
  ruleName?: string;
  details?: Record<string, unknown>;
  /**
   * Present where the change was recorded and then not made: the rules file
   * or the trace store could not be written. `ts` is when that was recorded,
   * and `reason` the cause by its code.
   */
  notMade?: { ts: string; reason: string };
}

export interface AuditQueryResult {
  /** The file the entries came from, its directory spelled `~/.iris` or `$IRIS_HOME`. */
  displayPath?: string;
  entries: AuditLogEntry[];
  total: number;
  limit: number;
  offset: number;
}


/**
 * The drift comparison as the server computes it.
 *
 * Every number here is served rather than derived in the browser, and that
 * is the point: the interval comes from the same newcombeDifference the
 * proof harness and compare_runs use, so the picture and the measurement
 * cannot disagree. A second implementation in the SPA would be a second
 * definition of "significant".
 */
export interface DriftComparison {
  period: string;
  run: string | null;
  current: DriftWindowSummary;
  prior: DriftWindowSummary;
  /** Null when either window is below the minimum — no direction is offered. */
  difference: { delta: number; lo: number; hi: number; significant: boolean } | null;
  enoughEvidence: boolean;
  minimumPerWindow: number;
  /** When the interval cannot exclude zero: the smallest change this much data could have seen. */
  smallestDetectable: number | null;
}

export interface DriftWindowSummary {
  since: string;
  until: string | null;
  evaluated: number;
  passed: number;
  /** Of evaluated, the verdicts that were not checked: in the rate's denominator, and not failures. */
  notChecked?: number;
  /** Null for an empty window — "0 of 0" is unknown, not zero. */
  passRate: number | null;
  /** The 95% Wilson interval on this window's pass rate; null for an empty window. */
  interval: { lo: number; hi: number } | null;
}

/* ---------------------------------------------------------------------------
 * The shell's two reads
 * ------------------------------------------------------------------------- */

/**
 * GET /api/v1/health — unauthenticated by design (it carries no data).
 * The server answers 503 with `status: 'degraded'` when its storage is down;
 * that body is still the answer, and the client returns it as one.
 */
export interface HealthResponse {
  status: 'ok' | 'degraded';
  version: string;
  uptime_seconds: number;
  /** The SQLite driver behind the store (0.15.0). */
  driver?: string | null;
  /** What was checked and how it went (0.15.0). */
  checks?: {
    storage: 'ok' | 'fail' | 'absent';
    rules_store: 'ok' | 'fail' | 'absent';
    migrations: { status: 'ok' | 'fail' | 'absent'; applied: number; known: number };
  };
  /** The trace search index (0.20.0): its state, what a search reads now, and while it is built the share of traces it holds. */
  search?: { state: 'ready' | 'building' | 'unavailable' | 'off'; index: 'fts5' | 'scan'; progress: number | null } | null;
  /** The indexes the dashboard and the failure log read: `building` after an upgrade, until they are built in the background. */
  indexes?: 'ready' | 'building' | null;
  storage?: 'connected' | 'disconnected';
  judge: { enabled: boolean; provider?: string | null };
  mode?: 'real' | 'demo';
}

/**
 * GET /api/v1/capabilities — the fields the shell renders. The document is
 * the server's and larger than this; unknown fields pass through untouched.
 */
export interface CapabilitiesSummary {
  version?: string;
  /** The built-in roster with each rule's published accuracy (the rule rows read `proof`). */
  rules?: Array<{ name: string; proof: RuleProofSummary | null }>;
  /** The questions the server asks, with their text (the verdict panel renders coverage by question). */
  questions?: ReadonlyArray<{ id: string; text: string; answeredBy?: string }>;
  judge?: { enabled: boolean; provider?: string | null; howToEnable?: readonly string[] };
  retention?: { days: number; sweepIntervalHours: number };
  dashboard?: { enabled: boolean; url: string | null; mode: 'real' | 'demo' };
}

/* ---------------------------------------------------------------------------
 * Runs, cases and the comparison
 * ------------------------------------------------------------------------- */

/** GET /api/v1/runs → runs[] (mirrors RunSummaryRow in src/storage/sqlite-adapter.ts). */
export interface RunSummaryRow {
  runId: string;
  label: string | null;
  reevaluationOf: string | null;
  traces: number;
  evaluated: number;
  passed: number;
  /** Of evaluated, the verdicts that were not checked: not passes and not failures. */
  notChecked?: number;
  agentNames: string[];
  engineVersions: string[];
  rulesetHashes: string[];
  startedAt: string | null;
  lastActivityAt: string | null;
  /** Pinned as the baseline every later run is compared against; at most one per tenant. */
  baseline: boolean;
}

/** GET /api/v1/runs/:id → results[]: one evaluation per trace, the most recent. */
export interface RunResultRow {
  evalId: string;
  traceId: string | null;
  caseKey: string | null;
  agentName: string | null;
  passed: boolean;
  /** The verdict's state; `unknown` is not checked, which is `passed: false` and not a failure. */
  state?: 'pass' | 'fail' | 'unknown';
  failedRules: string[];
  engineVersion: string | null;
  rulesetHash: string | null;
  configHash: string | null;
  createdAt: string;
  supersededInRun?: number;
  /** Checks were left undone for want of time: `left` when evaluate_runs over the trace's own run can finish them, `final` when nothing can. */
  unfinished?: 'left' | 'final';
  /** The run the trace was logged into: this one, or the one this one re-scored. */
  traceRunId?: string | null;
}

/** GET /api/v1/cases/:key → results[]: every attempt, not collapsed. */
export interface CaseResultRow {
  evalId: string;
  traceId: string | null;
  caseKey: string | null;
  runId: string | null;
  passed: boolean;
  /** The verdict's state; `unknown` is not checked. */
  state?: 'pass' | 'fail' | 'unknown';
  createdAt: string;
}

export interface RunsResponse {
  runs: RunSummaryRow[];
  count: number;
}

export interface RunDetailResponse {
  run: RunSummaryRow;
  results: RunResultRow[];
}

export interface CaseResponse {
  caseKey: string;
  attempts: number;
  passed: number;
  /** Of attempts, the verdicts that were not checked. */
  notChecked?: number;
  flaky: boolean;
  runs: string[];
  results: CaseResultRow[];
}

/** POST /api/v1/compare body — the compare_runs tool's input. */
export interface CompareRunsRequest {
  /** Omitted: the run pinned as the baseline. */
  before?: string;
  after: string;
  force?: boolean;
  /** δ for the equivalence test, as a difference in pass rate in (0, 1]; absent, equivalence is not tested. */
  equivalence_margin?: number;
}

export interface CompareRunSummary {
  run_id: string;
  n: number;
  passed: number;
  /** Of n, the verdicts that were not checked. */
  not_checked?: number;
  rate: number | null;
  interval: { lo: number; hi: number } | null;
  agent_names: string[];
  engine_versions: string[];
  ruleset_hashes: string[];
  config_hashes: string[];
  superseded: number;
  /** Of n, the verdicts left without some checks for want of time that evaluate_runs can finish in this run. */
  unfinished?: number;
}

export interface CompareRuleDelta {
  rule: string;
  failed_before: number;
  failed_after: number;
  delta: number;
  /** Cases the rule ran on in each run; its rate and its test are over these. */
  judged_before: number;
  judged_after: number;
  /** After minus before on this rule's own pass rate where it ran, 90% Newcombe; null when it ran on no case in one run. */
  difference: { delta: number; lo: number; hi: number; significant: boolean } | null;
  /** The one-sided test behind p. */
  test: 'mcnemar-exact' | 'newcombe-z' | null;
  /** One-sided, in the regression direction. */
  p: number | null;
  /** Benjamini–Hochberg over every rule tested in the comparison. */
  q: number | null;
  /** True only at q ≤ 0.05 in the regression direction. */
  worse: boolean;
}

/** The third answer a comparison can give: equivalent within the margin the caller chose (two one-sided tests at α = 0.05, the 90% interval). */
export interface CompareEquivalence {
  margin: number;
  margin_source: 'caller';
  interval: { lo: number; hi: number };
  /** Where cases of either run have no counterpart: the interval's reach with each counted as a pair, at both ends; absent from an older server. */
  with_no_counterpart?: { lo: number; hi: number };
  holds: boolean;
}

/** A rule that ran on more or fewer cases in one run than in the other. */
export interface CompareCoverageChange {
  rule: string;
  judged_before: number;
  of_before: number;
  judged_after: number;
  of_after: number;
  /** Shared cases it ran on in one run and not the other; null when the runs do not pair. */
  on_shared: number | null;
}

/** A critical rule firing on more cases than before: counted, not tested. */
export interface CompareCriticalRise {
  rule: string;
  before: number;
  after: number;
  new_on: string[];
}

/** POST /api/v1/compare response — the compare_runs tool's output, unchanged. */
export interface CompareRunsResult {
  /** False when the runs measure different things, and nothing was compared (method `none`); and when one is not finished and could change the answer: the numbers are there, as the runs stand. */
  comparable: boolean;
  incomparable_because: string[];
  forced: boolean;
  method: 'paired-mcnemar' | 'unpaired-newcombe' | 'none';
  before: CompareRunSummary;
  after: CompareRunSummary;
  /** After minus before, with the 90% interval that matches the one-sided test. */
  difference: { delta: number; lo: number; hi: number; significant: boolean } | null;
  paired: {
    method: 'mcnemar-exact';
    b: number;
    c: number;
    concordant: number;
    pairs: number;
    p_value: number;
    significant: boolean;
    /** Of the pairs that changed, the share that fell, with its exact 90% interval. */
    fell: { share: number; lo: number; hi: number } | null;
    /** Of b, the pairs whose second verdict was not checked rather than failed. */
    fell_not_checked?: number;
    /** The cases of each run with no counterpart in the other, in no pair; absent from an older server. */
    no_counterpart_before?: number;
    no_counterpart_after?: number;
  } | null;
  worse: boolean;
  /** True only when the second run was judged on no less than the first, however an unfinished run is finished. */
  better: boolean;
  /** The rate rose by more than chance and better was not declared: coverage was lost, or a run was left unfinished. */
  improvement_withheld: boolean;
  call: 'worse' | 'better' | 'equivalent' | 'undetermined';
  /** What these runs would have detected four times in five. */
  smallest_detectable: number | null;
  /** Null unless the caller supplied a margin. */
  equivalent_within: CompareEquivalence | null;
  coverage: { lost: CompareCoverageChange[]; gained: CompareCoverageChange[] };
  critical_rises: CompareCriticalRise[];
  rules_tested: number;
  regressions: CompareRuleDelta[];
  improvements: CompareRuleDelta[];
  /** The paired cases that disagreed, regressions first; absent from an older server. */
  discordant?: CompareDiscordantCase[];
  discordant_total?: number;
  summary: string;
}

/** One case whose verdict flipped between the two runs, with the rules that flipped and the ids to open the moment. */
export interface CompareDiscordantCase {
  case_key: string;
  before: { eval_id: string; trace_id: string | null; passed: boolean };
  after: { eval_id: string; trace_id: string | null; passed: boolean };
  /** Rules that judged this case before and did not after. */
  not_judged_after?: string[];
  direction: 'regressed' | 'recovered';
  rules: Array<{ rule: string; before: boolean; after: boolean }>;
}
