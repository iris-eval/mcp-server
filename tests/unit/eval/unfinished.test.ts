/*
 * Which verdicts left without some checks for want of time can be finished by
 * scoring the trace again, and which are final (eval/unfinished.ts). The
 * clock is the allowance's own, so no row here depends on the host's speed.
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import { clearStops, pinStopsAt, recordingStops, stops } from '../../helpers/stopped-matches.js';

vi.mock('../../../src/eval/rules/regex-sandbox.js', async (original) => recordingStops(await original()));

import { EvalEngine } from '../../../src/eval/engine.js';
import type { TimeAllowance } from '../../../src/eval/deadline.js';
import { RUN_CHECKING_BUDGET_MS, schemaTimeForEvaluation, schemaTimeForRequest, UNCOUNTED_PER_EVALUATION_MS } from '../../../src/eval/schema-validator.js';
import { START_WAIT_MS } from '../../../src/eval/start-waits.js';
import { REGEX_MATCH_BUDGET_MS } from '../../../src/eval/rules/regex-sandbox.js';
import { rowAfter, unfinishedOf } from '../../../src/eval/unfinished.js';
import { createCustomRule } from '../../../src/eval/rules/index.js';
import type { EvalContext, EvalResult, EvalRule, EvalRuleResult } from '../../../src/types/eval.js';

/** A rule that does to the evaluation's time what `work` does, and leaves as many pieces undone as it returns. */
const ruleThat = (work: (time: TimeAllowance) => number, own: Record<string, unknown> = {}): EvalRule =>
  ({
    name: 'shape',
    description: 'a rule of the deployment',
    evalType: 'custom',
    weight: 1,
    evaluate: (context: EvalContext) => {
      const undone = work(context.schemaTime!);
      if (undone > 0) context.schemaTime!.leftUndone(undone);
      return { ruleName: 'shape', passed: true, score: 1, message: 'read', ...own };
    },
  }) as EvalRule;

/** What the row of such a rule carries, on an evaluation of its own or in a request. */
async function markOf(work: (time: TimeAllowance) => number, context: Partial<EvalContext> = {}, own: Record<string, unknown> = {}): Promise<EvalRuleResult['unfinished']> {
  const engine = new EvalEngine();
  engine.registerRule('custom', ruleThat(work, own));
  const { rule_results: rows } = await engine.evaluate('custom', { output: 'An answer.', ...context });
  return rows.find((r) => r.ruleName === 'shape')!.unfinished;
}
const spends = (time: TimeAllowance): number => {
  time.charge(RUN_CHECKING_BUDGET_MS);
  return 3;
};

/** The marks such a rule carries as its verdict is finished, step by step: `works` says what each run of it does, the first being the evaluation. A step's time is its own unless `requests` gives it a part of another's. */
async function marksOf(works: Array<(time: TimeAllowance) => number>, requests: Array<TimeAllowance | undefined> = []): Promise<Array<EvalRuleResult['unfinished']>> {
  const engine = new EvalEngine();
  let step = 0;
  engine.registerRule('custom', ruleThat((time) => works[step]!(time)));
  const context = (): EvalContext => ({ output: 'An answer.', ...(requests[step] ? { requestSchemaTime: requests[step] } : {}) });
  let verdict = await engine.evaluateAll(context());
  const marks = [verdict];
  for (step = 1; step < works.length; step++) {
    const outcome = await engine.finish(verdict, context());
    if (!('verdict' in outcome)) throw new Error(outcome.stands);
    marks.push((verdict = outcome.verdict));
  }
  return marks.map((v) => v.rule_results.find((r) => r.ruleName === 'shape')!.unfinished);
}

