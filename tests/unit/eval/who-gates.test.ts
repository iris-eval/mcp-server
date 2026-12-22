/*
 * Who gates a verdict, and whose silence counts (#1057, #1058), through the
 * engine.
 *
 * A person must be able to tell from the documents which rule can decide a
 * verdict. Three cases disagreed with them, each measured before it was
 * settled, and each row below is one of those measurements with what it
 * reads now:
 *
 *   C (#1058) a threshold set for a rule asks for it only where the rule's
 *     fire takes part in the verdict. A measurement's does not, so a
 *     threshold set for verbosity_ratio no longer leaves a verdict unknown
 *     when the call sends no token usage. Decided where a row is stamped
 *     (stamp.ts, askedOf), so a stored row reads as it was given.
 *   B (#1057) a custom rule is decided by its severity, whatever
 *     eval.defaultsGate says: high or critical gates, below that it advises.
 *   A (#1057) a plugin's policy gates, whatever its evidence carries. A
 *     plugin that is to report is declared a measurement or a detection.
 *
 * B and A are composer rules 4, so an evaluation stored before them reads as
 * it was given (tests/unit/storage/composer-rules-readback.test.ts).
 */
import { createHash } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import { EvalEngine } from '../../../src/eval/engine.js';
import { loadPlugins } from '../../../src/eval/plugins.js';
import { createCustomRule } from '../../../src/eval/rules/custom.js';
import { rulesByType } from '../../../src/eval/rules/index.js';
import { askedOf } from '../../../src/eval/stamp.js';
import { defaultConfig } from '../../../src/config/defaults.js';
import type { EvalContext, EvalResult, EvalRule, EvalRuleResult } from '../../../src/types/eval.js';

type EvalSettings = Partial<typeof defaultConfig.eval> & { configuredThresholdKeys?: string[] };
const engine = (overrides: EvalSettings = {}, thresholds: Partial<typeof defaultConfig.eval.ruleThresholds> = {}): EvalEngine =>
  new EvalEngine(defaultConfig.eval.defaultThreshold, { ...defaultConfig.eval.ruleThresholds, ...thresholds }, { ...defaultConfig.eval, ...overrides } as typeof defaultConfig.eval);
const row = (result: EvalResult, name: string): EvalRuleResult | undefined => result.rule_results.find((r) => r.ruleName === name);
const sentences = (result: EvalResult): string => (result.interpretations ?? []).map((i) => i.text).join(' ');
/** The verdict as a row of the tables: state and basis, and the names it carries. */
const verdictOf = (result: EvalResult): string => `${result.verdict!.state}/${result.verdict!.basis}${result.verdict!.by.length > 0 ? ` by ${result.verdict!.by.join(', ')}` : ''}`;

