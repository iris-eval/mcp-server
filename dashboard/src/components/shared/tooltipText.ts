/*
 * tooltipText — centralized explanations for dashboard metrics + badges.
 *
 * Keeping these in one place ensures the same metric reads the same way
 * everywhere it appears (e.g., "Pass rate" on /dashboard, /moments,
 * /rules all share one definition). Edit here to update everywhere.
 */

/*
 * Severity semantics — the SAME sentence the MCP tool tells agents.
 *
 * These two constants must stay byte-identical to the phrases in
 * src/tools/deploy-rule.ts's `severity` description; tests/severity-copy.test.ts
 * fails the build if they drift. Before v0.5.0 severity was purely a triage
 * label, and these tooltips said so ("failures should be reviewed within the
 * day", "should page"). v0.5.0 made high/critical a hard veto — so the badge
 * on a rule that now blocks every evaluation it loses was rendering help text
 * describing the opposite behaviour. Authoritative help that contradicts the
 * product is worse than no help.
 */
export const SEVERITY_WEIGHT_ONLY =
  'contributes to the weighted score only (plus dashboard sort + audit alerts)';
export const SEVERITY_HARD_FAIL =
  'a failing evaluation of this rule forces the overall passed=false regardless of the weighted score';

/*
 * The same two facts as a sentence for a person choosing a severity. The
 * constants above name API fields (passed, critical_failures), which is what
 * somebody reading the JSON needs and nobody filling in a form does.
 */
export const VETO_SENTENCE = 'A run that fails this rule gets the verdict FAIL, whatever else passed.';
export const SCORE_ONLY_SENTENCE = 'A failure lowers the score and is shown on the run. By default it does not decide the verdict.';

/** When a deployed rule runs: one sentence for the composer, the rules page and the toast. */
export function whenRuleRuns(category: string): string {
  return `on every future evaluation that runs the ${category} rules. An evaluation runs every category unless it names one, however it was asked for: evaluate_output, log_trace, HTTP or OpenTelemetry.`;
}

