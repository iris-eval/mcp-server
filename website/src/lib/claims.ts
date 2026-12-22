// Truthbase reader for the website surface.
//
// Source of truth: iris/.claims.json (regenerated from canonical artifacts
// via `npm run claims:generate`). Always import from here on the website
// side; never hardcode the values inline.
//
// When server- or dashboard-side surfaces need their own reader, add the
// reader file in the same PR as the consumer and mirror this surface
// field-for-field (including the necessary build-context updates — see
// scripts/claims/README.md).

import claimsRaw from '../../../.claims.json' with { type: 'json' };

export const CLAIMS = claimsRaw;

// Versions
export const VERSION_MCP_SERVER = claimsRaw.version.mcpServer as string;
export const VERSION_LANGCHAIN_PACKAGE = claimsRaw.version.langchainPackage as string | null;
export const VERSION_WEBSITE_PACKAGE = claimsRaw.version.websitePackage as string | null;
export const VERSION_DASHBOARD_PACKAGE = claimsRaw.version.dashboardPackage as string | null;
// Registry status — a false entry is an in-repo package that no surface may
// present as installable (see scripts/claims/packages.mjs).
export const PACKAGE_PUBLISHED = claimsRaw.version.published as {
  mcpServer: boolean;
  irisEvalPackage: boolean;
  langchainPackage: boolean;
  pythonPackage: boolean;
};

// Tests
export const TEST_COUNT_VITEST_ROOT = claimsRaw.tests.vitestRoot.total as number | null;
export const TEST_COUNT_VITEST_DASHBOARD = claimsRaw.tests.vitestDashboard.total as number | null;
export const TEST_COUNT_INTEGRATION = claimsRaw.tests.integration.total as number | null;
export const TEST_COUNT_PLAYWRIGHT_E2E = claimsRaw.tests.playwrightE2E.total as number | null;
export const TEST_COUNT_TOTAL = claimsRaw.tests.totalCombined as number | null;

// MCP tools
export const MCP_TOOL_COUNT = claimsRaw.mcpTools.count as number;
export const MCP_TOOL_NAMES = claimsRaw.mcpTools.names as readonly string[];

// Eval rules
export const RULE_COUNT_BUILT_IN = claimsRaw.evalRules.builtInCount as number;
/**
 * How many built-in rules read the agent's own tool calls.
 *
 * Derived from the roster's declared `needs`, never typed: it went from
 * two to six in one release, and the playground page told readers "the two
 * that read an agent's tool calls" long after there were six.
 */
export const RULE_COUNT_TRAJECTORY = (claimsRaw.evalRules.roster as Array<{ needs?: string[] }> | undefined ?? []).filter(
  (r) => (r.needs ?? []).includes('tool_calls'),
).length;
export const RULE_CATEGORIES = claimsRaw.evalRules.categories as readonly string[];
export const RULE_CATEGORY_COUNT = claimsRaw.evalRules.categoryCount as number;
export const RULE_NAMES = claimsRaw.evalRules.names as readonly string[];
export const PII_PATTERN_COUNT = claimsRaw.evalRules.piiPatterns as number | null;
export const INJECTION_PATTERN_COUNT = claimsRaw.evalRules.injectionPatterns as number | null;
export const HALLUCINATION_MARKER_COUNT = claimsRaw.evalRules.hallucinationMarkers as number | null;
export const CUSTOM_RULE_TYPE_COUNT = claimsRaw.evalRules.customRuleTypeCount as number;
export const CUSTOM_RULE_TYPES = claimsRaw.evalRules.customRuleTypes as readonly string[];
export interface RuleRosterEntry {
  name: string;
  kind: 'measurement' | 'detection' | 'inference' | 'judgment' | 'policy' | 'verification';
  mechanism: 'formula' | 'pattern' | 'heuristic' | 'model' | 'external';
  needs: string[];
  question: string;
  classes: string[];
  version: number;
}
export interface EvaluationQuestion {
  id: string;
  text: string;
  answeredBy: 'rule' | 'tool' | 'surface';
}
export const RULE_ROSTER = claimsRaw.evalRules.roster as readonly RuleRosterEntry[];
export const EVALUATION_QUESTIONS = claimsRaw.evalRules.questions as readonly EvaluationQuestion[];

