/*
 * A trend point is a rate over enough evaluations to be one. Six hours that
 * held a single failed evaluation drew as a fall to 0%.
 */
import { describe, it, expect } from 'vitest';
import { EVALS_PER_POINT, trendPoints } from '../../../src/components/dashboard/trendPoints';
import type { EvalTrendPoint } from '../../../src/api/types';

const HOUR = 3_600_000;
const start = Date.UTC(2026, 8, 1);
const bucket = (hours: number, evalCount: number, passed: number): EvalTrendPoint => ({
  timestamp: new Date(start + hours * HOUR).toISOString(),
  evalCount,
  passed,
  notChecked: 0,
  passRate: evalCount > 0 ? passed / evalCount : 0,
  avgScore: 0.9,
});

describe('trendPoints', () => {
  const trend = [bucket(0, 12, 12), bucket(6, 1, 0), bucket(12, 11, 10), bucket(18, 0, 0), bucket(24, 2, 1)];
  const points = trendPoints(trend, '7d', undefined, start + 100 * HOUR);

  it('joins a thin bucket to its neighbours instead of drawing it as a fall to 0%', () => {
    expect(points.every((p) => p.total >= EVALS_PER_POINT)).toBe(true);
    expect(Math.min(...points.map((p) => p.passRate))).toBeGreaterThan(0.7);
  });

  it('drops nothing: the points hold every evaluation of the period', () => {
    expect(points.reduce((n, p) => n + p.total, 0)).toBe(26);
    expect(points.map((p) => p.passRate * p.total).reduce((a, b) => a + b, 0)).toBeCloseTo(23, 10);
  });

  it('draws no point before the window starts or after now', () => {
    const since = new Date(start + 4 * HOUR).toISOString();
    const now = start + 13 * HOUR;
    for (const p of trendPoints([bucket(0, 10, 9), bucket(12, 10, 9)], '7d', since, now)) {
      expect(p.ts.getTime()).toBeGreaterThanOrEqual(start + 4 * HOUR);
      expect(p.ts.getTime()).toBeLessThanOrEqual(now);
    }
  });

  it('has no point to draw when the whole period holds fewer than one needs', () => {
    expect(trendPoints([bucket(0, 3, 0)], '7d')).toEqual([]);
  });
});
