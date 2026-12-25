/*
 * One request that runs many evaluations: the time they spend on schemas,
 * together, and the thread, which they take in turns.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { TimeAllowance } from '../../../src/eval/deadline.js';
import { CALL_CHECKING_BUDGET_MS, checkCalls, compileToolSchema, compileToolSchemas, resetSchemaCache, RUN_CHECKING_BUDGET_MS, schemaTimeForEvaluation, schemaTimeForRequest, UNCOUNTED_PER_EVALUATION_MS } from '../../../src/eval/schema-validator.js';
import { EvalEngine } from '../../../src/eval/engine.js';
import { createRelevanceJudge } from '../../../src/eval/llm-judge/relevance-judge.js';

/** Three repeats of one character before one that never comes: on a long text it runs for minutes. */
const CUBIC = { type: 'object', properties: { q: { type: 'string', pattern: '^x*x*x*y$' } } };
const REQUEST_SPENT = 'the time one request may spend on schemas and patterns, shared by everything it checks, was spent';

beforeEach(() => resetSchemaCache());
afterEach(() => vi.restoreAllMocks());

/** A clock the test moves: `ms` of work, spent of `time`, whatever the machine is doing. */
function onAClock(): (time: TimeAllowance, ms: number) => void {
  let now = 0;
  vi.spyOn(performance, 'now').mockImplementation(() => now);
  return (time, ms) =>
    time.spend(() => {
      now += ms;
    });
}

describe('the time a request that runs many evaluations has for schemas', () => {
  it('is what one evaluation has, and each evaluation spends of it only past a few milliseconds of its own', () => {
    const work = onAClock();
    const request = schemaTimeForRequest();
    const first = schemaTimeForEvaluation(request);
    expect(first.leftMs).toBe(RUN_CHECKING_BUDGET_MS);
    work(first, UNCOUNTED_PER_EVALUATION_MS - 1);
    expect(request.leftMs).toBe(RUN_CHECKING_BUDGET_MS);
    work(first, 101);
    expect(request.leftMs).toBe(RUN_CHECKING_BUDGET_MS - 100);
    expect(first.leftMs).toBe(RUN_CHECKING_BUDGET_MS - UNCOUNTED_PER_EVALUATION_MS - 100);
    // The next evaluation has what the request has left, and its own few milliseconds.
    const second = schemaTimeForEvaluation(request);
    expect(second.leftMs).toBe(RUN_CHECKING_BUDGET_MS - 100 + UNCOUNTED_PER_EVALUATION_MS);
    work(second, RUN_CHECKING_BUDGET_MS);
    expect(request.leftMs).toBe(0);
    expect(first.leftMs).toBe(0);
    expect(second.spentBy).toBe('one request');
    // Spent, it leaves each later evaluation only those, which spend nothing of it.
    const third = schemaTimeForEvaluation(request);
    expect(third.leftMs).toBe(UNCOUNTED_PER_EVALUATION_MS);
    work(third, 2);
    expect(third.leftMs).toBe(UNCOUNTED_PER_EVALUATION_MS - 2);
    expect(third.spentBy).toBe('one request');
  });

  it('one evaluation on its own has the whole of its time, and work left undone is counted up to the request', () => {
    const work = onAClock();
    const alone = schemaTimeForEvaluation();
    work(alone, RUN_CHECKING_BUDGET_MS - 1);
    expect(alone.leftMs).toBe(1);
    expect(alone.spentBy).toBeUndefined();
    const request = schemaTimeForRequest();
    const calls = new TimeAllowance(1_500, schemaTimeForEvaluation(request));
    calls.leftUndone();
    expect(request.undone).toBe(1);
    expect(calls.undone).toBe(1);
    expect(alone.undone).toBe(0);
  });

  it('once it is spent, a short call is still checked, and a costly one says the request had no more time', () => {
    const compiled = compileToolSchema(CUBIC);
    expect(compiled.ok).toBe(true);
    const request = schemaTimeForRequest();
    const work = onAClock();
    work(request, RUN_CHECKING_BUDGET_MS);
    vi.restoreAllMocks();
    expect(request.leftMs).toBe(0);
    expect(checkCalls([{ compiled, input: { q: 'xxy' } }], schemaTimeForEvaluation(request))).toEqual([{ state: 'valid' }]);
    expect(checkCalls([{ compiled, input: { q: 'xxz' } }], schemaTimeForEvaluation(request))).toEqual([{ state: 'invalid', instancePath: '/q', keyword: 'pattern' }]);
    const before = request.undone;
    const [costly] = checkCalls([{ compiled, input: { q: 'x'.repeat(20_000) } }], schemaTimeForEvaluation(request));
    expect(costly).toEqual({ state: 'unchecked', reason: REQUEST_SPENT, outOfTime: true, stoppedBy: 'request_time' });
    expect(request.undone).toBe(before + 1);
  });

  it('a schema there was no time to compile says the request had none, and so does each call to its tool', () => {
    const work = onAClock();
    const request = schemaTimeForRequest();
    work(request, RUN_CHECKING_BUDGET_MS);
    const evaluation = schemaTimeForEvaluation(request);
    work(evaluation, UNCOUNTED_PER_EVALUATION_MS);
    const compiled = compileToolSchema({ type: 'object', properties: { code: { type: 'string', minLength: 3 } } }, evaluation);
    expect(compiled).toEqual({ ok: false, reason: REQUEST_SPENT, outOfTime: true, stoppedBy: 'request_time' });
    expect(request.undone).toBe(1);
    expect(checkCalls([{ compiled, input: {} }], evaluation)).toEqual([{ state: 'unchecked', reason: REQUEST_SPENT, outOfTime: true, stoppedBy: 'request_time' }]);
    // The schema, and the call that was not checked against it.
    expect(request.undone).toBe(2);
    // Each schema of a catalogue: an evaluation that compiles one of three leaves two, and is that much nearer to the end.
    const catalogue = ['a', 'b', 'c'].map((letter) => ({ type: 'object', properties: { [letter]: { type: 'string', minLength: 41 } } }));
    expect(compileToolSchemas(catalogue, evaluation).every((answer) => !answer.ok)).toBe(true);
    expect(request.undone).toBe(5);
  });

  it('a check stopped at its ceiling is counted as left undone', () => {
    const compiled = compileToolSchema(CUBIC);
    const request = schemaTimeForRequest();
    const [check] = checkCalls([{ compiled, input: { q: 'x'.repeat(20_000) } }], schemaTimeForEvaluation(request));
    expect(check).toMatchObject({ state: 'unchecked', reason: `the check did not finish within ${CALL_CHECKING_BUDGET_MS} ms` });
    expect(request.undone).toBe(1);
  }, 30_000);
});