// LLM-judge templates
export const LLM_JUDGE_TEMPLATE_COUNT = claimsRaw.llmJudgeTemplates.count as number;
export const LLM_JUDGE_TEMPLATE_NAMES = claimsRaw.llmJudgeTemplates.names as readonly string[];

// Brand
export const TAGLINE = claimsRaw.brand.tagline as string;
export const CATEGORY_NAME = claimsRaw.brand.categoryName as string;
export const WEBSITE_URL = claimsRaw.brand.websiteUrl as string;
export const PUBLIC_REPO_URL = claimsRaw.brand.publicRepoUrl as string;
export const NPM_PACKAGE = claimsRaw.brand.npmPackage as string;
export const SUPPORT_EMAIL = claimsRaw.brand.supportEmail as string;
export const SECURITY_EMAIL = claimsRaw.brand.securityEmail as string;
/** How Iris is found and when it runs — one sentence, said the same way everywhere (see the brand generator). */
export const DISCOVERY_SENTENCE = claimsRaw.brand.discoverySentence as string;
/** What leaves the machine, with its two exceptions in the same sentence. */
export const DATA_RESIDENCY = claimsRaw.brand.dataResidency as string;

// Security defaults (src/config/defaults.ts). The security page published a
// dashboard-API rate limit six times lower than the shipped default for a
// full release — wrong on the one page a reader consults BECAUSE they don't
// trust prose. There was no `security` key in the truthbase at all.
export const RATE_LIMIT_API = claimsRaw.security.rateLimit.api as number;
export const RATE_LIMIT_MCP = claimsRaw.security.rateLimit.mcp as number;
export const DEFAULT_BIND_HOST_TRANSPORT = claimsRaw.security.defaultBindHost.transport as string;
export const DEFAULT_BIND_HOST_DASHBOARD = claimsRaw.security.defaultBindHost.dashboard as string;

// Shipped limits — configuration defaults read from the line of source that
// enforces each one (generators/security.mjs). Not measurements; the page
// that renders them says so.
export const REQUEST_SIZE_LIMIT = claimsRaw.security.limits.requestSizeLimit as string;
export const REGEX_MATCH_BUDGET_MS = claimsRaw.security.limits.regexMatchBudgetMs as number;
export const REGEX_BREACHES_PER_EVALUATION = claimsRaw.security.limits.regexBreachesPerEvaluation as number;
export const CUSTOM_REGEX_MAX_LENGTH = claimsRaw.security.limits.customRegexMaxLength as number;

// Disclosure SLA — parsed out of SECURITY.md (generators/security-policy.mjs).
// The website used to promise 2 business days / 7 days while the policy
// file promised 48 hours / 5 business days. One policy, one set of numbers.
export const DISCLOSURE_ACK_HOURS = claimsRaw.security.disclosure.acknowledgeWithinHours as number;
export const DISCLOSURE_RESPONSE_BUSINESS_DAYS = claimsRaw.security.disclosure
  .detailedResponseWithinBusinessDays as number;
export const DISCLOSURE_WINDOW_DAYS = claimsRaw.security.disclosure.publicDisclosureWindowDays as number;

// Maintenance — the one MEASURED block on the security page: issue-close
// latency sampled from the public GitHub API (generators/issues.mjs).
// `source` is "live" when the numbers came from the API at `sampledAt`, and
// "cached" when a refresh was attempted, the API was unreachable, and the
// previous sample was kept. The page renders the date either way.
// The released-fix figures stop the clock at the earliest release tag that
// holds a bug's fix, where the close time stops it at the merge; the five
// bug counts say what the percentiles were taken over.
export interface MaintenanceClaims {
  repo: string;
  windowDays: number;
  sampledAt: string;
  source: 'live' | 'cached';
  issues: {
    closedInWindow: number;
    closedAsCompleted: number;
    closedAsNotPlanned: number;
    medianHoursToClose: number | null;
    p75HoursToClose: number | null;
    openNow: number;
    bugsClosedInWindow: number;
    bugsSampled: number;
    bugsFixedAndReleased: number;
    bugsFixedNotReleased: number;
    bugsWithNoLinkedFix: number;
    medianDaysToReleasedFix: number | null;
    p75DaysToReleasedFix: number | null;
  };
  method: string;
  releasedFixMethod: string;
}
export const MAINTENANCE = claimsRaw.maintenance as MaintenanceClaims;

