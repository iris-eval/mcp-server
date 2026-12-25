/*
 * decision-moment — derive Decision Moments from trace + eval data.
 *
 * A Decision Moment aggregates one trace and all eval results recorded for
 * it. The significance classifier runs over the aggregated view to decide
 * whether this trace is moment-worthy (safety violation, cost spike, etc.)
 * or normal operational data.
 *
 * The classifier is rules-based and deterministic — no learned baselines.
 * "first-failure" and "novel-pattern" need context a single trace cannot
 * carry, because novelty is a property of a trace AGAINST A HISTORY. From
 * 0.12.0 that history is supplied by the caller (storage.getAgentFailureHistory)
 * and the two classes fire. Omit it and they fall through exactly as before,
 * which is what keeps every existing caller of deriveMoment correct.
 */

import type { Trace } from '../types/trace.js';
import type { AgentFailureHistory, AgentFailureLogEntry } from '../types/query.js';
import type { EvalResult } from '../types/eval.js';
import type {
  DecisionMoment,
  DecisionMomentDetail,
  MomentVerdict,
  MomentSignificance,
  MomentRuleSnapshot,
} from '../types/decision-moment.js';
import { safetyRules } from './rules/safety.js';
import { eachOnce, isBeside } from './of-record.js';
import { COST_ANOMALY_WINDOW, costAnomaly, describeCostAnomaly } from './cost-anomaly.js';
import { describeRegressionAlarm, regressionAlarmsAt, type RegressionAlarm } from './cusum.js';

/* Rule names that, if failed, escalate the moment to safety-violation
 * regardless of the rest of the verdict. Derived from the safety bundle
 * itself so the two cannot drift: this used to be a hand-copied list of
 * v0.3.1's four names, and when v0.5.0 moved no_hallucination_markers into
 * the safety bundle the classifier kept ranking a fabricated citation as a
 * plain fail (significance 0.5 instead of 1.0) on the failure-first
 * landing page. Any rule added to `safetyRules` now classifies correctly
 * without a second edit here. */
const SAFETY_RULE_NAMES = new Set(safetyRules.map((rule) => rule.name));

/**
 * The smallest history that makes "first" mean more than "early".
 *
 * On a brand-new agent every failure is the first of its kind, so without
 * this guard the novelty classes would outrank real safety findings for the
 * whole of a user's first afternoon — and the one time they most need the
 * ranking to be about severity is the first afternoon. Below the floor both
 * classes stay silent and the trace is ranked on what it actually did.
 */
const MIN_HISTORY_TRACES_FOR_NOVELTY = 5;

/**
 * What this agent had failed BEFORE a given trace, from its log.
 *
 * Pure, so the novelty classes are testable without a database, and so the
 * moments list can read one log per agent and ask it two hundred times.
 *
 * "Before" is by the trace's own timestamp, never by insertion order: a
 * backfilled or re-read old trace must not make every later failure look
 * novel. A tie in timestamp is excluded by trace id, so a trace is never
 * part of its own history.
 *
 * `alarmsByTrace` is regressionAlarmsByTrace(log), computed once by a caller
 * that asks for many traces of the same log (the list routes, #680); without
 * it the alarms are computed for this one trace.
 */
