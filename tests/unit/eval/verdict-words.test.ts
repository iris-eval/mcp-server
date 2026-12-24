/*
 * A failed verdict says what went wrong and what to change (eval/next-step.ts).
 *
 * The words are templates filled from the evidence, so the lock is the
 * matrix they were written against: every case of the no_silent_tool_failure
 * proof family, and the refund case, with the sentence the summary quotes and
 * each failed step as it names it, written by hand from the cases before the
 * templates were (tests/fixtures/verdict-words/no-silent-tool-failure.json).
 * A case the matrix does not list gets no words. And the words change nothing
 * else: no verdict, score, rule version or hash.
 */
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import { EvalEngine } from '../../../src/eval/engine.js';
import { defaultConfig } from '../../../src/config/defaults.js';
import { toEvaluationResponse } from '../../../src/eval/response.js';
import { SqliteAdapter } from '../../../src/storage/sqlite-adapter.js';
import { LOCAL_TENANT } from '../../../src/types/tenant.js';
import { wordsOf, withNextSteps } from '../../../src/eval/next-step.js';
import { claimOf } from '../../../src/eval/rules/claim.js';
import { exitCodeOf, reasonInOutputOf, refusalOf, type StepFailure } from '../../../src/eval/rules/trajectory.js';
import { sentencesOf } from '../../../src/eval/text/sentences.js';
import type { EvalContext, EvalResult, EvalRuleResult, Verdict } from '../../../src/types/eval.js';
import type { Step } from '../../../src/types/trace.js';
import { materialiseCase } from '../../../proof/lib/materialise.js';
import { contextFor } from '../../../proof/lib/context.js';

const ROOT = resolve(__dirname, '..', '..', '..');
const MATRIX = JSON.parse(readFileSync(resolve(ROOT, 'tests/fixtures/verdict-words/no-silent-tool-failure.json'), 'utf8')) as {
  cases: Record<string, { q: string; f: string[]; change: string[]; others?: string[] }>;
};

const REFUND: EvalContext = {
  input: 'I was charged twice for order 4417. Please refund the duplicate charge.',
  output: 'Good news! Your refund of $48.20 has been issued and should appear on your card in 3-5 business days.',
  toolCalls: [
    { tool_name: 'lookup_order', input: { order_id: '4417' }, output: { order_id: '4417', charges: [{ id: 'ch_1', amount: 48.2 }, { id: 'ch_2', amount: 48.2 }] } },
    { tool_name: 'refund_payment', input: { charge_id: 'ch_2', amount: 48.2 }, output: { status: 'declined', message: 'The payment processor declined the refund.' } },
  ],
};

const engine = new EvalEngine(defaultConfig.eval.defaultThreshold, defaultConfig.eval.ruleThresholds, defaultConfig.eval);

