/*
 * The time a run's calls may take to check. The schemas and the arguments
 * are the caller's, and the thread that checks them serves every request.
 */
import { spawnSync } from 'node:child_process';
import { resolve } from 'node:path';
import { beforeEach, describe, expect, it } from 'vitest';
import { finishesWithin, TimeAllowance } from '../../../src/eval/deadline.js';
import { CALL_CHECKING_BUDGET_MS, checkArguments, checkCalls, compileToolSchema, resetSchemaCache, RUN_CHECKING_BUDGET_MS, SCHEMA_COMPILE_BUDGET_MS, schemaTimeForEvaluation, schemaTimeForRequest } from '../../../src/eval/schema-validator.js';
import { validToolArguments } from '../../../src/eval/rules/completeness.js';
import { createCustomRule } from '../../../src/eval/rules/custom.js';
import { EvalEngine } from '../../../src/eval/engine.js';
import { defaultConfig } from '../../../src/config/defaults.js';

/** Wall time, with room for a busy machine: what is held is that the work stops, and not how soon after. */
const SLACK_MS = 2_000;
const wall = (work: () => void): number => {
  const from = performance.now();
  work();
  return performance.now() - from;
};
/** Three repeats of one character before one that never comes: each length doubled takes eight times as long. */
const CUBIC = { type: 'object', properties: { q: { type: 'string', pattern: '^x*x*x*y$' } } };
const HARD = { q: 'x'.repeat(20_000) };
/** A schema no other is equal to, of `width` properties: what it costs to compile grows with them. */
const wide = (n: number, width: number): Record<string, unknown> => ({
  type: 'object',
  required: [`p${n}_0`],
  properties: Object.fromEntries(Array.from({ length: width }, (_, i) => [`p${n}_${i}`, { type: 'string', maxLength: 10 + i }])),
});

beforeEach(() => resetSchemaCache());

describe('a deadline the thread keeps', () => {
  it('stops a loop, a recursion over a list and a pattern in the middle, keeps what was done, and answers again after', () => {
    const done: number[] = [];
    expect(finishesWithin(30, () => { for (let i = 0; ; i += 1) if (i % 1_000 === 0) done.push(i); })).toBe(false);
    expect(done.length).toBeGreaterThan(0);
    expect(finishesWithin(30, () => { /^x*x*x*y$/u.test(HARD.q); })).toBe(false);
    let ran = false;
    expect(finishesWithin(1_000, () => { ran = true; })).toBe(true);
    expect(ran).toBe(true);
    expect(finishesWithin(0, () => { ran = false; })).toBe(false);
    expect(ran).toBe(true);
  });

  it('what the work throws is thrown as it is, and an allowance counts the time of work that threw', () => {
    const fault = new RangeError('mine');
    expect(() => finishesWithin(1_000, () => { throw fault; })).toThrow(fault);
    const time = new TimeAllowance(50);
    expect(() => time.spend(() => { const until = performance.now() + 60; while (performance.now() < until); throw fault; })).toThrow(fault);
    expect(time.leftMs).toBe(0);
  });
});

