/*
 * One window, one comparison, one way of writing a change.
 *
 * Health and Drift each worked out "this period against the one before it"
 * from lists of their own, and printed +141% and +182% for one week's cost;
 * a change of nothing read "+0%" on a tile and "— 0%" on the gauge beside it.
 */
import { describe, it, expect } from 'vitest';
import { comparePeriods, priorRuleCounts } from '../../src/utils/periodComparison';
import { countChange, drawChange, percentChange, pointsChange } from '../../src/utils/delta';
import { newestOf } from '../../src/utils/windowRead';
import { periodWindow } from '../../src/hooks/usePeriodWindow';
import type { DecisionMoment, EvalStats } from '../../src/api/types';

const stats = (totalEvals: number, passed: number, totalCost: number): EvalStats => ({
  passRate: totalEvals > 0 ? passed / totalEvals : 0,
  passed,
  avgScore: 0.9,
  totalEvals,
  safetyViolations: { pii: 0, injection: 0, hallucination: 0 },
  totalCost,
  agentCount: 1,
  period: '7d',
});

describe('comparePeriods', () => {
  it('takes the period before as the doubled window less this one', () => {
    // 50 evaluations before, 45 passed, $10; 100 now, 80 passed, $15.
    const change = comparePeriods(stats(100, 80, 15), stats(150, 125, 25));
    expect(change.passRate).toBeCloseTo(0.8 - 0.9, 10);
    expect(change.evals).toBeCloseTo(1, 10);
    expect(change.cost).toBeCloseTo(0.5, 10);
  });

  it('offers no change against a period that held nothing', () => {
    expect(comparePeriods(stats(100, 80, 15), stats(100, 80, 15))).toEqual({ passRate: undefined, evals: undefined, cost: undefined });
    expect(comparePeriods(stats(100, 80, 15), null)).toEqual({});
  });

  it('gives each rule its own runs and failures in the period before', () => {
    const row = (rule: string, totalRun: number, failCount: number) => ({ rule, totalRun, failCount, passRate: 0 });
    const before = priorRuleCounts([row('no_pii', 10, 2)], [row('no_pii', 25, 3), row('min_output_length', 4, 1)]);
    expect(before.get('no_pii')).toEqual({ ran: 15, failed: 1 });
    expect(before.get('min_output_length')).toEqual({ ran: 4, failed: 1 });
  });
});

describe('how a change is written and drawn', () => {
  it('writes a rate in points and an amount in percent', () => {
    expect(pointsChange(-0.04).label).toBe('-4 pts');
    expect(pointsChange(0.01).label).toBe('+1 pt');
    expect(percentChange(1.41).label).toBe('+141%');
    expect(countChange(2).label).toBe('+2');
  });

  it('writes nothing one way: no sign, no arrow, no colour, whichever side of zero it rounded from', () => {
    for (const delta of [0, 0.003, -0.003]) {
      expect(pointsChange(delta)).toEqual({ label: '0 pts', direction: 'flat' });
      expect(percentChange(delta)).toEqual({ label: '0%', direction: 'flat' });
    }
    expect(drawChange(pointsChange(0.003), 'good').fg).toBe(drawChange(pointsChange(-0.003), 'good').fg);
  });

  it('has nothing to write with nothing to compare', () => {
    expect(pointsChange(undefined)).toEqual({ label: '—', direction: null });
    expect(percentChange(Infinity)).toEqual({ label: '—', direction: null });
  });

  it('a rise is green only where a rise is good', () => {
    const up = countChange(1);
    expect(drawChange(up, 'good').fg).toBe('var(--eval-pass)');
    expect(drawChange(up, 'bad').fg).toBe('var(--eval-fail)');
    expect(drawChange(up, 'unjudged').fg).not.toMatch(/eval-(pass|fail)/);
  });
});

describe('the window a page reads', () => {
  it('rolls back from now, as the server does, and the period before ends where it starts', () => {
    const now = Date.UTC(2026, 8, 10, 15, 30, 42);
    expect(periodWindow('7d', now)).toEqual({ since: '2026-09-03T15:30:00.000Z', priorSince: '2026-08-27T15:30:00.000Z' });
  });

  it('says when a list is not the whole of it', () => {
    const moments = Array.from({ length: 3 }) as DecisionMoment[];
    expect(newestOf({ moments, total: 1234 })).toBe('newest 3 of 1,234 traces');
    expect(newestOf({ moments, total: 3 })).toBeNull();
    expect(newestOf(null)).toBeNull();
  });
});