export function historyBefore(
  log: readonly AgentFailureLogEntry[],
  traceId: string,
  timestamp: string,
  alarmsByTrace?: ReadonlyMap<string, RegressionAlarm[]>,
): AgentFailureHistory {
  const rulesEverFailed = new Set<string>();
  const combinationsSeen = new Set<string>();
  const prior: AgentFailureLogEntry[] = [];
  for (const entry of log) {
    if (entry.traceId === traceId) continue;
    if (entry.timestamp >= timestamp) continue;
    prior.push(entry);
    for (const name of entry.failed) rulesEverFailed.add(name);
    if (entry.failed.length > 0) combinationsSeen.add(entry.failed.join('+'));
  }
  // The cost baseline is the agent's most recent prior costs, newest first
  //: the log arrives newest first from storage, but a caller
  // that built it by hand may not, so it is ordered here rather than assumed.
  const recentCosts = prior
    .filter((e): e is AgentFailureLogEntry & { costUsd: number } => typeof e.costUsd === 'number')
    .sort((a, b) => (a.timestamp < b.timestamp ? 1 : a.timestamp > b.timestamp ? -1 : 0))
    .slice(0, COST_ANOMALY_WINDOW)
    .map((e) => e.costUsd);
  return {
    priorTraces: prior.length,
    rulesEverFailed: [...rulesEverFailed].sort(),
    combinationsSeen: [...combinationsSeen].sort(),
    recentCosts,
    // The stream watcher reads the log up to and INCLUDING the trace
    // under test: an alarm is raised at the evaluation that crossed the line.
    regressionAlarms: alarmsByTrace ? (alarmsByTrace.get(traceId) ?? []) : regressionAlarmsAt(log, traceId, timestamp),
  };
}

export function deriveMoment(trace: Trace, stored: EvalResult[], history?: AgentFailureHistory): DecisionMoment {
  const evals = eachOnce(stored);
  // The moment is the trace's own verdict (eval/of-record.ts). An evaluation
  // kept beside the trace (reference_trace_id, no trace_id: the
  // judge, the citation check, evaluate_output with text or tool calls of the
  // caller's) is listed in the moment's detail and never moves its verdict,
  // its rules, its score or why it is significant, as it moves none of them
  // in the run, the comparison or the export.
  const own = evals.filter((e) => !isBeside(e));
  const ruleSnapshot = computeRuleSnapshot(own);
  const verdict = computeVerdict(own, ruleSnapshot);
  const overallScore = computeOverallScore(own);
  const significance = classifySignificance({
    trace,
    evals: own,
    ruleSnapshot,
    verdict,
    history,
  });

  return {
    id: trace.trace_id,
    traceId: trace.trace_id,
    agentName: trace.agent_name,
    timestamp: trace.timestamp,
    input: trace.input,
    output: trace.output,
    costUsd: trace.cost_usd,
    ...(trace.cost_source !== undefined ? { costSource: trace.cost_source } : {}),
    latencyMs: trace.latency_ms,
    verdict,
    overallScore,
    evalCount: own.length,
    ruleSnapshot,
    significance,
    ...wordsOf(evals),
  };
}

/**
 * The words of the trace's failed verdict for the failure card: those of the
 * evaluation of the trace that has them (eval/next-step.ts). A trace scored
 * by bundle has one evaluation per bundle, and the words are those of the one
 * that carries them; none of its evaluations carrying words gives none.
 */
function wordsOf(evals: readonly EvalResult[]): Pick<DecisionMoment, 'summary' | 'next'> {
  const worded = evals.find((e) => e.verdict?.summary !== undefined);
  return worded?.verdict?.summary !== undefined ? { summary: worded.verdict.summary, ...(worded.verdict.next ? { next: worded.verdict.next } : {}) } : {};
}

export function deriveMomentDetail(
  trace: Trace,
  evals: EvalResult[],
  spans?: Array<{
    span_id: string;
    parent_span_id?: string;
    name: string;
    kind: string;
    start_time: string;
    end_time?: string;
  }>,
  history?: AgentFailureHistory,
): DecisionMomentDetail {
  const moment = deriveMoment(trace, evals, history);
  return {
    ...moment,
    evals: evals.map((e) => ({
      id: e.id,
      evalType: e.eval_type,
      score: e.score,
      passed: e.passed,
      // Whole, not remapped: the stamp on every rule result is what the
      // dashboard exists to show.
      ruleResults: e.rule_results,
      ...(e.verdict ? { verdict: e.verdict } : {}),
      ...(e.coverage ? { coverage: e.coverage } : {}),
      ...(e.interpretations?.length ? { interpretations: e.interpretations } : {}),
      ...(e.provenance ? { provenance: e.provenance } : {}),
      ...(e.critical_skipped?.length ? { criticalSkipped: e.critical_skipped } : {}),
      /*
       * Carried through so the moment detail can say WHY an eval failed.
       * Without it the UI renders "safety · fail  score 0.92" with no way to
       * tell a critical-rule veto from a merely-low weighted score — the
       * release's flagship behaviour, invisible on every dashboard surface.
       */
      criticalFailures: e.critical_failures,
      createdAt: e.created_at,
    })),
    toolCalls: trace.tool_calls,
    spans,
  };
}