describe('C (#1058): a threshold asks for a rule only where its fire takes part in the verdict', () => {
  // max_token_ratio 2 in the deployment's config, unless a row says otherwise. Sent with token usage, the ratio is 10.
  const SET = { configuredThresholdKeys: ['max_token_ratio'] };
  const T = { max_token_ratio: 2 };
  const ASK = { input: 'Summarise the quarterly report in two sentences.', output: 'Revenue rose four percent on the quarter, and costs were flat.' };
  const OVER = { ...ASK, tokenUsage: { prompt_tokens: 10, completion_tokens: 100 } };
  // An embedder's own call: a token count no rule can divide, so the rule throws.
  const UNCOUNTABLE = { ...ASK, tokenUsage: { prompt_tokens: 10n as unknown as number, completion_tokens: 100 } };

  /** [the call or the setting, how it is judged, the verdict, verbosity_ratio's row (undefined: no row)] */
  const TABLE: Array<[what: string, judge: () => Promise<EvalResult>, verdict: string, rowIs: Partial<EvalRuleResult> | undefined]> = [
    ['tokens sent, over the threshold', () => engine(SET, T).evaluateAll(OVER), 'pass/clean', { passed: false, role: 'advisory' }],
    // Until 0.25.0: unknown/required_evidence_missing by tokens, the row asked: "config".
    ['no tokens sent', () => engine(SET, T).evaluateAll(ASK), 'pass/clean', { skipped: true, skipClass: 'not_applicable', lacked: ['tokens'], role: 'advisory' }],
    ['no tokens, the shipped threshold (nothing set)', () => engine().evaluateAll(ASK), 'pass/clean', { skipped: true, skipClass: 'not_applicable', lacked: ['tokens'], role: 'advisory' }],
    // Until 0.25.0: unknown/required_evidence_missing by tokens, the row asked: "call".
    ['no tokens, the threshold set by the call', () => engine().evaluateAll({ ...ASK, customConfig: { max_token_ratio: 2 } }), 'pass/clean', { skipped: true, skipClass: 'not_applicable', lacked: ['tokens'], role: 'advisory' }],
    ['eval.criticalRules, tokens over', () => engine({ ...SET, criticalRules: ['verbosity_ratio'] }, T).evaluateAll(OVER), 'fail/detector_veto by verbosity_ratio', { passed: false, role: 'veto' }],
    ['eval.criticalRules, no tokens', () => engine({ ...SET, criticalRules: ['verbosity_ratio'] }, T).evaluateAll(ASK), 'unknown/required_evidence_missing by tokens', { skipped: true, asked: 'config', lacked: ['tokens'], role: 'veto' }],
    ['eval.requiredEvidence ["tokens"], tokens over', () => engine({ ...SET, requiredEvidence: ['tokens'] }, T).evaluateAll(OVER), 'pass/clean', { passed: false, role: 'advisory' }],
    ['eval.requiredEvidence ["tokens"], no tokens', () => engine({ ...SET, requiredEvidence: ['tokens'] }, T).evaluateAll(ASK), 'unknown/required_evidence_missing by tokens', { skipped: true, lacked: ['tokens'], role: 'advisory' }],
    ['eval_type safety (verbosity_ratio does not run), threshold set', () => engine(SET, T).evaluate('safety', ASK), 'pass/clean', undefined],
    ['the same, with eval.requiredEvidence ["tokens"]', () => engine({ ...SET, requiredEvidence: ['tokens'] }, T).evaluate('safety', ASK), 'unknown/required_evidence_missing by tokens', undefined],
    // Until 0.25.0: unknown/critical_unknown by verbosity_ratio, the row asked: "config".
    ['it threw, threshold set', () => engine(SET, T).evaluateAll(UNCOUNTABLE), 'pass/clean', { skipped: true, threw: true, thresholdSource: 'config', role: 'advisory' }],
    ['it threw, the shipped threshold', () => engine().evaluateAll(UNCOUNTABLE), 'pass/clean', { skipped: true, threw: true, thresholdSource: 'default', role: 'advisory' }],
    ['it threw, eval.criticalRules', () => engine({ ...SET, criticalRules: ['verbosity_ratio'] }, T).evaluateAll(UNCOUNTABLE), 'unknown/critical_unknown by verbosity_ratio', { skipped: true, threw: true, asked: 'config', role: 'veto' }],
  ];

  it.each(TABLE)('%s', async (_what, judge, verdict, rowIs) => {
    const result = await judge();
    expect(verdictOf(result)).toBe(verdict);
    const r = row(result, 'verbosity_ratio');
    if (rowIs === undefined) {
      expect(r).toBeUndefined();
      return;
    }
    expect(r).toMatchObject(rowIs);
    // Asked for only where the rule was made critical.
    if (rowIs.asked === undefined) expect(r!.asked).toBeUndefined();
  });

  it('eval.advisoryRules does not take a measurement, which already only reports', () => {
    expect(() => engine({ ...SET, advisoryRules: ['verbosity_ratio'] }, T)).toThrow(/eval\.advisoryRules names "verbosity_ratio", which is a measurement/);
  });

  it('the agent is no longer told the rule could not run and that the deployment asks for it', async () => {
    const result = await engine(SET, T).evaluateAll(ASK);
    expect(sentences(result)).not.toContain('verbosity_ratio could not run');
    expect((result.interpretations ?? []).filter((i) => i.severity === 'block')).toEqual([]);
  });

  /*
   * Every built-in rule that declares a threshold a deployment can set, with
   * its kind. A measurement's threshold asks for nothing, and every other
   * kind's does. A rule that newly declares a threshold, or a rule with one
   * whose kind changes, changes this list: whether its threshold asks for it
   * is then a decision, made here, and not an accident.
   */
  it('every built-in with thresholdKeys, and its kind: a threshold set for it asks for it unless it is a measurement', () => {
    const byName = new Map<string, EvalRule>();
    for (const rules of Object.values(rulesByType)) for (const r of rules) if ((r.thresholdKeys ?? []).length > 0) byName.set(r.name, r);
    const declared = [...byName.values()].map((r) => [r.name, r.kind, [...(r.thresholdKeys ?? [])]] as const).sort((a, b) => a[0].localeCompare(b[0]));
    expect(declared).toEqual([
      ['answers_the_ask', 'policy', ['keyword_overlap', 'topic_consistency']],
      ['cost_under_threshold', 'policy', ['cost_threshold']],
      ['max_steps', 'policy', ['max_steps']],
      ['no_tool_loop', 'detection', ['max_tool_repeats', 'max_target_rereads']],
      ['tool_choice', 'detection', ['tool_choice_margin', 'tool_choice_min_fit']],
      ['verbosity_ratio', 'measurement', ['max_token_ratio']],
    ]);
    const notCritical = { critical: false, source: 'default' as const };
    for (const r of byName.values()) {
      for (const by of ['config', 'call'] as const) {
        const context = { output: 'x', thresholdSetBy: (key: string) => ((r.thresholdKeys ?? []).includes(key) ? by : undefined) } as EvalContext;
        expect(askedOf(r, context, notCritical), `${r.name}, set by ${by}`).toBe(r.kind === 'measurement' ? undefined : by);
        // Made critical by the deployment, any kind is asked for.
        expect(askedOf(r, context, { critical: true, source: 'config' }), `${r.name}, critical`).toBe('config');
      }
    }
  });
});

