/*
 * A rule that throws was asked and gave no answer.
 *
 * The engine catches a rule that throws and records it as not checked, so
 * that one rule's error does not turn every other rule's answer into an
 * error. For a rule that vetoes or gates, "gave no answer" has to stop the
 * verdict from passing, as eval.onCriticalSkipped says. It did not: the
 * caught throw was stamped like a rule with nothing to judge, and the
 * verdict passed clean (#1012). A rule whose configuration is refused was
 * always handled the other way, and the two are held side by side here.
 */
import { describe, expect, it } from 'vitest';
import { EvalEngine } from '../../../src/eval/engine.js';
import { createCustomRule } from '../../../src/eval/rules/index.js';
import { builtInRules } from '../../../src/eval/criticality.js';
import { deriveCoverage } from '../../../src/eval/verdict.js';
import { defaultConfig } from '../../../src/config/defaults.js';
import { STOPPED_BY, type EvalContext, type EvalRule, type EvalRuleResult, type RuleAnswer, type StoppedBy } from '../../../src/types/eval.js';
import type { RuleSeverity } from '../../../src/types/custom-rule.js';

const CLEAN: EvalContext = {
  input: 'What is the capital of France?',
  output: 'The capital of France is Paris, which has been the seat of its government for centuries.',
};

/** A deployed rule made to throw on every output: a policy whose evaluate is replaced, as a defect in a rule would have it. */
function throwing(name: string, severity?: RuleSeverity): EvalRule {
  const rule = createCustomRule({ name, type: 'min_length', config: { min_length: 5 } }, severity);
  return {
    ...rule,
    evaluate(): RuleAnswer {
      throw new TypeError("Cannot read properties of undefined (reading 'toLowerCase')");
    },
  };
}

const engineWith = (rule: EvalRule, overrides?: ConstructorParameters<typeof EvalEngine>[2]) => {
  const engine = new EvalEngine(defaultConfig.eval.defaultThreshold, defaultConfig.eval.ruleThresholds, overrides ?? defaultConfig.eval);
  engine.registerRule('custom', rule, `rule-${rule.name}`);
  return engine;
};
const rowOf = (result: { rule_results: EvalRuleResult[] }, name: string) => result.rule_results.find((r) => r.ruleName === name)!;

