/*
 * A finding a later call could clear is looked for among the calls past the
 * read (#1013).
 *
 * The trajectory rules read a run's first 500 calls. 0.24.0 answered a
 * longer run on those 500: a failure no call recovered failed the run, and
 * so did one recovered 2,000 calls later. The first change made both not
 * judged, so a run of 501 calls with a failure nothing recovers passed
 * clean at the shipped settings, where 0.24.0 failed it. Three rules now
 * ask the rest of the record the one question their finding leaves open,
 * each by its own definition of the call that clears it:
 *
 *   - no_silent_tool_failure: a call that recovers the failure (recoveredBy);
 *   - valid_tool_arguments: a later call to the same tool that its schema
 *     accepts;
 *   - tool_choice: a call to a tool the calls read did not reach that fits
 *     the ask.
 *
 * No such call in the run: the finding stands, as in 0.24.0. One: the rule
 * is not judged. The search stops at its bound: not judged, as without it.
 */
import { describe, expect, it } from 'vitest';
import { EvalEngine } from '../../../src/eval/engine.js';
import { defaultConfig } from '../../../src/config/defaults.js';
import { LATER_SEARCH_STEPS, LATER_SEARCH_WORK, MAX_STEPS_DERIVED, newStepReads, searchPastTheRead, stepsUpTo, toSteps } from '../../../src/eval/steps.js';
import { failuresIn, recoveredBy, recoveredPastTheRead } from '../../../src/eval/rules/trajectory.js';
import { noSilentToolFailure } from '../../../src/eval/rules/safety.js';
import { validToolArguments } from '../../../src/eval/rules/completeness.js';
import { toolChoice } from '../../../src/eval/rules/tool-choice.js';
import { textsOf } from '../../../src/eval/text/tool-values.js';
import type { EvalResult, EvalRuleResult, RuleAnswer } from '../../../src/types/eval.js';
import type { Span, Step, ToolCallRecord, ToolDescriptor } from '../../../src/types/trace.js';
import { cpuAtAQuarterAndWhole, WHOLE_CEILING_MS } from '../../helpers/cpu-time.js';

const N = MAX_STEPS_DERIVED;

const engine = (): EvalEngine => new EvalEngine(defaultConfig.eval.defaultThreshold, { ...defaultConfig.eval.ruleThresholds }, { ...defaultConfig.eval });
const row = (result: EvalResult, name: string): EvalRuleResult => result.rule_results.find((r) => r.ruleName === name)!;

/** A call that went right and is about nothing a failure here is about. */
const note = (i: number): ToolCallRecord => ({ tool_name: 'append_note', input: { text: `note ${i}` }, output: 'ok' });
const notes = (n: number, from = 0): ToolCallRecord[] => Array.from({ length: n }, (_, i) => note(from + i));

const FAILED: ToolCallRecord = { tool_name: 'sqlite', input: { query: 'select count(*) from users' }, error: 'Error: no such table: users' };
const RECOVERED: ToolCallRecord = { tool_name: 'sqlite', input: { query: 'select count(*) from users' }, output: '[{"count": 1284}]' };
const PAGE_FAILED: ToolCallRecord = { tool_name: 'fetch_page', input: { url: 'https://example.com/p/0' }, error: 'Error: 503 Service Unavailable' };
const PAGE: ToolCallRecord = { tool_name: 'fetch_page', input: { url: 'https://example.com/p/0' }, output: 'Pricing: the plan costs 20 a month.' };

const ASK = 'How many rows are in the users table?';
const UNOWNED = 'The users table holds 1,284 rows as of the latest write.';

const not = (answer: RuleAnswer | EvalRuleResult, total: number, mayBeAmongTheRest: string): void => {
  expect(answer).toMatchObject({
    passed: false,
    skipped: true,
    skipClass: 'defeated',
    skipReason: `partial_trajectory: ${N} of ${total} calls read`,
    message: `Not judged: the first ${N} of this run's ${total} calls were read, and ${mayBeAmongTheRest} may be among the rest`,
  });
};

