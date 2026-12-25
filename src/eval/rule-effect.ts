/*
 * What a rule you deploy does to a trace, in one sentence.
 *
 * A rule deployed without a severity is stored at `medium`, and a `medium`
 * rule fails no trace: it is reported. Nothing at the point of use said so, and a
 * person who deployed a rule to block something believed it did. So each
 * surface that shows a deployed rule says what it does: `deploy_rule`'s
 * answer and `list_rules`' rows over MCP, the dashboard's deploy answer and
 * the rows of `GET /api/v1/rules/custom` (which the Rules page shows). One
 * function, so the words are the same on all of them.
 *
 * The sentence is read off the gate, not off the severity alone: the rule a
 * deploy builds (custom.ts, severityIsCritical) is put to `decides`, the
 * predicate the verdict is composed with, under this engine's settings. So
 * when what a severity does changes, the sentence changes with it; under
 * composer rules 3 a `medium` rule gated wherever `eval.defaultsGate` was on.
 */
import type { EvalRuleResult } from '../types/eval.js';
import type { RuleSeverity } from '../types/custom-rule.js';
import { COMPOSER_RULES, type ComposeConfig } from './compose.js';
import { decides } from './gate.js';
import { severityIsCritical } from './rules/custom.js';

export const RULE_EFFECT = {
  /** Below `high`: it reports, and the verdict is not its to decide. */
  reports: 'This rule is reported, and fails no trace. To have it fail the traces it fires on, deploy it again with severity `high`.',
  /** `high` or `critical`, with `eval.onCriticalSkipped` as shipped. */
  fails: 'This rule fails a trace it fires on, and leaves the verdict `unknown` where it cannot answer.',
  /** `high` or `critical`, with `eval.onCriticalSkipped: "fail"`. */
  failsWhereUnanswered: 'This rule fails a trace it fires on, and fails one where it cannot answer.',
  /** `high` or `critical`, with `eval.onCriticalSkipped: "pass"`. */
  passesWhereUnanswered: 'This rule fails a trace it fires on, and lets one through where it cannot answer.',
} as const;

/** The settings the sentence depends on: the engine's own (EvalEngine.customRuleEffect). */
export type RuleEffectSettings = Pick<ComposeConfig, 'defaultsGate' | 'onCriticalSkipped'>;

/** What a deployed rule at this severity does to a trace, under these settings. */
export function customRuleEffect(rule: { severity?: RuleSeverity }, settings: RuleEffectSettings, rules: number = COMPOSER_RULES): string {
  // The row such a rule's fire writes, as far as the gate reads it.
  const row = { ruleName: '', passed: false, score: 0, message: '', origin: 'custom', kind: 'policy', critical: severityIsCritical(rule.severity) } as unknown as EvalRuleResult;
  if (!decides(row, settings.defaultsGate, rules)) return RULE_EFFECT.reports;
  if (settings.onCriticalSkipped === 'fail') return RULE_EFFECT.failsWhereUnanswered;
  if (settings.onCriticalSkipped === 'pass') return RULE_EFFECT.passesWhereUnanswered;
  return RULE_EFFECT.fails;
}
