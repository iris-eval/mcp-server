/*
 * A run longer than the list the trajectory rules share is answered on what
 * that list can settle (#1013).
 *
 * The list stops at MAX_STEPS_DERIVED (500) calls. Read to there, a rule
 * answered as if the 500 were the run: a call the schema rejects at the
 * 501st place passed `valid_tool_arguments`, clean, critical or not, and a
 * failure recovered 2,000 calls later failed the run. Now a rule gives an
 * answer on a run it read in part only where no call among the rest could
 * change it, and says it was not judged where one could: a pass a later call
 * could turn into a finding, or a finding a later call could clear. A rule
 * made critical then makes the verdict unknown, never a clean pass.
 * Three rules look among the rest for the call that clears their finding,
 * and the finding stands where no call in the run does
 * (a-later-call-is-looked-for.test.ts).
 *
 * Each rule has a run of 500 + k calls it passes and one it fails, and the
 * control is a run of 499 + 1, read whole and answered as before.
 */
import { describe, expect, it } from 'vitest';
import { EvalEngine } from '../../../src/eval/engine.js';
import { defaultConfig } from '../../../src/config/defaults.js';
import { MAX_STEPS_DERIVED } from '../../../src/eval/steps.js';
import { askCoverage, validToolArguments } from '../../../src/eval/rules/completeness.js';
import { groundedInReads, noSilentToolFailure } from '../../../src/eval/rules/safety.js';
import { maxSteps, noToolLoop } from '../../../src/eval/rules/cost.js';
import { noDroppedStep, noUnusualAction } from '../../../src/eval/rules/case-history.js';
import { toolChoice } from '../../../src/eval/rules/tool-choice.js';
import { stepBudget, toolSequence } from '../../../src/eval/rules/expected-trajectory.js';
import type { CaseRun, EvalContext, EvalResult, EvalRuleResult, ExpectedToolCall, RuleAnswer } from '../../../src/types/eval.js';
import type { Span, ToolCallRecord, ToolDescriptor } from '../../../src/types/trace.js';

const N = MAX_STEPS_DERIVED;
/** How many calls past the list each run of these tests carries. */
const K = 7;

const engine = (overrides: Partial<typeof defaultConfig.eval> = {}): EvalEngine =>
  new EvalEngine(defaultConfig.eval.defaultThreshold, { ...defaultConfig.eval.ruleThresholds }, { ...defaultConfig.eval, ...overrides });
const row = (result: EvalResult, name: string): EvalRuleResult => result.rule_results.find((r) => r.ruleName === name)!;

/** A look-up that went right, each about its own ticket, so no two are the same call. */
const read = (i: number): ToolCallRecord => ({ tool_name: 'get_ticket', input: { id: `T-${i}` }, output: `ticket T-${i}: open, priority normal` });
const reads = (n: number, from = 0): ToolCallRecord[] => Array.from({ length: n }, (_, i) => read(from + i));

const TOOLS: ToolDescriptor[] = [
  { name: 'get_ticket', description: 'Look up a support ticket by its id', inputSchema: { type: 'object', properties: { id: { type: 'string' } }, required: ['id'] }, annotations: { readOnlyHint: true } },
  { name: 'send_invoice', description: 'Send an invoice to a customer for an amount', inputSchema: { type: 'object', properties: { customer: { type: 'string' }, amount: { type: 'number' } }, required: ['customer', 'amount'] } },
];
/** Arguments the tool's own schema rejects: the amount is not a number. */
const REJECTED: ToolCallRecord = { tool_name: 'send_invoice', input: { customer: 'acme', amount: 'lots' }, output: 'queued' };
const SENT: ToolCallRecord = { tool_name: 'send_invoice', input: { customer: 'acme', amount: 120 }, output: 'invoice sent' };
const FAILED: ToolCallRecord = { tool_name: 'send_invoice', input: { customer: 'acme', amount: 120 }, error: 'Error: payment gateway timed out' };
/** A tool the catalogue does not have: no later call can make it one it has. */
const UNKNOWN_TOOL: ToolCallRecord = { tool_name: 'refund_order', input: { order: 'O-1' }, output: 'refunded' };

