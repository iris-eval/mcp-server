/*
 * The trend's buckets, joined until each point holds enough to be a rate.
 *
 * The server buckets by the clock (an hour, six hours or a day), so a quiet
 * bucket can hold one evaluation, and one failure drew as a fall to 0%.
 * Neighbouring buckets are joined until a point holds EVALS_PER_POINT, and
 * what is left at the end joins the last point. Nothing is dropped: the
 * points hold every evaluation in the period.
 */
import type { EvalTrendPoint } from '../../api/types';

/** The fewest evaluations the Drift comparison offers a direction on (minimumPerWindow), and the fewest a point is drawn from. */
export const EVALS_PER_POINT = 10;

const HOUR = 3_600_000;

/** How wide the server's buckets are for a period (getEvalStatsTrend). */
function bucketWidth(period: string): number {
  return period === '24h' ? HOUR : period === '7d' ? 6 * HOUR : 24 * HOUR;
}

export interface TrendPoint {
  /** The middle of the time its evaluations came from, weighted by how many. */
  ts: Date;
  passRate: number;
  total: number;
}

export function trendPoints(trend: EvalTrendPoint[], period: string, since?: string, now: number = Date.now()): TrendPoint[] {
  const half = bucketWidth(period) / 2;
  const from = since === undefined ? -Infinity : new Date(since).getTime();
  const groups: Array<{ total: number; passed: number; weighted: number }> = [];
  let open = { total: 0, passed: 0, weighted: 0 };
  for (const b of trend) {
    if (b.evalCount === 0) continue;
    // The first bucket can start before the window, and the last can end after now.
    const middle = Math.min(now, Math.max(from, new Date(b.timestamp).getTime() + half));
    open.total += b.evalCount;
    open.passed += b.passed;
    open.weighted += middle * b.evalCount;
    if (open.total >= EVALS_PER_POINT) {
      groups.push(open);
      open = { total: 0, passed: 0, weighted: 0 };
    }
  }
  const last = groups[groups.length - 1];
  if (open.total > 0 && last) {
    last.total += open.total;
    last.passed += open.passed;
    last.weighted += open.weighted;
  }
  return groups.map((g) => ({ ts: new Date(g.weighted / g.total), passRate: g.passed / g.total, total: g.total }));
}
