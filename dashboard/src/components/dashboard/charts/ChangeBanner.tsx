/*
 * ChangeBanner — Drift view's narrative summary.
 *
 * One-liner banner at the top of Drift that compresses the "what
 * changed" story into 3 deltas: pass rate, cost, failure-mix shift.
 * The page already shows the raw numbers; the banner gives the user
 * the headline they would have written themselves.
 *
 * Tone:
 *   - Neutral & factual ("Pass rate +3 pts · Cost +12% · 2 new failure
 *     categories")
 *   - No editorializing ("things look great!" — the user decides)
 *   - A colour only where a direction is good or bad: a pass rate the test
 *     has called, a new failure category. Cost rises with traffic, so its
 *     arrow has none.
 *
 * Empty / first-period state: shows a "no comparison yet" placeholder
 * banner — Drift is meaningless without a prior window to compare to.
 *
 * The pass-rate delta is TESTED, not eyeballed. It used to be a bare
 * subtraction between two windows, which reads as a finding at any sample
 * size: "pass rate down 33 points" over three traces is one trace. The
 * server now returns both denominators and a 95% interval on the difference
 * — from the same newcombeDifference the proof harness uses — and below a
 * minimum per window it returns no direction at all. This component renders
 * that answer and never computes its own.
 */
import { AlertTriangle, Sparkles } from 'lucide-react';
import { Icon } from '../../shared/Icon';
import type { DecisionMoment, DriftComparison } from '../../../api/types';
import { countChange, drawChange, percentChange, pointsChange, type Change } from '../../../utils/delta';
import { LOW_SIGNAL_KINDS } from '../../moments/significance';

const styles = {
  banner: {
    background: 'var(--bg-card)',
    border: '1px solid var(--border-default)',
    borderRadius: 'var(--radius-lg)',
    padding: 'var(--space-3) var(--space-4)',
    display: 'flex',
    alignItems: 'center',
    gap: 'var(--space-3)',
    flexWrap: 'wrap',
  } as const,
  icon: {
    color: 'var(--iris-400)',
    flexShrink: 0,
  } as const,
  prose: {
    fontSize: 'var(--text-body)',
    color: 'var(--text-primary)',
    margin: 0,
    flex: '1 1 auto',
  } as const,
  delta: {
    display: 'inline-flex',
    alignItems: 'center',
    gap: '4px',
    padding: '2px var(--space-2)',
    borderRadius: 'var(--radius-pill)',
    fontFamily: 'var(--font-mono)',
    fontSize: 'var(--text-body-sm)',
    fontWeight: 600,
    margin: '0 2px',
    verticalAlign: 'baseline',
  } as const,
  qualifier: {
    color: 'var(--text-muted)',
    fontSize: 'var(--text-body-sm)',
    fontFamily: 'var(--font-mono)',
  } as const,
  empty: {
    color: 'var(--text-muted)',
    fontSize: 'var(--text-body-sm)',
    margin: 0,
  } as const,
};

function ChangePill({ change, rise, what }: { change: Change; rise: 'good' | 'bad' | 'unjudged'; what: string }) {
  const drawn = drawChange(change, rise);
  return (
    <span style={{ ...styles.delta, color: drawn.fg, background: drawn.bg }} data-change={what}>
      <Icon as={drawn.icon} size={14} />
      {change.label}
    </span>
  );
}

/*
 * The local passRate() that used to live here is gone on purpose. It was a
 * second definition of a number the server now owns, and leaving it would
 * invite exactly the fallback this change exists to remove.
 */

function failureCategoryCount(moments: DecisionMoment[]): number {
  const kinds = new Set<string>();
  for (const m of moments) {
    if ((m.verdict === 'fail' || m.verdict === 'partial') && !LOW_SIGNAL_KINDS.has(m.significance.kind)) {
      kinds.add(m.significance.kind);
    }
  }
  return kinds.size;
}

export interface ChangeBannerProps {
  currentMoments?: DecisionMoment[];
  priorMoments?: DecisionMoment[];
  periodLabel: string;
  /** The server's tested pass-rate comparison. Absent while loading. */
  drift?: DriftComparison;
  /** Relative change in cost over the same two windows (comparePeriods); undefined with no cost before. */
  costChange?: number;
  /** What the categories were counted from when it is not every trace in the two periods. */
  note?: string;
}

export function ChangeBanner({ currentMoments, priorMoments, periodLabel, drift, costChange, note }: ChangeBannerProps) {
  /*
   * Undefined means a window is still loading; an empty array means it
   * loaded and holds nothing. The two used to render the same empty state,
   * so for the seconds the prior window took to hydrate the banner claimed
   * "No prior period to compare against yet" — a sentence a first visitor
   * (the demo's) read as a fact about their data.
   */
  if (currentMoments === undefined || priorMoments === undefined) {
    return (
      <div style={styles.banner} role="status" aria-busy="true" data-change-banner="loading">
        <Icon as={Sparkles} size={20} style={styles.icon} />
        <p style={styles.empty}>Comparing this {periodLabel} with the {periodLabel} before it…</p>
      </div>
    );
  }
  const cur = currentMoments;
  const pri = priorMoments;

  if (cur.length === 0) {
    return (
      <div style={styles.banner} role="status">
        <Icon as={Sparkles} size={20} style={styles.icon} />
        <p style={styles.empty}>
          No activity in {periodLabel} yet — once Iris sees agent traffic, the change summary appears here.
        </p>
      </div>
    );
  }
  if (pri.length === 0) {
    return (
      <div style={styles.banner} role="status">
        <Icon as={AlertTriangle} size={20} style={styles.icon} />
        <p style={styles.empty}>
          No prior period to compare against yet. Drift comparisons appear once you have at least 2 × {periodLabel} of activity.
        </p>
      </div>
    );
  }

  /*
   * The pass rate is the server's answer or nothing. Falling back to a
   * locally computed delta when the server withholds one would put the
   * untested number back on screen in exactly the situation the test exists
   * to catch — too little data — which is worse than showing none.
   */
  const points = (v: number): string => (v * 100).toFixed(1);

  return (
    <div style={styles.banner} role="status">
      <Icon as={Sparkles} size={20} style={styles.icon} />
      <p style={styles.prose}>
        Compared to the prior {periodLabel}: pass rate{' '}
        {drift?.difference ? (
          <>
            <ChangePill change={pointsChange(drift.difference.delta)} rise={drift.difference.significant ? 'good' : 'unjudged'} what="pass-rate" />
            <span style={styles.qualifier}>
              {' '}
              (95% interval {points(drift.difference.lo)} to {points(drift.difference.hi)} pts, n={drift.current.evaluated} vs{' '}
              {drift.prior.evaluated}
              {drift.difference.significant
                ? ''
                : `; not enough to call — a change smaller than ${drift.smallestDetectable === null ? 'this' : `${points(drift.smallestDetectable)} pts`} would be missed more often than one time in five`}
              )
            </span>
          </>
        ) : (
          <span style={styles.qualifier}>
            not compared — {drift ? `${drift.current.evaluated} and ${drift.prior.evaluated} evaluations, below the ${drift.minimumPerWindow} each side needs` : 'still loading'}
          </span>
        )}
        , cost <ChangePill change={percentChange(costChange)} rise="unjudged" what="cost" />
        , failure categories <ChangePill change={countChange(failureCategoryCount(cur) - failureCategoryCount(pri))} rise="bad" what="categories" />
        .{note && <span style={styles.qualifier}> {note}</span>}
      </p>
    </div>
  );
}
