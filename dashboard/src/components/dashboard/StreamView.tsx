/*
 * StreamView — live operations view (?view=stream).
 *
 * Wireframed redesign — live sections, each re-read at the cadence its
 * label is written from (CADENCE in api/hooks.ts):
 *
 *   §1 LIVE NOW          A tighter live-strip of pulse KPIs (pass rate,
 *                        active agents, flagged traces) — the on-call
 *                        view's heartbeat, over the last 24 hours.
 *
 *   §2 DECISION MOMENTS  The spine of Stream. Significant moments
 *                        sorted by recency, with full drill-through.
 *
 *   §3 RECENT AUDIT      Last 3 rule deploys/deletes — minimal, since
 *                        the full audit log lives at /audit.
 *
 * Drops from prior pass:
 *   - "Rules in play" full categorized list (it's reference data, not
 *     a live signal — lives at /rules)
 *   - Standalone "Agents" panel (per-agent breakdown is a Drift/Health
 *     concern, not a real-time concern)
 *
 * No period selector — Stream is always the last 24 hours.
 */
import { CADENCE, useEvalStats, useMoments } from '../../api/hooks';
import { usePeriodWindow } from '../../hooks/usePeriodWindow';
import { formatCadence } from '../../utils/formatters';
import { MOMENTS_PER_READ } from '../../utils/windowRead';
import { notCheckedSuffix } from '../evals/verdictText';
import { CheckCircle2, AlertTriangle, Users } from 'lucide-react';
import { LoadingSpinner } from '../shared/LoadingSpinner';
import { EmptyState } from '../shared/EmptyState';
import { StatTile } from './StatTile';
import { SectionHeader } from './SectionHeader';
import { panelId, tabId } from './ViewTabs';
import { RecentMomentsRow } from './RecentMomentsRow';
import { RecentAuditRow } from './RecentAuditRow';
import { LiveTraceTail, TAIL_LIMIT } from './charts/LiveTraceTail';

const styles = {
  view: {
    display: 'flex',
    flexDirection: 'column',
    gap: 'var(--space-3)',
  } as const,
  rowKpis3: {
    display: 'grid',
    gridTemplateColumns: 'repeat(3, 1fr)',
    gap: 'var(--space-3)',
  } as const,
};

const PERIOD_LIVE = '24h';

export function StreamView() {
  const { data: stats, loading: statsLoading, error: statsError } = useEvalStats(PERIOD_LIVE);
  const { since } = usePeriodWindow(PERIOD_LIVE);
  // A filtered read covers a window of recent traces (#657); 200 keeps this
  // live view to the work it has always done on each poll, and the tile says
  // so when the day held more.
  const { data: flagged } = useMoments(
    { limit: String(MOMENTS_PER_READ), min_significance: '0.4', since, window: String(MOMENTS_PER_READ) },
    CADENCE.NORMAL,
  );

  if (statsLoading && !stats) return <LoadingSpinner />;
  if (statsError) return <EmptyState message={`Could not load live stats: ${statsError}`} />;
  if (!stats) return <EmptyState />;

  // No evaluation is not a 0% pass rate, here as on Health.
  const judged = stats.totalEvals > 0;
  const passAccent: 'pass' | 'warn' | 'fail' | 'iris' =
    !judged ? 'iris' : stats.passRate >= 0.9 ? 'pass' : stats.passRate >= 0.7 ? 'warn' : 'fail';

  const flaggedCount = flagged?.total ?? 0;
  const safetyCount = flagged?.moments.filter((m) => m.significance.kind === 'safety-violation').length ?? 0;
  const read = flagged?.window;
  const readPart = read && read.tracesInRange > read.scanned ? ` · newest ${read.scanned} of ${read.tracesInRange.toLocaleString()} traces` : '';
  const flaggedAccent: 'fail' | 'warn' | 'neutral' = safetyCount > 0 ? 'fail' : flaggedCount > 0 ? 'warn' : 'neutral';

  return (
    <div style={styles.view} role="tabpanel" id={panelId('stream')} aria-labelledby={tabId('stream')}>
      {/* §1 LIVE NOW — heartbeat */}
      <SectionHeader
        title="Live now"
        question="The fleet's pulse over the last 24 hours."
        trailing={`refreshes every ${formatCadence(CADENCE.NORMAL)}`}
      />
      <div style={styles.rowKpis3}>
        <StatTile
          label="Pass rate"
          icon={CheckCircle2}
          value={judged ? `${Math.round(stats.passRate * 100)}%` : '—'}
          sub={judged ? `${stats.totalEvals.toLocaleString()} evals${notCheckedSuffix(stats.notChecked)}` : `no evals in ${PERIOD_LIVE}`}
          accent={passAccent}
        />
        <StatTile
          label="Needs attention"
          icon={AlertTriangle}
          value={flagged ? flaggedCount.toLocaleString() : '—'}
          sub={
            (!flagged
              ? `traces flagged in ${PERIOD_LIVE}`
              : flaggedCount === 0
                ? `nothing flagged in ${PERIOD_LIVE}`
                : `${safetyCount} safety · ${flaggedCount - safetyCount} other`) + readPart
          }
          accent={flaggedAccent}
        />
        <StatTile
          label="Active agents"
          icon={Users}
          value={stats.agentCount.toLocaleString()}
          sub={`unique in ${PERIOD_LIVE}`}
          accent="iris"
        />
      </div>

      {/* §2 LIVE TRACE TAIL — the genuine "live" surface, Stream's
       * differentiator from Health/Drift. Tail-f-style stream of recent
       * traces at the fastest cadence. The on-call view. */}
      <SectionHeader
        title="Live trace tail"
        question={`What just got logged into Iris: the last ${TAIL_LIMIT} traces and what each one's verdict was.`}
        trailing={`refreshes every ${formatCadence(CADENCE.FAST)}`}
      />
      <LiveTraceTail />

      {/* §3 DECISION MOMENTS — the spine */}
      <SectionHeader
        title="Significant Decision Moments"
        question="The newest traces flagged in the last 24 hours."
      />
      <RecentMomentsRow since={since} periodLabel={PERIOD_LIVE} />

      {/* §4 RECENT AUDIT — minimal */}
      <SectionHeader
        title="Recent rule changes"
        question="What was deployed, deleted, or toggled lately?"
        trailing={`refreshes every ${formatCadence(CADENCE.SLOW)}`}
      />
      <RecentAuditRow />
    </div>
  );
}