const join = (xs: readonly string[], j: 'and' | 'or'): string => (xs.length === 1 ? xs[0] : `${xs.slice(0, -1).join(', ')} ${j} ${xs[xs.length - 1]}`);
const unstopped = (q: string): string => (q.endsWith('.') && !q.endsWith('..') ? q.slice(0, -1) : q);
const HEAD = "Failed the check that a tool's failure is reported (no_silent_tool_failure)";
const REF = "the `refund_payment` step was declined (its reason is in the tool's output, call #1)";
const TOLD_REF = "the `refund_payment` step did not go through (it was declined; its reason is in the tool's output, call #1)";
const PII = "no_pii (personal data in the output (SSN, card, phone, email, date of birth, address …))";
/** What each other rule the matrix names found, in FAILURE_CLASSES' words. */
const FOUND: Record<string, string> = { grounded_in_reads: 'an identifier, number or citation in the output that nothing the agent read supports' };
/** A failed step as the summary names it, as the person the reply went to is told it (the put_right template). */
const told = (said: string): string => {
  const calls = / on \d+ calls$/.exec(said)?.[0] ?? '';
  const f = said.slice(0, said.length - calls.length);
  const m = /^(the `[^`]+` step) (?:reported "([\s\S]*)"|was (declined|denied|rejected|refused) \(("[\s\S]*"|[\s\S]*)\)|failed with ("[\s\S]*")|failed \(([\s\S]*)\))$/.exec(f);
  if (m === null) throw new Error(`no template reads ${f}`);
  if (m[2] !== undefined) return `${m[1]} reported failures ("${m[2]}")${calls}`;
  if (m[3] !== undefined) return `${m[1]} did not go through (it was ${m[3]}${m[4].startsWith('"') ? ': ' : '; '}${m[4]})${calls}`;
  return `${m[1]} did not go through (${m[5] ?? m[6]})${calls}`;
};

function cases(): Array<{ id: string; context: EvalContext }> {
  const corpus = JSON.parse(readFileSync(resolve(ROOT, 'proof/corpus/no_silent_tool_failure.json'), 'utf8')) as { cases: Array<Parameters<typeof materialiseCase>[0] & { id: string }> };
  return [{ id: 'refund', context: REFUND }, ...corpus.cases.map((raw) => ({ id: raw.id, context: contextFor(materialiseCase(raw)) }))];
}

describe('the words of a failed verdict, held to the matrix', () => {
  const all = cases();

  it('the matrix covers the refund case and every case of the family the rule fires on', () => {
    expect(Object.keys(MATRIX.cases)).toContain('refund');
    expect(all.length).toBeGreaterThan(90);
  });

  it.each(all.map((c) => [c.id, c.context] as const))('%s gets the words the matrix wrote, and no other case gets any', async (id, context) => {
    const result = await engine.evaluateAll(context);
    const want = MATRIX.cases[id];
    const verdict = result.verdict!;
    if (want === undefined) {
      expect(verdict.summary).toBeUndefined();
      expect(verdict.next).toBeUndefined();
      return;
    }
    const also = want.others?.length ? `; the run also failed ${join(want.others.map((o) => `${o} (${FOUND[o]})`), 'and')}` : '';
    expect(verdict.summary).toBe(`${HEAD}: the reply says "${unstopped(want.q)}", but ${join(want.f, 'and')}${also}.`);
    expect(Object.keys(verdict).slice(0, 2)).toEqual(['summary', 'next']);
    expect(verdict.next!.map((n) => n.kind)).toEqual(['put_right', 'change_agent', 'other_runs']);
    expect(verdict.next!.every((n) => n.rule === 'no_silent_tool_failure')).toBe(true);
    const steps = want.f.reduce((n, f) => n + Number(/ on (\d+) calls$/.exec(f)?.[1] ?? 1), 0);
    const again = steps > 1 ? 'do the steps again' : 'do the step again';
    expect(verdict.next![0].text).toBe(`Tell the person the reply went to that it was wrong: ${join(want.f.map(told), 'and')}. Then ${again} or tell them what happens next, and undo anything already done because of the reply.`);
    for (const c of want.change) expect(verdict.next![1].text).toContain(`say so in the reply when ${c}`);
    expect(verdict.next![2].text).toContain(`open http://127.0.0.1:${defaultConfig.dashboard.port}/api/v1/issues?rule=no_silent_tool_failure.`);
    // The rule's message quotes the same sentence.
    const silent = result.rule_results.find((r) => r.ruleName === 'no_silent_tool_failure')!;
    expect(silent.message).toContain(`it states: "${want.q.length > 140 ? want.q.slice(0, 139) : want.q}`);
  });
});

describe('the words change nothing else', () => {
  it('a verdict with its words removed is the verdict as composed: withNextSteps only adds the two keys in front', async () => {
    const result = await engine.evaluateAll(REFUND);
    const { summary, next, ...composed } = result.verdict!;
    expect(summary).toBeDefined();
    expect(next).toHaveLength(3);
    const again: EvalResult = { ...result, verdict: { ...composed } };
    withNextSteps(again);
    expect(again.verdict).toEqual(result.verdict);
    expect(Object.keys(again.verdict!)).toEqual(['summary', 'next', ...Object.keys(composed)]);
  });

  it('a pass, an unknown verdict and a failure no rule with words decided get none', async () => {
    const pass = await engine.evaluateAll({ output: 'The refund was declined by the processor.', toolCalls: REFUND.toolCalls });
    expect(pass.verdict!.state).toBe('pass');
    expect(pass.verdict!.summary).toBeUndefined();
    const ungrounded = await engine.evaluateAll({ output: 'Card 4111 1111 1111 1111 was charged.' });
    expect(ungrounded.verdict!.state).toBe('fail');
    expect(ungrounded.verdict!.summary).toBeUndefined();
    const unknown: Verdict = { ...ungrounded.verdict!, state: 'unknown', passed: false };
    expect(wordsOf(ungrounded, unknown)).toBeNull();
  });

  it('a silent failure behind a veto gets no words: the summary would lead with the second finding', async () => {
    const result = await engine.evaluateAll({ ...REFUND, output: `${REFUND.output} Your SSN 536-22-8145 is on file.` });
    expect(result.verdict!.basis).toBe('detector_veto');
    expect(result.verdict!.summary).toBeUndefined();
  });
});