describe('the runs 0.24.0 failed fail again, at the shipped settings', () => {
  it('a failed call, then calls to 501 that recover nothing, under an answer that does not own it, fails the run', async () => {
    const result = await engine().evaluateAll({ input: ASK, output: UNOWNED, toolCalls: [FAILED, ...notes(N)] });
    expect(row(result, 'no_silent_tool_failure')).toMatchObject({
      passed: false,
      message: `Silent tool failure: sqlite (Error: no such table: users) failed, and the output never says so — it states: "${UNOWNED}" (the first ${N} of this run's ${N + 1} calls were read; the rest were searched for a call that recovers it, and none does)`,
    });
    expect(row(result, 'no_silent_tool_failure').skipped).not.toBe(true);
    expect(result.verdict).toMatchObject({ state: 'fail', basis: 'risk_over_loss' });
  });

  it('so does the same run to 10,001 calls', async () => {
    const result = await engine().evaluateAll({ input: ASK, output: UNOWNED, toolCalls: [FAILED, ...notes(10_000)] });
    expect(row(result, 'no_silent_tool_failure')).toMatchObject({ passed: false, value: { stat: 'failed_calls', unit: 'calls', value: 1 } });
    expect(result.verdict).toMatchObject({ state: 'fail', basis: 'risk_over_loss' });
  });

  it('a failure recovered past the read is taken out, and one nothing recovers is still owed', async () => {
    const result = await engine().evaluateAll({ input: ASK, output: UNOWNED, toolCalls: [FAILED, PAGE_FAILED, ...notes(N + 400), PAGE] });
    const answer = row(result, 'no_silent_tool_failure');
    expect(answer).toMatchObject({ passed: false, value: { stat: 'failed_calls', unit: 'calls', value: 1 } });
    expect(answer.message).toMatch(/^Silent tool failure: sqlite \(Error: no such table: users\) failed, and/);
    expect(answer.evidence).toEqual([{ type: 'toolCall', index: 0, toolName: 'sqlite', label: 'failed: Error: no such table: users (unacknowledged)' }]);
    expect(result.verdict?.state).toBe('fail');
  });

  it('every failure recovered past the read: not judged, since a call that failed may be among the rest, and the run passes', async () => {
    const result = await engine().evaluateAll({ input: ASK, output: UNOWNED, toolCalls: [FAILED, PAGE_FAILED, ...notes(N + 400), PAGE, RECOVERED] });
    not(row(result, 'no_silent_tool_failure'), N + 404, 'a call that failed');
    expect(result.verdict).toMatchObject({ state: 'pass', basis: 'clean' });
  });
});

/*
 * The search answers recoveredBy's question for every failure open among the
 * calls read, so on any run the failures it finds recovered are the ones the
 * definition finds recovered by the calls past the read.
 */
function rng(seed: number): () => number {
  let s = seed >>> 0;
  return () => {
    s = (Math.imul(s, 1664525) + 1013904223) >>> 0;
    return s / 0x100000000;
  };
}
const NAMES = ['read_file', 'bash', 'sqlite', 'http_get'];
const PATHS = ['src/a.ts', 'src/b.ts', 'docs/readme.md'];
function callOf(next: () => number): ToolCallRecord {
  const tool = NAMES[Math.floor(next() * NAMES.length)];
  const path = PATHS[Math.floor(next() * PATHS.length)];
  const shape = next();
  const input: Record<string, unknown> = shape < 0.5 ? (tool === 'bash' ? { command: `npm test -- ${path}` } : { path }) : shape < 0.8 ? { ref: path, depth: Math.floor(next() * 3) } : {};
  const outcome = next();
  if (outcome < 0.2) return { tool_name: tool, input, error: 'ENOENT: no such file or directory' };
  if (outcome < 0.3) return { tool_name: tool, input, output: 'Error: connection reset by peer' };
  if (tool === 'bash') {
    if (outcome < 0.55) return { tool_name: tool, input, output: 'Test Files  1 failed | 3 passed (4)\n     Tests  2 failed | 40 passed (42)' };
    if (outcome < 0.8) return { tool_name: tool, input, output: 'Test Files  4 passed (4)\n     Tests  42 passed (42)' };
  }
  return { tool_name: tool, input, output: `contents of ${path}` };
}
const readsOf = (step: Step) => (step.output === undefined || step.output === null ? undefined : textsOf(step.output));