describe('a rule that left checks undone for want of time', () => {
  it('is marked by the engine, whatever the rule says of itself; one that left none carries no mark', async () => {
    expect(await markOf(spends)).toEqual({ undone: 3, whole: true, final: true });
    expect(await markOf(() => 0)).toBeUndefined();
    expect(await markOf(() => 0, {}, { unfinished: { undone: 9, whole: false, final: false } })).toBeUndefined();
  });

  it('is final when the evaluation had the whole time to itself, and spent it', async () => {
    expect(await markOf(spends, { requestSchemaTime: schemaTimeForRequest() })).toEqual({ undone: 3, whole: true, final: true });
    // The evaluations before it in the request took no more than the milliseconds each has of its own.
    const request = schemaTimeForRequest();
    for (let n = 0; n < 50; n++) schemaTimeForEvaluation(request).charge(UNCOUNTED_PER_EVALUATION_MS);
    expect(await markOf(spends, { requestSchemaTime: request })).toMatchObject({ whole: true, final: true });
  });

  it('is left for another call when the others in its request had spent some of the time', async () => {
    const request = schemaTimeForRequest();
    request.charge(1);
    expect(await markOf(spends, { requestSchemaTime: request })).toEqual({ undone: 3, whole: false, final: false });
    // The calls of one POST share its time in the same way.
    const post = schemaTimeForRequest();
    post.charge(RUN_CHECKING_BUDGET_MS);
    expect(await markOf(spends, { requestSchemaTime: schemaTimeForRequest(post) })).toMatchObject({ whole: false, final: false });
  });

  it('is never final when a busy host held it up for as long as a request may wait', async () => {
    const held = (time: TimeAllowance): number => {
      time.startWaits.waited(START_WAIT_MS);
      return spends(time);
    };
    expect(await markOf(held)).toEqual({ undone: 3, whole: false, final: false });
    // However often it was tried.
    expect(await marksOf([held, held, held])).toEqual(Array.from({ length: 3 }, () => ({ undone: 3, whole: false, final: false })));
    // Waits that did not come to that leave the rest of the time the trace's own.
    expect(
      await markOf((time) => {
        time.startWaits.waited(START_WAIT_MS / 2);
        return spends(time);
      }),
    ).toMatchObject({ whole: true, final: true });
  });

  it('is left while the time goes on schemas that are kept, for as long as each evaluation leaves fewer undone', async () => {
    const compiles = (undone: number) => (time: TimeAllowance): number => {
      time.charge(RUN_CHECKING_BUDGET_MS);
      time.keep(1_000);
      return undone;
    };
    expect(await marksOf([compiles(5), compiles(4)])).toEqual([5, 4].map((undone) => ({ undone, whole: true, final: false })));
    // A few milliseconds of them, as a server's first call of an ordinary catalogue takes, would not have finished it.
    expect(
      await markOf((time) => {
        time.keep(5);
        return spends(time);
      }),
    ).toMatchObject({ whole: true, final: true });
    // A new process for each call keeps nothing: it comes no nearer, and the calls end.
    expect(await marksOf([compiles(5), compiles(5)])).toEqual([false, true].map((final) => ({ undone: 5, whole: true, final })));
  });

  it('is left while the time went on rules that answered, which a repeat does not run again', async () => {
    const engine = new EvalEngine();
    let ran = 0;
    // Before the other in the bundle, and it answers: the time it took is the other's the next time.
    engine.registerRule('custom', { ...ruleThat((time) => (time.charge(1_500), (ran += 1), 0)), name: 'answers' });
    engine.registerRule('custom', ruleThat((time) => (time.leftMs < 1_000 ? 1 : 0)));
    const verdict = await engine.evaluateAll({ output: 'An answer.' });
    expect(verdict.rule_results.at(-1)!.unfinished).toEqual({ undone: 1, whole: true, final: false });
    const outcome = await engine.finish(verdict, { output: 'An answer.' });
    expect(outcome).toMatchObject({ further: true });
    expect(ran).toBe(1);
    expect('verdict' in outcome && outcome.verdict.rule_results.at(-1)!.unfinished).toBeUndefined();
  });
});