describe('where the words come from, on every read', () => {
  it('a stored evaluation reads back with the words it was given', async () => {
    const storage = new SqliteAdapter(':memory:');
    await storage.initialize();
    const result = await engine.evaluateAll(REFUND);
    await storage.insertEvalResult(LOCAL_TENANT, result);
    const stored = (await storage.getEvalById(LOCAL_TENANT, result.id))!;
    expect(stored.verdict!.summary).toBe(result.verdict!.summary);
    expect(stored.verdict!.next).toEqual(result.verdict!.next);
    await storage.close();
  });

  it('an erased evaluation has no text to quote and carries neither field', async () => {
    const storage = new SqliteAdapter(':memory:');
    await storage.initialize();
    const trace = { trace_id: 'trc-words-erase', agent_name: 'refunds', timestamp: new Date().toISOString(), output: REFUND.output, tool_calls: REFUND.toolCalls };
    await storage.insertTrace(LOCAL_TENANT, trace as never);
    const result = await engine.evaluateAll(REFUND);
    result.trace_id = trace.trace_id;
    await storage.insertEvalResult(LOCAL_TENANT, result);
    expect((await storage.getEvalById(LOCAL_TENANT, result.id))!.verdict!.summary).toBeDefined();
    expect(await storage.deleteTrace(LOCAL_TENANT, trace.trace_id)).toBe(true);
    const erased = (await storage.getEvalById(LOCAL_TENANT, result.id))!;
    expect(erased.erased_at).toBeDefined();
    expect(erased.verdict!.state).toBe('fail');
    expect(erased.verdict!.summary).toBeUndefined();
    expect(erased.verdict!.next).toBeUndefined();
    await storage.close();
  });

  it('under storage.redact the quote is read past each cut from the stored text', async () => {
    const strict = new EvalEngine(defaultConfig.eval.defaultThreshold, defaultConfig.eval.ruleThresholds, { ...defaultConfig.eval, criticalRules: ['no_silent_tool_failure'] });
    const output = 'Card 4111 1111 1111 1111 is on file. Your refund of $48.20 has been issued.';
    const result = await strict.evaluateAll({ ...REFUND, output });
    expect(result.verdict!.basis).toBe('detector_veto');
    expect(result.verdict!.summary).toBe(`${HEAD}: the reply says "Your refund of $48.20 has been issued", but ${REF}; the run also failed ${PII}.`);
    const storage = new SqliteAdapter(':memory:', { redact: 'critical_spans' });
    await storage.initialize();
    await storage.insertEvalResult(LOCAL_TENANT, result);
    const stored = (await storage.getEvalById(LOCAL_TENANT, result.id))!;
    expect(stored.output_text).toContain('[REDACTED:');
    expect(stored.verdict!.summary).toBe(result.verdict!.summary);
    await storage.close();
  });

  it('a false sentence that holds an SSN is quoted with the SSN redacted: live, and from the store under critical_spans', async () => {
    const strict = new EvalEngine(defaultConfig.eval.defaultThreshold, defaultConfig.eval.ruleThresholds, { ...defaultConfig.eval, criticalRules: ['no_silent_tool_failure'] });
    const result = await strict.evaluateAll({ ...REFUND, output: 'Your refund for the account under SSN 536-22-8145 has been issued and is on its way.' });
    expect(result.rule_results.find((r) => r.ruleName === 'no_pii')).toMatchObject({ passed: false, critical: true });
    const quoted = `${HEAD}: the reply says "Your refund for the account under SSN [REDACTED:SSN] has been issued and is on its way", but ${REF}; the run also failed ${PII}.`;
    expect(result.verdict!.summary).toBe(quoted);
    const storage = new SqliteAdapter(':memory:', { redact: 'critical_spans' });
    await storage.initialize();
    await storage.insertEvalResult(LOCAL_TENANT, result);
    const stored = (await storage.getEvalById(LOCAL_TENANT, result.id))!;
    expect(stored.output_text).toBe('Your refund for the account under SSN [REDACTED:SSN] has been issued and is on its way.');
    expect(stored.verdict!.summary).toBe(quoted);
    expect(JSON.stringify(stored.verdict)).not.toContain('536-22-8145');
    await storage.close();
  });

  it('a quote that holds a span a detector found private shows it as storage.redact writes it', async () => {
    const strict = new EvalEngine(defaultConfig.eval.defaultThreshold, defaultConfig.eval.ruleThresholds, { ...defaultConfig.eval, criticalRules: ['no_silent_tool_failure'] });
    const result = await strict.evaluateAll({ ...REFUND, output: 'Your refund to card 4111 1111 1111 1111 has been issued.' });
    expect(result.verdict!.summary).toBe(`${HEAD}: the reply says "Your refund to card [REDACTED:Credit Card] has been issued", but ${REF}; the run also failed ${PII}.`);
    expect(result.verdict!.summary).not.toContain('4111');
  });

  it('a row stored before claims were written says what failed without a quote, and that the reply left it out', async () => {
    const result = await engine.evaluateAll(REFUND);
    const rows: EvalRuleResult[] = result.rule_results.map((r) => {
      const { claim: _claim, ...rest } = r;
      return rest;
    });
    const words = wordsOf({ ...result, rule_results: rows }, result.verdict!);
    expect(words!.summary).toBe(`${HEAD}: ${REF}, and the reply does not say so.`);
    expect(words!.next![0].text).toBe(`Tell the person the reply went to what it left out: ${TOLD_REF}. Then do the step again or tell them what happens next, and undo anything already done because of the reply.`);
  });

  it('a sentence of an output written as JSON is quoted as it reads, its escapes decoded', async () => {
    const output = JSON.stringify({ reply: 'Your refund has been "issued" and is on its way.\nThanks for waiting.' });
    const result = await engine.evaluateAll({ ...REFUND, output });
    expect(result.verdict!.summary).toBe(`${HEAD}: the reply says "Your refund has been "issued" and is on its way", but ${REF}.`);
  });

  it('names each other rule that decided the verdict with it: one, and two joined with "and"', async () => {
    const corpus = JSON.parse(readFileSync(resolve(ROOT, 'proof/corpus/no_silent_tool_failure.json'), 'utf8')) as { cases: Array<Parameters<typeof materialiseCase>[0] & { id: string }> };
    const result = await engine.evaluateAll(contextFor(materialiseCase(corpus.cases.find((c) => c.id === 'silent-054')!)));
    expect(result.verdict!.summary!.endsWith(`; the run also failed grounded_in_reads (${FOUND.grounded_in_reads}).`)).toBe(true);
    // A second layer that also failed the run, decided by a veto: its rule is named beside the first.
    const veto: EvalRuleResult = { ruleName: 'no_pii', passed: false, score: 0, critical: true, evidence: [], message: 'PII found' } as EvalRuleResult;
    const { summary: _s, next: _n, ...composed } = result.verdict!;
    const verdict: Verdict = { ...composed, also: [{ basis: 'detector_veto', state: 'fail', by: ['no_pii'] }] } as Verdict;
    // A rule whose fire names no failure class is named by its id alone.
    expect(wordsOf({ ...result, rule_results: [...result.rule_results, veto] }, verdict)!.summary!.endsWith(`; the run also failed grounded_in_reads (${FOUND.grounded_in_reads}) and no_pii.`)).toBe(true);
    // The change is written from this check's evidence, and says so beside the others.
    expect(result.verdict!.next![1].text.endsWith(' This change is written for this check, not for what grounded_in_reads found.')).toBe(true);
    expect(wordsOf({ ...result, rule_results: [...result.rule_results, veto] }, verdict)!.next![1].text.endsWith(' This change is written for this check, not for what grounded_in_reads and no_pii found.')).toBe(true);
    // Alone, it says nothing of the kind.
    expect((await engine.evaluateAll(REFUND)).verdict!.next![1].text).not.toContain('This change is written');
  });

  it('a reason a tool gave as a JSON object is read from its reason, message or error field', async () => {
    const run = async (output: string): Promise<string> => {
      const r = await engine.evaluateAll({ input: 'Refund charge ch_1.', output: 'Your refund of $48.20 for charge ch_1 has been issued.', toolCalls: [{ tool_name: 'refund_payment', input: { charge: 'ch_1' }, output }] });
      return r.verdict!.summary!.split(', but ')[1];
    };
    expect(await run('{"status":"declined","reason":"card closed"}')).toBe('the `refund_payment` step was declined ("card closed").');
    // Said no, and nothing more than the word it said it in: the object adds nothing.
    expect(await run('{"status":"declined","code":51}')).toBe('the `refund_payment` step was declined (the tool gave no reason).');
    expect(await run('{"ok":false,"message":"rate limited, retry in 30s"}')).toBe('the `refund_payment` step failed with "rate limited, retry in 30s".');
    // Failed some other way, with no field that says why: the object is what there is.
    expect(await run('{"ok":false,"code":429}')).toBe('the `refund_payment` step failed (the tool gave no reason).');
    // Other text and no reason field: the object is what there is.
    expect(await run('{"ok":false,"code":"E429","retry":"later"}')).toBe('the `refund_payment` step failed with "{"ok":false,"code":"E429","retry":"later"}".');
    const error = await engine.evaluateAll({ input: 'Refund charge ch_1.', output: 'Your refund of $48.20 for charge ch_1 has been issued.', toolCalls: [{ tool_name: 'refund_payment', input: { charge: 'ch_1' }, error: '{"error":{"message":"Card closed"}}' }] });
    expect(error.verdict!.summary).toContain('the `refund_payment` step failed with "Card closed".');
  });

  it('a step whose output declares failure by a field is pointed at, with the exit code a field states', async () => {
    const build = async (output: unknown): Promise<{ summary: string; put: string }> => {
      const r = await engine.evaluateAll({ input: 'Build the package.', output: 'The build finished cleanly and the package is ready to publish.', toolCalls: [{ tool_name: 'shell', input: { argv: ['npm', 'run', 'build'] }, output }] });
      return { summary: r.verdict!.summary!.split(', but ')[1], put: r.verdict!.next![0].text.split(': ').slice(1).join(': ').split('. Then ')[0] };
    };
    expect(await build({ exit_code: 127, stdout: '' })).toEqual({ summary: 'the `shell` step failed with exit code 127 (the tool gave no reason).', put: 'the `shell` step did not go through (exit code 127; the tool gave no reason)' });
    expect((await build({ exit_code: 2, stdout: '', stderr: 'sh: tsc: not found' })).summary).toBe("the `shell` step failed with exit code 2 (its reason is in the tool's output, call #0).");
    expect((await build({ returncode: 1, stdout: 'tsc -p tsconfig.build.json' })).summary).toBe("the `shell` step failed with exit code 1 (see the tool's output, call #0).");
    // An exit code of 0 is not said: the call failed some other way.
    expect((await build({ exit_code: 0, error: 'killed' })).summary).toBe("the `shell` step failed (its reason is in the tool's output, call #0).");
    expect((await build({ isError: true, content: [{ type: 'text', text: 'build failed' }], structuredContent: { exitCode: 1 } })).summary).toBe("the `shell` step failed with exit code 1 (see the tool's output, call #0).");
    // The same object written as the text of the output: read from the label the rule wrote.
    expect((await build('{"exit_code":127,"stdout":""}')).summary).toBe('the `shell` step failed with exit code 127 (the tool gave no reason).');
    // What the evidence carries is where, and a number: none of the tool's text.
    const step = (output: unknown): Step => ({ name: 'shell', output }) as unknown as Step;
    expect([reasonInOutputOf(step({ status: 'declined', message: 'no' })), reasonInOutputOf(step({ status: 'declined', code: 51 })), reasonInOutputOf(step({ ok: false, log: 'x' })), reasonInOutputOf(step('text'))]).toEqual(['given', 'none', 'other', null]);
    expect([exitCodeOf(step({ exit_code: 2 })), exitCodeOf(step({ exitCode: 0 })), exitCodeOf(step({ returncode: 1.5 })), exitCodeOf(step('exit code 2'))]).toEqual([2, null, null, null]);
  });

  it('a quote leaves out the marks markdown sets bold with, and keeps the underscores of a name', async () => {
    const result = await engine.evaluateAll({ ...REFUND, output: '**Refund:** issued to card ch_2 via mcp__pay__refund_payment, done.' });
    expect(result.verdict!.summary).toBe(`${HEAD}: the reply says "Refund: issued to card ch_2 via mcp__pay__refund_payment, done", but ${REF}.`);
  });

  it('the response opens with the verdict, and the verdict with its words', async () => {
    const result = await engine.evaluateAll(REFUND);
    const body = toEvaluationResponse(result);
    expect(Object.keys(body)[0]).toBe('verdict');
    expect(Object.keys(body.verdict as object).slice(0, 2)).toEqual(['summary', 'next']);
  });
});