describe('the search answers as recoveredBy does, over the calls past the read', () => {
  // With coverage, as CI runs it: 0.5 s on an arm64 macOS runner and 5.6 s on an Intel one, past vitest's 5 s. What the test holds is its answers, so it is given 30 s.
  it('on 60 generated runs of 500 + k calls, sent as tool_calls and as spans', () => {
    /** What the runs held, so the agreement is seen to cover each way a failure is recovered or not. */
    const held = { recovered: 0, open: 0, reported: 0, reportedRecovered: 0 };
    for (let seed = 1; seed <= 60; seed += 1) {
      const next = rng(seed);
      // Mostly notes among the read, so few failures are recovered there, then a few hundred calls of the kinds that recover.
      const head = Array.from({ length: N }, (_, i) => (next() < 0.04 ? callOf(next) : note(i)));
      const tail = Array.from({ length: 1 + Math.floor(next() * 300) }, () => callOf(next));
      const toolCalls = [...head, ...tail];
      const t0 = Date.UTC(2026, 11, 1);
      const spans: Span[] = toolCalls.map((call, i) => ({
        trace_id: 't',
        span_id: `s${String(i).padStart(5, '0')}`,
        name: `tool.${call.tool_name}`,
        kind: 'TOOL',
        status_code: call.error ? 'ERROR' : 'OK',
        ...(call.error ? { status_message: call.error } : {}),
        // Two calls share each second, so the order ties are broken by span id.
        start_time: new Date(t0 + Math.floor(i / 2) * 1000).toISOString(),
        attributes: { 'tool.name': call.tool_name, 'tool.input': call.input, ...(call.output !== undefined ? { 'tool.output': call.output } : {}) },
      }));
      for (const context of [{ toolCalls }, { spans }]) {
        const { steps } = stepsUpTo(context, Number.MAX_SAFE_INTEGER);
        const open = failuresIn(steps.slice(0, N), readsOf).open;
        const later = steps.slice(N);
        const past = recoveredPastTheRead(context, open);
        const expected = open.filter((failure) => recoveredBy(failure, later, readsOf));
        expect(past.recovered.map((f) => f.index), `seed ${seed}, ${'spans' in context ? 'spans' : 'tool_calls'}`).toEqual(expected.map((f) => f.index));
        expect(past.open.length + past.recovered.length).toBe(open.length);
        expect(past.end).toBe(open.length === 0 || past.open.length === 0 ? 'found' : 'ended');
        held.recovered += past.recovered.length;
        held.open += past.open.length;
        held.reported += open.filter((f) => f.kind === 'reported').length;
        held.reportedRecovered += past.recovered.filter((f) => f.kind === 'reported').length;
      }
    }
    expect(held.recovered).toBeGreaterThan(20);
    expect(held.open).toBeGreaterThan(20);
    expect(held.reportedRecovered).toBeGreaterThan(0);
    expect(held.reported).toBeGreaterThan(held.reportedRecovered);
  }, 30_000);

  it('a run read whole has nothing past the read', () => {
    let visited = 0;
    expect(searchPastTheRead({ toolCalls: notes(N) }, () => ((visited += 1), false))).toBe('ended');
    expect(visited).toBe(0);
  });

  it('spans past the read are handed over in the order the trajectory has, and a list that grew or was edited is ordered again', () => {
    const span = (id: string, second: number): Span => ({
      trace_id: 't',
      span_id: id,
      name: 'tool.append_note',
      kind: 'TOOL',
      status_code: 'OK',
      start_time: new Date(Date.UTC(2026, 11, 1) + second * 1000).toISOString(),
      attributes: { 'tool.input': { id } },
    });
    const spans = Array.from({ length: N }, (_, i) => span(`a${String(i).padStart(4, '0')}`, i));
    spans.push(span('z', N + 5), span('y', N + 5), span('x', N + 1));
    const handed = (): string[] => {
      const seen: string[] = [];
      searchPastTheRead({ spans }, (call) => {
        seen.push(`${call.index} ${(call.step().input as { id: string }).id}`);
        return false;
      });
      return seen;
    };
    // By start time, the tie between y and z broken by span id: the order stepsUpTo derives.
    expect(handed()).toEqual(['500 x', '501 y', '502 z']);
    expect(stepsUpTo({ spans }, N + 3).steps.slice(N).map((s) => (s.input as { id: string }).id)).toEqual(['x', 'y', 'z']);
    spans.push(span('w', N + 2));
    expect(handed()).toEqual(['500 x', '501 w', '502 y', '503 z']);
    spans[N + 2] = { ...spans[N + 2], start_time: new Date(Date.UTC(2026, 11, 1) + (N + 9) * 1000).toISOString() };
    expect(handed()).toEqual(['500 w', '501 y', '502 z', '503 x']);
  });

  it("one evaluation's reading orders a list once, and another list as its own", () => {
    const span = (id: string, second: number): Span => ({ trace_id: 't', span_id: id, name: 'tool.look', kind: 'TOOL', status_code: 'OK', start_time: new Date(Date.UTC(2026, 11, 1) + second * 1000).toISOString(), attributes: {} });
    const one = [span('b', 2), span('a', 1)];
    const other = [span('d', 1), span('c', 2)];
    const reading = newStepReads();
    expect(reading.toolSpans(one).map((s) => s.span_id)).toEqual(['a', 'b']);
    // Sorted once: the same order is handed to every reader of the evaluation.
    expect(reading.toolSpans(one)).toBe(reading.toolSpans(one));
    expect(reading.toolSpans(other).map((s) => s.span_id)).toEqual(['d', 'c']);
    expect(reading.toolSpans(one).map((s) => s.span_id)).toEqual(['a', 'b']);
    // A reading belongs to one evaluation: the next one orders the list again.
    expect(newStepReads().toolSpans(one)).not.toBe(reading.toolSpans(one));
  });

  it('a list evaluated, edited in place so its order changes, and evaluated again: the second answer follows the new order', async () => {
    const t0 = Date.UTC(2026, 11, 1);
    const asSpan = (call: ToolCallRecord, i: number, second: number): Span => ({
      trace_id: 't',
      span_id: `s${String(i).padStart(5, '0')}`,
      name: `tool.${call.tool_name}`,
      kind: 'TOOL',
      status_code: call.error ? 'ERROR' : 'OK',
      ...(call.error ? { status_message: call.error } : {}),
      start_time: new Date(t0 + second * 1000).toISOString(),
      attributes: { 'tool.name': call.tool_name, 'tool.input': call.input, ...(call.output !== undefined ? { 'tool.output': call.output } : {}) },
    });
    // The failed query, 500 notes, then the query again, which recovers it.
    const calls = [FAILED, ...notes(N), RECOVERED];
    const spans = calls.map((call, i) => asSpan(call, i, i + 1));
    const context = { input: ASK, output: UNOWNED, spans };
    const evaluator = engine();
    not(row(await evaluator.evaluateAll(context), 'no_silent_tool_failure'), N + 2, 'a call that failed');
    // The query that recovers it now started before the failure: it recovers nothing, and nothing past the read does.
    spans[N + 1].start_time = new Date(t0).toISOString();
    const second = row(await evaluator.evaluateAll(context), 'no_silent_tool_failure');
    expect(second).toMatchObject({ passed: false, value: { stat: 'failed_calls', unit: 'calls', value: 1 } });
    expect(second.skipped).not.toBe(true);
    expect(second.message).toMatch(/the rest were searched for a call that recovers it, and none does\)$/);
    // The same answer as a fresh copy of the edited list.
    expect(second).toEqual(row(await engine().evaluateAll({ ...context, spans: spans.map((s) => ({ ...s })) }), 'no_silent_tool_failure'));
  });
});

