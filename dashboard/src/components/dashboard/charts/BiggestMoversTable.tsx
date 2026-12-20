/*
 * BiggestMoversTable — agents whose pass rate moved most this period.
 *
 * Computes pass-rate delta per agent vs the prior equivalent window,
 * sorts by absolute change, surfaces the top N (default 5). Each row is
 * a drill-through into the moments timeline filtered to that agent.
 *
 * An agent needs judged runs in BOTH windows: with none before there is no
 * change to show, and a missing prior rate read as 0% drew every agent as
 * a riser on a first install. A trace nobody judged is in neither rate.
 *
 * The mini-sparkline on each row gives at-a-glance shape — was the move
 * a steady decline or a single bad bucket?
 *
 * No comparison data shows when there's nothing to compare yet (first
 * period of activity) — empty state is honest about that.
 */
import { useMemo } from 'react';
import { Link } from 'react-router';
import { Users } from 'lucide-react';
import { Icon } from '../../shared/Icon';
import { Sparkline } from '../Sparkline';
import { drawChange, pointsChange } from '../../../utils/delta';
import { drillToMoments } from '../../../utils/drillThrough';
import type { DecisionMoment } from '../../../api/types';

const styles = {
  card: {
    background: 'var(--bg-card)',
    border: '1px solid var(--border-default)',
    borderRadius: 'var(--radius-lg)',
    overflow: 'hidden',
    display: 'flex',
    flexDirection: 'column',
    minHeight: '260px',
  } as const,
  header: {
    display: 'flex',
    alignItems: 'center',
    justifyContent: 'space-between',
    padding: 'var(--space-3) var(--space-4)',
    borderBottom: '1px solid var(--border-subtle)',
    background: 'var(--bg-surface)',
  } as const,
  title: {
    display: 'inline-flex',
    alignItems: 'center',
    gap: 'var(--space-2)',
    fontFamily: 'var(--font-display)',
    fontSize: 'var(--text-caption)',
    fontWeight: 600,
    color: 'var(--text-secondary)',
    textTransform: 'uppercase',
    letterSpacing: '0.08em',
    margin: 0,
  } as const,
  hint: {
    fontFamily: 'var(--font-mono)',
    fontSize: 'var(--text-caption-xs)',
    color: 'var(--text-muted)',
  } as const,
  list: {
    display: 'flex',
    flexDirection: 'column',
    flex: 1,
  } as const,
  row: {
    alignItems: 'center',
    padding: 'var(--space-2) var(--space-4)',
    gap: 'var(--space-3)',
    borderBottom: '1px solid var(--border-subtle)',
    color: 'var(--text-primary)',
    textDecoration: 'none',
    transition: 'background-color var(--transition-fast)',
    fontSize: 'var(--text-body-sm)',
    minHeight: '40px',
  } as const,
  /* The counts sit beside the name, and under it where the card is too narrow for both. */
  who: {
    display: 'flex',
    flexWrap: 'wrap',
    justifyContent: 'space-between',
    alignItems: 'baseline',
    gap: '0 var(--space-3)',
    minWidth: 0,
  } as const,
  agentName: {
    fontFamily: 'var(--font-mono)',
    fontWeight: 500,
    overflow: 'hidden',
    textOverflow: 'ellipsis',
    whiteSpace: 'nowrap',
  } as const,
  spark: {
    color: 'var(--text-muted)',
  } as const,
  counts: {
    fontFamily: 'var(--font-mono)',
    fontSize: 'var(--text-caption)',
    color: 'var(--text-muted)',
    overflow: 'hidden',
    textOverflow: 'ellipsis',
    whiteSpace: 'nowrap',
  } as const,
  delta: {
    display: 'inline-flex',
    alignItems: 'center',
    gap: '4px',
    padding: '2px 6px',
    borderRadius: 'var(--radius-pill)',
    fontFamily: 'var(--font-mono)',
    fontSize: 'var(--text-caption)',
    fontWeight: 600,
    justifySelf: 'end',
  } as const,
  empty: {
    color: 'var(--text-muted)',
    fontSize: 'var(--text-body-sm)',
    textAlign: 'center',
    padding: 'var(--space-3) var(--space-4)',
  } as const,
  /* Three muted ghost rows that show the eventual layout (agent name +
   * sparkline column + delta column) so the empty state reads as a
   * skeleton, not a void. */
  skeletonRow: {
    alignItems: 'center',
    padding: 'var(--space-2) var(--space-4)',
    gap: 'var(--space-3)',
    borderBottom: '1px solid var(--border-subtle)',
    minHeight: '40px',
    opacity: 0.32,
  } as const,
  skeletonText: {
    fontFamily: 'var(--font-mono)',
    fontSize: 'var(--text-body-sm)',
    color: 'var(--text-muted)',
  } as const,
  skeletonLine: {
    height: '4px',
    background: 'var(--text-muted)',
    borderRadius: 'var(--radius-pill)',
    opacity: 0.6,
  } as const,
  skeletonDelta: {
    fontFamily: 'var(--font-mono)',
    fontSize: 'var(--text-caption)',
    color: 'var(--text-muted)',
    justifySelf: 'end',
  } as const,
};

/** Judged runs an agent needs in each window before a change is shown. */
export const MIN_RUNS_PER_WINDOW = 3;

interface RateCount {
  passed: number;
  judged: number;
}

export interface AgentMover {
  agent: string;
  current: RateCount;
  prior: RateCount;
  delta: number;
  /** Pass rate over the period, one value per stretch of it that held a judged run. */
  series: number[];
}