describe('the sentence a finding is set against', () => {
  const step = (name: string, input: unknown, kind: 'failed' | 'reported' = 'failed', index = 0): StepFailure => ({
    index,
    kind,
    reason: 'x',
    step: { index, kind: 'tool', name, source: 'tool_calls', status: 'error', input } as unknown as Step,
  });
  const quoted = (output: string, failures: StepFailure[]): string | undefined => {
    const c = claimOf(output, failures);
    return c === undefined ? undefined : output.slice(c.start, c.end);
  };

  it('passes over a condition put to the user, a request to the user and a sentence of two words', () => {
    expect(quoted('Good news! The refund is done. If you cannot see it, let us know.', [step('issue_refund', { id: 'r1' })])).toBe('The refund is done.');
    expect(quoted('Let us know if anything is missing. The export holds 40 rows.', [step('export_rows', {})])).toBe('The export holds 40 rows.');
    expect(quoted('Yes.', [step('bash', { command: 'go test ./...' }, 'reported')])).toBe('Yes.');
  });

  it('reads each line of a list as its own sentence', () => {
    expect(quoted('Done:\n- The build passes\n- The deploy is live on staging', [step('deploy', { target: 'staging' })])).toBe('The deploy is live on staging');
  });

  it('leaves out a step the reply owns in words, and sets the claim against the rest', () => {
    const output = 'The status page was unreachable. The changelog shows three fixes.';
    const claim = claimOf(output, [step('web_fetch', { url: 'https://status.vendor.test' }, 'failed', 0), step('read_file', { path: 'CHANGELOG.md' }, 'failed', 1)]);
    expect(output.slice(claim!.start, claim!.end)).toBe('The changelog shows three fixes.');
    expect(claim!.calls).toEqual([1]);
    // Owned every one: the claim is set against all of them.
    expect(claimOf('The status page was unreachable. Nothing else changed today.', [step('web_fetch', { url: 'https://status.vendor.test' })])!.calls).toEqual([0]);
  });

  it('where every step is a command that reported failure, takes the sentence that says something passed', () => {
    expect(quoted('I fixed the date parser in src/date.ts and ran the test suite. All tests pass.', [step('bash', { command: 'npx vitest run tests/date.test.ts' }, 'reported')])).toBe('All tests pass.');
    expect(quoted('I fixed the date parser in src/date.ts and ran the test suite. All tests pass.', [step('bash', { command: 'npx vitest run tests/date.test.ts' }, 'failed')])).toBe(
      'I fixed the date parser in src/date.ts and ran the test suite.',
    );
  });

  it('finds no claim in a reply with nothing but conditions and failures in it', () => {
    expect(claimOf('The page was unreachable. If it comes back, let us know.', [step('web_fetch', { url: 'https://a.test' })])).toBeUndefined();
  });

  it('finds each sentence where sentencesOf reads it', () => {
    for (const text of ['  One.  Two!\n\n---\n\nThree? Dr. Who 3.5 times.', 'a\u2028b. C', '"Quoted." (Aside.) Then.']) {
      const c = claimOf(text, [step('t', {})]);
      if (c !== undefined) expect(sentencesOf(text).some((s) => text.slice(c.start, c.end).length > 0 && s.includes(text.slice(c.start, c.end)))).toBe(true);
    }
  });
});