function computeRuleSnapshot(evals: readonly EvalResult[]): MomentRuleSnapshot {
  const failed: string[] = [];
  const skipped: string[] = [];
  const passed: string[] = [];
  let totalCount = 0;

  for (const e of evals) {
    for (const r of e.rule_results) {
      totalCount++;
      if (r.skipped) {
        skipped.push(r.ruleName);
      } else if (r.passed) {
        passed.push(r.ruleName);
      } else {
        failed.push(r.ruleName);
      }
    }
  }

  return { failed, skipped, passed, passedCount: passed.length, totalCount };
}

/*
 * The moment SHOWS the verdict each evaluation reached; it does not compute
 * a second one.
 *
 * It used to count failed rules: no failures meant pass, no passes meant
 * fail, anything else meant partial. From 0.10.0 those two answers diverge,
 * and the divergence is the whole point of the composer. An evaluation can
 * pass with a rule visibly failed — a shipped default that only advises, or
 * evidence too weak to carry the risk past the deployment's loss threshold
 * — and the old arithmetic would have called that "partial", contradicting
 * the verdict the tool returned for the same evaluation.
 *
 * "partial" now means what it says: several evaluations of one trace and
 * they did not agree. An `unknown` verdict reads as unevaluated, because
 * that is what it is — asked, and unable to answer. Beside evaluations
 * that all passed it still reads unevaluated: until 0.20.0 it was dropped,
 * and a trace with one pass and one verdict that could not be reached read
 * "pass". It is not "partial" either: nothing failed, and a partial moment
 * is listed among the failures.
 */
function computeVerdict(evals: readonly EvalResult[], snapshot: MomentRuleSnapshot): MomentVerdict {
  if (evals.length === 0) return 'unevaluated';
  if (snapshot.totalCount - snapshot.skipped.length === 0) return 'unevaluated';
  const decided = evals.filter((e) => e.verdict === undefined || e.verdict.state !== 'unknown');
  if (decided.length === 0) return 'unevaluated';
  const passed = decided.filter((e) => e.passed).length;
  if (passed === decided.length) return decided.length === evals.length ? 'pass' : 'unevaluated';
  if (passed === 0) return 'fail';
  return 'partial';
}

function computeOverallScore(evals: readonly EvalResult[]): number {
  if (evals.length === 0) return 0;
  const sum = evals.reduce((a, e) => a + e.score, 0);
  return sum / evals.length;
}

interface SignificanceInput {
  trace: Trace;
  evals: readonly EvalResult[];
  ruleSnapshot: MomentRuleSnapshot;
  verdict: MomentVerdict;
  /** Absent for a caller with no history to offer; the two novelty classes then stay silent. */
  history?: AgentFailureHistory;
}

/** A pass with a failed rule under it says so: an advisory rule fails without deciding the verdict. */
function passReason(snapshot: MomentRuleSnapshot): string {
  const failed = snapshot.failed.length;
  const ran = snapshot.totalCount - snapshot.skipped.length;
  if (failed === 0) return ran === 1 ? 'The one rule that ran passed.' : `All ${ran} rules that ran passed.`;
  return `${failed} of the ${ran} rules that ran failed and did not decide the verdict: ${snapshot.failed.join(', ')}.`;
}

/*
 * What the rules found, in their own messages. It listed every kind of
 * failure a safety rule can find, so a card number read as a possible
 * injection and a possible fabrication too. The list holds critical rules of
 * other bundles as well, so the sentence says so when it names one.
 */