export const TT = {
  // Eval verdicts
  verdictPass:
    'The composer passed every evaluation on this trace: no gate failed, no veto fired, and the risk stayed under the loss threshold. A reported rule may still have failed — the rows say which.',
  verdictFail:
    'The composer failed every evaluation on this trace: a gate or a veto failed, or the risk crossed the loss threshold. The panel names the basis.',
  verdictPartial: 'The evaluations on this trace disagree: at least one passed and at least one failed.',
  verdictUnevaluated: 'No verdict: no evaluation was recorded, nothing was judged, a check that had to answer could not, or evidence somebody asked for was not sent. Not checked, which is not a pass.',
  verdictSafetyFail:
    'A safety rule failed. The verdict is FAIL whatever the weighted score: the other rules passing does not offset it.',
  verdictVetoed:
    'A high or critical rule failed, so the verdict is FAIL whatever the weighted score. Passing rules do not offset a veto.',

  // Significance kinds (Decision Moments)
  sigSafetyViolation:
    'A safety rule (PII, prompt injection, blocklist, stub-output, or hallucination markers) failed. Highest priority — review it before shipping this behaviour.',
  sigCostSpike: 'Trace cost is far above this agent’s own baseline — more than 3.5 robust standard deviations (MADs) over the median of its recent traces. Investigate prompt size and model tier.',
  sigRegressionAlarm: 'This agent’s own stream shifted: a rule’s fail rate crossed its CUSUM line at this evaluation, about ten points over the baseline set on the agent’s earlier evaluations. Reports, never gates.',

  // Labels on your own traffic. Labels are written on fires, so they measure precision only.
  labelRight: 'This rule was right to fire here. Your labels on a rule’s fires build its local precision — how often its fires are right on YOUR traffic — and for a rule the verdict weighs, at twenty labels that number replaces the published one wherever the rule fires.',
  labelWrong: 'This rule was wrong to fire here — a false positive on your traffic. Counted into the rule’s local precision; for a rule the verdict weighs, at twenty labels its fires carry your number instead of the published one.',
  localPrecision: 'Right ÷ (right + wrong) over your labels on this rule’s fires, with a 95% Wilson interval. It measures precision only: nothing here says what a quiet rule missed, so the surface never says “local accuracy”.',
  localInForce: 'Twenty or more labels: on this deployment the rule’s fires carry this precision instead of the published positive predictive value, in the risk estimate and on every row.',
  localOnResults: 'Twenty or more labels: this rule’s fires show this precision on their results. The rule reports only on this deployment, so no verdict is weighed by it.',
  localCounted: 'Twenty or more labels, counted and shown here. The verdict weighs a detection or an inference by its published accuracy, and this rule is not weighed, so no verdict is weighed by its labels.',
  prevalence: 'How often the failure a rule looks for is present on your traffic, estimated from your own labels on its fires: a rule that fires on a fraction f of your traffic with local precision p sees f·p true fires, and f·p ≈ prevalence × sensitivity, so prevalence ≈ f·p ÷ sensitivity, at the sensitivity published for the rule. It is information. Your labels change what the labelled rule’s own fires are worth, and no verdict is weighed by this estimate.',
  samplingSuggestion: 'Which rule’s next label narrows the most uncertainty on your traffic: the fire rate times how much one more label would shrink the interval. A suggestion, never a requirement.',
  reevaluate: 'Score this trace again under the rules, thresholds and labels as they stand now. The earlier evaluation is kept and the new one names it, so the change between them is the finding.',
  issues: 'Fires grouped by rule and by what the rule found — the same pattern, the same tool, the same measured stat — so ten fires of one pattern read as one issue with a count.',
  sigRuleCollision: 'Failures span multiple eval categories — output failed in more than one dimension.',
  sigNormalFail: 'A rule failed; the failure does not elevate to a higher significance category.',
  sigNormalPass: 'Passed, and nothing about the run stood out. A rule that does not decide the verdict may still have failed: the rows say which.',
  sigUnevaluated: 'No verdict: nothing was judged. No evaluation was recorded, every rule skipped, or a rule that had to judge could not — unknown, not clean.',
  sigFirstFailure: 'First time this rule has failed for this agent recently.',
  sigNovelPattern: 'Failure-rule combination has not been seen for this agent before.',

  // Dashboard stats
  passRate: 'Share of evaluations the composer passed: no gate failed, no veto fired, the risk stayed under the loss threshold.',
  avgScore: 'Weighted average eval score across this period (0–1). A quality gradient only; the composer never consults it.',
  totalEvals: 'Evaluations recorded in this period, however each was asked for. A trace can have more than one, or none.',
  agentsMonitored: 'Distinct agents that have logged at least one trace this period.',
  totalCost: 'Sum of trace-level USD cost for this period: the costs traces reported, plus the ones Iris estimated (token counts × list price) for traces that reported none. The estimated part is shown as est.',
  costPerTrace: 'Cost in USD of this single trace: the one it reported, or, marked est., the one Iris estimated from its token counts at list price.',
  latencyMs: 'End-to-end latency the agent reported for this trace.',
  verbosityRatio: 'Output-to-input token ratio. High values may indicate verbose padding.',

  // Rule library
  ruleSeverityLow: `Low — informational: ${SEVERITY_WEIGHT_ONLY}. Does not block an evaluation.`,
  ruleSeverityMedium: `Medium — informational: ${SEVERITY_WEIGHT_ONLY}. Does not block an evaluation.`,
  ruleSeverityHigh: `High — HARD-FAIL: ${SEVERITY_HARD_FAIL}, and the rule is named in critical_failures.`,
  ruleSeverityCritical: `Critical — HARD-FAIL: ${SEVERITY_HARD_FAIL}, and the rule is named in critical_failures.`,

  // Source moment provenance
  sourceMoment:
    'This rule was authored from a Decision Moment via the Make-This-A-Rule composer. Click to see the originating trace.',
  ruleVersion:
    'Rule version, incremented on each edit. Versioning supports rollback and audit.',
  ruleEnabled:
    'An enabled rule runs on every evaluation that runs its category, and an evaluation runs every category unless it names one. A disabled rule is kept and does not run.',
  ruleReadDecoded:
    'Reads the output as sent and with its JSON escapes decoded, so a forbidden word written b\\u006Fmb is found as bomb. Deploy it with config.read "as_sent" to match the output as sent.',
  ruleReadAsSent:
    'Reads the output as sent (config.read "as_sent"): JSON escapes are matched as the characters written, so \\n is a backslash and an n.',
};
