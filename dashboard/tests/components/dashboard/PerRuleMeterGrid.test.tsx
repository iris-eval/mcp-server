/*
 * A rule that did not run is not drawn as a pass.
 *
 * The grid took "not in the failed list" for a pass, so `expected_coverage`,
 * which skipped on all 84 evaluations of a run with no expected output, was
 * drawn as a full green bar titled "84 firings, 100% pass", and the header
 * counted 84 × 25 "rule firings". A rule's rate is now over the evaluations it
 * ran on, from the server's count per rule, and one that ran on none reads
 * "not run". The count used to be made here from a list that stops at 200.
 */
import { describe, it, expect } from 'vitest';
import { render } from '@testing-library/react';
import { MemoryRouter } from 'react-router';
import { PerRuleMeterGrid, ruleOutcome, ruleStatsOf } from '../../../src/components/dashboard/charts/PerRuleMeterGrid';
import type { DecisionMoment, RuleBreakdown } from '../../../src/api/types';

function moment(i: number, snapshot: { failed?: string[]; passed?: string[]; skipped?: string[] }): DecisionMoment {
  const failed = snapshot.failed ?? [];
  const passed = snapshot.passed ?? [];
  const skipped = snapshot.skipped ?? [];
  return {
    id: `m-${i}`,
    traceId: `t-${i}`,
    agentName: 'support-bot',
    timestamp: new Date(Date.UTC(2026, 8, 1, 12, i)).toISOString(),
    verdict: failed.length > 0 ? 'fail' : 'pass',
    overallScore: 0.9,
    evalCount: 1,
    ruleSnapshot: { failed, passed, skipped, passedCount: passed.length, totalCount: failed.length + passed.length + skipped.length },
    significance: { kind: 'normal-pass', score: 0.1, label: 'Pass', reason: 'fixture' },
  };
}

// Three evaluated traces. no_pii ran on all three and fired once; expected_coverage skipped on all three; no_tool_loop was not in the evaluation at all.
const moments = [
  moment(0, { passed: ['no_pii', 'non_empty_output'], skipped: ['expected_coverage'] }),
  moment(1, { failed: ['no_pii'], passed: ['non_empty_output'], skipped: ['expected_coverage'] }),
  moment(2, { passed: ['no_pii', 'non_empty_output'], skipped: ['expected_coverage'] }),
];

const ran = (rule: string, totalRun: number, failCount: number): RuleBreakdown => ({
  rule,
  totalRun,
  failCount,
  passRate: totalRun > 0 ? (totalRun - failCount) / totalRun : 0,
});
// The server's counts over the same three evaluations.
const counted = [ran('no_pii', 3, 1), ran('non_empty_output', 3, 0)];

function grid(rules: RuleBreakdown[], evaluated: number, current: DecisionMoment[], doubled: RuleBreakdown[] = rules) {
  return render(
    <MemoryRouter>
      <PerRuleMeterGrid rules={rules} doubledRules={doubled} evaluated={evaluated} moments={current} periodStartIso="2026-09-01T00:00:00Z" periodLabel="24h" />
    </MemoryRouter>,
  );
}

describe('PerRuleMeterGrid', () => {
  it('a rule is failed, passed or not run on a moment, and only the first two are counted', () => {
    expect(ruleOutcome(moments[1], 'no_pii')).toBe('failed');
    expect(ruleOutcome(moments[0], 'no_pii')).toBe('passed');
    expect(ruleOutcome(moments[0], 'expected_coverage')).toBeNull();
    expect(ruleOutcome(moments[0], 'no_tool_loop')).toBeNull();
    // A moment from a server that sends no passed list counts nothing as a pass.
    const old = { ...moments[0], ruleSnapshot: { ...moments[0].ruleSnapshot, passed: undefined as unknown as string[] } };
    expect(ruleOutcome(old, 'no_pii')).toBeNull();
  });

  it('a rule that skipped on every evaluation reads "not run", with an empty bar', () => {
    const { container } = grid(counted, 3, moments);
    const skipped = container.querySelector('[data-rule-meter="expected_coverage"]')!;
    expect(skipped.getAttribute('data-rule-ran')).toBe('0');
    expect(skipped.getAttribute('data-rule-not-run')).toBe('3');
    expect(skipped.getAttribute('title')).toBe('expected_coverage: not run on any of 3 evals');
    expect(skipped.textContent).toContain('not run (3)');
    expect(skipped.textContent).not.toContain('100%');
    // A rule that was not in the evaluation at all reads the same way.
    expect(container.querySelector('[data-rule-meter="no_tool_loop"]')?.textContent).toContain('not run (3)');
  });

  it('a rule that ran reads its rate over the evaluations it ran on', () => {
    const { container } = grid(counted, 3, moments);
    const pii = container.querySelector('[data-rule-meter="no_pii"]')!;
    expect(pii.getAttribute('title')).toBe('no_pii: ran on 3 of 3 evals, 67% passed');
    expect(pii.textContent).toContain('67%');
    expect(container.querySelector('[data-rule-meter="non_empty_output"]')?.getAttribute('title')).toBe('non_empty_output: ran on 3 of 3 evals, 100% passed');
  });

  it('the header counts the checks that ran, and says how many did not', () => {
    const { container } = grid(counted, 3, moments);
    const header = container.querySelector('[data-rule-checks-run]')!;
    // no_pii and non_empty_output ran three times each.
    expect(header.getAttribute('data-rule-checks-run')).toBe('6');
    expect(Number(header.getAttribute('data-rule-checks-not-run'))).toBeGreaterThan(60);
    expect(header.textContent).toContain('6 rule checks run');
    expect(header.textContent).toContain('not run');
    expect(header.textContent).not.toContain('firings');
  });

  it('counts come from the server, so a period past the 200 moments a list returns is still whole', () => {
    const { container } = grid([ran('no_pii', 900, 90)], 1000, moments);
    expect(container.querySelector('[data-rule-meter="no_pii"]')?.getAttribute('title')).toBe('no_pii: ran on 900 of 1000 evals, 90% passed');
  });

  it('a drift is a difference in points, and is shown only with ten runs on both sides', () => {
    const now = [ran('no_pii', 20, 4)];
    // Doubled less this period: 20 runs and no failure before, so 100% then and 80% now.
    expect(ruleStatsOf(now, [ran('no_pii', 40, 4)], 20, []).get('no_pii')?.drift).toBeCloseTo(-0.2, 10);
    expect(ruleStatsOf(now, [ran('no_pii', 23, 4)], 20, []).get('no_pii')?.drift).toBeUndefined();
    const { container } = grid(now, 20, [], [ran('no_pii', 40, 4)]);
    expect(container.querySelector('[data-rule-meter="no_pii"]')?.textContent).toContain('-20 pts');
  });

  it('with no moments, it says there is no rule activity', () => {
    const { container } = grid([], 0, []);
    expect(container.textContent).toContain('No rule activity in 24h');
  });
});