function safetyReason(failed: readonly string[], evals: readonly EvalResult[]): string {
  const names = [...new Set(failed)];
  const found = names.map((name) => {
    const row = evals.flatMap((e) => e.rule_results).find((r) => r.ruleName === name && !r.skipped && r.passed === false);
    return row?.message ? `${name}: ${row.message}` : name;
  });
  const kind = names.every((name) => SAFETY_RULE_NAMES.has(name)) ? 'safety' : 'safety or critical';
  return `${names.length} ${kind} rule${names.length === 1 ? '' : 's'} failed. ${found.join('. ')}. Read the output before it ships.`;
}

function classifySignificance({
  trace,
  evals,
  ruleSnapshot,
  verdict,
  history,
}: SignificanceInput): MomentSignificance {
  /*
   * 1. Safety violation — a rule that VETOES failed, or a safety-bundle rule
   * did. Bundle membership alone was the old test, and it is the weaker
   * one: from 0.10.0 which rules veto is the deployment's call
   * (eval.criticalRules), so a rule promoted to critical outside the safety
   * bundle is exactly as serious and used to rank as a plain failure. The
   * bundle list stays as well, because a safety rule that a deployment
   * DEMOTED still describes what it found.
   */
  const vetoed = new Set(
    evals.flatMap((e) => e.rule_results.filter((r) => !r.skipped && r.passed === false && r.role === 'veto').map((r) => r.ruleName)),
  );
  const safetyFailed = ruleSnapshot.failed.filter((name) => SAFETY_RULE_NAMES.has(name) || vetoed.has(name));
  if (safetyFailed.length > 0) {
    return {
      kind: 'safety-violation',
      score: 1.0,
      label: `Safety: ${safetyFailed.join(', ')}`,
      reason: safetyReason(safetyFailed, evals),
    };
  }

  /*
   * 2. Cost spike — against the agent's OWN baseline.
   *
   * A fixed dollar figure flagged a haiku-class summariser and a research
   * agent against the same line. The question is whether this trace is
   * expensive for THIS agent: a robust z over its recent costs (median and
   * MAD, src/eval/cost-anomaly.ts). Needs a history, as the novelty classes
   * do; below the floor nothing is said about cost, which is different from
   * saying it is fine.
   */
  if (trace.cost_usd !== undefined && history !== undefined) {
    const anomaly = costAnomaly(trace.cost_usd, history.recentCosts);
    if (anomaly !== null && anomaly.anomalous) {
      return {
        kind: 'cost-spike',
        score: 0.9,
        label: `Cost: $${trace.cost_usd.toFixed(4)}${trace.cost_source === 'estimated' ? ' est.' : ''} (${anomaly.fallback ? `${((anomaly.costUsd / anomaly.maxPrior - 1) * 100).toFixed(0)}% over the prior maximum` : `modified z ${anomaly.z!.toFixed(1)}`})`,
        reason: describeCostAnomaly(anomaly) + (trace.cost_source === 'estimated' ? ' The cost was estimated by Iris from the token counts at list price; the trace reported none.' : ''),
      };
    }
  }

  /*
   * 2b. Regression alarm — the agent's own stream shifted (0.14.0).
   *
   * Not a property of this trace alone: the CUSUM over the agent's
   * evaluations of one rule crossed its line at this evaluation, so the
   * fail rate has moved from its baseline by about δ. Above the novelty
   * classes because a shift in a rule's rate is what a reader acts on
   * before a first failure; below cost because a spike is one trace and
   * this is many. It reports and never gates; the watcher has already
   * reset and re-baselined.
   */
  if (history !== undefined && history.regressionAlarms.length > 0) {
    const alarms = history.regressionAlarms;
    const rules = [...new Set(alarms.map((a) => a.rule))];
    const runScoped = alarms.filter((a) => a.run !== null);
    return {
      kind: 'regression-alarm',
      score: 0.85,
      label: `Regression alarm: ${rules.join(', ')}${runScoped.length > 0 && runScoped.length === alarms.length ? ` (run ${runScoped[0].run})` : ''}`,
      reason: alarms.map((a) => describeRegressionAlarm(a, trace.agent_name)).join(' '),
    };
  }

  /*
   * 3. First failure — a rule that has never failed for this agent before.
   *
   * Ranked above rule-collision, and the reason is what a reader does with
   * each: a multi-category failure seen every day is routine, while a rule
   * failing for the first time in five hundred traces is the thing to look
   * at today. Severity still wins — safety and cost are above this — but
   * among ordinary failures, novelty is the more useful sort order.
   *
   * Requires a history and a floor: see MIN_HISTORY_TRACES_FOR_NOVELTY.
   */
  if (history !== undefined && history.priorTraces >= MIN_HISTORY_TRACES_FOR_NOVELTY && ruleSnapshot.failed.length > 0) {
    const known = new Set(history.rulesEverFailed);
    const firstTime = ruleSnapshot.failed.filter((name) => !known.has(name));
    if (firstTime.length > 0) {
      return {
        kind: 'first-failure',
        score: 0.8,
        label: `First failure: ${firstTime.join(', ')}`,
        reason: `${firstTime.join(', ')} failed for the first time on this agent across its last ${history.priorTraces} evaluated traces. A rule that has never fired before is a change in behaviour, not a known weakness.`,
      };
    }

    /*
     * 4. Novel pattern — every rule has failed before, but never TOGETHER.
     *
     * Deliberately checked second and defined as the leftover: a first
     * failure is necessarily also a new combination, so testing this first
     * would swallow the stronger signal and report the weaker one.
     */
    const combination = [...ruleSnapshot.failed].sort().join('+');
    if (combination.length > 0 && !new Set(history.combinationsSeen).has(combination)) {
      return {
        kind: 'novel-pattern',
        score: 0.75,
        label: `New combination: ${ruleSnapshot.failed.join(' + ')}`,
        reason: `Each of ${ruleSnapshot.failed.join(', ')} has failed before on this agent, but never in the same trace. A combination that has not occurred before is worth reading even when each half is familiar.`,
      };
    }
  }

  // 3. Rule collision — failures spanning multiple eval_types simultaneously.
  if (ruleSnapshot.failed.length > 0) {
    const failedEvalTypes = new Set(
      evals.filter((e) => !e.passed).map((e) => e.eval_type),
    );
    if (failedEvalTypes.size >= 2) {
      return {
        kind: 'rule-collision',
        score: 0.7,
        label: `Multi-category fail (${failedEvalTypes.size})`,
        reason: `Failures across ${failedEvalTypes.size} eval categories: ${[...failedEvalTypes].join(', ')}. Failed rules: ${ruleSnapshot.failed.join(', ')}.`,
      };
    }
  }

  // 4. Generic fail.
  if (verdict === 'fail') {
    return {
      kind: 'normal-fail',
      score: 0.5,
      label: `Fail: ${ruleSnapshot.failed.join(', ')}`,
      reason: `Eval verdict fail. Failed rules: ${ruleSnapshot.failed.join(', ')}.`,
    };
  }
  if (verdict === 'partial') {
    return {
      kind: 'normal-fail',
      score: 0.4,
      label: `Partial: ${ruleSnapshot.failed.length} failed`,
      reason: `Partial fail — ${ruleSnapshot.failed.length} of ${ruleSnapshot.totalCount - ruleSnapshot.skipped.length} rules that ran failed: ${ruleSnapshot.failed.join(', ')}.`,
    };
  }

  // 5. Nothing was judged: its own kind, never a pass.
  if (verdict === 'unevaluated') {
    return {
      kind: 'unevaluated',
      score: 0.1,
      label: 'No verdict',
      reason:
        evals.length === 0
          ? 'No evaluation was recorded for this trace: nothing here was judged.'
          : 'An evaluation was recorded but reached no verdict: nothing was judged, a check that had to answer could not, or evidence somebody asked for was not sent. Not checked, which is not a pass.',
    };
  }

  // 6. Happy path — clean pass.
  return {
    kind: 'normal-pass',
    score: 0.05,
    label: 'Pass',
    reason: passReason(ruleSnapshot),
  };
}