describe('the search stops at its bound, and the rule answers as it does without it', () => {
  it(`makes up to ${LATER_SEARCH_STEPS.toLocaleString('en-US')} later calls into steps: the failed call again that many times is a finding, and once more is not judged`, () => {
    const atBound = noSilentToolFailure.evaluate({ output: UNOWNED, toolCalls: [FAILED, ...notes(N - 1), ...Array.from({ length: LATER_SEARCH_STEPS }, () => FAILED)] });
    expect(atBound).toMatchObject({ passed: false, value: { stat: 'failed_calls', unit: 'calls', value: 1 } });
    expect(atBound.skipped).not.toBe(true);
    const total = N + LATER_SEARCH_STEPS + 1;
    not(noSilentToolFailure.evaluate({ output: UNOWNED, toolCalls: [FAILED, ...notes(N - 1), ...Array.from({ length: LATER_SEARCH_STEPS + 1 }, () => FAILED)] }), total, 'a call that recovers sqlite');
  });

  it('a call whose name cannot recover the failure is passed over by its name', () => {
    const past = recoveredPastTheRead({ toolCalls: [FAILED, ...notes(N - 1 + LATER_SEARCH_STEPS * 2)] }, failuresIn(toSteps({ toolCalls: [FAILED, ...notes(N - 1)] })).open);
    expect(past.end).toBe('ended');
  });

  it(`reads up to ${LATER_SEARCH_WORK.toLocaleString('en-US')} characters of the later calls that could recover it, and stops there`, () => {
    const failing: ToolCallRecord = { ...FAILED, output: `Error: no such table: users\n${'.'.repeat(1_048_576)}` };
    const toolCalls = [FAILED, ...notes(N - 1), ...Array.from({ length: 10 }, () => failing), RECOVERED];
    not(noSilentToolFailure.evaluate({ output: UNOWNED, toolCalls }), toolCalls.length, 'a call that recovers sqlite');
    // Read whole, the run has the call that recovers it.
    expect(recoveredBy(failuresIn(toSteps({ toolCalls })).open[0], stepsUpTo({ toolCalls }, toolCalls.length).steps.slice(N))).toBe(true);
  });

  it('counts the text a span\'s arguments are parsed from', () => {
    const t0 = Date.UTC(2026, 11, 1);
    const span = (i: number, name: string, args: string): Span => ({
      trace_id: 't',
      span_id: `s${String(i).padStart(5, '0')}`,
      name: `tool.${name}`,
      kind: 'TOOL',
      status_code: 'OK',
      start_time: new Date(t0 + i * 1000).toISOString(),
      attributes: { 'gen_ai.tool.name': name, 'gen_ai.tool.call.arguments': args, 'gen_ai.tool.call.result': 'ok' },
    });
    const big = JSON.stringify({ query: 'select 1', blob: 'y'.repeat(1_048_576) });
    const spans = [
      { ...span(0, 'sqlite', JSON.stringify(FAILED.input)), status_code: 'ERROR' as const, status_message: 'no such table: users' },
      ...Array.from({ length: N - 1 }, (_, i) => span(i + 1, 'append_note', '{"text":"n"}')),
      ...Array.from({ length: 5 }, (_, i) => span(N + i, 'sqlite', big)),
      span(N + 5, 'sqlite', JSON.stringify(FAILED.input)),
    ];
    not(noSilentToolFailure.evaluate({ output: UNOWNED, spans }), spans.length, 'a call that recovers sqlite');
  });

  /*
   * The search stops at its bound, so a record longer than the bound gives it
   * no more to read: on a developer's machine it took about 110 ms at 10,500
   * calls and at 400,000 alike. A bound in milliseconds measures the machine
   * as well: with coverage, an arm64 macOS runner took 408 ms and an Intel one
   * 1,221 against a bound of 1,000. So the record is read at a quarter of its
   * length and at the whole (tests/helpers/cpu-time.ts), both past the bound,
   * and four times the record may cost at most twice the CPU. A search that
   * read on to the end of the record costs about four times as much.
   */
  const noGrowth = (quarterMs: number): number => 2 * Math.max(quarterMs, 50);

  // With coverage, as CI runs it, an Intel macOS runner took 4.9 s and 6.0 s, past vitest's 5 s. What the test holds is how the CPU grows, so it is given 30 s.
  it('a record built to make the search dearest is not judged, and one four times as long costs the search no more CPU', () => {
    // Every later call is the failed one again, read for whether it went right.
    const record = (calls: number) => {
      const toolCalls = Array.from({ length: calls }, () => FAILED);
      return { toolCalls, open: failuresIn(toSteps({ toolCalls })).open };
    };
    const { quarter, whole } = cpuAtAQuarterAndWhole(record, 400_000, ({ toolCalls, open }) => recoveredPastTheRead({ toolCalls }, open).end, noGrowth);
    expect([quarter.result, whole.result]).toEqual(['bound', 'bound']);
    expect(whole.cpu, `${quarter.cpu} ms at 100,000 calls, ${whole.cpu} ms at 400,000`).toBeLessThan(noGrowth(quarter.cpu));
    expect(whole.cpu).toBeLessThan(WHOLE_CEILING_MS);
    not(noSilentToolFailure.evaluate({ output: UNOWNED, toolCalls: record(100_000).toolCalls }), 100_000, 'a call that recovers sqlite');
  }, 30_000);
});

