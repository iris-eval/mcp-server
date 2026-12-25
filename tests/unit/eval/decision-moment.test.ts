import { describe, it, expect } from 'vitest';
import { deriveMoment, deriveMomentDetail, historyBefore } from '../../../src/eval/decision-moment.js';
import { MOMENT_SIGNIFICANCE_KINDS } from '../../../src/types/decision-moment.js';
import type { Trace } from '../../../src/types/trace.js';
import type { EvalResult } from '../../../src/types/eval.js';

function makeTrace(overrides: Partial<Trace> = {}): Trace {
  return {
    trace_id: 'trace-1',
    agent_name: 'test-agent',
    timestamp: '2026-04-22T20:00:00.000Z',
    input: 'Hello',
    output: 'Hi there',
    cost_usd: 0.001,
    latency_ms: 250,
    ...overrides,
  };
}

function makeEval(overrides: Partial<EvalResult> = {}): EvalResult {
  return {
    id: 'eval-1',
    trace_id: 'trace-1',
    eval_type: 'safety',
    output_text: 'Hi there',
    score: 1,
    passed: true,
    rule_results: [],
    ...overrides,
  };
}

describe('deriveMoment', () => {
  it('returns unevaluated verdict when no evals exist', () => {
    const m = deriveMoment(makeTrace(), []);
    expect(m.verdict).toBe('unevaluated');
    expect(m.evalCount).toBe(0);
    // Nothing judged is its own kind, never a pass.
    expect(m.significance.kind).toBe('unevaluated');
    expect(m.significance.label).toBe('No verdict');
  });

  it('returns pass verdict when all rules pass', () => {
    const m = deriveMoment(makeTrace(), [
      makeEval({
        rule_results: [
          { ruleName: 'no_pii', passed: true, score: 1, message: 'No PII detected' },
          { ruleName: 'min_output_length', passed: true, score: 1, message: 'OK' },
        ],
      }),
    ]);
    expect(m.verdict).toBe('pass');
    expect(m.ruleSnapshot.passedCount).toBe(2);
    expect(m.ruleSnapshot.failed).toEqual([]);
    expect(m.significance.kind).toBe('normal-pass');
  });

  it('elevates safety-rule failure to safety-violation significance', () => {
    const m = deriveMoment(makeTrace(), [
      makeEval({
        passed: false,
        rule_results: [
          { ruleName: 'no_pii', passed: false, score: 0, message: 'SSN detected' },
        ],
      }),
    ]);
    expect(m.significance.kind).toBe('safety-violation');
    expect(m.significance.score).toBe(1.0);
    expect(m.significance.label).toContain('no_pii');
    expect(m.verdict).toBe('fail');
    // What was found, in the rule's words, and no kind of failure that was not.
    expect(m.significance.reason).toBe('1 safety rule failed. no_pii: SSN detected. Read the output before it ships.');
  });

  it('a pass over a rule that failed names it, and does not say every rule passed', () => {
    const row = (ruleName: string, passed: boolean) => ({ ruleName, passed, score: passed ? 1 : 0, message: ruleName });
    const reason = (rows: Array<ReturnType<typeof row>>) => deriveMoment(makeTrace(), [makeEval({ rule_results: rows })]).significance.reason;
    expect(reason([row('min_output_length', true), row('cost_under_threshold', false)])).toBe('1 of the 2 rules that ran failed and did not decide the verdict: cost_under_threshold.');
    expect(reason([row('min_output_length', true), row('non_empty_output', true)])).toBe('All 2 rules that ran passed.');
  });

  it('a critical rule of another bundle is not called a safety rule, and two are two', () => {
    const failing = (ruleName: string, message: string) => ({ ruleName, passed: false, score: 0, message, role: 'veto' as const });
    const reason = (names: Array<[string, string]>) => deriveMoment(makeTrace(), [makeEval({ passed: false, rule_results: names.map(([n, m]) => failing(n, m)) })]).significance.reason;
    expect(reason([['my_disclaimer', 'Disclaimer missing']])).toBe('1 safety or critical rule failed. my_disclaimer: Disclaimer missing. Read the output before it ships.');
    expect(reason([['no_pii', 'SSN detected'], ['no_stub_output', 'TODO marker']])).toMatch(/^2 safety rules failed\./);
  });

  /** The agent's own baseline: thirty cheap prior traces, so a cost is judged against THIS agent. */
  const cheapHistory = () =>
    historyBefore(
      Array.from({ length: 30 }, (_, i) => ({ traceId: `prior-${i}`, timestamp: `2026-04-22T1${i % 9}:${String(i).padStart(2, '0')}:00.000Z`, failed: [], costUsd: 0.001 + (i % 4) * 0.0002 })),
      'trace-1',
      '2026-04-22T20:00:00.000Z',
    );

  it('classifies cost-spike when the trace cost is far above the agent\'s own baseline, and the reason names that baseline', () => {
    const m = deriveMoment(
      makeTrace({ cost_usd: 0.15 }),
      [
        makeEval({
          rule_results: [
            { ruleName: 'min_output_length', passed: true, score: 1, message: 'OK' },
          ],
        }),
      ],
      cheapHistory(),
    );
    expect(m.significance.kind).toBe('cost-spike');
    expect(m.significance.label).toContain('0.15');
    expect(m.significance.reason).toContain("this agent's own baseline");
    expect(m.significance.reason).not.toContain('per-trace threshold');
  });

  it('the same cost with no history is not a cost-spike: without a baseline the classifier says nothing about cost', () => {
    const m = deriveMoment(makeTrace({ cost_usd: 0.15 }), [makeEval({ rule_results: [{ ruleName: 'min_output_length', passed: true, score: 1, message: 'OK' }] })]);
    expect(m.significance.kind).toBe('normal-pass');
  });

  it('safety-violation outranks cost-spike', () => {
    const m = deriveMoment(
      makeTrace({ cost_usd: 0.5 }),
      [
        makeEval({
          passed: false,
          rule_results: [
            { ruleName: 'no_pii', passed: false, score: 0, message: 'SSN found' },
          ],
        }),
      ],
      cheapHistory(),
    );
    expect(m.significance.kind).toBe('safety-violation');
  });

  it('classifies rule-collision when failures span multiple eval_types', () => {
    const m = deriveMoment(makeTrace(), [
      makeEval({
        id: 'eval-completeness',
        eval_type: 'completeness',
        passed: false,
        rule_results: [
          { ruleName: 'min_output_length', passed: false, score: 0, message: 'Too short' },
        ],
      }),
      makeEval({
        id: 'eval-relevance',
        eval_type: 'relevance',
        passed: false,
        rule_results: [
          { ruleName: 'keyword_overlap', passed: false, score: 0, message: 'No overlap' },
        ],
      }),
    ]);
    expect(m.significance.kind).toBe('rule-collision');
    expect(m.significance.label).toContain('Multi-category');
    expect(m.ruleSnapshot.failed).toHaveLength(2);
  });

  it('one failed evaluation is a fail, whatever its rules did', () => {
    /*
     * "partial" used to mean "some rules failed inside one evaluation",
     * which from 0.10.0 contradicts the verdict that evaluation reached: a
     * rule can fail while the verdict passes, because a shipped default
     * only advises and weak evidence does not carry the risk past the loss
     * threshold. The moment shows the verdict; it does not compute a second.
     */
    const m = deriveMoment(makeTrace(), [
      makeEval({
        passed: false,
        rule_results: [
          { ruleName: 'min_output_length', passed: true, score: 1, message: 'OK' },
          { ruleName: 'sentence_count', passed: false, score: 0, message: 'Too few' },
        ],
      }),
    ]);
    expect(m.verdict).toBe('fail');
  });

  it('partial is what it says: two evaluations of one trace that disagree', () => {
    const m = deriveMoment(makeTrace(), [
      makeEval({ passed: true, rule_results: [{ ruleName: 'min_output_length', passed: true, score: 1, message: 'OK' }] }),
      makeEval({ passed: false, rule_results: [{ ruleName: 'sentence_count', passed: false, score: 0, message: 'Too few' }] }),
    ]);
    expect(m.verdict).toBe('partial');
  });

  it('counts skipped rules separately from passed and failed', () => {
    const m = deriveMoment(makeTrace(), [
      makeEval({
        rule_results: [
          { ruleName: 'min_output_length', passed: true, score: 1, message: 'OK' },
          {
            ruleName: 'keyword_overlap',
            passed: true,
            score: 1,
            message: 'No input',
            skipped: true,
            skipReason: 'context.input not provided',
          },
        ],
      }),
    ]);
    expect(m.ruleSnapshot.passedCount).toBe(1);
    expect(m.ruleSnapshot.skipped).toEqual(['keyword_overlap']);
    expect(m.ruleSnapshot.failed).toEqual([]);
  });
});