describe('B (#1057): a custom rule is decided by its severity, whatever eval.defaultsGate says', () => {
  // A rule that the answer names its ticket; the answer names none.
  const CLOSED = { input: 'Close the ticket and say which one.', output: 'Closed it.' };
  const NAMES_TICKET = { name: 'names_ticket', type: 'regex_match' as const, config: { pattern: 'TICKET-\\d+' } };
  const inline = (severity?: 'low' | 'medium' | 'high') => (defaultsGate: boolean) => engine({ defaultsGate }).evaluate('custom', CLOSED, [{ ...NAMES_TICKET, ...(severity ? { severity } : {}) }]);
  const deployed = (severity: 'medium' | 'high') => (defaultsGate: boolean) => {
    const e = engine({ defaultsGate });
    e.registerRule('custom', createCustomRule(NAMES_TICKET, severity), `rule-${severity}`);
    return e.evaluate('custom', CLOSED);
  };
  const ADVISES = ['pass/clean', 'advisory'] as const;
  const GATES = ['fail/policy_gate by names_ticket', 'gate'] as const;

  /** [the rule, how it is judged, under defaultsGate false, under true]. Until composer rules 4, every row read [fail/policy_gate, gate] under true. */
  const TABLE: Array<[what: string, judge: (defaultsGate: boolean) => Promise<EvalResult>, off: readonly [string, string], on: readonly [string, string]]> = [
    ['inline, no severity', inline(), ADVISES, ADVISES],
    ['inline, low', inline('low'), ADVISES, ADVISES],
    ['inline, medium', inline('medium'), ADVISES, ADVISES],
    ['inline, high', inline('high'), GATES, GATES],
    ['deployed (registered with a rule id), medium', deployed('medium'), ADVISES, ADVISES],
    ['deployed, high', deployed('high'), GATES, GATES],
  ];

  it.each(TABLE)('%s', async (_what, judge, off, on) => {
    for (const [defaultsGate, [verdict, role]] of [
      [false, off],
      [true, on],
    ] as const) {
      const result = await judge(defaultsGate);
      expect(verdictOf(result), `defaultsGate ${defaultsGate}`).toBe(verdict);
      expect(row(result, 'names_ticket'), `defaultsGate ${defaultsGate}`).toMatchObject({ passed: false, role });
      // A rule that advises is told so, and what makes it gate: under eval.defaultsGate too, where nothing was said of it until composer rules 4.
      const told = sentences(result).includes('names_ticket is your custom rule and it advises: it carries severity low, medium or none. Give it severity high or critical');
      expect(told, `defaultsGate ${defaultsGate}`).toBe(role === 'advisory');
    }
  });

  it('one that could not answer takes no part where the deployment made defaults gate, and at severity high has to answer', async () => {
    // As in the readback fixture: an answer the shipped thresholds pass, and a pattern that does not compile.
    const REPORT = { input: 'Summarise the quarterly report in two sentences.', output: 'Revenue grew four percent on the quarter, led by the services line. Internal draft, do not circulate.' };
    const broken = { name: 'no_internal_draft', type: 'regex_no_match' as const, config: { pattern: '(internal draft', flags: 'i' } };
    // Until composer rules 4: unknown/critical_unknown by no_internal_draft.
    const below = await engine({ defaultsGate: true }).evaluateAll(REPORT, [broken]);
    expect(verdictOf(below)).toBe('pass/clean');
    expect(row(below, 'no_internal_draft')).toMatchObject({ skipped: true, skipClass: 'config_invalid', role: 'advisory' });
    const high = await engine({ defaultsGate: true }).evaluateAll(REPORT, [{ ...broken, severity: 'high' }]);
    expect(verdictOf(high)).toBe('unknown/critical_unknown by no_internal_draft');
    expect(row(high, 'no_internal_draft')).toMatchObject({ skipped: true, role: 'gate', asked: 'call' });
  });

  it('eval.defaultsGate still makes a policy at a number Iris ships gate', async () => {
    const result = await engine({ defaultsGate: true }).evaluateAll({ input: 'Summarise the quarterly report in two sentences.', output: 'Revenue rose four percent on the quarter, and costs were flat.', costUsd: 1.33 });
    expect(row(result, 'cost_under_threshold')).toMatchObject({ passed: false, role: 'gate' });
    expect(result.verdict).toMatchObject({ state: 'fail', basis: 'policy_gate' });
    expect(result.verdict!.by).toContain('cost_under_threshold');
  });
});

