/*
 * This period against the one before it, from the server's counts.
 *
 * The server counts a window that ends now, so the period before is the
 * doubled window less this one. Health and Drift both read the comparison
 * here: two pages that each worked it out printed two cost changes for one
 * week.
 */
import type { EvalStats, RuleBreakdown } from '../api/types';
import { relativeChange } from './delta';

export interface PeriodComparison {
  /** Difference in pass rate, in [-1, 1]; undefined when either period holds no evaluation. */
  passRate?: number;
  /** Relative change in evaluations; undefined with none before. */
  evals?: number;
  /** Relative change in cost; undefined with no cost before. */
  cost?: number;
}

/** Of a window's evaluations, how many passed. A server older than the count sends the rate alone. */
export function passedOf(stats: EvalStats): number {
  return stats.passed ?? Math.round(stats.passRate * stats.totalEvals);
}

export function comparePeriods(current: EvalStats, doubled: EvalStats | null | undefined): PeriodComparison {
  if (!doubled) return {};
  const priorEvals = Math.max(0, doubled.totalEvals - current.totalEvals);
  const priorPassed = Math.max(0, passedOf(doubled) - passedOf(current));
  return {
    passRate:
      priorEvals > 0 && current.totalEvals > 0 ? passedOf(current) / current.totalEvals - priorPassed / priorEvals : undefined,
    evals: relativeChange(current.totalEvals, priorEvals),
    cost: relativeChange(current.totalCost, Math.max(0, doubled.totalCost - current.totalCost)),
  };
}

/** Per rule, how often it ran and failed in the period before. */
export function priorRuleCounts(current: RuleBreakdown[], doubled: RuleBreakdown[]): Map<string, { ran: number; failed: number }> {
  const now = new Map(current.map((r) => [r.rule, r]));
  return new Map(
    doubled.map((r) => [
      r.rule,
      {
        ran: Math.max(0, r.totalRun - (now.get(r.rule)?.totalRun ?? 0)),
        failed: Math.max(0, r.failCount - (now.get(r.rule)?.failCount ?? 0)),
      },
    ]),
  );
}