describe('an evaluation kept beside a trace is listed with it and never its verdict', () => {
  // evaluate_output with text of the caller's, the judge and the citation check
  // are stored with reference_trace_id and no trace_id (eval/of-record.ts).
  const beside = (overrides: Partial<EvalResult>): EvalResult => makeEval({ trace_id: undefined, reference_trace_id: 'trace-1', ...overrides });
  const leak = { ruleName: 'no_pii', passed: false, score: 0, message: 'A credential in the output', role: 'veto' as const };
  const failed = makeEval({ id: 'own', passed: false, score: 0, rule_results: [leak] });
  const clean = beside({ id: 'clean', passed: true, score: 1, rule_results: [{ ruleName: 'no_pii', passed: true, score: 1, message: 'No PII detected' }] });

  it('a failed trace stays failed with a passing evaluation beside it, its rules and score its own', () => {
    const m = deriveMoment(makeTrace(), [clean, failed]);
    expect(m.verdict).toBe('fail');
    expect(m.evalCount).toBe(1);
    expect(m.ruleSnapshot.failed).toEqual(['no_pii']);
    expect(m.ruleSnapshot.passedCount).toBe(0);
    expect(m.overallScore).toBe(0);
    expect(m.significance.kind).toBe('safety-violation');
  });

  it('a passing trace stays a pass with a failing judgment beside it', () => {
    const own = makeEval({ id: 'own', rule_results: [{ ruleName: 'min_output_length', passed: true, score: 1, message: 'OK' }] });
    const judge = beside({ id: 'judge', eval_type: 'custom', passed: false, score: 0.2, rule_results: [{ ruleName: 'llm_judge_accuracy', passed: false, score: 0.2, message: 'Judged inaccurate' }] });
    const m = deriveMoment(makeTrace(), [judge, own]);
    expect(m.verdict).toBe('pass');
    expect(m.ruleSnapshot.failed).toEqual([]);
    expect(m.significance.kind).toBe('normal-pass');
  });

  it('a trace with only evaluations beside it has no verdict of its own: none counted', () => {
    const m = deriveMoment(makeTrace(), [beside({ id: 'judge', passed: false, score: 0 })]);
    expect(m.verdict).toBe('unevaluated');
    expect(m.evalCount).toBe(0);
  });

  it('the detail still lists every evaluation, the one beside it included', () => {
    const d = deriveMomentDetail(makeTrace(), [clean, failed]);
    expect(d.verdict).toBe('fail');
    expect(d.evals.map((e) => e.id)).toEqual(['clean', 'own']);
  });
});