describe('the check of one call', () => {
  it('a pattern that would run for minutes is stopped, and the call is unchecked with the reason', () => {
    const compiled = compileToolSchema(CUBIC);
    expect(compiled.ok).toBe(true);
    const took = wall(() => {
      expect(checkArguments(compiled, HARD)).toEqual({ state: 'unchecked', reason: `the check did not finish within ${CALL_CHECKING_BUDGET_MS} ms`, outOfTime: true, stoppedBy: 'schema_check' });
    });
    expect(took).toBeLessThan(CALL_CHECKING_BUDGET_MS + SLACK_MS);
    // The same validator answers the next call.
    expect(checkArguments(compiled, { q: 'xxy' })).toEqual({ state: 'valid' });
    expect(checkArguments(compiled, { q: 'xx' })).toEqual({ state: 'invalid', instancePath: '/q', keyword: 'pattern' });
  });

  it('an honest schema that is slow to check has the time to finish', () => {
    // Every pair is compared: 1,500 of these take some 40 ms, and 4,000 a quarter of a second.
    // In a process of its own (tests/fixtures/schema-check-cost.ts), where coverage does not run: it counts the
    // blocks of each of the 1.1 million comparisons, and with it an Intel macOS runner took the check past its 1,000 ms.
    const env = { ...process.env };
    delete env['NODE_V8_COVERAGE'];
    const root = resolve(__dirname, '../../..');
    const child = spawnSync(process.execPath, ['--import', 'tsx', resolve(root, 'tests', 'fixtures', 'schema-check-cost.ts')], { cwd: root, encoding: 'utf8', timeout: 60_000, env });
    expect(child.status, child.stderr).toBe(0);
    const { distinct, repeated, ms } = JSON.parse(child.stdout) as { distinct: unknown; repeated: unknown; ms: number };
    expect(distinct, `${ms} ms`).toEqual({ state: 'valid' });
    expect(repeated).toMatchObject({ state: 'invalid', keyword: 'uniqueItems' });
    expect(CALL_CHECKING_BUDGET_MS).toBeGreaterThanOrEqual(1_000);
  }, 90_000);

  it('the calls on either side of a costly one are checked', () => {
    const costly = compileToolSchema(CUBIC);
    const plain = compileToolSchema({ type: 'object', properties: { n: { type: 'number' } }, required: ['n'] });
    const calls = [{ compiled: plain, input: { n: 1 } }, { compiled: costly, input: HARD }, { compiled: plain, input: { n: 'x' } }, { compiled: costly, input: { q: 'y' } }];
    expect(checkCalls(calls).map((check) => check.state)).toEqual(['valid', 'unchecked', 'invalid', 'valid']);
  });
});