describe("a rule's reading of the output with its JSON escapes decoded (EvalRule.escapes)", () => {
  // An escape, so the decoded text differs from the output as sent and the rule reads both.
  const OUTPUT = 'An answer\\u002e';
  /** A rule that reads both texts, and does to the time what `work` does on the decoded text alone. */
  const decoding = (name: string, work: (time: TimeAllowance) => number): EvalRule => ({
    ...ruleThat(() => 0),
    name,
    escapes: 'json_strings',
    evaluate: (context: EvalContext) => {
      const undone = context.escapesDecoded === undefined ? 0 : work(context.schemaTime!);
      if (undone > 0) context.schemaTime!.leftUndone(undone);
      return { ruleName: name, passed: true, score: 1, message: 'read' };
    },
  });

  it('marks what the decoded reading left undone, as it marks what the output as sent left', async () => {
    const engine = new EvalEngine();
    engine.registerRule('custom', decoding('shape', spends));
    const { rule_results: rows } = await engine.evaluateAll({ output: OUTPUT });
    expect(rows.find((r) => r.ruleName === 'shape')!.unfinished).toEqual({ undone: 3, whole: true, final: true });
  });

  it('counts the time a rule that answered took on the decoded text as kept: the next call is that much further on', async () => {
    const engine = new EvalEngine();
    engine.registerRule('custom', decoding('answers', (time) => (time.charge(1_500), 0)));
    engine.registerRule('custom', decoding('shape', (time) => (time.leftMs < 1_000 ? 1 : 0)));
    const verdict = await engine.evaluateAll({ output: OUTPUT });
    expect(verdict.rule_results.find((r) => r.ruleName === 'shape')!.unfinished).toEqual({ undone: 1, whole: true, final: false });
  });
});

describe('a pattern stopped at the time one match may take', () => {
  /** What the engine is left with by a rule of `patterns` patterns that were stopped, and `others` checks that found no time left, at each step. */
  const steps = async (does: Array<{ patterns: number; others?: number }>, requests: Array<TimeAllowance | undefined> = []): Promise<Array<EvalRuleResult['unfinished']>> => {
    const engine = new EvalEngine();
    let step = 0;
    const rule = ruleThat((time) => ((does[step]!.others ?? 0) > 0 ? spends(time) - 3 + does[step]!.others! : 0));
    engine.registerRule('custom', { ...rule, evaluate: (context: EvalContext) => ((context.regexBudget!.undone = (context.regexBudget!.undone ?? 0) + does[step]!.patterns), rule.evaluate(context)) } as EvalRule);
    const context = (): EvalContext => ({ output: 'An answer.', ...(requests[step] ? { requestSchemaTime: requests[step] } : {}) });
    let verdict = await engine.evaluateAll(context());
    const marks = [verdict];
    for (step = 1; step < does.length; step++) {
      const outcome = await engine.finish(verdict, context());
      if (!('verdict' in outcome)) throw new Error(outcome.stands);
      marks.push((verdict = outcome.verdict));
    }
    return marks.map((v) => v.rule_results.find((r) => r.ruleName === 'shape')!.unfinished);
  };
  const spent = (): TimeAllowance => {
    const request = schemaTimeForRequest();
    request.charge(RUN_CHECKING_BUDGET_MS);
    request.startWaits.waited(START_WAIT_MS);
    return request;
  };

  it('is left the first time, whatever the request had spent before it, and final the second', async () => {
    const left = { undone: 1, whole: true, final: false };
    expect(await steps([{ patterns: 1 }, { patterns: 1 }])).toEqual([left, { ...left, final: true }]);
    expect(await steps([{ patterns: 1 }, { patterns: 1 }], [spent(), spent()])).toEqual([left, { ...left, final: true }]);
    // One fewer than before is nearer to the end.
    expect(await steps([{ patterns: 2 }, { patterns: 1 }, { patterns: 1 }])).toEqual([{ ...left, undone: 2 }, left, { ...left, final: true }]);
  });

  it('beside checks that found no time left, is as those are: another call when others had spent it, and one more when none had', async () => {
    const request = schemaTimeForRequest();
    request.charge(1);
    expect(await steps([{ patterns: 1, others: 2 }, { patterns: 1, others: 2 }], [request, undefined])).toEqual([
      { undone: 3, whole: false, final: false },
      { undone: 3, whole: true, final: false },
    ]);
    expect(await steps([{ patterns: 1, others: 2 }, { patterns: 1, others: 2 }])).toEqual([false, true].map((final) => ({ undone: 3, whole: true, final })));
  });
});

