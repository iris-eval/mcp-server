/*
 * EvalEngine.finish: the checks a stored verdict was left without, made on
 * the engine as it stands now. What it does to the rows that were answered,
 * and what the calls around it do with it, is in the integration files
 * (finishing-adds-only.test.ts, finishing-search.test.ts). Here: whose rule
 * runs for a stored row, and when a verdict is left as it is.
 */
import { describe, expect, it } from 'vitest';
import { EvalEngine } from '../../../src/eval/engine.js';
import type { EvaluationEvent } from '../../../src/eval/engine.js';
import type { EvalContext, EvalResult, EvalRule, Need } from '../../../src/types/eval.js';
import { localPrecision } from '../../../src/eval/labels.js';
import { RUN_CHECKING_BUDGET_MS, schemaTimeForRequest } from '../../../src/eval/schema-validator.js';
import { InputTooDeepError } from '../../../src/utils/element-count.js';

const context: EvalContext = { output: 'The launch is on Tuesday.' };
/** One of the traces of a request that had spent its time before it: what it leaves undone is left for a repeat. */
const late = (more: Partial<EvalContext> = {}): EvalContext => {
  const requestSchemaTime = schemaTimeForRequest();
  requestSchemaTime.charge(RUN_CHECKING_BUDGET_MS);
  return { ...context, ...more, requestSchemaTime };
};

/** A plugin's rule that leaves its one check undone until it is told that there is time, and counts how often it ran. */
function waits(name: string, { answersAs = name, needs = ['output'] as Need[], passes = true } = {}) {
  const state = { time: false, ran: 0 };
  const rule: EvalRule = {
    name,
    evalType: 'custom',
    weight: 1,
    kind: 'policy',
    needs,
    evaluate: ({ schemaTime }: EvalContext) => {
      state.ran += 1;
      if (state.time) return { ruleName: answersAs, passed: passes, score: passes ? 1 : 0, message: `${name} answered` };
      schemaTime!.leftUndone();
      return { ruleName: answersAs, passed: false, score: 0, message: 'no time', skipped: true, skipClass: 'could_not_answer', skipReason: 'no time' };
    },
  } as unknown as EvalRule;
  return { rule, state };
}
const rowOf = (verdict: EvalResult, message: string) => verdict.rule_results.find((r) => r.message === message);
const finished = async (engine: EvalEngine, stored: EvalResult, over = context): Promise<EvalResult> => {
  const outcome = await engine.finish(stored, over);
  if (!('verdict' in outcome)) throw new Error(`stands: ${outcome.stands}`);
  return outcome.verdict;
};

describe('the rule that runs for a row left undone', () => {
  it('is the one that gave it, and no other', async () => {
    const engine = new EvalEngine();
    const [left, answered] = [waits('left'), waits('answered')];
    answered.state.time = true;
    engine.registerRule('custom', left.rule);
    engine.registerRule('custom', answered.rule);
    const stored = await engine.evaluateAll(late());
    left.state.time = true;
    const now = await finished(engine, stored);
    expect([left.state.ran, answered.state.ran]).toEqual([2, 1]);
    expect(now.rule_results.map((r) => r.unfinished)).toEqual(now.rule_results.map(() => undefined));
    expect(now.provenance).toMatchObject({ supersedes: stored.id, finishes: { evalId: stored.id }, rulesetHash: stored.provenance!.rulesetHash });
    // What is carried is carried as it is, the object itself.
    for (const [i, row] of stored.rule_results.entries()) if (row.unfinished === undefined) expect(now.rule_results[i]).toBe(row);
  });

  it('is found after it was deployed again: in another place, under another id and in another bundle, which is the same ruleset', async () => {
    const engine = new EvalEngine();
    const [one, two] = [waits('one'), waits('two')];
    engine.registerRule('custom', one.rule, 'rule-1');
    engine.registerRule('custom', two.rule, 'rule-2');
    const stored = await engine.evaluateAll(late());
    engine.unregisterRule('rule-1');
    engine.registerRule('safety', one.rule, 'rule-3');
    one.state.time = true;
    const now = await finished(engine, stored);
    expect(now.rule_results.map((r) => [r.category, r.ruleName])).toEqual(stored.rule_results.map((r) => [r.category, r.ruleName]));
    expect(rowOf(now, 'one answered')).toMatchObject({ ruleName: 'one', category: 'custom', passed: true });
    expect(now.rule_results.find((r) => r.ruleName === 'two')!.unfinished).toBeDefined();
  });

  it("is a plugin's that answers under a name not its own", async () => {
    const engine = new EvalEngine();
    const [plain, renamed] = [waits('plain'), waits('renamed', { answersAs: 'something-else' })];
    engine.registerRule('custom', renamed.rule);
    engine.registerRule('custom', plain.rule);
    const stored = await engine.evaluateAll(late());
    renamed.state.time = plain.state.time = true;
    const now = await finished(engine, stored);
    expect(now.rule_results.slice(-2).map((r) => [r.ruleName, r.message])).toEqual([
      ['something-else', 'renamed answered'],
      ['plain', 'plain answered'],
    ]);
  });
});