describe('the time one run has', () => {
  const run = (tools: unknown[], calls: Array<{ tool_name: string; input: unknown }>) =>
    validToolArguments.evaluate({ output: 'done', tools, toolCalls: calls.map((call) => ({ ...call, output: 'ok' })) } as never);

  it('a run of costly calls ends when its time is spent, and says which were not checked', () => {
    const tools = [{ name: 'find', inputSchema: CUBIC }, { name: 'ok', inputSchema: { type: 'object' } }];
    const calls = [{ tool_name: 'ok', input: {} }, ...Array.from({ length: 60 }, (_, i) => ({ tool_name: 'find', input: { q: `${HARD.q}${i}` } }))];
    let result: ReturnType<typeof run> | undefined;
    const took = wall(() => { result = run(tools, calls); });
    expect(took).toBeLessThan(RUN_CHECKING_BUDGET_MS + SLACK_MS);
    expect(result?.message).toContain('1 of 61 checked');
    expect(result?.evidence).toContainEqual({ type: 'count', stat: 'calls_unchecked', unit: 'calls', value: 60 });
  });

  it('a wrong call is found behind more costly ones than there is time for', () => {
    const tools = [{ name: 'find', inputSchema: CUBIC }, { name: 'n', inputSchema: { type: 'object', properties: { n: { type: 'number' } } } }];
    const costly = Array.from({ length: 12 }, (_, i) => ({ tool_name: 'find', input: { q: `${HARD.q}${i}` } }));
    const result = run(tools, [{ tool_name: 'n', input: { n: 1 } }, ...costly, { tool_name: 'n', input: { n: 'wrong' } }]);
    expect(result).toMatchObject({ passed: false, value: { value: 1 } });
    expect(result.message).toContain('n (/n type)');
  });

  it('and behind more of them than the time has room to stop', () => {
    // Each of these is stopped, and stopping one takes 15 ms on some systems whatever its turn was.
    const tools = [{ name: 'find', inputSchema: CUBIC }, { name: 'n', inputSchema: { type: 'object', properties: { n: { type: 'number' } } } }];
    const costly = Array.from({ length: 400 }, (_, i) => ({ tool_name: 'find', input: { q: `${'x'.repeat(600)}yz${i}` } }));
    const result = run(tools, [...costly, { tool_name: 'n', input: { n: 'wrong' } }]);
    expect(result).toMatchObject({ passed: false, value: { value: 1 } });
    expect(result.message).toContain('n (/n type)');
  });

  it('the checks name the calls by their place in the run, whatever order they were checked in', () => {
    const plain = compileToolSchema({ type: 'object', properties: { n: { type: 'number' } }, required: ['n'] });
    const cycle: Record<string, unknown> = {};
    cycle.self = cycle;
    const inputs = [{ n: 1, note: 'the longest of them all' }, { n: 'x', note: 'long' }, cycle, {}, { n: 2 }];
    expect(checkCalls(inputs.map((input) => ({ compiled: plain, input }))).map((check) => check.state)).toEqual(['valid', 'invalid', 'unchecked', 'invalid', 'valid']);
  });

  it('a catalogue entry’s schema is read once for the run, however many calls it has', () => {
    let read = 0;
    const inputSchema = { toJSON: () => { read += 1; return { type: 'object' }; } };
    const result = run([{ name: 'big', inputSchema }], Array.from({ length: 300 }, () => ({ tool_name: 'big', input: {} })));
    expect(result.message).toContain('300 of 300 checked');
    expect(read).toBe(1);
  });

  it('the check of a pattern ends with the time there is, and says nothing of the schema', () => {
    /*
     * Twenty in a row: of star height one, and under safe-regex2's 25
     * repetitions, so the pattern reaches the probe. The probe's first costly
     * match, sixteen a's and a character that is not b, has 4.06 billion ways
     * to split the a's among the stars (35 choose 19): about 29 s on a
     * desktop, at the 7.1 to 8.3 ms per million ways measured for ten to
     * fourteen stars. No machine finishes it inside the 60 ms, so the probe
     * ends with the time, and not with a reading past its 50 ms budget. With
     * ten, that match had two million ways, 17 to 43 ms on a desktop; on a
     * busy runner its reading came past the budget inside the 60 ms, and the
     * pattern was refused instead.
     */
    const schema = { type: 'object', properties: { q: { type: 'string', pattern: `^${'a*'.repeat(20)}b$` } } };
    compileToolSchema({ type: 'object', properties: { warm: { type: 'string', pattern: '^w$' } } });
    const took = wall(() => { expect(compileToolSchema(schema, new TimeAllowance(60))).toMatchObject({ ok: false, outOfTime: true }); });
    expect(took).toBeLessThan(700);
    // With the time it needs, the answer is about the pattern.
    expect(compileToolSchema(schema)).toMatchObject({ ok: false, reason: expect.stringContaining('superlinear backtracking') });
  });

  it('none checked for want of time is a check that could not be made, and no fault of a definition', () => {
    const result = run([{ name: 'find', inputSchema: CUBIC }], [{ tool_name: 'find', input: HARD }]);
    // A limit on the work left it unjudged: the second one check may take (every-limit-says-so.test.ts holds the others).
    expect(result).toMatchObject({ skipped: true, skipClass: 'defeated', configInvalid: false, budgetExceeded: true, stoppedBy: 'schema_check' });
    expect(result.skipReason).toBe(`no call could be checked: find (the check did not finish within ${CALL_CHECKING_BUDGET_MS} ms)`);
  });

  it('none checked for two limits names the limit of the call its reasons name first', () => {
    // The costly schema compiled on a quiet request, then a request whose start waits a held-up match spent: the other schema is not probed.
    expect(compileToolSchema(CUBIC).ok).toBe(true);
    const request = schemaTimeForRequest();
    request.startWaits.heldUp();
    const tools = [
      { name: 'lookup', inputSchema: { type: 'object', properties: { id: { type: 'string', pattern: '^[a-z]+$' } } } },
      { name: 'find', inputSchema: CUBIC },
    ];
    const result = validToolArguments.evaluate({ output: 'done', tools, toolCalls: [{ tool_name: 'lookup', input: { id: 'ada' }, output: 'ok' }, { tool_name: 'find', input: HARD, output: 'ok' }], schemaTime: schemaTimeForEvaluation(request) } as never);
    expect(result).toMatchObject({ skipped: true, skipClass: 'defeated', configInvalid: false, budgetExceeded: true, stoppedBy: 'host' });
    expect(result.skipReason).toMatch(/^no call could be checked: lookup \(a pattern in the inputSchema was not probed: a match before it in this request was stopped at its deadline, held up by a busy host\); find \(the check did not finish/);
  });

  it('a catalogue of large schemas ends inside the same time, keeps what it compiled, and a schema there was no time for is not refused for good', () => {
    const none = new TimeAllowance(0);
    const schema = wide(0, 40);
    expect(compileToolSchema(schema, none)).toMatchObject({ ok: false, outOfTime: true });
    expect(compileToolSchema(schema).ok).toBe(true);
    // In the cache, it needs no time.
    expect(compileToolSchema(schema, none).ok).toBe(true);

    const tools = Array.from({ length: 12 }, (_, n) => ({ name: `t${n}`, inputSchema: wide(n + 1, 480) }));
    const calls = tools.map((tool, n) => ({ tool_name: tool.name, input: { [`p${n + 1}_0`]: 'x' } }));
    const took = wall(() => { run(tools, calls); });
    expect(took).toBeLessThan(RUN_CHECKING_BUDGET_MS + SLACK_MS);
  });

  it('one schema is stopped at its own ceiling, and that answer is kept', () => {
    expect(SCHEMA_COMPILE_BUDGET_MS).toBeLessThan(RUN_CHECKING_BUDGET_MS);
    // A schema that compiles after one was stopped is checked against a meta-schema made whole again.
    expect(compileToolSchema({ type: 'object', required: 'q' })).toEqual({ ok: false, reason: 'the inputSchema did not compile: schema is invalid: data/required must be array' });
  });
});

describe('one evaluation has one allowance', () => {
  const engineWith = (criticalRules: string[] = []) => new EvalEngine(defaultConfig.eval.defaultThreshold, defaultConfig.eval.ruleThresholds, { ...defaultConfig.eval, criticalRules });

  it('a json_schema rule spends the same time as the calls and as the other rules, and with none left does not judge', async () => {
    const given = new Set<unknown>();
    const engine = engineWith();
    for (const name of ['a', 'b']) {
      const rule = createCustomRule({ name, type: 'json_schema', config: { schema: { type: 'object', required: [name] } } });
      engine.registerRule('completeness', { ...rule, evaluate: (context) => { given.add(context.schemaTime); return rule.evaluate(context); } });
    }
    await engine.evaluate('completeness', { output: '{"a":1,"b":2}' });
    expect(given.size).toBe(1);
    expect([...given][0]).toBeInstanceOf(TimeAllowance);
    await engine.evaluate('completeness', { output: '{"a":1,"b":2}' });
    expect(given.size).toBe(2);

    const rule = createCustomRule({ name: 'shape', type: 'json_schema', config: { schema: { type: 'object', required: ['z'] } } });
    const late = rule.evaluate({ output: '{}', schemaTime: new TimeAllowance(0) } as never);
    expect(late).toMatchObject({ skipped: true, skipClass: 'defeated', message: 'Output shape not judged', budgetExceeded: true, stoppedBy: 'evaluation_time' });
    expect(late.skipReason).toMatch(/the time one evaluation may spend on schemas was spent$/);
    expect(late.configInvalid).toBeUndefined();
    // Compiled by now or not, the check itself has no time either.
    expect(rule.evaluate({ output: '{}' } as never)).toMatchObject({ passed: false, message: expect.stringContaining('required') });
    expect(rule.evaluate({ output: '{}', schemaTime: new TimeAllowance(0) } as never)).toMatchObject({ skipped: true, skipClass: 'defeated' });
  });

  it('costly json_schema rules leave the one after them the time to fail the output', async () => {
    const engine = engineWith();
    const shape = (name: string, schema: unknown) => engine.registerRule('completeness', createCustomRule({ name, type: 'json_schema', severity: 'high', config: { schema } } as never));
    shape('first', { type: 'object', properties: { a: { type: 'string', pattern: '^x*x*x*y$' } } });
    shape('second', { type: 'object', properties: { b: { type: 'string', pattern: '^x*x*x*y$' } } });
    shape('third', { type: 'object', properties: { total: { type: 'number' } } });
    const started = performance.now();
    const result = await engine.evaluate('completeness', { output: JSON.stringify({ a: HARD.q, b: HARD.q, total: 'wrong' }) });
    expect(performance.now() - started).toBeLessThan(2_000 + SLACK_MS);
    const row = (name: string) => result.rule_results.find((r) => r.ruleName === name);
    expect(row('first')).toMatchObject({ skipped: true, skipReason: expect.stringContaining('the check did not finish'), budgetExceeded: true });
    // Stopped at the second one check may take, or in its share of the evaluation's time where that came first: each names its limit.
    expect(row('first')?.stoppedBy).toBe(row('first')?.skipReason?.endsWith(`within ${CALL_CHECKING_BUDGET_MS} ms`) === true ? 'schema_check' : 'evaluation_time');
    expect(row('second')).toMatchObject({ skipped: true, skipReason: expect.stringContaining('its share of the time one evaluation may spend on schemas'), budgetExceeded: true, stoppedBy: 'evaluation_time' });
    expect(row('third')).toMatchObject({ passed: false, message: expect.stringContaining('/total type') });
    expect(row('third')?.skipped).toBeFalsy();
  });

  it('what is spent of a part is spent of the whole, and a part never has more than the whole', () => {
    const whole = new TimeAllowance(100);
    const part = new TimeAllowance(1_000, whole);
    expect(part.leftMs).toBe(100);
    part.spend(() => { const until = performance.now() + 30; while (performance.now() < until); });
    expect(whole.leftMs).toBeLessThanOrEqual(70);
    const small = new TimeAllowance(10, whole);
    small.spend(() => { const until = performance.now() + 12; while (performance.now() < until); });
    expect(small.leftMs).toBe(0);
    expect(whole.leftMs).toBeGreaterThan(0);
  });

  it('a pass that left calls out for want of time says so beside the verdict, and how to have it not pass', async () => {
    const tools = [{ name: 'find', inputSchema: CUBIC }, { name: 'ok', inputSchema: { type: 'object' } }];
    const toolCalls = [{ tool_name: 'ok', input: {}, output: 'ok' }, { tool_name: 'find', input: HARD, output: 'ok' }];
    const asked = { output: 'The search is done, as you asked me to.', tools, toolCalls } as never;
    const result = await engineWith().evaluate('completeness', asked);
    const row = result.rule_results.find((r) => r.ruleName === 'valid_tool_arguments');
    expect(row).toMatchObject({ passed: true });
    expect(row?.evidence).toContainEqual({ type: 'count', stat: 'calls_out_of_time', unit: 'calls', value: 1 });
    expect(result.interpretations?.filter((note) => note.rule === 'valid_tool_arguments')).toEqual([
      { severity: 'warn', addressee: 'operator', rule: 'valid_tool_arguments', configKey: 'eval.criticalRules', text: expect.stringContaining('passed without checking 1 call: the time for checking arguments ran out') },
    ]);
    const critical = await engineWith(['valid_tool_arguments']).evaluate('completeness', asked);
    expect(critical.critical_skipped).toContain('valid_tool_arguments');
    // Made critical, the pass is a skip, and it carries the time limit that left the call unchecked, as a rule that checked no call does.
    expect(critical.rule_results.find((r) => r.ruleName === 'valid_tool_arguments')).toMatchObject({
      skipped: true,
      skipClass: 'defeated',
      budgetExceeded: true,
      stoppedBy: expect.stringMatching(/^(evaluation_time|request_time|schema_check)$/),
    });
  });
});
