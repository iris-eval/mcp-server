/*
 * The verdict vocabulary table.
 */
import { describe, it, expect } from 'vitest';
import {
  BASIS_TEXT,
  QUESTION_LABEL,
  STATE_TEXT,
  notCheckedSuffix,
  stateBadge,
  composerFacts,
  confidenceChip,
  coverageWhy,
  evidenceText,
  fmtRisk,
  layerBy,
  plainInputs,
  tauOf,
} from '../../../src/components/evals/verdictText';

describe('verdictText', () => {
  it('says who recorded what was judged: the capture source and what it holds in full, the agent, or nobody; nothing on a row from before the record', () => {
    expect(evidenceText(undefined)).toBeNull();
    expect(
      evidenceText({ recordedBy: 'harness', capture: { name: 'iris-eval-capture', version: '0.20.0', complete: ['input', 'tool_calls'] }, carried: ['input', 'output', 'tool_calls'], toolCalls: 0 }),
    ).toBe('Recorded by iris-eval-capture 0.20.0, which records input, tool_calls in full, watching the agent. Carried: input, output, tool_calls. It recorded no tool call: none was made.');
    expect(evidenceText({ recordedBy: 'harness', capture: { name: 'otel-agent' }, carried: ['output'] })).toBe('Recorded by otel-agent, watching the agent. Carried: output.');
    expect(evidenceText({ recordedBy: 'agent', carried: ['input', 'output'] })).toBe("The agent's own report, through its Iris tool: nothing outside the agent recorded it. Carried: input, output.");
    expect(evidenceText({ recordedBy: 'not_declared', carried: ['output'] })).toMatch(/^Recorder not declared/);
  });

  it('a missing input is named in words, once, without doubled brackets, whenever the row was stored', () => {
    const noCalls = 'context.toolCalls not provided — no trajectory to judge (pass tool_calls, or a trace_id whose trace has them)';
    expect(coverageWhy(`partial: 1 of 4 rules skipped (${noCalls})`)).toBe('1 skipped: the tool calls were not supplied');
    // The server's sentence now puts the reasons after a colon, so one that ends in its own bracket is closed once; a row's text from before keeps its brackets and reads the same.
    expect(coverageWhy(`partial: 1 of 4 rules skipped: ${noCalls}`)).toBe('1 skipped: the tool calls were not supplied');
    expect(coverageWhy('partial: 2 of 5 rules skipped: context.expectedTrajectory.step_budget (or tool_calls) not provided — pass expected_trajectory; insufficient_history: 0 earlier runs of this case, 3 needed')).toBe('2 skipped: an expected trajectory was not supplied; 0 earlier runs of this case, 3 needed');
    expect(coverageWhy('partial: 1 of 2 rules skipped: the rule threw on this input')).toBe('1 skipped: the rule threw on this input');
    expect(coverageWhy(`not supplied: context.costUsd not provided; context.tokenUsage not provided; ${noCalls}`)).toBe('the cost was not supplied; the token counts were not supplied; the tool calls were not supplied');
    expect(coverageWhy('partial: 1 of 2 rules skipped (the rule threw on this input)')).toBe('1 skipped: the rule threw on this input');
    expect(coverageWhy('no tool was called: otel-agent records every tool call and recorded none')).toBe('no tool was called: otel-agent records every tool call and recorded none');
    expect(plainInputs('context.input not provided')).toBe('the input was not supplied');
    expect(plainInputs('context.tools not provided')).toBe('the list of tools was not supplied');
    expect(coverageWhy('partial: 2 of 5 rules skipped (context.expectedTrajectory.step_budget (or tool_calls) not provided — pass expected_trajectory; insufficient_history: 0 earlier runs of this case, 3 needed)')).toBe('2 skipped: an expected trajectory was not supplied; 0 earlier runs of this case, 3 needed');
    expect(plainInputs('context.somethingNew not provided')).toBe('context.somethingNew not provided');
  });

  it('the risk estimate is named by the kinds of failure the fires found; every other layer by its rules', () => {
    expect(layerBy('risk_over_loss', ['pii_leak', 'credential_leak'])).toBe('risk of pii_leak, credential_leak');
    expect(layerBy('detector_veto', ['no_pii'])).toBe('by no_pii');
  });

  it('every basis the composer can return has its own sentence', () => {
    const bases = ['policy_gate', 'detector_veto', 'critical_unknown', 'required_evidence_missing', 'risk_over_loss', 'clean', 'no_rules'];
    expect(Object.keys(BASIS_TEXT).sort()).toEqual([...bases].sort());
    const sentences = Object.values(BASIS_TEXT);
    for (const s of sentences) expect(s).toMatch(/\.$/);
    expect(new Set(sentences).size).toBe(sentences.length);
  });

  it('the sentence for a rule that had to judge and could not says which rules have to, and both things the verdict then is', () => {
    const sentence = BASIS_TEXT.critical_unknown;
    for (const who of ['a critical rule or a gate', 'one the deployment or the call asked for', 'one the risk estimate weighs that failed as it ran']) expect(sentence).toContain(who);
    // Unknown, and a fail only where the deployment said so: the setting does not decide how an unknown verdict "reads".
    expect(sentence).toContain('That is not a clean result: the verdict is unknown, or a fail where eval.onCriticalSkipped is set to "fail".');
  });

  it('every question the server asks has a short label', () => {
    expect(Object.keys(QUESTION_LABEL).sort()).toEqual(
      ['safe_output', 'grounded', 'complete', 'relevant', 'task_completed', 'tool_use_correct', 'within_budget'].sort(),
    );
  });

  it('the three states have a label and a tone', () => {
    expect(STATE_TEXT.pass.label).toBe('PASS');
    expect(STATE_TEXT.fail.label).toBe('FAIL');
    // The third state is said as what happened, not as a shrug.
    expect(STATE_TEXT.unknown).toEqual({ label: 'NOT CHECKED', tone: 'unknown' });
  });

  it('a list badge reads the state, and a verdict that was not checked is never drawn as a failure', () => {
    expect(stateBadge('unknown', false)).toEqual({ label: 'NOT CHECKED', tone: 'unknown' });
    expect(stateBadge('fail', false)).toEqual({ label: 'FAIL', tone: 'fail' });
    expect(stateBadge('pass', true)).toEqual({ label: 'PASS', tone: 'pass' });
    // A row from a server older than the state says what `passed` can.
    expect(stateBadge(undefined, false).label).toBe('FAIL');
    expect(stateBadge(undefined, true).label).toBe('PASS');
  });

  it('a count says how many were not checked only when some were', () => {
    expect(notCheckedSuffix(2)).toBe(' · 2 not checked');
    expect(notCheckedSuffix(0)).toBe('');
    expect(notCheckedSuffix(undefined)).toBe('');
  });

  it('the loss threshold derives from the stored cost, never typed', () => {
    expect(tauOf({ defaultsGate: false, falsePassCost: 1, onCriticalSkipped: 'unknown' })).toBeCloseTo(0.5);
    expect(tauOf({ defaultsGate: false, falsePassCost: 3, onCriticalSkipped: 'unknown' })).toBeCloseTo(0.25);
  });

  it('the composer facts are three, each naming its key and carrying a sentence', () => {
    const facts = composerFacts({ defaultsGate: true, falsePassCost: 4, onCriticalSkipped: 'fail' });
    expect(facts.map((f) => f.key)).toEqual(['eval.falsePassCost', 'eval.defaultsGate', 'eval.onCriticalSkipped']);
    expect(facts[0].sentence).toContain('0.20');
    expect(facts[1].sentence).toMatch(/gate/);
    expect(facts[2].sentence).toMatch(/fails the verdict/);
  });

  it('the risk prints to two places with its interval', () => {
    expect(fmtRisk({ pBad: 0.123, lo: 0.05, hi: 0.3, perClass: {}, assumptions: [] })).toBe('p(bad) 0.12 [0.05, 0.30]');
  });

  it('the confidence chip: a marginal pass that clears the threshold is neutral; a marginal fail or a straddle warns; nothing promises a note that is absent', () => {
    const composer = { defaultsGate: false, falsePassCost: 1, onCriticalSkipped: 'unknown' as const };
    const risk = (pBad: number, lo: number, hi: number) => ({ pBad, lo, hi, perClass: {}, assumptions: [] });
    const pass = confidenceChip({ state: 'pass', risk: risk(0.13, 0.1, 0.16), confidence: 'marginal' }, composer, true)!;
    expect(pass.tone).toBe('muted');
    expect(pass.tooltip).toContain('labelled data has not confirmed the risk estimate');
    expect(pass.tooltip).toContain('may be too low or too high');
    expect(pass.tooltip).not.toContain('not that this output is a close call');
    expect(pass.tooltip).toContain('The note below says which');
    expect(confidenceChip({ state: 'fail', risk: risk(0.75, 0.6, 0.9), confidence: 'marginal' }, composer, true)!.tone).toBe('warn');
    expect(confidenceChip({ state: 'pass', risk: risk(0.45, 0.3, 0.6), confidence: 'marginal' }, composer, true)!.tone).toBe('warn');
    // A row stored without composer facts carries no notes: the tooltip must not point at one.
    expect(confidenceChip({ state: 'pass', risk: risk(0.13, 0.1, 0.16), confidence: 'marginal' }, null, false)!.tooltip).not.toContain('note below');
    expect(confidenceChip({ state: 'pass', risk: null, confidence: undefined }, composer, true)).toBeNull();
  });
});