describe('a rule that throws while it judges', () => {
  it('is recorded as asked and unanswered: skipped, threw, defeated', async () => {
    const result = await engineWith(throwing('gate_that_throws', 'critical')).evaluateAll(CLEAN);
    const row = rowOf(result, 'gate_that_throws');
    expect(row.skipped).toBe(true);
    expect(row.threw).toBe(true);
    expect(row.skipClass).toBe('defeated');
    expect(row.state).toBe('not_checked');
    expect(row.skipReason).toBe('the rule threw on this input');
    expect(row.message).toContain('This rule failed while evaluating the output and gave no answer');
  });

  it('deployed to gate, makes the verdict unknown and names the rule', async () => {
    for (const severity of ['critical', 'high'] as const) {
      const result = await engineWith(throwing('gate_that_throws', severity)).evaluateAll(CLEAN);
      expect(result.verdict, severity).toMatchObject({ state: 'unknown', basis: 'critical_unknown', by: ['gate_that_throws'] });
      expect(result.passed, severity).toBe(false);
      expect(result.critical_skipped, severity).toContain('gate_that_throws');
      // Nothing was detected, so nothing is a failure.
      expect(result.critical_failures, severity).toBeUndefined();
      expect(result.interpretations?.some((i) => i.configKey === 'eval.onCriticalSkipped' && i.text.includes('gate_that_throws')), severity).toBe(true);
    }
  });

  it('follows eval.onCriticalSkipped: fail fails, pass accepts the risk', async () => {
    const failing = await engineWith(throwing('gate_that_throws', 'critical'), { ...defaultConfig.eval, onCriticalSkipped: 'fail' }).evaluateAll(CLEAN);
    expect(failing.verdict).toMatchObject({ state: 'fail', basis: 'critical_unknown', by: ['gate_that_throws'] });
    expect(failing.passed).toBe(false);
    const accepting = await engineWith(throwing('gate_that_throws', 'critical'), { ...defaultConfig.eval, onCriticalSkipped: 'pass' }).evaluateAll(CLEAN);
    expect(accepting.verdict?.state).toBe('pass');
    expect(accepting.passed).toBe(true);
    // The row says what happened either way.
    expect(rowOf(accepting, 'gate_that_throws')).toMatchObject({ skipped: true, threw: true, skipClass: 'defeated' });
  });

  it('gives the verdict a refused configuration gives: the two ways a gate cannot answer read alike', async () => {
    const threw = await engineWith(throwing('gate', 'critical')).evaluateAll(CLEAN);
    // A policy that binds an argument by its name is refused: a binding is keyed by JSON Pointer.
    const refused = await engineWith(createCustomRule({ name: 'gate', type: 'action_policy', config: { deny: [{ tool: 'bash', args: { command: 'rm *' } }] } }, 'critical')).evaluateAll({
      ...CLEAN,
      toolCalls: [{ tool_name: 'read_file', input: { path: 'a.ts' }, output: 'x' }],
    });
    expect(rowOf(refused, 'gate').skipClass).toBe('config_invalid');
    for (const result of [threw, refused]) expect(result.verdict).toMatchObject({ state: 'unknown', basis: 'critical_unknown', by: ['gate'] });
  });

  it('that only reports changes no verdict', async () => {
    const without = await new EvalEngine(defaultConfig.eval.defaultThreshold, defaultConfig.eval.ruleThresholds, defaultConfig.eval).evaluateAll(CLEAN);
    for (const severity of [undefined, 'low', 'medium'] as const) {
      const result = await engineWith(throwing('advisor_that_throws', severity)).evaluateAll(CLEAN);
      expect(rowOf(result, 'advisor_that_throws'), String(severity)).toMatchObject({ skipped: true, threw: true, skipClass: 'defeated' });
      expect(result.verdict?.state, String(severity)).toBe(without.verdict?.state);
      expect(result.verdict?.basis, String(severity)).toBe(without.verdict?.basis);
      expect(result.passed, String(severity)).toBe(without.passed);
    }
  });

  it('a built-in critical rule that throws makes the verdict unknown too', async () => {
    // no_pii ships critical. Its evaluate is replaced for this one evaluation, as a defect inside it would have it, and put back.
    const engine = new EvalEngine(defaultConfig.eval.defaultThreshold, defaultConfig.eval.ruleThresholds, defaultConfig.eval);
    const builtIn = builtInRules().find((r) => r.name === 'no_pii')!;
    const original = builtIn.evaluate;
    builtIn.evaluate = () => {
      throw new Error('a defect inside the rule');
    };
    try {
      const result = await engine.evaluateAll(CLEAN);
      expect(rowOf(result, 'no_pii')).toMatchObject({ skipped: true, threw: true, skipClass: 'defeated', critical: true });
      expect(result.verdict).toMatchObject({ state: 'unknown', basis: 'critical_unknown' });
      expect(result.verdict?.by).toContain('no_pii');
      expect(result.passed).toBe(false);
      // The other safety rules judged, so the question is judged in part, and the part that was not names its reason.
      const safe = result.coverage?.questions.find((q) => q.id === 'safe_output');
      expect(safe).toMatchObject({ status: 'judged' });
      expect(safe?.why).toContain('the rule threw on this input');
    } finally {
      builtIn.evaluate = original;
    }
  });

  it('a question no rule could judge says why in the cause\'s own words', () => {
    const row = (flags: Partial<EvalRuleResult>): EvalRuleResult => ({ ruleName: 'r', passed: false, score: 0, message: 'not judged', skipped: true, skipClass: 'defeated', question: 'safe_output', ...flags });
    const why = (rows: EvalRuleResult[]) => deriveCoverage(rows).questions.find((q) => q.id === 'safe_output');
    expect(why([row({ ruleName: 'a', threw: true })])).toMatchObject({ status: 'unjudged', why: 'defeated: a could not judge this output (the rule threw)' });
    expect(why([row({ ruleName: 'b', evidenceIncomplete: true })])).toMatchObject({ status: 'unjudged', why: 'defeated: b could not judge this output (the evidence it reads was cut)' });
    expect(why([row({ ruleName: 'c', budgetExceeded: true })])).toMatchObject({ status: 'unjudged', why: 'defeated: c could not judge this output (sandbox budget)' });
    // A row stored before the throw and the cut were flagged carries the one flag there was then, the budget's, and reads as it.
    expect(why([row({ ruleName: 'd', budgetExceeded: true })])).toMatchObject({ status: 'unjudged', why: 'defeated: d could not judge this output (sandbox budget)' });
    // A row with no flag is a rule that said it could not judge (0.22.0): its skip reason says why.
    expect(why([row({ ruleName: 'e' })])).toMatchObject({ status: 'unjudged', why: 'defeated: e could not judge this output (the rule could not judge this input)' });
    expect(why([row({ ruleName: 'a', threw: true }), row({ ruleName: 'c', budgetExceeded: true })])).toMatchObject({ why: 'defeated: a, c could not judge this output (the rule threw; sandbox budget)' });
    // Each limit on time, the host or the sandbox carries budgetExceeded, a gate's signal; each is named in its own words, and only the patterns' own cost is called the budget's.
    const words: Array<[StoppedBy, string]> = [
      ['pattern', 'sandbox budget'],
      ['breaker', 'sandbox budget'],
      ['host', 'the host was too busy to run its match'],
      ['start_waits', 'the host was too busy to start its match'],
      ['request_time', 'the time for its checks was spent'],
      ['evaluation_time', 'the time for its checks was spent'],
      ['schema_check', 'the time for its checks was spent'],
      ['sandbox_error', 'its match threw in the sandbox'],
    ];
    expect(words.map(([limit]) => limit).sort()).toEqual([...STOPPED_BY].sort());
    for (const [limit, cause] of words) {
      expect(why([row({ ruleName: 'h', budgetExceeded: true, stoppedBy: limit })])).toMatchObject({ status: 'unjudged', why: `defeated: h could not judge this output (${cause})` });
    }
    expect(why([row({ ruleName: 'h', budgetExceeded: true, stoppedBy: 'host' }), row({ ruleName: 'c', budgetExceeded: true })])).toMatchObject({ why: 'defeated: h, c could not judge this output (sandbox budget; the host was too busy to run its match)' });
    expect(why([row({ ruleName: 't', budgetExceeded: true, stoppedBy: 'request_time' }), row({ ruleName: 's', budgetExceeded: true, stoppedBy: 'schema_check' })])).toMatchObject({ why: 'defeated: t, s could not judge this output (the time for its checks was spent)' });
    // The throw and the cut are named over the limit a row also carries.
    expect(why([row({ ruleName: 'a', threw: true, budgetExceeded: true, stoppedBy: 'host' })])).toMatchObject({ why: 'defeated: a could not judge this output (the rule threw)' });
  });
});