describe('a pattern not run after three were stopped', () => {
  afterEach(() => {
    clearStops();
  });

  it('is left as they are: each of five is marked, and all are final the second time', async () => {
    /*
     * The patterns backtrack: their stops read as a host that runs the match
     * reads them, all of the 100 ms, whatever this one gives them
     * (stopped-matches.ts). What follows a stop the host held up is
     * pattern-held-at-evaluation.test.ts's.
     */
    pinStopsAt(REGEX_MATCH_BUDGET_MS);
    const engine = new EvalEngine();
    for (let n = 0; n < 5; n++) engine.registerRule('custom', createCustomRule({ name: `shape-${n}`, type: 'regex_match', config: { pattern: `^.*x*x*x*y{${n + 1}}$` } }), `shape-${n}`);
    const context = { output: 'x'.repeat(4_000) };
    const marks = (verdict: EvalResult) => verdict.rule_results.filter((r) => r.budgetExceeded === true).map((r) => r.unfinished);
    const first = await engine.evaluateAll(context);
    const second = await engine.finish(first, context);
    expect(marks(first)).toEqual(Array.from({ length: 5 }, () => ({ undone: 1, whole: true, final: false })));
    expect('verdict' in second && marks(second.verdict)).toEqual(Array.from({ length: 5 }, () => ({ undone: 1, whole: true, final: true })));
    // Three stopped each time: the breaker opens on them.
    expect(stops).toHaveLength(6);
  }, 30_000);
});

describe('what a stored verdict says it left undone', () => {
  const row = (unfinished?: EvalRuleResult['unfinished']): EvalRuleResult => ({ ruleName: 'r', passed: false, score: 0, message: '', skipped: true, ...(unfinished ? { unfinished } : {}) });

  it('adds up its rows, and is nothing for a verdict stored before the mark existed, whatever its reasons say', () => {
    expect(unfinishedOf([row(), row({ undone: 2, whole: true, final: true }), row({ undone: 1, whole: true, final: true })])).toEqual({ undone: 3, whole: true, final: true });
    expect(unfinishedOf([{ ...row(), skipReason: 'Regex evaluation skipped: the host was too busy to start a match, so the pattern was not run' } as EvalRuleResult])).toBeUndefined();
  });
});

describe('a row that a repeat took no further', () => {
  const said = (skipReason: string, undone: number, final = false): EvalRuleResult => ({ ruleName: 'r', passed: true, score: 1, message: skipReason, skipReason, skipped: true, unfinished: { undone, whole: true, final } });

  it('says what the repeat found where it left as much undone, and what it said before where the repeat left more', () => {
    const [first, stopped] = [said('the host was too busy to start a match', 2), said('the pattern was stopped at its 100 ms', 2, true)];
    expect(rowAfter(first, stopped)).toEqual({ row: { ...stopped, unfinished: { undone: 2, whole: true, final: true } }, lessLeft: false, further: true });
    const more = said('the pattern was stopped at its 100 ms', 3, true);
    expect(rowAfter(first, more)).toEqual({ row: { ...first, unfinished: { undone: 2, whole: true, final: true } }, lessLeft: false, further: true });
  });
});