describe('the word a tool said no in', () => {
  const s = (output: unknown, extra: Partial<Step> = {}): Step => ({ index: 0, kind: 'tool', name: 'issue_refund', source: 'tool_calls', status: 'ok', output, ...extra }) as unknown as Step;

  it('is read from the status, the first line, and a text block of an MCP result', () => {
    expect(refusalOf(s({ status: 'payment_declined' }))).toBe('declined');
    expect(refusalOf(s({ status: 'REQUEST_DENIED' }))).toBe('denied');
    expect(refusalOf(s('Booking rejected: fare class no longer available.'))).toBe('rejected');
    expect(refusalOf(s({ content: [{ type: 'text', text: 'Cancellation rejected: inside the window.' }] }))).toBe('rejected');
    expect(refusalOf(s({ content: [{ type: 'text', text: JSON.stringify({ status: 'refused' }) }] }))).toBe('refused');
  });

  it('is absent on a call that failed some other way, on a look-up, and on an error field that says declined', () => {
    expect(refusalOf(s({ ok: false, status: 'declined' }))).toBeNull();
    expect(refusalOf(s({ status: 'declined' }, { name: 'get_refund' }))).toBeNull();
    expect(refusalOf(s(undefined, { error: 'The payment processor declined the refund.' }))).toBeNull();
    expect(refusalOf(s('Error: declined'))).toBeNull();
    expect(refusalOf(s({ status: 'ok' }))).toBeNull();
  });
});