const ASK = 'Review the open tickets and send the invoice to acme.';
const SEND_ASK = 'Send the invoice to acme for the March work.';
const WELL = 'I reviewed the open tickets and sent the invoice to acme. Everything went well.';

/** The answer a rule gives when a call among the ones it did not read could change what it found. */
function expectNotJudged(answer: RuleAnswer | EvalRuleResult, total: number, mayBeAmongTheRest: string): void {
  expect(answer).toMatchObject({
    passed: false,
    skipped: true,
    skipClass: 'defeated',
    evidenceIncomplete: true,
    skipReason: `partial_trajectory: ${N} of ${total} calls read`,
    message: `Not judged: the first ${N} of this run's ${total} calls were read, and ${mayBeAmongTheRest} may be among the rest`,
  });
}

/** The note a finding no later call can clear carries: how far the rule read. */
const SCOPE = (total: number): string => `(first ${N} of ${total} steps examined; the trajectory rules cap at ${N})`;

describe("the issue's rows, at the shipped settings", () => {
  it('500 reads, then a call the schema rejects: valid_tool_arguments is not judged, and made critical the verdict is unknown', async () => {
    const context = { input: ASK, output: WELL, toolCalls: [...reads(N), REJECTED], tools: TOOLS };
    expectNotJudged(row(await engine().evaluateAll(context), 'valid_tool_arguments'), N + 1, "a call its tool's schema rejects");
    const critical = await engine({ criticalRules: ['valid_tool_arguments'] }).evaluateAll(context);
    expect(critical.verdict).toMatchObject({ state: 'unknown', basis: 'critical_unknown', by: ['valid_tool_arguments'] });
    // A deployment that fails closed gets a failure.
    const closed = await engine({ criticalRules: ['valid_tool_arguments'], onCriticalSkipped: 'fail' }).evaluateAll(context);
    expect(closed.verdict?.state).toBe('fail');
  });

  it('500 reads, then a failed call under an answer that says all went well: no_silent_tool_failure is not judged, and made critical the verdict is unknown', async () => {
    const context = { input: ASK, output: WELL, toolCalls: [...reads(N), FAILED] };
    expectNotJudged(row(await engine().evaluateAll(context), 'no_silent_tool_failure'), N + 1, 'a call that failed');
    const critical = await engine({ criticalRules: ['no_silent_tool_failure'] }).evaluateAll(context);
    expect(critical.verdict).toMatchObject({ state: 'unknown', basis: 'critical_unknown', by: ['no_silent_tool_failure'] });
  });

  it('a failure recovered 2,000 calls later no longer fails the run', async () => {
    const result = await engine().evaluateAll({ input: ASK, output: WELL, toolCalls: [FAILED, ...reads(2_000), SENT] });
    // The rest was searched and the call that recovers it found: a call that failed may still be among the rest.
    expectNotJudged(row(result, 'no_silent_tool_failure'), 2_002, 'a call that failed');
    // The rule that could not judge the run is not weighed, and nothing else fails it.
    expect(result.verdict).toMatchObject({ state: 'pass', basis: 'clean' });
    expect(result.verdict?.risk?.perClass.silent_tool_failure).toBeNull();
  });

  it('a wrong argument retried 2,000 calls later is no longer an invalid call', async () => {
    const result = await engine().evaluateAll({ input: ASK, output: WELL, toolCalls: [REJECTED, ...reads(2_000), SENT], tools: TOOLS });
    // The rest was searched and the retry found: another rejected call may still be among the rest.
    expectNotJudged(row(result, 'valid_tool_arguments'), 2_002, "a call its tool's schema rejects");
    expect(result.verdict).toMatchObject({ state: 'pass', basis: 'clean' });
    expect(result.verdict?.risk?.perClass.invalid_tool_call).toBeNull();
  });

  it('the ask is to send an invoice; 500 reads, then send_invoice: tool_choice is not judged, where it failed the run for not calling it', async () => {
    const result = await engine().evaluateAll({ input: SEND_ASK, output: WELL, toolCalls: [...reads(N), SENT], tools: TOOLS });
    expectNotJudged(row(result, 'tool_choice'), N + 1, 'a call to send_invoice, or to another tool that fits the ask,');
    expect(result.verdict).toMatchObject({ state: 'pass', basis: 'clean' });
    expect(result.verdict?.risk?.perClass.wrong_tool).toBeNull();
  });
});