describe('the thread, taken in turns', () => {
  it('what one evaluation queued runs before the next evaluation starts', async () => {
    const engine = new EvalEngine();
    const order: string[] = [];
    let queued = false;
    engine.setObserver(() => {
      if (queued) return;
      queued = true;
      setImmediate(() => order.push('what arrived meanwhile'));
    });
    await Promise.all([
      engine.evaluateAll({ output: 'The first answer.' }).then(() => order.push('first')),
      engine.evaluateAll({ output: 'The second answer.' }).then(() => order.push('second')),
    ]);
    expect(order).toEqual(['first', 'what arrived meanwhile', 'second']);
  });

  it('an evaluation waiting on its relevance judge lets the next one run', async () => {
    const originalFetch = global.fetch;
    let answer: ((response: Response) => void) | undefined;
    const fetchMock = vi.fn(() => new Promise<Response>((resolve) => (answer = resolve)));
    global.fetch = fetchMock as unknown as typeof fetch;
    try {
      const engine = new EvalEngine();
      engine.setRelevanceJudge(createRelevanceJudge({ model: 'claude-haiku-4-5', apiKey: 'sk-ant-test' }));
      const judged = engine.evaluate('relevance', { input: 'How can I make my laptop battery last longer?', output: 'Dim the screen and close the apps you are not using.' });
      // Nothing asked, so nothing for the judge: it runs while the first waits on the provider.
      const next = engine.evaluateAll({ output: 'An answer to nothing in particular.' }).then(() => 'answered');
      expect(await Promise.race([next, new Promise((resolve) => setTimeout(() => resolve('waited for the judge'), 2_000))])).toBe('answered');
      await vi.waitFor(() => expect(answer).toBeDefined());
      answer!(
        new Response(
          JSON.stringify({
            id: 'msg_mock',
            content: [{ type: 'text', text: JSON.stringify({ score: 0.9, passed: true, rationale: 'on the ask', dimensions: { addresses_request: 0.9, on_subject: 0.9, specific_to_request: 0.9 } }) }],
            stop_reason: 'end_turn',
            usage: { input_tokens: 900, output_tokens: 60 },
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        ),
      );
      const result = await judged;
      expect(result.rule_results.find((r) => r.ruleName === 'answers_the_ask')).toMatchObject({ passed: true, kind: 'judgment' });
    } finally {
      global.fetch = originalFetch;
    }
  });

  it('an evaluation that throws gives its turn back', async () => {
    const engine = new EvalEngine();
    const deep: Record<string, unknown> = {};
    let at = deep;
    for (let i = 0; i < 10_000; i += 1) at = (at.next = {}) as Record<string, unknown>;
    await expect(engine.evaluateAll({ output: 'An answer.', metadata: deep })).rejects.toThrow(/nests more than/);
    await expect(engine.evaluateAll({ output: 'The next answer.' })).resolves.toMatchObject({ eval_type: 'all' });
  });
});
