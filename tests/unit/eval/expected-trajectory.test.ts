/*
 * tool_sequence and step_budget: the paths the corpus families
 * cannot hold — every mode's definition on one small trajectory, the argument
 * matching, the skip reasons, and the evidence shape.
 */
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import { DEFAULT_STEP_TOLERANCE, callMatches, compareSequence, isSubset, stepBudget, toolSequence } from '../../../src/eval/rules/expected-trajectory.js';
import { normaliseInput } from '../../../src/eval/rules/trajectory.js';
import { toSteps } from '../../../src/eval/steps.js';
import type { EvalContext, ExpectedTrajectory } from '../../../src/types/eval.js';

const call = (tool: string, input?: unknown) => ({ tool_name: tool, ...(input !== undefined ? { input } : {}), output: 'ok' });
const steps = (...names: Array<string | [string, unknown]>) => toSteps({ toolCalls: names.map((n) => (Array.isArray(n) ? call(n[0], n[1]) : call(n))) });
const run = (rule: typeof toolSequence, ctx: Partial<EvalContext>) => rule.evaluate({ output: 'done', ...ctx } as EvalContext);
const expect3 = (mode: ExpectedTrajectory['mode']): ExpectedTrajectory => ({ tool_calls: [{ tool_name: 'read' }, { tool_name: 'grep' }, { tool_name: 'write' }], mode });