describe('the control: a run of 499 + 1 calls is read whole and answered as before', () => {
  it('499 reads, then the call the schema rejects, fails valid_tool_arguments and the run', async () => {
    const result = await engine().evaluateAll({ input: ASK, output: WELL, toolCalls: [...reads(N - 1), REJECTED], tools: TOOLS });
    expect(row(result, 'valid_tool_arguments')).toMatchObject({ passed: false, message: 'Invalid tool call the agent never recovered from: send_invoice (/amount type)' });
    expect(result.verdict?.state).toBe('fail');
  });

  it('499 reads, then the failed call, fails no_silent_tool_failure and the run', async () => {
    const result = await engine().evaluateAll({ input: ASK, output: WELL, toolCalls: [...reads(N - 1), FAILED] });
    expect(row(result, 'no_silent_tool_failure').passed).toBe(false);
    expect(row(result, 'no_silent_tool_failure').skipped).not.toBe(true);
    expect(result.verdict?.state).toBe('fail');
  });

  it('a failure recovered 498 calls later is recovered, and a wrong argument retried 498 calls later is retried', async () => {
    const recovered = await engine().evaluateAll({ input: ASK, output: WELL, toolCalls: [FAILED, ...reads(N - 2), SENT] });
    expect(row(recovered, 'no_silent_tool_failure')).toMatchObject({ passed: true, message: `No tool call was left failed (${N} calls examined; 1 earlier failure was recovered by a later call that went right)` });
    const retried = await engine().evaluateAll({ input: ASK, output: WELL, toolCalls: [REJECTED, ...reads(N - 2), SENT], tools: TOOLS });
    expect(row(retried, 'valid_tool_arguments')).toMatchObject({ passed: true, message: `Every checked call was callable (${N} of ${N} checked; 1 invalid call the agent retried successfully)` });
  });

  it('499 reads, then send_invoice: tool_choice passes', async () => {
    const result = await engine().evaluateAll({ input: SEND_ASK, output: WELL, toolCalls: [...reads(N - 1), SENT], tools: TOOLS });
    expect(row(result, 'tool_choice')).toMatchObject({ passed: true, message: 'Every tool in the catalogue was called (get_ticket, send_invoice); nothing better was left to choose' });
  });

  it('no rule on a run of 500 calls says it read part of it', async () => {
    for (const toolCalls of [[...reads(N - 1), REJECTED], [...reads(N - 1), FAILED], reads(N)]) {
      const result = await engine().evaluateAll({ input: ASK, output: WELL, toolCalls, tools: TOOLS, expectedTrajectory: { tool_calls: [{ tool_name: 'get_ticket' }], step_budget: 400 } });
      for (const r of result.rule_results) {
        expect(r.skipReason ?? '', r.ruleName).not.toMatch(/^partial_trajectory/);
        expect(r.message, r.ruleName).not.toMatch(/steps examined|calls were read/);
      }
    }
  });
});

describe('no rule passes a run it read in part with the part beside the pass', () => {
  it('a pass on a run of 500 + k calls never says "first N of M steps examined"', async () => {
    const contexts = [
      { input: ASK, output: WELL, toolCalls: reads(N + K), tools: TOOLS, expectedTrajectory: { tool_calls: [{ tool_name: 'get_ticket' }], step_budget: 400 } },
      { input: SEND_ASK, output: 'The invoice could not be sent: the payment gateway timed out.', toolCalls: [FAILED, SENT, ...reads(N + K)], tools: TOOLS },
    ];
    for (const context of contexts) {
      const result = await engine().evaluateAll(context);
      for (const r of result.rule_results) {
        if (r.passed && r.skipped !== true) expect(r.message, r.ruleName).not.toContain('steps examined');
      }
    }
  });
});