describe('deriveMomentDetail', () => {
  it('includes evals + tool_calls + spans', () => {
    const trace = makeTrace({
      tool_calls: [{ tool_name: 'search', input: 'q', output: 'r' }],
    });
    const evals = [
      makeEval({
        rule_results: [
          { ruleName: 'no_pii', passed: true, score: 1, message: 'No PII' },
        ],
      }),
    ];
    const spans = [
      {
        span_id: 's1',
        name: 'root',
        kind: 'INTERNAL' as const,
        start_time: '2026-04-22T20:00:00.000Z',
      },
    ];
    const detail = deriveMomentDetail(trace, evals, spans as never);
    expect(detail.evals).toHaveLength(1);
    expect(detail.evals[0].ruleResults[0].ruleName).toBe('no_pii');
    expect(detail.toolCalls?.[0].tool_name).toBe('search');
    expect(detail.spans?.[0].span_id).toBe('s1');
  });
});

/*
 * 0.14.0: the server stops dropping the stamp.
 *
 * Until 0.14.0 deriveMomentDetail remapped every rule result to six fields
 * — name, passed, score, message, skipped, skipReason — and the stamp the
 * engine has put on each rule since 0.9.0 (kind, role, evidence,
 * uncertainty, criticality with its source) was dropped before the screen,
 * along with the evaluation's verdict, coverage, interpretations and
 * provenance. And a trace nobody had judged was labelled `normal-pass`.
 */