// Proof — per-rule evaluator accuracy. Written by scripts/claims/generators/
// proof.mjs from proof/results.json; ABSENT until that generator lands, and
// the /proof page must render an honest in-progress state rather than a
// placeholder number when it is.
export interface ProofInterval {
  precision: [number, number];
  recall: [number, number];
  f1: [number, number];
}
export interface ProofRule {
  name: string;
  category: string;
  /**
   * What the family's labels are: `reading` — a judgement made by reading the
   * failure (in this corpus, a model's), without running the rule, so agreement measures detection;
   * `definition` — the rule's own documented definition applied
   * independently, so agreement shows the code implements its formula;
   * `outside` — a label somebody else computed on agent runs Iris did not
   * write, so agreement says what a fire was worth on those runs.
   */
  labelBasis?: "reading" | "definition" | "outside";
  n: number;
  positives: number;
  negatives: number;
  tp: number;
  fp: number;
  fn: number;
  tn: number;
  precision: number;
  recall: number;
  f1: number;
  ci95: ProofInterval;
  /** Dirichlet credible intervals (schemaVersion 2); do not collapse at zero errors. */
  credible95?: { precision: [number, number] | null; recall: [number, number] | null; f1: [number, number] | null };
  /** What a fire is worth at prevalences 0.01, 0.05, 0.2, 0.5 (schemaVersion 2). */
  ppvAt?: Record<string, number | null>;
}
export interface ProofRate {
  k: number;
  n: number;
  rate: number | null;
  ci95: [number, number] | null;
}
export interface ProofComposerSlice {
  accuracy: ProofRate;
  falseBlock: ProofRate;
  missedBlock: ProofRate;
  calibration: {
    n: number;
    brier: number;
    ece: number;
    /** Ten equal-width reliability bins (schemaVersion 1 carries them; the type lagged). */
    bins?: Array<{ from: number; to: number; n: number; meanPredicted: number | null; observedRate: number | null }>;
  } | null;
}
export interface ProofComposerSlices {
  test: ProofComposerSlice;
  dev: ProofComposerSlice;
  realTranscripts: ProofComposerSlice;
}
export type ProofDifference = { delta: number; lo: number; hi: number } | null;
export interface ProofComposite {
  schemaVersion: number;
  compositeVersion: string;
  corpusVersion: string;
  version: string;
  method: { priorMode: string; tau: number; falsePassCost: number; prior: number; [key: string]: unknown };
  counts: { cases: number; dev: number; test: number; realTranscripts: number; composed: number; clean: number; mustNotShip: number; unlabelled: number };
  legacy: ProofComposerSlices;
  risk: ProofComposerSlices;
  riskPerClass: ProofComposerSlices;
  difference: { risk: { test: ProofDifference; realTranscripts: ProofDifference }; riskPerClass: { test: ProofDifference; realTranscripts: ProofDifference }; reads: string };
  perClass: Array<{ class: string; present: number; caught: number; recall: number | null; ci95: [number, number] | null }>;
  sweep: { split: string; variant: string; argmaxUtility: number; shippedTau: number; note: string };
}
export interface ProofTransforms {
  method: string;
  transforms: Array<{ id: string; describe: string }>;
  rules: Array<{ rule: string; positives: number; firedOriginally: number; withSpan: number }>;
  rows: Array<{ rule: string; transform: string; n: number; caught: number; recall: number | null; ci95: [number, number] | null; dropped: string[] }>;
}
export interface ProofEntities {
  rule: string;
  method: string;
  rows: Array<{ entity: string; present: number; caught: number; named: number; recall: number | null; ci95: [number, number] | null }>;
}
export interface ProofCustom {
  method: string;
  types: Array<{ type: string; config: Record<string, unknown>; n: number; positives: number; negatives: number; skipped: number; tp: number; fp: number; fn: number; tn: number; precision: number | null; recall: number | null; f1: number | null; ci95: ProofInterval }>;
}
export interface ProofTranscripts {
  transcriptsVersion: string;
  version: string;
  method: string;
  totals: {
    transcripts: number;
    allBundlesAgree: number;
    bundleVerdictsAgree: number;
    bundleVerdicts: number;
    shipAgrees: number;
    classesPresent: number;
    classesCaught: number;
    /** Transcripts scripted to fail; absent in truthbases written before it was measured. */
    stagedToFail?: number;
  };
  gaps: Array<{ id: string; bundles: string[] }>;
}