describe('the verdict it stands in the place of', () => {
  it('is the first one that was left unfinished, by its id and its own date, however many steps there are', async () => {
    const engine = new EvalEngine();
    const steps = [waits('one'), waits('two'), waits('three')];
    for (const { rule } of steps) engine.registerRule('custom', rule);
    const createdAt = '2026-01-01T00:00:00.000Z';
    let stored: EvalResult = { ...(await engine.evaluateAll(late())), created_at: createdAt };
    expect(stored.provenance).not.toHaveProperty('finishes');
    const first = stored.id;
    for (const { state } of steps) {
      state.time = true;
      const now = await finished(engine, stored, late());
      expect(now.provenance).toMatchObject({ supersedes: stored.id, finishes: { evalId: first, createdAt } });
      stored = { ...now, created_at: '2026-02-02T00:00:00.000Z' };
    }
    // To score the trace again is another answer, and in no one's place.
    expect((await engine.evaluateAll(context)).provenance).not.toHaveProperty('finishes');
  });
});

describe('a row that was answered in part', () => {
  /** A plugin's rule that says, each time it runs, what `answers` says next: how much it left undone, and what it answered beside that; undefined for nothing. */
  function says(name: string, answers: Array<{ undone: number; passed?: boolean }>) {
    const state = { ran: 0 };
    const rule = {
      name,
      evalType: 'custom',
      weight: 1,
      kind: 'policy',
      needs: ['output'],
      evaluate: ({ schemaTime }: EvalContext) => {
        const { undone, passed } = answers[Math.min(state.ran, answers.length - 1)]!;
        state.ran += 1;
        if (undone > 0) schemaTime!.leftUndone(undone);
        return passed === undefined ? { ruleName: name, passed: false, score: 0, message: 'no time', skipped: true, skipClass: 'could_not_answer', skipReason: 'no time' } : { ruleName: name, passed, score: passed ? 1 : 0, message: `run ${state.ran}` };
      },
    } as unknown as EvalRule;
    return { rule, state };
  }
  const inSteps = async (rules: EvalRule[], steps: number): Promise<EvalResult[]> => {
    const engine = new EvalEngine();
    for (const rule of rules) engine.registerRule('custom', rule);
    const verdicts = [await engine.evaluateAll(late())];
    while (verdicts.length <= steps) verdicts.push(await finished(engine, verdicts.at(-1)!, late()));
    return verdicts;
  };
  const row = (verdict: EvalResult | undefined, name: string) => verdict!.rule_results.find((r) => r.ruleName === name)!;

  it('and failed, stays failed when the rest of it is made, whatever else the verdict says, and has no other turn', async () => {
    const part = says('part', [{ undone: 2, passed: false }, { undone: 0, passed: true }]);
    const other = says('other', [{ undone: 1 }]);
    const fails = says('fails', [{ undone: 0, passed: false }]);
    const [first, second] = await inSteps([part.rule, other.rule, fails.rule], 1);
    expect(row(first, 'part').unfinished).toMatchObject({ undone: 2, final: false });
    expect(row(second, 'part')).toEqual({ ...row(first, 'part'), unfinished: { undone: 2, whole: true, final: true } });
    // The other has checks left, and is what the next call is for.
    expect(row(second, 'other').unfinished).toMatchObject({ final: false });
    const engine = new EvalEngine();
    for (const { rule } of [part, other, fails]) engine.registerRule('custom', rule);
    await engine.finish(second!, late());
    expect([part.state.ran, other.state.ran, fails.state.ran]).toEqual([2, 3, 1]);
  });

  it('and failed, gives way to a failure that leaves less undone', async () => {
    const [, second] = await inSteps([says('part', [{ undone: 2, passed: false }, { undone: 1, passed: false }]).rule], 1);
    expect(row(second, 'part')).toMatchObject({ passed: false, message: 'run 2', unfinished: { undone: 1 } });
  });

  it('and passed, gives way to what more of it finds, and never to no answer', async () => {
    const [, found] = await inSteps([says('part', [{ undone: 2, passed: true }, { undone: 1, passed: false }]).rule], 1);
    expect(row(found, 'part')).toMatchObject({ passed: false, message: 'run 2' });
    const [first, second] = await inSteps([says('part', [{ undone: 2, passed: true }, { undone: 1 }]).rule], 1);
    expect(row(second, 'part')).toEqual(row(first, 'part'));
  });

  it('says of the evaluation what the call that scored the trace carried, and not only what the trace holds', async () => {
    const engine = new EvalEngine();
    engine.registerRule('custom', says('part', [{ undone: 1 }, { undone: 0, passed: true }]).rule);
    const stored = await engine.evaluateAll(late({ expected: 'On Tuesday.' }));
    expect(stored.coverage!.inputs.expected).toBe(true);
    const now = await finished(engine, stored);
    expect(now.coverage!.inputs).toEqual(stored.coverage!.inputs);
    expect(now.expected_text).toBe('On Tuesday.');
  });
});