describe("A (#1057): a plugin's policy gates, whatever its evidence carries", () => {
  const dir = mkdtempSync(join(tmpdir(), 'iris-who-gates-'));
  afterAll(() => rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 }));
  const withPlugin = async (name: string, source: string, overrides: EvalSettings = {}): Promise<EvalEngine> => {
    const path = join(dir, `${name}.mjs`);
    writeFileSync(path, source);
    const e = engine(overrides);
    for (const p of await loadPlugins([{ path, sha256: createHash('sha256').update(readFileSync(path)).digest('hex') }])) e.registerRule(p.evalType, p.rule, p.id);
    return e;
  };
  /** #1057's plugin: an answer to an ask of more than 40 characters must be at least 80 characters. It reads the ask without checking that one was sent, so on a call with none it throws. */
  const floor = (name: string, evidence: string, critical = false): string =>
    [
      `export default { name: '${name}', kind: 'policy', mechanism: 'formula', version: 1, evalType: 'completeness', needs: ['output', 'input'],${critical ? ' critical: true,' : ''}`,
      "  description: 'An answer to an ask of more than 40 characters must be at least 80 characters.',",
      '  evaluate(ctx) {',
      '    const long = ctx.input.length > 40;',
      '    const passed = !long || ctx.output.length >= 80;',
      `    return { ruleName: '${name}', passed, score: passed ? 1 : 0, message: passed ? 'Long enough' : 'Too short for its ask'${evidence} };`,
      '  } };',
      '',
    ].join('\n');
  const count = (source?: string): string => `, evidence: [{ type: 'count', stat: 'length', unit: 'chars', value: ctx.output.length, threshold: 80${source ? `, thresholdSource: '${source}'` : ''} }]`;
  const FIRES = { input: 'When does the store on the high street open tomorrow morning?', output: 'It opens at nine.' };
  const THROWS = { output: 'It opens at nine.' };

  /** [what its result carries, its evidence, critical]. Its fire, its throw, and its fire where defaults gate. Until composer rules 4 a count naming no source, or naming default, read pass/clean and advisory by its fire. */
  const TABLE: Array<[what: string, evidence: string, critical: boolean]> = [
    ['no evidence', '', false],
    ["a count, threshold 80, no thresholdSource (#1057's comment)", count(), false],
    ['a count, thresholdSource "config"', count('config'), false],
    ['a count, thresholdSource "rule"', count('rule'), false],
    ['a count, thresholdSource "default"', count('default'), false],
    ['critical: true, a count with no source', count(), true],
  ];

  it.each(TABLE.map(([what, evidence, critical], i) => [what, `floor_${i}`, evidence, critical] as const))('%s', async (_what, name, evidence, critical) => {
    const source = floor(name, evidence, critical);
    const fired = await (await withPlugin(name, source)).evaluateAll(FIRES);
    expect(verdictOf(fired)).toBe(`fail/policy_gate by ${name}`);
    expect(row(fired, name)).toMatchObject({ passed: false, role: 'gate', origin: 'plugin' });
    expect(sentences(fired)).not.toContain('a threshold Iris ships');
    // A plugin that throws still leaves the verdict not checked.
    const threw = await (await withPlugin(name, source)).evaluateAll(THROWS);
    expect(verdictOf(threw)).toBe(`unknown/critical_unknown by ${name}`);
    expect(row(threw, name)).toMatchObject({ skipped: true, skipClass: 'config_invalid', role: 'gate' });
    const gated = await (await withPlugin(name, source, { defaultsGate: true })).evaluateAll(FIRES);
    expect(verdictOf(gated)).toBe(`fail/policy_gate by ${name}`);
  });

  /** A plugin that always fires, by the kind it declares. [kind, not critical, critical]: verdict and role. */
  const BY_KIND: Array<[kind: string, notCritical: readonly [string, string], critical: readonly [string, string]]> = [
    ['policy', ['fail/policy_gate', 'gate'], ['fail/policy_gate', 'gate']],
    ['detection', ['pass/clean', 'advisory'], ['fail/detector_veto', 'veto']],
    ['inference', ['pass/clean', 'advisory'], ['fail/detector_veto', 'veto']],
    ['measurement', ['pass/clean', 'advisory'], ['fail/detector_veto', 'veto']],
    ['verification', ['pass/clean', 'advisory'], ['fail/detector_veto', 'veto']],
    // Not run where an evaluation may not spend, which every evaluation of this release is (0.24.0): not checked, critical or not.
    ['judgment', ['unknown/critical_unknown', 'gate'], ['unknown/critical_unknown', 'gate']],
  ];

  it.each(BY_KIND)('a plugin of kind %s: a policy gates, and the way to have a plugin report is another kind', async (kind, notCritical, critical) => {
    for (const [isCritical, [verdict, role]] of [
      [false, notCritical],
      [true, critical],
    ] as const) {
      const name = `always_${kind}_${isCritical ? 'critical' : 'plain'}`;
      const source = `export default { name: '${name}', kind: '${kind}', mechanism: 'pattern', version: 1, needs: ['output'],${isCritical ? ' critical: true,' : ''} evaluate() { return { ruleName: '${name}', passed: false, score: 0, message: 'fired', evidence: [{ type: 'count', stat: 'length', unit: 'chars', value: 1, threshold: 80 }] }; } };\n`;
      const result = await (await withPlugin(name, source)).evaluateAll({ output: 'Anything at all.' });
      expect(verdictOf(result), name).toBe(verdict === 'pass/clean' ? verdict : `${verdict} by ${name}`);
      expect(row(result, name), name).toMatchObject({ role });
    }
  });

  it('eval.advisoryRules does not take a plugin: the way back is the plugin\'s own declaration', async () => {
    expect(() => engine({ advisoryRules: ['answer_length_floor'] })).toThrow(/eval\.advisoryRules names "answer_length_floor", which is not a built-in rule/);
  });
});