function bucketize(moments: DecisionMoment[], buckets: number, start: number, end: number): number[] {
  const span = end - start;
  if (span <= 0) return [];
  const out = Array.from({ length: buckets }, () => ({ passed: 0, judged: 0 }));
  for (const m of moments) {
    const t = new Date(m.timestamp).getTime();
    const idx = Math.min(buckets - 1, Math.max(0, Math.floor(((t - start) / span) * buckets)));
    out[idx].judged += 1;
    if (m.verdict === 'pass') out[idx].passed += 1;
  }
  // A stretch with no run in it has no rate; drawn as 0 it was a fall that never happened.
  return out.filter((b) => b.judged > 0).map((b) => b.passed / b.judged);
}

export function computeMovers(
  currentMoments: DecisionMoment[],
  priorMoments: DecisionMoment[],
  since: string,
  now: number = Date.now(),
): AgentMover[] {
  const judgedByAgent = (list: DecisionMoment[]): Map<string, DecisionMoment[]> => {
    const map = new Map<string, DecisionMoment[]>();
    for (const m of list) {
      if (m.verdict === 'unevaluated') continue;
      const arr = map.get(m.agentName) ?? [];
      arr.push(m);
      map.set(m.agentName, arr);
    }
    return map;
  };
  const rateOf = (list: DecisionMoment[]): RateCount => ({ passed: list.filter((m) => m.verdict === 'pass').length, judged: list.length });

  const priorByAgent = judgedByAgent(priorMoments);
  const movers: AgentMover[] = [];
  for (const [agent, cur] of judgedByAgent(currentMoments)) {
    const pri = priorByAgent.get(agent) ?? [];
    if (cur.length < MIN_RUNS_PER_WINDOW || pri.length < MIN_RUNS_PER_WINDOW) continue;
    const current = rateOf(cur);
    const prior = rateOf(pri);
    movers.push({
      agent,
      current,
      prior,
      delta: current.passed / current.judged - prior.passed / prior.judged,
      series: bucketize(cur, 8, new Date(since).getTime(), now),
    });
  }
  movers.sort((a, b) => Math.abs(b.delta) - Math.abs(a.delta) || a.agent.localeCompare(b.agent));
  return movers.slice(0, 5);
}

export interface BiggestMoversTableProps {
  currentMoments?: DecisionMoment[];
  priorMoments?: DecisionMoment[];
  /** Where this period starts; the prior one ends there. */
  since: string;
  periodLabel: string;
  /** What the rates were counted from when it is not every trace in the two periods. */
  note?: string;
}

export function BiggestMoversTable({
  currentMoments,
  priorMoments,
  since,
  periodLabel,
  note,
}: BiggestMoversTableProps) {
  const movers = useMemo(
    () => computeMovers(currentMoments ?? [], priorMoments ?? [], since),
    [currentMoments, priorMoments, since],
  );
  const loading = currentMoments === undefined || priorMoments === undefined;

  return (
    <div style={styles.card} role="region" aria-label="Biggest movers">
      <div style={styles.header}>
        <h3 style={styles.title}>
          <Icon as={Users} size={14} />
          Biggest movers
        </h3>
        <span style={styles.hint}>vs prior {periodLabel}</span>
      </div>
      <div style={styles.list}>
        {movers.length === 0 && (
          <>
            <div aria-hidden="true">
              {[78, 52, 36].map((linePct, i) => (
                <div key={i} className="iris-mover-row" style={styles.skeletonRow}>
                  <span style={styles.skeletonText}>—</span>
                  <span className="iris-mover-row__spark"><div style={{ ...styles.skeletonLine, width: `${linePct}%` }} /></span>
                  <span style={styles.skeletonDelta}>—</span>
                </div>
              ))}
            </div>
            <div style={styles.empty}>
              {loading
                ? 'Loading…'
                : `No agent has ${MIN_RUNS_PER_WINDOW} evaluated runs in both this ${periodLabel} and the ${periodLabel} before it, so there is no change to show yet.`}
            </div>
          </>
        )}
        {movers.map((m) => {
          const change = pointsChange(m.delta);
          const drawn = drawChange(change, 'good');
          const counts = `${m.prior.passed} of ${m.prior.judged} → ${m.current.passed} of ${m.current.judged}`;
          return (
            <Link
              key={m.agent}
              to={drillToMoments({ agent: m.agent, since })}
              className="iris-mover-row"
              style={styles.row}
              title={`${m.agent}: ${m.prior.passed} of ${m.prior.judged} runs passed in the prior ${periodLabel}, ${m.current.passed} of ${m.current.judged} in this one`}
              data-mover={m.agent}
            >
              <span style={styles.who}>
                <span style={styles.agentName}>{m.agent}</span>
                <span style={styles.counts} data-mover-counts="true">{counts}</span>
              </span>
              <span className="iris-mover-row__spark" style={styles.spark}>
                <Sparkline values={m.series} min={0} max={1} height={20} label={`${m.agent} pass rate over the period`} />
              </span>
              <span style={{ ...styles.delta, background: drawn.bg, color: drawn.fg }}>
                <Icon as={drawn.icon} size={14} />
                {change.label}
              </span>
            </Link>
          );
        })}
      </div>
      {note && <p style={{ ...styles.hint, margin: 0, padding: 'var(--space-2) var(--space-4)' }}>{note}</p>}
    </div>
  );
}