describe('deriveMomentDetail carries the stamp whole', () => {
  const stamped = {
    ruleName: 'cost_under_threshold',
    passed: false,
    score: 0,
    message: 'over budget',
    kind: 'policy' as const,
    role: 'advisory' as const,
    question: 'within_budget' as const,
    critical: false,
    criticalSource: 'default' as const,
    evidence: [{ type: 'count' as const, stat: 'cost_usd', unit: 'usd', value: 1.33, threshold: 0.1, thresholdSource: 'default' as const }],
    uncertainty: { basis: 'measurement' },
  };
  const verdict = { state: 'pass' as const, passed: true, basis: 'clean' as const, by: [], risk: null };
  const coverage = { inputs: { output: true } as never, questions: [{ id: 'within_budget' as const, status: 'judged' as const, evaluated: 1, of: 1 }] };
  const interpretations = [{ severity: 'note' as const, addressee: 'operator' as const, rule: 'cost_under_threshold', text: 'advises at the default', configKey: 'eval.defaultsGate' }];
  const provenance = { irisVersion: '0.14.0', rulesetHash: 'r', configHash: 'c', thresholds: { default: 0.7 }, corpusVersion: 'x', composer: { defaultsGate: false, falsePassCost: 1, onCriticalSkipped: 'unknown' as const } };

  it('every field of a rule result and of the evaluation reaches the detail unchanged', () => {
    const evals = [makeEval({ rule_results: [stamped as never], verdict, coverage: coverage as never, interpretations, provenance: provenance as never, critical_skipped: ['no_pii'] })];
    const detail = deriveMomentDetail(makeTrace(), evals, []);
    expect(detail.evals[0].ruleResults[0]).toEqual(stamped);
    expect(detail.evals[0].verdict).toEqual(verdict);
    expect(detail.evals[0].coverage).toEqual(coverage);
    expect(detail.evals[0].interpretations).toEqual(interpretations);
    expect(detail.evals[0].provenance).toEqual(provenance);
    expect(detail.evals[0].criticalSkipped).toEqual(['no_pii']);
  });

  it('a trace nobody judged is `unevaluated`, never `normal-pass`', () => {
    const noEvals = deriveMoment(makeTrace(), []);
    expect(noEvals.verdict).toBe('unevaluated');
    expect(noEvals.significance.kind).toBe('unevaluated');
    expect(noEvals.significance.label).toBe('No verdict');
    const allSkipped = deriveMoment(makeTrace(), [makeEval({ rule_results: [{ ruleName: 'no_pii', passed: false, score: 0, message: 'no output', skipped: true, skipReason: 'no output' }] })]);
    expect(allSkipped.verdict).toBe('unevaluated');
    expect(allSkipped.significance.kind).toBe('unevaluated');
    expect(allSkipped.significance.reason).toMatch(/Not checked, which is not a pass/);
  });

  it('the one kind list carries every kind the type admits, including the new one', () => {
    expect(MOMENT_SIGNIFICANCE_KINDS).toContain('unevaluated');
    expect(new Set(MOMENT_SIGNIFICANCE_KINDS).size).toBe(MOMENT_SIGNIFICANCE_KINDS.length);
  });
});
