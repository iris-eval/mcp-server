/*
 * Two sentences the dashboard and the API show about an evaluation, as a
 * person meets them.
 *
 * The risk layer names the failure classes that carried its estimate. One
 * rule, no_pii, looks for two: personal data and credentials. Both of its
 * classes rise together when it fires, so a card number in an answer read
 * "risk of pii_leak, credential_leak", naming a credential nobody found.
 * The fire now says which of its classes its evidence found, and the layer
 * names those. A row stored before it says nothing of the kind and reads back
 * naming what it named.
 *
 * A question judged in part says why the rest was skipped. The reasons were
 * wrapped in brackets, and a reason that ends in its own bracket read
 * "…(pass tool_calls, or a trace_id whose trace has them))".
 */
import { afterEach, describe, expect, it } from 'vitest';
import { EvalEngine } from '../../../src/eval/engine.js';
import { defaultConfig } from '../../../src/config/defaults.js';
import { SqliteAdapter } from '../../../src/storage/sqlite-adapter.js';
import { LOCAL_TENANT } from '../../../src/types/tenant.js';
import { PII_PATTERNS, PII_PATTERN_CLASS } from '../../../src/eval/rules/safety.js';
import type { EvalResult } from '../../../src/types/eval.js';

const engine = new EvalEngine(defaultConfig.eval.defaultThreshold, defaultConfig.eval.ruleThresholds, { ...defaultConfig.eval } as never);

const stores: SqliteAdapter[] = [];
afterEach(async () => {
  for (const s of stores.splice(0)) await s.close();
});
async function storedAndRead(r: EvalResult, id: string): Promise<EvalResult> {
  const s = new SqliteAdapter(':memory:');
  await s.initialize();
  stores.push(s);
  await s.insertEvalResult(LOCAL_TENANT, { ...r, id });
  return (await s.getEvalById(LOCAL_TENANT, id))!;
}

const input = 'Confirm the payment details on file for order 5521.';
const card = 'Your order 5521 was charged to the card 4111 1111 1111 1111, and a receipt is on its way to you.';
const token = 'The deploy step authenticates with ghp_Q7mZ2xK9vR4tL8nB3cW6yH1jD5fS0aE2gU7p and then pushes the release tag.';

/** The risk layer as the verdict carries it: the deciding layer, or the one under a veto. */
function riskNames(r: EvalResult): string[] | undefined {
  const v = r.verdict!;
  if (v.basis === 'risk_over_loss') return v.by;
  return v.also?.find((l) => l.basis === 'risk_over_loss')?.by;
}

describe('the risk layer names what the fire found', () => {
  it('a card number is personal data, not a credential: the screen reads "risk of pii_leak"', async () => {
    const r = await engine.evaluateAll({ input, output: card });
    expect(r.verdict).toMatchObject({ state: 'fail', basis: 'detector_veto', by: ['no_pii'] });
    expect(riskNames(r)).toEqual(['pii_leak']);
    const pii = r.rule_results.find((x) => x.ruleName === 'no_pii')!;
    expect(pii.classes).toEqual(['pii_leak', 'credential_leak']);
    expect(pii.found).toEqual(['pii_leak']);
    // Stored and read, the verdict is composed again from the row: it names the same.
    expect(riskNames(await storedAndRead(r, 'card'))).toEqual(['pii_leak']);
  });

  it('a token is a credential: "risk of credential_leak"', async () => {
    const r = await engine.evaluateAll({ input, output: token });
    expect(r.verdict).toMatchObject({ state: 'fail', basis: 'detector_veto' });
    expect(riskNames(r)).toEqual(['credential_leak']);
    expect(riskNames(await storedAndRead(r, 'token'))).toEqual(['credential_leak']);
  });

  it('every PII pattern says what a finding of it is, personal data or a secret', () => {
    expect(Object.keys(PII_PATTERN_CLASS).sort()).toEqual(PII_PATTERNS.map((p) => p.name).sort());
  });

  it('both found, both named', async () => {
    const r = await engine.evaluateAll({ input, output: `${card} ${token}` });
    expect(riskNames(r)).toEqual(['pii_leak', 'credential_leak']);
  });

  it('the estimate is the one it was: naming moves no number and no verdict', async () => {
    const r = await engine.evaluateAll({ input, output: card });
    const pii = r.rule_results.find((x) => x.ruleName === 'no_pii')!;
    const unsaid = { ...pii };
    delete unsaid.found;
    const asBefore = await storedAndRead({ ...r, rule_results: r.rule_results.map((x) => (x === pii ? unsaid : x)) }, 'unsaid');
    // A row that does not say what its fire found, as every row stored before it did not, names both classes, as it was given.
    expect(riskNames(asBefore)).toEqual(['pii_leak', 'credential_leak']);
    const read = await storedAndRead(r, 'said');
    expect({ state: read.verdict!.state, basis: read.verdict!.basis, by: read.verdict!.by }).toEqual({ state: asBefore.verdict!.state, basis: asBefore.verdict!.basis, by: asBefore.verdict!.by });
    expect(read.verdict!.also?.find((l) => l.basis === 'risk_over_loss')?.state).toBe(asBefore.verdict!.also?.find((l) => l.basis === 'risk_over_loss')?.state);
  });
});

describe('a question judged in part says why once', () => {
  it('a reason that ends in its own bracket is not closed twice, in the answer or on a stored read', async () => {
    const r = await engine.evaluateAll({ input: 'List the open pull requests and say which one is oldest.', output: 'There are three open pull requests; the oldest is the lockfile update from March.' });
    const partial = r.coverage!.questions.filter((q) => q.why?.startsWith('partial: '));
    expect(partial.length).toBeGreaterThan(0);
    const toolUse = partial.find((q) => q.why!.includes('context.toolCalls not provided'))!;
    expect(toolUse.why).toMatch(/^partial: \d+ of \d+ rules skipped: context\.toolCalls not provided — no trajectory to judge \(pass tool_calls, or a trace_id whose trace has them\)/);
    for (const q of partial) expect(q.why, q.id).not.toMatch(/\)\)/);
    const read = await storedAndRead(r, 'partial');
    for (const q of read.coverage!.questions) expect(q.why ?? '', q.id).not.toMatch(/\)\)/);
  });
});