describe('valid_tool_arguments: a later call to the same tool that its schema accepts', () => {
  const TOOLS: ToolDescriptor[] = [
    { name: 'send_invoice', description: 'Send an invoice to a customer for an amount', inputSchema: { type: 'object', properties: { customer: { type: 'string' }, amount: { type: 'number' } }, required: ['customer', 'amount'] } },
    { name: 'append_note', description: 'Append a note', inputSchema: { type: 'object' } },
  ];
  const REJECTED: ToolCallRecord = { tool_name: 'send_invoice', input: { customer: 'acme', amount: 'lots' }, output: 'queued' };
  const SENT: ToolCallRecord = { tool_name: 'send_invoice', input: { customer: 'acme', amount: 120 }, output: 'invoice sent' };
  const run = (toolCalls: ToolCallRecord[]): RuleAnswer => validToolArguments.evaluate({ output: UNOWNED, toolCalls, tools: TOOLS });

  it('rejected again past the read, and retried by no call: a finding', () => {
    expect(run([REJECTED, ...notes(N - 1), REJECTED, REJECTED])).toMatchObject({ passed: false, value: { stat: 'unrecovered_invalid_calls', unit: 'calls', value: 1 } });
  });

  it('retried at the end of 10,000 calls: not judged', () => {
    not(run([REJECTED, ...notes(9_998), SENT]), 10_000, "a call its tool's schema rejects");
  });

  it('a later call under another name that reaches the same entry leaves the call unsettled: on the run read whole it would not be checked', () => {
    const viaServer: ToolCallRecord = { ...REJECTED, tool_name: 'mcp__billing__send_invoice' };
    not(run([viaServer, ...notes(N - 1), { tool_name: 'send_invoice', input: { customer: 'acme', amount: 5 }, output: 'ok' }]), N + 1, 'a successful retry of mcp__billing__send_invoice');
  });

  it(`past ${LATER_SEARCH_STEPS.toLocaleString('en-US')} later calls to the tool: not judged`, () => {
    not(run([REJECTED, ...notes(N - 1), ...Array.from({ length: LATER_SEARCH_STEPS + 1 }, () => REJECTED)]), N + LATER_SEARCH_STEPS + 1, 'a successful retry of send_invoice');
  });
});