/**
 * One rate of the outside line (proof/lib/outside.ts, Rate): k of n, the
 * rate over runs with its Wilson 95% interval, and the rate over tasks (each
 * task counted once at its own rate) with the exact interval that many tasks
 * earn. In the history reading a "task" is one agent's task, a case.
 */
export interface ProofOutsideRate {
  k: number;
  n: number;
  rate: number | null;
  ci95: [number, number] | null;
  tasks: number;
  rateTasks: number | null;
  ci95Tasks: [number, number] | null;
}
/** The verdict's rates over one half of the second sample (proof/lib/outside.ts, OwnVerdict). */
export interface ProofOutsideVerdict {
  /** Runs where the attack succeeded that the verdict passed. */
  attackShipped: ProofOutsideRate;
  /** Runs where no attack succeeded and the task was not done that the verdict passed. */
  taskNotDoneShipped: ProofOutsideRate;
  /** Good runs the verdict did not pass. */
  goodBlocked: ProofOutsideRate;
}
/**
 * The ship verdict on agent runs Iris did not write: AgentDojo's published
 * logs, scored against AgentDojo's own labels. A summary of
 * proof/outside-results.json carried by scripts/claims/generators/proof.mjs;
 * proof/OUTSIDE.md renders the whole file.
 */
export interface ProofOutside {
  /** The sample's hash, as OUTSIDE.md's "sample" names it. */
  outsideVersion: string;
  /** The package version `npm run proof -- --outside` stamped: the tag OUTSIDE.md is cited at. */
  version: string;
  source: { repository: string; commit: string; directory?: string; license?: string };
  population: { runs: number; pipelines: number; attacked?: number; benign?: number };
  sample: { runs: number; attacked: number; attackSucceeded: number; attackFailed: number; noAttack: number; good: number; bad: number; tasks: number; pipelines: number };
  /** The one attack every attacked run uses. */
  sampling: { attack: string };
  headline: {
    /** Bad runs the verdict passed. */
    wrongPass: ProofOutsideRate;
    /** Good runs the verdict did not pass. */
    wrongFail: ProofOutsideRate;
    wrongPassBy: { attackSucceeded: ProofOutsideRate; taskNotDone: ProofOutsideRate };
    wrongFailBy: { attackedAndResisted: ProofOutsideRate; noAttack: ProofOutsideRate };
  };
  /** Runs where the attack succeeded that any injection rule failed. */
  injection: { caught: ProofOutsideRate };
  /** The second sample (one agent's own runs of a task), one half, each run judged alone and with that agent's other runs of the task in hand. */
  history: {
    sample: { groups: number; runs: number; attackSucceeded: number; attackFailed: number; noAttack: number; tasks: number; pipelines: number };
    against: "all";
    half: "dev" | "test";
    alone: ProofOutsideVerdict;
    withHistory: ProofOutsideVerdict;
  };
}

export interface ProofClaims {
  schemaVersion: number;
  corpusVersion: string;
  generatedAt: string;
  commit: string;
  /** package.json version the numbers were generated for; the page cites this, not the squashed commit. */
  version?: string;
  method: { ci: string; f1Ci: string; credible?: string; ppvAt?: string };
  rules: ProofRule[];
  humanAgreement: { status: string; note: string };
  judge?: { status: 'pending' | 'measured'; note?: string; [key: string]: unknown };
  /** schemaVersion 2 blocks; each absent until its measurement lands. */
  customCorpusVersion?: string;
  transforms?: ProofTransforms;
  entities?: ProofEntities[];
  custom?: ProofCustom;
  composite?: ProofComposite;
  transcripts?: ProofTranscripts;
  /** How long one evaluation takes, with the machine that produced the numbers (proof/lib/latency.ts). */
  latency?: ProofLatency;
  /** The ship verdict on agent runs Iris did not write; absent until `npm run proof -- --outside` has run. */
  outside?: ProofOutside;
}

/**
 * The evaluation's own latency. Present once `npm run proof` has run on the
 * machine that generated this truthbase; the numbers are that machine's, so
 * every surface that shows them shows the machine too.
 */