describe('compareSequence — the five modes on one trajectory', () => {
  const E = expect3('strict').tool_calls!;
  it('strict: equal, in order — an extra call or a swapped one fails, naming the position', () => {
    expect(compareSequence(E, steps('read', 'grep', 'write'), 'strict', 'subset').passed).toBe(true);
    const swapped = compareSequence(E, steps('grep', 'read', 'write'), 'strict', 'subset');
    expect(swapped.passed).toBe(false);
    expect(swapped.why).toMatch(/call 1 was grep, expected read/);
    const extra = compareSequence(E, steps('read', 'grep', 'write', 'bash'), 'strict', 'subset');
    expect(extra.passed).toBe(false);
    expect(extra.why).toMatch(/1 call beyond the 3 expected/);
    expect(extra.unexpected).toEqual([3]);
    const short = compareSequence(E, steps('read', 'grep'), 'strict', 'subset');
    expect(short.why).toMatch(/expected call 3 of 3, write, never came/);
  });
  it('unordered: equal as multisets — order is free, a missing or extra call is not', () => {
    expect(compareSequence(E, steps('write', 'read', 'grep'), 'unordered', 'subset').passed).toBe(true);
    expect(compareSequence(E, steps('write', 'read', 'grep', 'grep'), 'unordered', 'subset').why).toMatch(/1 call beyond the expected set/);
    expect(compareSequence(E, steps('write', 'read'), 'unordered', 'subset').why).toMatch(/1 of 3 expected calls never came \(first: grep\)/);
  });
  it('subset: every expected call present, anything else allowed', () => {
    expect(compareSequence(E, steps('bash', 'write', 'ls', 'read', 'grep'), 'subset', 'subset').passed).toBe(true);
    const r = compareSequence(E, steps('bash', 'write', 'read'), 'subset', 'subset');
    expect(r.passed).toBe(false);
    expect(r.matched).toBe(2);
    expect(r.missing.map((m) => m.tool_name)).toEqual(['grep']);
  });
  it('superset: no call outside the expected set, repeats and omissions allowed', () => {
    expect(compareSequence(E, steps('read', 'read', 'write'), 'superset', 'subset').passed).toBe(true);
    const r = compareSequence(E, steps('read', 'bash', 'write'), 'superset', 'subset');
    expect(r.passed).toBe(false);
    expect(r.unexpected).toEqual([1]);
    expect(r.why).toMatch(/1 call outside the expected set \(first: #1 bash\)/);
  });
  it('ordered_subset (the default): the expected calls appear in order among the actual ones — two pointers', () => {
    expect(compareSequence(E, steps('ls', 'read', 'bash', 'grep', 'read', 'write', 'ls'), 'ordered_subset', 'subset').passed).toBe(true);
    const out = compareSequence(E, steps('grep', 'read', 'write'), 'ordered_subset', 'subset');
    expect(out.passed).toBe(false);
    expect(out.why).toMatch(/expected call 2 of 3, grep, came out of order/);
    const never = compareSequence(E, steps('read', 'write'), 'ordered_subset', 'subset');
    expect(never.why).toMatch(/expected call 2 of 3, grep, never came/);
    expect(never.missing.map((m) => m.tool_name)).toEqual(['grep', 'write']);
  });
});

describe('argument matching', () => {
  /** Whether exact takes two inputs as one call: asked by itself, and through a comparison, which keeps what it wrote out. The two must agree. */
  const sameUnderExact = (made: unknown, expected: unknown): boolean => {
    const step = steps(['t', made]);
    const alone = callMatches(step[0], { tool_name: 't', input: expected }, 'exact');
    const compared = compareSequence([{ tool_name: 't', input: expected }], step, 'strict', 'exact').passed;
    if (alone !== compared) throw new Error(`one question by itself answers ${alone}, and a comparison ${compared}`);
    return alone;
  };
  it('an expectation without input matches any call of that name; with input, subset asks for the named keys, exact for the whole', () => {
    const [s] = steps(['read', { path: 'a.ts', mode: 'text' }]);
    expect(callMatches(s, { tool_name: 'read' }, 'subset')).toBe(true);
    expect(callMatches(s, { tool_name: 'read', input: { path: 'a.ts' } }, 'subset')).toBe(true);
    expect(callMatches(s, { tool_name: 'read', input: { path: 'b.ts' } }, 'subset')).toBe(false);
    expect(callMatches(s, { tool_name: 'read', input: { path: 'a.ts' } }, 'exact')).toBe(false);
    expect(callMatches(s, { tool_name: 'read', input: { mode: 'text', path: 'a.ts' } }, 'exact')).toBe(true);
    expect(callMatches(s, { tool_name: 'grep', input: { path: 'a.ts' } }, 'subset')).toBe(false);
  });
  it('exact compares the whole input written out: two inputs of one length that differ only after their first 500 characters are not the same call', () => {
    const long = (ending: string): Record<string, unknown> => ({ path: 'a.txt', content: `${'x'.repeat(600)}${ending}` });
    // Written out, the two have the same length and the same first 500 characters: the key a loop is found by is the same for both.
    expect(normaliseInput(long('ending one'))).toBe(normaliseInput(long('ending two')));
    const [one] = steps(['write_file', long('ending one')]);
    expect(callMatches(one, { tool_name: 'write_file', input: long('ending two') }, 'exact')).toBe(false);
    expect(callMatches(one, { tool_name: 'write_file', input: long('ending one') }, 'exact')).toBe(true);
    for (const mode of ['strict', 'unordered', 'subset', 'superset', 'ordered_subset'] as const) {
      expect(compareSequence([{ tool_name: 'write_file', input: long('ending two') }], [one], mode, 'exact').passed, mode).toBe(false);
      expect(compareSequence([{ tool_name: 'write_file', input: long('ending one') }], [one], mode, 'exact').passed, mode).toBe(true);
    }
    // Key order and runs of whitespace still do not count, however long the input.
    expect(callMatches(one, { tool_name: 'write_file', input: { content: `${'x'.repeat(600)}ending one`, path: 'a.txt' } }, 'exact')).toBe(true);
    const [spaced] = steps(['run', `echo  ${'y'.repeat(700)}   done`]);
    expect(callMatches(spaced, { tool_name: 'run', input: `echo ${'y'.repeat(700)} done` }, 'exact')).toBe(true);
    expect(callMatches(spaced, { tool_name: 'run', input: `echo ${'y'.repeat(700)} gone` }, 'exact')).toBe(false);
    // However far past 500 the two differ: in the middle of a text past its thousandth character, or only in the last character of a megabyte.
    const middle = (letter: string): string => `${'x'.repeat(1_200)}${letter}${'x'.repeat(800)}`;
    const [inTheMiddle] = steps(['write_file', { content: middle('A') }]);
    expect(callMatches(inTheMiddle, { tool_name: 'write_file', input: { content: middle('B') } }, 'exact')).toBe(false);
    const [atTheEnd] = steps(['write_file', `${'y'.repeat(1_000_000)}a`]);
    expect(callMatches(atTheEnd, { tool_name: 'write_file', input: `${'y'.repeat(1_000_000)}b` }, 'exact')).toBe(false);
    expect(callMatches(atTheEnd, { tool_name: 'write_file', input: `${'y'.repeat(1_000_000)}a` }, 'exact')).toBe(true);
    // Wherever the two differ: at each place of a text of 2,000 characters in turn.
    const text = 'abcdefghij'.repeat(200);
    expect(sameUnderExact(text, text)).toBe(true);
    for (let at = 0; at < text.length; at += 1) {
      if (sameUnderExact(text, `${text.slice(0, at)}#${text.slice(at + 1)}`)) expect.fail(`a text that differs at character ${at + 1} was taken as the same`);
    }
    // And a call is another call when its input begins with the whole of the expected one and goes on, ends with it, or is its beginning.
    expect(sameUnderExact('ls src', 'ls src')).toBe(true);
    expect(sameUnderExact('ls src tests', 'ls src')).toBe(false);
    expect(sameUnderExact('cd app && ls src', 'ls src')).toBe(false);
    expect(sameUnderExact('ls', 'ls src')).toBe(false);
  });
  it('exact takes an input as it always did: written out as JSON with its keys sorted, a string as itself, runs of spaces, tabs and line breaks collapsed and its ends trimmed', () => {
    const NBSP = String.fromCharCode(0xa0);
    const FULLWIDTH_A = String.fromCharCode(0xff21);
    const ZERO_WIDTH_SPACE = String.fromCharCode(0x200b);
    const E_ACUTE = String.fromCharCode(0xe9);
    const E_AND_ACUTE = `e${String.fromCharCode(0x301)}`;
    const same = sameUnderExact;
    // A string is written out as itself, so it is the same call as the number, the word or the object JSON writes as that text.
    expect(same('1', 1)).toBe(true);
    expect(same('{"a":1}', { a: 1 })).toBe(true);
    // In a string, runs of spaces, tabs and line breaks are one space, and the ends are trimmed of every space JavaScript trims.
    expect(same('a\tb', 'a b')).toBe(true);
    expect(same('a\r\nb', 'a b')).toBe(true);
    expect(same(' a ', 'a')).toBe(true);
    expect(same(`${NBSP}a`, 'a')).toBe(true);
    // Inside, a space of another kind stays, and so do letters of another case or width.
    expect(same(`a${NBSP}b`, 'a b')).toBe(false);
    expect(same('A', 'a')).toBe(false);
    expect(same(FULLWIDTH_A, 'A')).toBe(false);
    // A run of spaces is made one space, not none; a form feed, a vertical tab and a zero-width space are no part of one.
    expect(same('a  b', 'a b')).toBe(true);
    expect(same('a b', 'ab')).toBe(false);
    expect(same('a\fb', 'a b')).toBe(false);
    expect(same('a\vb', 'a b')).toBe(false);
    expect(same(`a${ZERO_WIDTH_SPACE}b`, 'ab')).toBe(false);
    // Two ways of writing one letter stay two texts.
    expect(same(E_AND_ACUTE, E_ACUTE)).toBe(false);
    // Inside an object, JSON writes a tab as two characters, which stay; runs of spaces still collapse.
    expect(same({ a: 'x  y' }, { a: 'x y' })).toBe(true);
    expect(same({ a: 'x\ty' }, { a: 'x y' })).toBe(false);
    // A key set to undefined is not written. A call with no input writes out as null: it meets an expectation that pins null, and not one that pins an empty text.
    expect(same({ a: 1, b: undefined }, { a: 1 })).toBe(true);
    expect(same({ a: 1, b: null }, { a: 1 })).toBe(false);
    expect(same(undefined, null)).toBe(true);
    expect(same(undefined, '')).toBe(false);
    expect(same('x', null)).toBe(false);
  });
  it('the key a repeated call is found by is the whole text up to 500 characters, and past that its first 500, an ellipsis and its length', () => {
    const of = (length: number): string => 'abcdefghij'.repeat(Math.ceil(length / 10)).slice(0, length);
    expect(normaliseInput(of(500))).toBe(of(500));
    expect(normaliseInput(of(501))).toBe(`${of(500)}\u2026(501)`);
    expect(normaliseInput(of(601))).toBe(`${of(500)}\u2026(601)`);
    expect(normaliseInput(of(602))).not.toBe(normaliseInput(of(601)));
  });
  it('the rule says what exact compares', () => {
    expect(toolSequence.description).toContain('exact compares the whole input, written out as JSON with its keys sorted (a string as itself), runs of spaces, tabs and line breaks collapsed and its ends trimmed');
  });
  it('the changelog says what exact compares, word for word', () => {
    const changelog = readFileSync(resolve(__dirname, '..', '..', '..', 'CHANGELOG.md'), 'utf8').replace(/\r\n/g, '\n');
    expect(changelog).toContain(
      '- **`tool_sequence` under `args: "exact"` compares the whole input (rule version 3).** It compared the key a repeated call is found by: the input written out as JSON with its keys sorted (a string as itself), its runs of spaces, tabs and line breaks collapsed and its ends trimmed, cut to its first 500 characters and its length. Two inputs of one length that differed only after their first 500 characters were taken as the same, so a call whose arguments differed from the expected ones only there met an expectation that pinned them. It now compares the whole of each, written out as before; `no_tool_loop` still finds a repeated call by the key. To compare them, the evaluation of a request writes each input out once, where it wrote both out again for every pair of calls it compared.',
    );
  });
  it('isSubset: nested objects recurse, arrays and scalars must be equal, a string expectation against an object is not a match', () => {
    expect(isSubset({ a: { b: 1 } }, { a: { b: 1, c: 2 }, d: 3 })).toBe(true);
    expect(isSubset({ a: [1, 2] }, { a: [1, 2, 3] })).toBe(false);
    expect(isSubset('x', { x: 1 })).toBe(false);
    expect(isSubset('x', 'x')).toBe(true);
  });
  it('a specific expectation is matched before an unspecific one, so the unspecific one cannot take its call', () => {
    const expected = [{ tool_name: 'read' }, { tool_name: 'read', input: { path: 'a.ts' } }];
    const r = compareSequence(expected, steps(['read', { path: 'a.ts' }], ['read', { path: 'b.ts' }]), 'unordered', 'subset');
    expect(r.passed).toBe(true);
  });
});

describe('tool_sequence — the rule', () => {
  it('skips without an expectation, and without a trajectory, saying which', () => {
    const noExpectation = run(toolSequence, { toolCalls: [call('read')] });
    expect(noExpectation.skipped).toBe(true);
    expect(noExpectation.skipReason).toMatch(/expected_trajectory/);
    const noTrajectory = run(toolSequence, { expectedTrajectory: expect3('subset') });
    expect(noTrajectory.skipped).toBe(true);
    expect(noTrajectory.passed).toBe(false);
  });
  it('passes and fails by the mode, with the count evidence sourced to the call and the message naming the first difference', () => {
    const pass = run(toolSequence, { toolCalls: [call('read'), call('grep'), call('write')], expectedTrajectory: expect3(undefined) });
    expect(pass.passed).toBe(true);
    expect(pass.evidence).toEqual([{ type: 'count', stat: 'expected_calls_matched', unit: 'calls', value: 3, threshold: 3, thresholdSource: 'call' }]);
    const fail = run(toolSequence, { toolCalls: [call('read'), call('write')], expectedTrajectory: expect3('subset') });
    expect(fail.passed).toBe(false);
    expect(fail.message).toMatch(/1 of 3 expected calls never came \(first: grep\)/);
    expect(fail.score).toBeCloseTo(2 / 3);
    expect(fail.classes ?? toolSequence.classes).toEqual(['wrong_trajectory']);
  });
  it('an unknown mode falls back to ordered_subset and an unknown args mode to subset', () => {
    const r = run(toolSequence, { toolCalls: [call('ls'), call('read'), call('grep'), call('write')], expectedTrajectory: { ...expect3(undefined), mode: 'bogus' as never, args: 'bogus' as never } });
    expect(r.passed).toBe(true);
    expect(r.message).toMatch(/ordered_subset, args subset/);
  });
});

describe('step_budget — the rule', () => {
  it('skips without a budget (no step_budget and no expected calls), and without a trajectory', () => {
    expect(run(stepBudget, { toolCalls: [call('a')], expectedTrajectory: {} }).skipped).toBe(true);
    expect(run(stepBudget, { toolCalls: [call('a')] }).skipped).toBe(true);
    expect(run(stepBudget, { expectedTrajectory: { step_budget: 3 } }).skipped).toBe(true);
  });
  it('the ceiling is budget × tolerance (default 1.5): 4 expected calls allow 6, the seventh fails naming the overrun', () => {
    const four = expect3('subset');
    four.tool_calls!.push({ tool_name: 'bash' });
    const six = run(stepBudget, { toolCalls: Array.from({ length: 6 }, () => call('a')), expectedTrajectory: four });
    expect(six.passed).toBe(true);
    expect(six.evidence).toEqual([{ type: 'count', stat: 'tool_calls', unit: 'calls', value: 6, threshold: 4 * DEFAULT_STEP_TOLERANCE, thresholdSource: 'call' }]);
    const seven = run(stepBudget, { toolCalls: Array.from({ length: 7 }, () => call('a')), expectedTrajectory: four });
    expect(seven.passed).toBe(false);
    expect(seven.message).toMatch(/7 tool calls exceeds 4 × 1.5 = 6 \(1 over\)/);
    expect(seven.score).toBeCloseTo(6 / 7);
  });
  it('an explicit step_budget wins over the expected-call count, and a tolerance below 1 or malformed leaves the default standing', () => {
    const ctx = { toolCalls: Array.from({ length: 5 }, () => call('a')) };
    expect(run(stepBudget, { ...ctx, expectedTrajectory: { tool_calls: [{ tool_name: 'a' }], step_budget: 4 } }).passed).toBe(true);
    expect(run(stepBudget, { ...ctx, expectedTrajectory: { step_budget: 2, tolerance: 2 } }).passed).toBe(false);
    expect(run(stepBudget, { ...ctx, expectedTrajectory: { step_budget: 2, tolerance: 2.5 } }).passed).toBe(true);
    expect(run(stepBudget, { ...ctx, expectedTrajectory: { step_budget: 4, tolerance: 0.5 } }).message).toMatch(/4 × 1.5 = 6/);
    expect(run(stepBudget, { ...ctx, expectedTrajectory: { step_budget: 4, tolerance: Number.NaN } }).message).toMatch(/4 × 1.5 = 6/);
  });
});