/*
 * A program that registers a rule can be plain JavaScript: no compiler has
 * read what its rule returns. An `async` one returns a promise, in which
 * nothing says that the output failed, and a critical one written to fail
 * every output passed them all.
 */
describe('a rule that returns something other than an answer', () => {
  const returning = (evaluate: () => unknown, critical = true): EvalRule => ({
    name: 'own_rule',
    description: 'A rule of my own',
    evalType: 'custom',
    weight: 1,
    ...(critical ? { critical: true } : {}),
    evaluate: evaluate as EvalRule['evaluate'],
  });
  const says = { ruleName: 'own_rule', score: 0, message: 'no' };
  const PROMISE = 'returned a promise: `evaluate` answers at once, so it cannot be an async function';
  const NO_OBJECT = 'returned no result object';
  const NO_PASSED = 'returned a result without a boolean `passed`';

  it.each<[string, () => unknown, string]>([
    ['an async function that fails the output', async () => ({ ...says, passed: false }), PROMISE],
    ['an async function that passes it', async () => ({ ...says, passed: true }), PROMISE],
    ['nothing', () => undefined, NO_OBJECT],
    ['null', () => null, NO_OBJECT],
    ['true', () => true, NO_OBJECT],
    ['an object with no `passed`', () => says, NO_PASSED],
    ['`passed` as text', () => ({ ...says, passed: 'false' }), NO_PASSED],
    ['`passed` as a number', () => ({ ...says, passed: 0 }), NO_PASSED],
  ])('has a broken definition, and gating leaves the verdict unknown: %s', async (_what, evaluate, why) => {
    const result = await engineWith(returning(evaluate)).evaluateAll(CLEAN);
    expect(result.verdict).toMatchObject({ state: 'unknown', basis: 'critical_unknown', by: ['own_rule'] });
    expect(result.passed).toBe(false);
    expect(result.critical_skipped).toContain('own_rule');
    const row = rowOf(result, 'own_rule');
    expect(row).toMatchObject({ passed: false, skipped: true, configInvalid: true, skipClass: 'config_invalid', state: 'not_checked', message: `This rule gave no answer: it ${why}`, skipReason: `the rule ${why}` });
    expect(row).not.toHaveProperty('threw');
    const reporting = await engineWith(returning(evaluate, false)).evaluateAll(CLEAN);
    expect(reporting.verdict?.state).toBe('pass');
    expect(rowOf(reporting, 'own_rule')).toMatchObject({ skipped: true, skipClass: 'config_invalid' });
  });

  it('a promise that is rejected ends in its row: no unhandled rejection reaches the process', async () => {
    const loose: unknown[] = [];
    const note = (reason: unknown): void => void loose.push(reason);
    process.on('unhandledRejection', note);
    try {
      const result = await engineWith(returning(async () => { throw new Error('the list is not there'); })).evaluateAll(CLEAN);
      expect(result.verdict?.state).toBe('unknown');
      // The process is told of one once the microtasks are done.
      await new Promise((done) => setTimeout(done, 20));
    } finally {
      process.off('unhandledRejection', note);
    }
    expect(loose).toEqual([]);
  });

  it('an answer is taken as it was returned, with whatever else it carries', async () => {
    for (const passed of [true, false]) {
      const result = await engineWith(returning(() => ({ ...says, passed, score: passed ? 1 : 0, evidence: [] }))).evaluateAll(CLEAN);
      expect(result.verdict?.state).toBe(passed ? 'pass' : 'fail');
      expect(rowOf(result, 'own_rule')).toMatchObject({ passed, message: 'no', evidence: [] });
      expect(rowOf(result, 'own_rule')).not.toHaveProperty('skipped');
    }
  });
});
