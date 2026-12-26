/*
 * A tool value is read as its texts once in an evaluation (steps.ts, StepReads).
 *
 * Whether a call failed, what a command reported, what grounds an answer and
 * what an ask's parts were done by each read a step's whole output or
 * arguments as their texts. Read by each reader alone, a command's output was
 * walked six times in one evaluation, five of them by those readers. The
 * engine now reads each once, beside the steps it derives, and hands the
 * reading to every rule; a rule run without the engine reads for itself.
 * Nothing is kept from one evaluation to the next, and nothing is found by
 * what a value holds.
 */
import { describe, expect, it } from 'vitest';
import { defaultConfig } from '../../../src/config/defaults.js';
import { EvalEngine } from '../../../src/eval/engine.js';
import { everyCallRecorded, newStepReads, stepReadsOf, toSteps } from '../../../src/eval/steps.js';
import { groundedInReads, noSilentToolFailure, GROUND_SCAN_CHARS_PER_CALL } from '../../../src/eval/rules/safety.js';
import { askCoverage } from '../../../src/eval/rules/completeness.js';
import { textsOf, TOOL_VALUE_CHARS } from '../../../src/eval/text/tool-values.js';
import type { EvalContext, EvalResult } from '../../../src/types/eval.js';
import type { Span, Step } from '../../../src/types/trace.js';

const engine = new EvalEngine(defaultConfig.eval.defaultThreshold, defaultConfig.eval.ruleThresholds, defaultConfig.eval);

/** An output whose `listing` counts how many times it is read. */
function countedOutput(text: string): { output: Record<string, unknown>; reads: () => number } {
  let reads = 0;
  const output: Record<string, unknown> = { name: 'listing' };
  Object.defineProperty(output, 'listing', {
    enumerable: true,
    get: () => {
      reads += 1;
      return text;
    },
  });
  return { output, reads: () => reads };
}

const step = (output: unknown, input?: unknown): Step => ({ index: 0, kind: 'tool', name: 'bash', source: 'tool_calls', status: 'unset', input, output });

describe('a step output read once in one evaluation', () => {
  it('the engine walks a tool output three times: its depth before any rule, one reading every whole reader shares, and the injection rule window', async () => {
    for (const tool of ['bash', 'read_file']) {
      const { output, reads } = countedOutput('src/telemetry/export.ts\nsrc/index.ts\n');
      const ctx = {
        input: 'Please (1) list the source files of the repository, and (2) tell me which module documents the OpenTelemetry export.',
        output: 'The export is documented in src/telemetry/export.ts, and all tests pass.',
        toolCalls: [{ tool_name: tool, input: tool === 'bash' ? { command: 'ls -R src' } : { path: 'src' }, output }],
      } as EvalContext;
      const r = await engine.evaluateAll(ctx);
      // The readers that share it all ran, and judged: ask_coverage reads the calls for a part of a two-part ask.
      for (const rule of ['no_silent_tool_failure', 'grounded_in_reads', 'ask_coverage']) expect(r.rule_results.find((x) => x.ruleName === rule)?.skipped, `${tool} ${rule}`).not.toBe(true);
      expect(reads(), tool).toBe(3);
      // A second evaluation of the same context reads it again: nothing is kept from one evaluation to the next.
      await engine.evaluateAll(ctx);
      expect(reads(), tool).toBe(6);
    }
  });

  it('each step is read once, and two steps that hold one value are read once each: a reading is found by its step, not by what it holds', () => {
    const { output, reads } = countedOutput('a\nb');
    const reading = newStepReads();
    const first = step(output);
    const second = step(output);
    expect(reading.output(first)).toEqual(textsOf(output));
    expect(reads()).toBe(2);
    expect(reading.output(first)).toBe(reading.output(first));
    expect(reads()).toBe(2);
    reading.output(second);
    expect(reads()).toBe(3);
    // Another evaluation's reading reads it again.
    newStepReads().output(first);
    expect(reads()).toBe(4);
  });

  it('a step given or returning nothing reads as null, and anything else as textsOf reads it', () => {
    const reading = newStepReads();
    expect(reading.output(step(undefined))).toBeNull();
    expect(reading.output(step(null))).toBeNull();
    expect(reading.input(step('x', undefined))).toBeNull();
    expect(reading.output(step(8080))).toEqual(textsOf(8080));
    const mcp = { content: [{ type: 'text', text: 'line one\nline two' }] };
    expect(reading.output(step(mcp))).toEqual(textsOf(mcp));
    expect(reading.input(step('x', { command: 'npm test' }))).toEqual(textsOf({ command: 'npm test' }));
  });

  it('a value that throws as it is read throws for each reader that asks, as it did when each read it alone', () => {
    const output = {};
    Object.defineProperty(output, 'body', { enumerable: true, get: () => { throw new Error('refused'); } });
    const reading = newStepReads();
    const s = step(output);
    expect(() => reading.output(s)).toThrow('refused');
    expect(() => reading.output(s)).toThrow('refused');
  });

  it("the rules read the evaluation's reading when it has one, and read for themselves without it", () => {
    const ctx = {
      input: 'Which file documents the OpenTelemetry export? Run the tests too.',
      output: 'It is documented in docs/otel-integration.md, and the tests pass.',
      toolCalls: [
        { tool_name: 'bash', input: { command: 'ls docs' }, output: { content: [{ type: 'text', text: 'api-reference.md\notel-integration.md' }] } },
        { tool_name: 'bash', input: { command: 'npm test' }, output: { stdout: ' Test Files  1 failed | 3 passed (4)' } },
      ],
    } as EvalContext;
    const steps = toSteps(ctx);
    const shared = { ...ctx, steps, stepReads: newStepReads() };
    for (const rule of [noSilentToolFailure, groundedInReads, askCoverage]) {
      expect(rule.evaluate(shared), rule.name).toEqual(rule.evaluate(ctx));
    }
    expect(stepReadsOf(shared)).toBe(shared.stepReads);
    expect(stepReadsOf(ctx)).not.toBe(stepReadsOf(ctx));
  });

  it('a caller cannot hand the engine a reading: the engine makes its own for each evaluation', async () => {
    const ctx = {
      input: 'Run the tests and tell me whether they pass.',
      output: 'All tests pass.',
      toolCalls: [{ tool_name: 'bash', input: { command: 'npm test' }, output: { stdout: ' Test Files  1 failed | 3 passed (4)' } }],
    } as EvalContext;
    const told = textsOf({ stdout: ' Test Files  4 passed (4)' });
    const handed = { ...ctx, stepReads: { output: () => told, input: () => null, toolSpans: () => [], spansRecorded: () => true } } as EvalContext;
    const r = await engine.evaluateAll(handed);
    expect(r.rule_results.find((x) => x.ruleName === 'no_silent_tool_failure')?.passed).toBe(false);
    // The words name each evaluation of a run judged from text by its own id (the other_runs line): which evaluation is which, not what is said of it.
    const said = (e: EvalResult): unknown => JSON.parse(JSON.stringify(e.verdict).split(e.id).join('<evaluation id>'));
    expect(said(r)).toEqual(said(await engine.evaluateAll(ctx)));
  });

  it('grounded_in_reads reads an output to the characters the shared reading reads', () => {
    expect(GROUND_SCAN_CHARS_PER_CALL).toBe(TOOL_VALUE_CHARS);
  });
});