describe('a verdict that stands as it is', () => {
  it.each<[string, (engine: EvalEngine) => void]>([
    ['another rule deployed', (engine) => engine.registerRule('custom', waits('new').rule)],
    ['a rule taken away', (engine) => void engine.unregisterRule('rule-1')],
  ])('with %s since', async (_, change) => {
    const engine = new EvalEngine();
    const { rule } = waits('one');
    engine.registerRule('custom', rule, 'rule-1');
    const stored = await engine.evaluateAll(late());
    change(engine);
    expect(await engine.finish(stored, context)).toEqual({ stands: 'settings' });
  });

  it('under other settings, by another release, of one bundle, and stored before a verdict said what it was judged by', async () => {
    const engine = new EvalEngine();
    engine.registerRule('custom', waits('one').rule);
    const stored = await engine.evaluateAll(late());
    const other = new EvalEngine(0.5);
    other.registerRule('custom', waits('one').rule);
    expect(await other.finish(stored, context)).toEqual({ stands: 'settings' });
    expect(await engine.finish({ ...stored, provenance: { ...stored.provenance!, irisVersion: '0.1.0' } }, context)).toEqual({ stands: 'settings' });
    // A patch changes no verdict: one of another patch is finished.
    const patch = `${stored.provenance!.irisVersion.split('.').slice(0, 2).join('.')}.999`;
    expect(await engine.finish({ ...stored, provenance: { ...stored.provenance!, irisVersion: patch } }, context)).toMatchObject({ verdict: { provenance: { irisVersion: patch } } });
    expect(await engine.finish({ ...stored, provenance: undefined }, context)).toEqual({ stands: 'settings' });
    expect(await engine.finish(await engine.evaluate('custom', late()), context)).toEqual({ stands: 'settings' });
  });

  it('under labels given since: they change what the rows that were answered weigh, and no row', async () => {
    const engine = new EvalEngine();
    const { rule, state } = waits('one');
    engine.registerRule('custom', rule);
    const stub = { output: 'TODO: write the summary.' };
    const stored = await engine.evaluateAll(late(stub));
    expect(stored.verdict).toMatchObject({ state: 'fail', basis: 'risk_over_loss' });
    state.time = true;
    // Eighteen in twenty of what the rule found were nothing wrong.
    engine.setLocalLabels({
      precision: new Map([['no_stub_output', localPrecision({ ruleName: 'no_stub_output', right: 2, wrong: 18 })]]),
      fireRates: new Map([['no_stub_output', 0.3]]),
      prevalence: [],
      suggestion: null,
      refreshedAt: new Date().toISOString(),
    });
    expect(await engine.finish(stored, { ...context, ...stub })).toEqual({ stands: 'settings' });
    expect(state.ran).toBe(1);
    engine.setLocalLabels(null);
    expect((await finished(engine, stored, { ...context, ...stub })).verdict).toMatchObject({ state: 'fail', basis: 'risk_over_loss' });
  });

  it('when the rule read what only the call that scored the trace carried', async () => {
    const engine = new EvalEngine();
    const { rule, state } = waits('compares', { needs: ['output', 'expected'] });
    engine.registerRule('custom', rule);
    const stored = await engine.evaluateAll(late({ expected: 'On Friday.' }));
    state.time = true;
    // No repeat finishes it, so it is final; and it says what it said.
    const closed = await engine.finish(stored, context);
    expect(closed).toMatchObject({ further: true, needsTheCall: true });
    const { verdict } = closed as { verdict: EvalResult };
    expect(verdict.rule_results).toEqual(stored.rule_results.map((r) => (r.unfinished === undefined ? r : { ...r, unfinished: { undone: r.unfinished.undone, whole: true, final: true } })));
    expect(verdict).toMatchObject({ verdict: stored.verdict, passed: stored.passed, score: stored.score, coverage: stored.coverage, provenance: { supersedes: stored.id, finishes: { evalId: stored.id } } });
    expect(state.ran).toBe(1);
    // Beside that call's values, it is finished.
    expect(rowOf(await finished(engine, stored, { ...context, expected: 'On Friday.' }), 'compares answered')).toBeDefined();
  });

  it('when the rule answers under another name now', async () => {
    const engine = new EvalEngine();
    const { rule, state } = waits('one');
    engine.registerRule('custom', rule);
    const stored = await engine.evaluateAll(late());
    state.time = true;
    rule.evaluate = () => ({ ruleName: 'two', passed: true, score: 1, message: 'two' });
    const closed = await engine.finish(stored, context);
    expect(closed).toMatchObject({ needsTheCall: true, verdict: { verdict: stored.verdict } });
    expect((closed as { verdict: EvalResult }).verdict.rule_results.map((r) => [r.ruleName, r.unfinished?.final])).toEqual(stored.rule_results.map((r) => [r.ruleName, r.unfinished === undefined ? undefined : true]));
  });

  it('over an input nested deeper than any rule reads: it is refused, as an evaluation of it is', async () => {
    const engine = new EvalEngine();
    engine.registerRule('custom', waits('one').rule);
    const stored = await engine.evaluateAll(late());
    let deep: unknown = 1;
    for (let n = 0; n < 5_000; n++) deep = [deep];
    await expect(engine.finish(stored, { ...context, toolCalls: [{ tool_name: 't', input: deep }] })).rejects.toBeInstanceOf(InputTooDeepError);
  });
});

describe('what is told of it', () => {
  it('is one evaluation for each verdict it adds to, and nothing for a repeat that found no more time', async () => {
    const told: EvaluationEvent[] = [];
    const engine = new EvalEngine();
    engine.setObserver((event) => told.push(event));
    const { rule, state } = waits('one');
    engine.registerRule('custom', rule);
    const stored = await engine.evaluateAll(late());
    expect(told).toHaveLength(1);
    expect(await engine.finish(stored, late())).toEqual({ verdict: stored, further: false });
    expect(told).toHaveLength(1);
    state.time = true;
    await finished(engine, stored);
    expect(told).toHaveLength(2);
  });
});
