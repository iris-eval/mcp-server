/*
 * LiveTraceTail — Stream view's genuine differentiator.
 *
 * Health is "what's the state?" Drift is "what changed?" Stream needs to
 * be "what's flowing through right now?" — the on-call view.
 *
 * Renders the most recent N traces as a tail-f-style log. Each row is a
 * compact line: time + verdict + agent + cost + input snippet. Read from
 * the moments endpoint, which carries each trace's verdict: a trace logged
 * without asking for an evaluation has none, and a row that did not say so
 * looked the same as a judged one. New traces appear at the top; the user
 * watches activity flow without taking action.
 *
 * Click a row → /traces/{trace_id} for the full execution detail.
 *
 * Empty state: skeleton rows with the explanation that traces will
 * stream here once an MCP-compatible agent posts.
 */
import { CADENCE, useMoments } from '../../../api/hooks';
import { Link } from 'react-router';
import { Activity, ChevronRight } from 'lucide-react';
import { Icon } from '../../shared/Icon';
import { Tooltip } from '../../shared/Tooltip';
import { formatCadence, formatTimeAgo, formatCost } from '../../../utils/formatters';
import type { DecisionMoment } from '../../../api/types';
import { STATE_TEXT } from '../../evals/verdictText';
import { getVerdictVisual } from '../../moments/significance';
import { EstimatedMark } from '../../shared/CostDisplay';

export const TAIL_LIMIT = 12;

const styles = {
  card: {
    background: 'var(--bg-card)',
    border: '1px solid var(--border-default)',
    borderRadius: 'var(--radius-lg)',
    overflow: 'hidden',
  } as const,
  header: {
    display: 'flex',
    alignItems: 'center',
    justifyContent: 'space-between',
    padding: 'var(--space-3) var(--space-4)',
    borderBottom: '1px solid var(--border-subtle)',
    background: 'var(--bg-surface)',
  } as const,
  titleRow: {
    display: 'inline-flex',
    alignItems: 'center',
    gap: 'var(--space-2)',
    fontFamily: 'var(--font-display)',
    fontSize: 'var(--text-caption)',
    fontWeight: 600,
    color: 'var(--text-secondary)',
    textTransform: 'uppercase',
    letterSpacing: '0.08em',
  } as const,
  livePill: {
    display: 'inline-flex',
    alignItems: 'center',
    gap: '4px',
    padding: '2px var(--space-2)',
    borderRadius: 'var(--radius-pill)',
    background: 'rgba(34, 197, 94, 0.12)',
    color: 'var(--eval-pass)',
    fontFamily: 'var(--font-mono)',
    fontSize: 'var(--text-caption-xs)',
    fontWeight: 600,
    marginLeft: 'var(--space-2)',
  } as const,
  liveDot: {
    width: '6px',
    height: '6px',
    borderRadius: '50%',
    background: 'var(--eval-pass)',
    flexShrink: 0,
  } as const,
  link: {
    display: 'inline-flex',
    alignItems: 'center',
    gap: 'var(--space-1)',
    fontSize: 'var(--text-caption)',
    color: 'var(--text-accent)',
    textDecoration: 'none',
    fontFamily: 'var(--font-mono)',
  } as const,
  /* Compact tail rows — designed for density, monospace, clickable. */
  row: {
    display: 'grid',
    gridTemplateColumns: '64px 104px 140px 64px 1fr',
    gap: 'var(--space-3)',
    alignItems: 'center',
    padding: 'var(--space-1_5) var(--space-4)',
    borderBottom: '1px solid var(--border-subtle)',
    color: 'var(--text-primary)',
    textDecoration: 'none',
    fontFamily: 'var(--font-mono)',
    fontSize: 'var(--text-body-sm)',
    minHeight: '28px',
    transition: 'background-color var(--transition-fast)',
  } as const,
  time: {
    color: 'var(--text-muted)',
    fontSize: 'var(--text-caption)',
  } as const,
  verdict: {
    fontSize: 'var(--text-caption-xs)',
    fontWeight: 600,
    whiteSpace: 'nowrap',
  } as const,
  agent: {
    fontWeight: 500,
    overflow: 'hidden',
    textOverflow: 'ellipsis',
    whiteSpace: 'nowrap',
  } as const,
  cost: {
    color: 'var(--text-muted)',
    fontSize: 'var(--text-caption)',
    textAlign: 'right',
  } as const,
  snippet: {
    color: 'var(--text-secondary)',
    fontSize: 'var(--text-caption)',
    overflow: 'hidden',
    textOverflow: 'ellipsis',
    whiteSpace: 'nowrap',
  } as const,
  emptySkeleton: {
    padding: 'var(--space-2) var(--space-4) var(--space-1)',
    opacity: 0.32,
  } as const,
  emptyMsg: {
    padding: 'var(--space-3) var(--space-4)',
    color: 'var(--text-muted)',
    fontSize: 'var(--text-body-sm)',
    textAlign: 'center',
  } as const,
};