describe('whether every call recorded its result is read again in each evaluation', () => {
  const t0 = Date.UTC(2026, 11, 1);
  const span = (i: number): Span => ({
    trace_id: 't',
    span_id: `s${i}`,
    name: 'tool.read_file',
    kind: 'TOOL',
    status_code: 'OK',
    start_time: new Date(t0 + i * 1000).toISOString(),
    attributes: { 'tool.name': 'read_file', 'tool.input': { path: `src/f${i}.ts` }, 'tool.output': `contents of f${i}` },
  });
  const attributesOf = (s: Span): Record<string, unknown> => s.attributes as Record<string, unknown>;

  it('a span list answered, a span edited in place so it lacks its result, and answered again: the second answer follows the edit', () => {
    const spans = [span(0), span(1), span(2)];
    // As a caller that reads it without the engine, and as two evaluations, each with its own reading.
    expect(everyCallRecorded({ spans })).toBe(true);
    expect(everyCallRecorded({ spans, stepReads: newStepReads() })).toBe(true);
    delete attributesOf(spans[1])['tool.output'];
    expect(everyCallRecorded({ spans })).toBe(false);
    expect(everyCallRecorded({ spans, stepReads: newStepReads() })).toBe(false);
    attributesOf(spans[1])['tool.output'] = 'contents of f1';
    expect(everyCallRecorded({ spans })).toBe(true);
  });

  it('through the engine, the evidence of a second evaluation follows the edit', async () => {
    // The engine reads a copy of the span list it makes for each evaluation (withoutNulls), so this holds whatever is kept per list.
    const spans = [span(0), span(1), span(2)];
    // A capture source that promises every call's result: the evidence says whether the record kept that promise.
    const ctx = { input: 'Read the three files.', output: 'I read the three files.', spans, recordedBy: 'harness', capture: { name: 'test-harness', complete: ['tool_outputs'] } } as EvalContext;
    const carried = async (c: EvalContext) => (await engine.evaluateAll(c)).provenance?.evidence?.carried;
    expect(await carried(ctx)).toContain('tool_outputs');
    delete attributesOf(spans[1])['tool.output'];
    expect(await carried(ctx)).not.toContain('tool_outputs');
    // The same as a fresh copy of the edited list.
    expect(await carried(ctx)).toEqual(await carried({ ...ctx, spans: spans.map((s) => ({ ...s, attributes: { ...s.attributes } })) }));
    attributesOf(spans[1])['tool.output'] = 'contents of f1';
    expect(await carried(ctx)).toContain('tool_outputs');
  });

  it("one evaluation's reading answers once for a list, and for another list as its own", () => {
    const spans = [span(0), span(1)];
    const other = [span(2)];
    delete attributesOf(other[0])['tool.output'];
    const reading = newStepReads();
    expect(everyCallRecorded({ spans, stepReads: reading })).toBe(true);
    expect(everyCallRecorded({ spans: other, stepReads: reading })).toBe(false);
    expect(everyCallRecorded({ spans, stepReads: reading })).toBe(true);
    // Within one evaluation the answer read earlier stands: the spans are read once.
    delete attributesOf(spans[0])['tool.output'];
    expect(reading.spansRecorded(spans)).toBe(true);
  });
});