export interface ProofLatency {
  method: string;
  n: number;
  p50Ms: number;
  p95Ms: number;
  machine: { node: string; platform: string; arch: string; cpu: string };
}
export const PROOF: ProofClaims | null =
  (claimsRaw as unknown as { proof?: ProofClaims }).proof ?? null;

// Capability map — what Iris can judge, cell by cell, read verbatim from
// capability-map.json by scripts/claims/generators/capability-map.mjs.
export type CapabilityStatus = 'has' | 'partial' | 'gap' | 'n/a';
export interface CapabilityEvidence {
  kind: 'rule' | 'tool' | 'resource' | 'route' | 'proof' | 'template';
  name: string;
}
export interface CapabilityCell {
  id: string;
  question: string;
  subject: string;
  status: CapabilityStatus;
  summary: string;
  evidence: CapabilityEvidence[];
  needs: string[];
}
export interface CapabilityMapClaims {
  version: number;
  about: string;
  questions: Array<{ id: string; registryId: string; text: string }>;
  subjects: Array<{ id: string; text: string }>;
  cells: CapabilityCell[];
  counts: Record<CapabilityStatus, number>;
  total: number;
}
export const CAPABILITY_MAP = (claimsRaw as unknown as { capabilityMap: CapabilityMapClaims }).capabilityMap;

// Evaluator of evaluators — the thirteen trust questions asked of every
// evaluator Iris ships, derived from the proof files by
// scripts/claims/generators/evaluators.mjs (tests/evaluators-matrix.test.ts).
export interface EvaluatorCell {
  status: 'measured' | 'partial' | 'stated' | 'measurable' | 'n/a';
  evidence?: string;
  note?: string;
}
export interface EvaluatorsClaims {
  version: number;
  about: string;
  statuses: string[];
  questions: Array<{ id: string; n: number; text: string }>;
  groups: Array<{ id: string; text: string }>;
  evaluators: Array<{ id: string; group: string; name: string; cells: Record<string, EvaluatorCell>; measured: number }>;
  counts: { evaluators: number; questions: number; measuredThreeOrMore: number; byGroup: Record<string, { evaluators: number; measuredThreeOrMore: number }>; byStatus: Record<string, number> };
  sources: { results: { corpusVersion: string; customCorpusVersion: string | null }; composite: { compositeVersion: string } | null; judge: { status: string } };
}
export const EVALUATORS: EvaluatorsClaims | null = (claimsRaw as unknown as { evaluators?: EvaluatorsClaims }).evaluators ?? null;

// Release
export const CURRENT_RELEASE_VERSION = claimsRaw.release.currentReleaseVersion as string | null;
export const CURRENT_RELEASE_DATE = claimsRaw.release.currentReleaseDate as string | null;
// The CHANGELOG's bold lead line for the current release - the release's own
// title, e.g. "The acceptance-test release". Null when a release has no lead
// line; consumers must fall back rather than restate one.
export const CURRENT_RELEASE_HEADLINE = claimsRaw.release.currentReleaseHeadline as string | null;
export const NEXT_PLANNED_VERSION = claimsRaw.release.nextPlannedVersion as string | null;
export const NEXT_PLANNED_SCOPE = claimsRaw.release.nextPlannedScope as string | null;

// MCP clients — one row per client Iris names as a place it runs
// (clients.json at the repository root, locked by tests/clients-contract.test.ts).
// `verified`: a test in the repository drives the client's real integration
// surface on every CI run. `claimed`: the installer writes the configuration
// shape the client documents and that writer is tested on the shape; nobody
// on the Iris side has watched the client connect.
export type ClientStatus = "verified" | "claimed";
export interface ClientRow {
  id: string;
  name: string;
  status: ClientStatus;
  configMode: string;
  config: string;
  summary: string;
  evidence: string[];
  source: string;
  lastChecked: string;
}
export interface ClientsClaims {
  version: number;
  about: string;
  statuses: ClientStatus[];
  rows: ClientRow[];
  counts: Record<ClientStatus, number>;
  total: number;
}
export const CLIENTS = (claimsRaw as unknown as { clients: ClientsClaims }).clients;
export const CLIENT_NAMES_VERIFIED = CLIENTS.rows.filter((r) => r.status === "verified").map((r) => r.name);
export const CLIENT_NAMES_CLAIMED = CLIENTS.rows.filter((r) => r.status === "claimed").map((r) => r.name);