function snippet(trace: { input?: string; output?: string }): string {
  const src = trace.input ?? trace.output ?? '';
  if (!src) return '—';
  return src.replace(/\s+/g, ' ').slice(0, 120);
}

/** What a row says about its trace's verdict. No evaluation, and one that reached no verdict, are two different things. */
export function tailVerdict(m: Pick<DecisionMoment, 'verdict' | 'evalCount' | 'significance'>): { label: string; color: string; tooltip: string } {
  if (m.evalCount === 0) {
    return { label: 'NOT EVALUATED', color: 'var(--text-muted)', tooltip: 'Logged without an evaluation, so it has no verdict. Ask for one when you log the run, or evaluate it later.' };
  }
  const visual = getVerdictVisual(m.verdict, { significanceKind: m.significance.kind });
  return m.verdict === 'unevaluated' ? { ...visual, label: STATE_TEXT.unknown.label } : visual;
}

export function LiveTraceTail() {
  const { data, loading } = useMoments({ limit: String(TAIL_LIMIT) }, CADENCE.FAST);
  const traces = data?.moments ?? [];
  const every = formatCadence(CADENCE.FAST);

  return (
    <div style={styles.card} role="region" aria-label="Live trace tail">
      <div style={styles.header}>
        <span style={styles.titleRow}>
          <Icon as={Activity} size={14} />
          Live trace tail
          <Tooltip content={`Most recent traces logged into Iris. Refreshes every ${every}.`}>
            <span style={styles.livePill} tabIndex={0} aria-label="Live, auto-refreshing">
              <span style={styles.liveDot} aria-hidden="true" />
              live · {every}
            </span>
          </Tooltip>
        </span>
        <Link to="/traces" style={styles.link}>
          All traces <Icon as={ChevronRight} size={14} />
        </Link>
      </div>

      {loading && traces.length === 0 && (
        <div style={styles.emptyMsg}>Loading…</div>
      )}

      {!loading && traces.length === 0 && (
        <>
          <div style={styles.emptySkeleton} aria-hidden="true">
            {[0, 1, 2].map((i) => (
              <div key={i} style={styles.row}>
                <span style={styles.time}>—</span>
                <span style={styles.verdict}>—</span>
                <span style={styles.agent}>—</span>
                <span style={styles.cost}>—</span>
                <span style={styles.snippet}>—</span>
              </div>
            ))}
          </div>
          <div style={styles.emptyMsg}>
            Traces stream here once an MCP-compatible agent calls <code>log_trace</code>.
          </div>
        </>
      )}

      {traces.map((t) => {
        const verdict = tailVerdict(t);
        return (
          <Link
            key={t.traceId}
            to={`/traces/${t.traceId}`}
            style={styles.row}
            title={`Trace ${t.traceId.slice(0, 8)}`}
          >
            <Tooltip content={new Date(t.timestamp).toLocaleString()}>
              <span style={styles.time} tabIndex={0}>{formatTimeAgo(t.timestamp)}</span>
            </Tooltip>
            <Tooltip content={verdict.tooltip}>
              <span style={{ ...styles.verdict, color: verdict.color }} tabIndex={0} data-tail-verdict={t.traceId}>{verdict.label}</span>
            </Tooltip>
            <span style={styles.agent}>{t.agentName}</span>
            <span style={styles.cost} data-tail-cost={t.traceId}>
              {/* `!= null`: the API serializes a missing cost as null, not undefined (one null once took the whole Stream view down). */}
              {t.costUsd != null ? formatCost(t.costUsd) : '—'}
              {t.costUsd != null && t.costSource === 'estimated' && <EstimatedMark />}
            </span>
            <span style={styles.snippet}>{snippet(t)}</span>
          </Link>
        );
      })}
    </div>
  );
}