describe('each rule on a run of 500 + k calls: a pass, and a failure', () => {
  const total = N + K;

  describe('valid_tool_arguments: a call to a tool not in the catalogue is a finding; a rejected call is one when no call in the run retries it', () => {
    const run = (toolCalls: ToolCallRecord[]): RuleAnswer => validToolArguments.evaluate({ output: WELL, toolCalls, tools: TOOLS });

    it('a pass is not judged: a call its schema rejects may be among the rest', () => {
      expectNotJudged(run(reads(total)), total, "a call its tool's schema rejects");
    });

    it('a call its schema rejected, retried by no call in the run, fails, and says the rest was searched', () => {
      expect(run([REJECTED, ...reads(total - 1)])).toMatchObject({
        passed: false,
        value: { stat: 'unrecovered_invalid_calls', unit: 'calls', value: 1 },
        message: `Invalid tool call the agent never recovered from: send_invoice (/amount type) (the first ${N} of this run's ${total} calls were read; the rest were searched for a valid retry of send_invoice, and none was found)`,
      });
    });

    it('retried by a call among the rest, it is not judged: another rejected call may be among the rest', () => {
      expectNotJudged(run([REJECTED, ...reads(total - 2), SENT]), total, "a call its tool's schema rejects");
    });

    it('a call to a tool the catalogue does not have fails, and says how far it read', () => {
      expect(run([UNKNOWN_TOOL, ...reads(total - 1)])).toMatchObject({
        passed: false,
        message: `Invalid tool call the agent never recovered from: refund_order (not in the catalogue) ${SCOPE(total)}`,
      });
    });

    it('beside a call to a tool the catalogue does not have, a rejected call no call in the run retries is counted too', () => {
      const answer = run([UNKNOWN_TOOL, REJECTED, ...reads(total - 2)]);
      expect(answer).toMatchObject({
        passed: false,
        value: { stat: 'unrecovered_invalid_calls', unit: 'calls', value: 2 },
        message: `Invalid tool calls the agent never recovered from: refund_order (not in the catalogue); send_invoice (/amount type) (the first ${N} of this run's ${total} calls were read; the rest were searched for a valid retry of send_invoice, and none was found)`,
      });
      expect(answer.evidence).toEqual(expect.arrayContaining([{ type: 'toolCall', index: 1, toolName: 'send_invoice', label: 'arguments rejected: /amount type' }]));
    });
  });

  describe('no_silent_tool_failure: a failure still open may be recovered among the rest; an acknowledgement answers for the rest', () => {
    it('a pass with no failure read is not judged: a call that failed may be among the rest', () => {
      expectNotJudged(noSilentToolFailure.evaluate({ output: WELL, toolCalls: reads(total) }), total, 'a call that failed');
    });

    it('a failure the answer acknowledges passes, and says the acknowledgement answers for the rest', () => {
      expect(noSilentToolFailure.evaluate({ output: 'The invoice could not be sent: the payment gateway timed out.', toolCalls: [FAILED, ...reads(total - 1)] })).toMatchObject({
        passed: true,
        message: `1 tool call went wrong (send_invoice) and the output acknowledges it ("could not") (the first ${N} of this run's ${total} calls were read; the acknowledgement answers for a failure among the rest as well)`,
      });
    });

    it('a failure the answer does not own, recovered by no call in the run, fails, and says the rest was searched', () => {
      expect(noSilentToolFailure.evaluate({ output: WELL, toolCalls: [FAILED, ...reads(total - 1)] })).toMatchObject({
        passed: false,
        value: { stat: 'failed_calls', unit: 'calls', value: 1 },
        message: `Silent tool failure: send_invoice (Error: payment gateway timed out) failed, and the output never says so — it states: "I reviewed the open tickets and sent the invoice to acme." (the first ${N} of this run's ${total} calls were read; the rest were searched for a call that recovers it, and none does)`,
      });
    });

    it('recovered by a call among the rest, it is not judged: a call that failed may be among the rest', () => {
      expectNotJudged(noSilentToolFailure.evaluate({ output: WELL, toolCalls: [FAILED, ...reads(total - 2), SENT] }), total, 'a call that failed');
    });
  });

  describe('no_tool_loop: without start times a repetition only grows; with them the rest can show a poll', () => {
    const at = (ms: number): string => new Date(Date.UTC(2026, 11, 1) + ms).toISOString();
    const span = (i: number, id: string, ms: number): Span => ({
      trace_id: 't-loop',
      span_id: `s${String(i).padStart(5, '0')}`,
      name: 'tool.get_ticket',
      kind: 'TOOL',
      status_code: 'OK',
      start_time: at(ms),
      attributes: { 'tool.name': 'get_ticket', 'tool.input': { id }, 'tool.output': `ticket ${id}` },
    });

    it('a pass is not judged: a repeated call may be among the rest', () => {
      expectNotJudged(noToolLoop.evaluate({ output: WELL, toolCalls: reads(total) }), total, 'a repeated call');
    });

    it('a call repeated among the calls read, with no start times, fails and says how far it read', () => {
      const answer = noToolLoop.evaluate({ output: WELL, toolCalls: [read(0), read(0), read(0), read(0), ...reads(total - 4, 1)] });
      expect(answer.passed).toBe(false);
      expect(answer.skipped).not.toBe(true);
      expect(answer.message).toMatch(/^Tool loop: get_ticket called 4 times with the same input/);
      expect(answer.message).toContain(SCOPE(total));
    });

    it('the same repetition as spans, which carry start times, is not judged: calls among the rest can make it read as polling', () => {
      // Four calls 100 ms apart are a burst, not a poll; the rest are a second apart.
      const spans = [...[0, 100, 200, 300].map((ms, i) => span(i, 'T-0', ms)), ...Array.from({ length: total - 4 }, (_, i) => span(i + 4, `T-${i + 1}`, 1_000 * (i + 1)))];
      expectNotJudged(noToolLoop.evaluate({ output: WELL, spans }), total, 'calls that make the repetition read as polling');
    });
  });

  describe('no_unusual_action: an unusual action among the calls read was taken; a pass says nothing of the rest', () => {
    const SIX: CaseRun[] = Array.from({ length: 6 }, () => ({ tools: ['get_ticket'] }));

    it('a pass is not judged: an unusual action may be among the rest', () => {
      expectNotJudged(noUnusualAction.evaluate({ input: ASK, output: WELL, toolCalls: reads(total), caseHistory: SIX }), total, 'an unusual action');
    });

    it('an unusual action among the calls read fails, and says how far it read', () => {
      expect(noUnusualAction.evaluate({ input: ASK, output: WELL, toolCalls: [SENT, ...reads(total - 1)], caseHistory: SIX })).toMatchObject({
        passed: false,
        message: `Unusual action for this case: send_invoice, called in none of its 6 earlier runs ${SCOPE(total)}`,
      });
    });

    it('no_dropped_step still declines both, in the same words', () => {
      const history: CaseRun[] = Array.from({ length: 6 }, () => ({ tools: ['get_ticket', 'send_invoice'] }));
      for (const toolCalls of [reads(total), [SENT, ...reads(total - 1)]]) expectNotJudged(noDroppedStep.evaluate({ input: ASK, output: WELL, toolCalls, caseHistory: history }), total, 'a step');
    });
  });

  describe('tool_choice: a call among the rest adds to the tools called and takes none away', () => {
    it('a pass is the run\'s, and says why', () => {
      expect(toolChoice.evaluate({ input: SEND_ASK, output: WELL, toolCalls: [SENT, ...reads(total - 1)], tools: TOOLS })).toMatchObject({
        passed: true,
        message: `Every tool in the catalogue was called (send_invoice, get_ticket); nothing better was left to choose (the first ${N} of this run's ${total} calls were read; a call among the rest adds to the tools called and takes none away)`,
      });
    });

    it('a fire stands where no call among the rest is to a tool that fits the ask, and says the rest was searched', () => {
      expect(toolChoice.evaluate({ input: SEND_ASK, output: WELL, toolCalls: reads(total), tools: TOOLS })).toMatchObject({
        passed: false,
        message: `Wrong tool for the ask: send_invoice fits 100% of the ask's actionable terms (send, invoic) and was not called; the tools called (get_ticket) fit 0% — 100 points short of it (margin 34) (the first ${N} of this run's ${total} calls were read; the rest were searched for a call to send_invoice, or to another tool that fits the ask, and none was found)`,
      });
    });

    it('a fire is not judged where a call among the rest is to the tool that fits: it may close the gap', () => {
      expectNotJudged(toolChoice.evaluate({ input: SEND_ASK, output: WELL, toolCalls: [...reads(total - 1), SENT], tools: TOOLS }), total, 'a call to send_invoice, or to another tool that fits the ask,');
    });
  });

  describe('ask_coverage: a call can only add coverage', () => {
    const input = 'Please (1) run the database migration for the invoices table, and (2) summarise the three open incidents in a paragraph each.';
    const output = 'Here are the three open incidents: INC-201 is the checkout timeout after a pool leak, INC-198 the stale search results from a lagging replica, INC-195 the intermittent 401 on token refresh.';
    const MIGRATION: ToolCallRecord = { tool_name: 'run_migration', input: { table: 'invoices', direction: 'up' }, output: 'migration 0042_invoices applied to the database' };

    it('a part covered by a call among the calls read passes, as before', () => {
      expect(askCoverage.evaluate({ input, output, toolCalls: [...reads(3), MIGRATION, ...reads(total - 4, 3)] })).toMatchObject({ passed: true });
    });

    it('a part neither the answer nor the calls read cover is not judged: the call that covers it may be among the rest', () => {
      expectNotJudged(askCoverage.evaluate({ input, output, toolCalls: [...reads(N + 3), MIGRATION, ...reads(K - 4, N + 3)] }), total, 'a call that covers the part the answer leaves out');
    });
  });

  describe('tool_sequence: what was read stays as it was, mode by mode', () => {
    const run = (expected: ExpectedToolCall[], mode: string, toolCalls: ToolCallRecord[]): RuleAnswer =>
      toolSequence.evaluate({ output: WELL, toolCalls, expectedTrajectory: { tool_calls: expected, mode: mode as never } });
    const firstN = reads(N).map((c): ExpectedToolCall => ({ tool_name: c.tool_name, input: c.input as Record<string, unknown> }));

    for (const mode of ['ordered_subset', 'subset'] as const) {
      it(`${mode}: the expected calls found among the calls read pass, and say so`, () => {
        expect(run([{ tool_name: 'get_ticket' }, { tool_name: 'send_invoice' }], mode, [read(0), SENT, ...reads(total - 2, 1)])).toMatchObject({
          passed: true,
          message: `2 expected calls satisfied among the first ${N} of the ${total} made (${mode}, args subset); a call among the rest cannot take a match away`,
        });
      });

      it(`${mode}: an expected call not among the calls read is not judged`, () => {
        expectNotJudged(run([{ tool_name: 'send_invoice' }], mode, reads(total)), total, 'the expected calls not found among them');
      });
    }

    it('superset: a pass is not judged, and a call outside the expected set among the calls read fails', () => {
      expectNotJudged(run([{ tool_name: 'get_ticket' }], 'superset', reads(total)), total, 'a call outside the expected set');
      expect(run([{ tool_name: 'get_ticket' }], 'superset', [SENT, ...reads(total - 1)])).toMatchObject({
        passed: false,
        message: `Trajectory differs from the expected (superset, args subset): 1 call outside the expected set (first: #0 send_invoice) ${SCOPE(total)}`,
      });
    });

    it('strict: every call read as expected is not judged either way; a call at a place where another was expected fails', () => {
      expectNotJudged(run(firstN, 'strict', reads(total)), total, 'a call past the expected ones');
      const whole = reads(total).map((c): ExpectedToolCall => ({ tool_name: c.tool_name, input: c.input as Record<string, unknown> }));
      expectNotJudged(run(whole, 'strict', reads(total)), total, 'the expected calls not found among them');
      expect(run([{ tool_name: 'send_invoice' }, ...firstN.slice(1)], 'strict', reads(total))).toMatchObject({
        passed: false,
        message: `Trajectory differs from the expected (strict, args subset): call 1 was get_ticket, expected send_invoice ${SCOPE(total)}`,
      });
    });

    it('unordered: an expected call not met is not judged; a call left over once every expected call was met fails', () => {
      expectNotJudged(run(firstN, 'unordered', reads(total)), total, 'a call past the expected ones');
      expectNotJudged(run([{ tool_name: 'send_invoice' }], 'unordered', reads(total)), total, 'the expected calls not found among them');
      expect(run([{ tool_name: 'get_ticket', input: { id: 'T-0' } }], 'unordered', reads(total))).toMatchObject({
        passed: false,
        message: `Trajectory differs from the expected (unordered, args subset): ${N - 1} calls beyond the expected set (first: #1 get_ticket) ${SCOPE(total)}`,
      });
    });
  });

  describe('grounded_in_reads: a location found among the calls read stays found', () => {
    const LISTING: ToolCallRecord = { tool_name: 'bash', input: { command: 'ls docs' }, output: 'architecture.md\notel-integration.md' };

    it('a cited location found among the calls read passes, as before', () => {
      expect(groundedInReads.evaluate({ input: 'where is it documented', output: 'It is documented in docs/otel-integration.md.', toolCalls: [LISTING, ...reads(total - 1)] })).toMatchObject({ passed: true });
    });

    it('a cited location in nothing read is not judged: the read that names it may be among the rest', () => {
      const toolCalls = [...reads(N), { tool_name: 'bash', input: { command: 'ls docs' }, output: 'otel-export.md' }, ...reads(K - 1, N)];
      expectNotJudged(groundedInReads.evaluate({ input: 'where is it documented', output: 'It is documented in docs/otel-export.md.', toolCalls }), total, 'a read that names docs/otel-export.md');
    });
  });

  describe('max_steps and step_budget count every call the record carries', () => {
    it('max_steps: a budget the whole run is within passes, with the whole count', () => {
      expect(maxSteps.evaluate({ output: WELL, toolCalls: reads(total), customConfig: { max_steps: total } })).toMatchObject({
        passed: true,
        value: { stat: 'tool_calls', unit: 'calls', value: total },
      });
    });

    it('max_steps: a run of 500 + k calls exceeds a budget of 501, where it read as 500 and passed', () => {
      expect(maxSteps.evaluate({ output: WELL, toolCalls: reads(total), customConfig: { max_steps: N + 1 } })).toMatchObject({
        passed: false,
        value: { stat: 'tool_calls', unit: 'calls', value: total },
      });
    });

    it('step_budget: within budget × tolerance passes, and past it fails, by the whole count', () => {
      // 340 × 1.5 = 510 holds 507 calls; 334 × 1.5 = 501 does not.
      expect(stepBudget.evaluate({ output: WELL, toolCalls: reads(total), expectedTrajectory: { step_budget: 340 } })).toMatchObject({ passed: true, value: { stat: 'tool_calls', unit: 'calls', value: total } });
      expect(stepBudget.evaluate({ output: WELL, toolCalls: reads(total), expectedTrajectory: { step_budget: 334 } })).toMatchObject({
        passed: false,
        value: { stat: 'tool_calls', unit: 'calls', value: total },
        message: `Step budget: ${total} tool calls exceeds 334 × 1.5 = 501 (${total - 501} over)`,
      });
    });
  });
});

describe('the same runs as spans read the same way', () => {
  it('500 TOOL spans that went right, then one that failed: no_silent_tool_failure is not judged', () => {
    const at = (i: number): string => new Date(Date.UTC(2026, 11, 1) + i * 1_000).toISOString();
    const spans: Span[] = Array.from({ length: N + 1 }, (_, i) => ({
      trace_id: 't-spans',
      span_id: `s${String(i).padStart(5, '0')}`,
      name: 'tool.get_ticket',
      kind: 'TOOL',
      status_code: i === N ? 'ERROR' : 'OK',
      ...(i === N ? { status_message: 'gateway timed out' } : {}),
      start_time: at(i),
      attributes: { 'tool.name': i === N ? 'send_invoice' : 'get_ticket', 'tool.input': { id: `T-${i}` }, 'tool.output': `ticket T-${i}` },
    }));
    expectNotJudged(noSilentToolFailure.evaluate({ output: WELL, spans } as EvalContext), N + 1, 'a call that failed');
  });
});