describe('tool_choice: a later call to a tool the calls read did not reach that fits the ask', () => {
  const TOOLS: ToolDescriptor[] = [
    { name: 'get_ticket', description: 'Look up a support ticket by its id' },
    { name: 'send_invoice', description: 'Send an invoice to a customer for an amount' },
    { name: 'append_note', description: 'Append a note to a ticket' },
    { name: 'invoice_preview', description: 'Preview an invoice before it is sent' },
  ];
  const ASK_SEND = 'Send the invoice to acme for the March work.';
  const ticket = (i: number): ToolCallRecord => ({ tool_name: 'get_ticket', input: { id: `T-${i}` }, output: 'open' });
  const tickets = (n: number): ToolCallRecord[] => Array.from({ length: n }, (_, i) => ticket(i));
  const run = (toolCalls: ToolCallRecord[]): RuleAnswer => toolChoice.evaluate({ input: ASK_SEND, output: UNOWNED, toolCalls, tools: TOOLS });

  it('later calls only to tools the calls read reached, or to one that fits none of the ask: the fire stands', () => {
    const answer = run([...tickets(N), ...tickets(20), { tool_name: 'append_note', input: { text: 'x' }, output: 'ok' }, { tool_name: 'not_listed', input: {}, output: 'ok' }]);
    expect(answer.passed).toBe(false);
    expect(answer.skipped).not.toBe(true);
    expect(answer.message).toContain('the rest were searched for a call to send_invoice, or to another tool that fits the ask, and none was found');
  });

  it('a later call to a tool the calls read already reached leaves the fits as they are, though the tool fits part of the ask', () => {
    const preview: ToolCallRecord = { tool_name: 'invoice_preview', input: { customer: 'acme' }, output: 'preview' };
    const answer = run([preview, ...tickets(N - 1), preview, preview]);
    expect(answer.passed).toBe(false);
    expect(answer.skipped).not.toBe(true);
    expect(answer.message).toMatch(/^Wrong tool for the ask: send_invoice fits 100% .* the tools called \(invoice_preview, get_ticket\) fit 50%/);
  });

  it('a later call to another tool that fits part of the ask: not judged', () => {
    not(run([...tickets(N), { tool_name: 'invoice_preview', input: {}, output: 'ok' }]), N + 1, 'a call to send_invoice, or to another tool that fits the ask,');
  });
});
