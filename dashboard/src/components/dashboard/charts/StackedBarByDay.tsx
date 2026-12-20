/*
 * StackedBarByDay — verdict mix per day across the period.
 *
 * The Drift view's anchor chart. Each day is a vertical bar; segments
 * within the bar are the verdict mix for that day (pass / fail / not
 * checked), bottom-up. Brushing across bars lets the user see
 * day-of-week patterns at a glance — Mondays bad? Weekends quiet?
 *
 * The counts are the trend's, which are the tiles' by day: every evaluation
 * in the period, so the bars add up to the number above them. The window is
 * a rolling one, so its first day is usually a part of a day and has a bar
 * of its own.
 *
 * Drill-through: click any bar → /moments?since={dayStart}&until={dayEnd}.
 */
import { useMemo, useState } from 'react';
import { useNavigate, Link } from 'react-router';
import { utcDay } from 'd3-time';
import { utcFormat } from 'd3-time-format';
import { drillToMoments } from '../../../utils/drillThrough';
import { getVerdictVisual } from '../../moments/significance';
import { STATE_TEXT } from '../../evals/verdictText';
import type { EvalTrendPoint, Verdict } from '../../../api/types';

interface DayBucket extends Record<Verdict['state'], number> {
  day: Date;
  /** Where the day's bar starts: midnight, or the start of the window on its first day. */
  from: Date;
  total: number;
}

const styles = {
  card: {
    background: 'var(--bg-card)',
    border: '1px solid var(--border-default)',
    borderRadius: 'var(--radius-lg)',
    padding: 'var(--space-5)',
    display: 'flex',
    flexDirection: 'column',
    gap: 'var(--space-3)',
    minHeight: '280px',
  } as const,
  header: {
    display: 'flex',
    justifyContent: 'space-between',
    alignItems: 'baseline',
    gap: 'var(--space-2)',
  } as const,
  title: {
    fontFamily: 'var(--font-display)',
    fontSize: 'var(--text-caption)',
    fontWeight: 600,
    color: 'var(--text-secondary)',
    textTransform: 'uppercase',
    letterSpacing: '0.08em',
    margin: 0,
  } as const,
  legend: {
    display: 'inline-flex',
    gap: 'var(--space-3)',
    fontSize: 'var(--text-caption)',
    color: 'var(--text-muted)',
    fontFamily: 'var(--font-mono)',
  } as const,
  legendDot: {
    display: 'inline-block',
    width: 8,
    height: 8,
    borderRadius: 2,
    marginRight: 4,
    verticalAlign: 'middle',
  } as const,
  axisLabel: {
    fontFamily: 'var(--font-mono)',
    fontSize: '10px',
    fill: 'var(--text-muted)',
  } as const,
  empty: {
    display: 'flex',
    alignItems: 'center',
    justifyContent: 'center',
    color: 'var(--text-muted)',
    fontSize: 'var(--text-body-sm)',
    minHeight: '180px',
    textAlign: 'center',
    padding: 'var(--space-6)',
  } as const,
};

/* The visually-hidden per-day drill-through list uses the
 * .iris-sr-reveal utility (globals.css) — clip-rect by default,
 * expands into a visible card on :focus-within so sighted keyboard
 * users see where focus landed. Mouse users continue to click the
 * SVG bars. */

const STATE_ORDER: ReadonlyArray<{ state: Verdict['state']; label: string; color: string }> = [
  { state: 'pass', label: STATE_TEXT.pass.label.toLowerCase(), color: getVerdictVisual('pass').color },
  { state: 'fail', label: STATE_TEXT.fail.label.toLowerCase(), color: getVerdictVisual('fail').color },
  { state: 'unknown', label: STATE_TEXT.unknown.label.toLowerCase(), color: getVerdictVisual('unevaluated').color },
];
const formatDayShort = utcFormat('%a %d');
/** Above this many bars, only every nth day is labelled. */
const MAX_DAY_LABELS = 16;

export function bucketByDay(trend: EvalTrendPoint[], since: string, now: Date = new Date()): DayBucket[] {
  const start = new Date(since);
  const buckets: DayBucket[] = [];
  for (let day = utcDay.floor(start); day <= now; day = utcDay.offset(day, 1)) {
    buckets.push({ day, from: day < start ? start : day, pass: 0, fail: 0, unknown: 0, total: 0 });
  }
  const byDay = new Map(buckets.map((b) => [b.day.getTime(), b]));
  for (const t of trend) {
    const bucket = byDay.get(utcDay.floor(new Date(t.timestamp)).getTime());
    if (!bucket) continue;
    bucket.pass += t.passed;
    bucket.unknown += t.notChecked;
    bucket.fail += t.evalCount - t.passed - t.notChecked;
    bucket.total += t.evalCount;
  }
  return buckets;
}

export interface StackedBarByDayProps {
  /** Trend buckets for the period, from useEvalTrend(period). */
  trend?: EvalTrendPoint[];
  /** Where the window starts; it ends now. */
  since: string;
  periodLabel: string;
}

export function StackedBarByDay({ trend, since, periodLabel }: StackedBarByDayProps) {
  const navigate = useNavigate();
  const [hoverIdx, setHoverIdx] = useState<number | null>(null);

  const buckets = useMemo(() => bucketByDay(trend ?? [], since), [trend, since]);
  const labelEvery = Math.ceil(buckets.length / MAX_DAY_LABELS);
  const maxTotal = Math.max(1, ...buckets.map((b) => b.total));

  const W = 720;
  const H = 240;
  const padL = 36;
  const padR = 12;
  const padT = 16;
  const padB = 28;
  const innerW = W - padL - padR;
  const innerH = H - padT - padB;
  const barWidth = (innerW / buckets.length) * 0.7;
  const slotWidth = innerW / Math.max(1, buckets.length);

  const totalAcrossPeriod = buckets.reduce((acc, b) => acc + b.total, 0);

  /*
   * Data summary for the SVG <desc>. Screen readers announce this when
   * the user explores the chart. Concrete numbers beat a generic label.
   */
  const totals = buckets.reduce(
    (acc, b) => ({ pass: acc.pass + b.pass, fail: acc.fail + b.fail, unknown: acc.unknown + b.unknown }),
    { pass: 0, fail: 0, unknown: 0 },
  );
  const chartSummary =
    `Verdicts per day over ${periodLabel} (${totalAcrossPeriod} evals): ` +
    `${STATE_ORDER.map((v) => `${totals[v.state]} ${v.label}`).join(', ')}.`;

  if (totalAcrossPeriod === 0) {
    return (
      <div style={styles.card} role="region" aria-label="Verdicts per day">
        <div style={styles.header}>
          <h3 style={styles.title}>Verdicts per day · {periodLabel}</h3>
        </div>
        <div style={styles.empty}>
          {trend === undefined ? 'Loading…' : 'No evals in this window yet. Once a run is evaluated, its verdict is counted here by day.'}
        </div>
      </div>
    );
  }

  return (
    <div style={styles.card} role="region" aria-label="Verdicts per day">
      <div style={styles.header}>
        <h3 style={styles.title}>Verdicts per day · {periodLabel}</h3>
        <div style={styles.legend}>
          {STATE_ORDER.map((v) => (
            <span key={v.state}>
              <span style={{ ...styles.legendDot, background: v.color }} />
              {v.label}
            </span>
          ))}
          <span>{totalAcrossPeriod.toLocaleString()} evals</span>
        </div>
      </div>

      <svg
        viewBox={`0 0 ${W} ${H}`}
        style={{ width: '100%', height: 'auto', display: 'block' }}
        role="img"
        aria-label={`Verdicts per day for ${periodLabel}`}
      >
        {/* desc provides the text equivalent per WCAG SC 1.1.1. The
         * keyboard/screen-reader drill-through path is the visually-
         * hidden <ol> of per-day Links below the SVG. */}
        <desc>{chartSummary}</desc>

        {/* Y gridlines + labels — 0, half, max */}
        {[0, 0.5, 1].map((frac) => {
          const y = padT + innerH - frac * innerH;
          const label = Math.round(frac * maxTotal).toLocaleString();
          return (
            <g key={`grid-${frac}`}>
              <line
                x1={padL}
                y1={y}
                x2={padL + innerW}
                y2={y}
                stroke="var(--border-subtle)"
                strokeDasharray="2 4"
                opacity="0.6"
              />
              <text x={padL - 6} y={y + 3} textAnchor="end" style={styles.axisLabel}>
                {label}
              </text>
            </g>
          );
        })}

        {buckets.map((b, i) => {
          const x = padL + i * slotWidth + (slotWidth - barWidth) / 2;
          let yCursor = padT + innerH;
          // Stack bottom-up, in the legend's order.
          const segments = STATE_ORDER.map(({ state, color }) => {
            const h = (b[state] / maxTotal) * innerH;
            yCursor -= h;
            return { state, y: yCursor, h, color };
          });

          const isHover = hoverIdx === i;

          return (
            <g
              key={b.day.getTime()}
              aria-hidden="true"
              onMouseEnter={() => setHoverIdx(i)}
              onMouseLeave={() => setHoverIdx(null)}
              style={{ cursor: 'pointer' }}
              onClick={() => {
                navigate(drillToMoments({ since: b.from.toISOString(), until: utcDay.offset(b.day, 1).toISOString() }));
              }}
            >
              {/* Slot background highlight on hover */}
              <rect
                x={padL + i * slotWidth}
                y={padT}
                width={slotWidth}
                height={innerH}
                fill={isHover ? 'var(--bg-surface)' : 'transparent'}
                opacity={0.5}
              />
              {segments.map((s) =>
                s.h > 0 ? (
                  <rect
                    key={s.state}
                    x={x}
                    y={s.y}
                    width={barWidth}
                    height={s.h}
                    fill={s.color}
                    opacity={hoverIdx !== null && !isHover ? 0.45 : 1}
                  />
                ) : null,
              )}
              {i % labelEvery === 0 && (
                <text
                  x={x + barWidth / 2}
                  y={padT + innerH + 16}
                  textAnchor="middle"
                  style={styles.axisLabel}
                >
                  {formatDayShort(b.day)}
                </text>
              )}
            </g>
          );
        })}
      </svg>

      {/* Keyboard/screen-reader path — Links for each day carrying the
       * same drill-through destinations the SVG bars navigate to. */}
      <ol className="iris-sr-reveal" aria-label="Per-day drill-through">
        {buckets.map((b) => {
          return (
            <li key={b.day.getTime()}>
              <Link to={drillToMoments({ since: b.from.toISOString(), until: utcDay.offset(b.day, 1).toISOString() })}>
                {formatDayShort(b.day)}: {b.total} evals — {STATE_ORDER.map((v) => `${b[v.state]} ${v.label}`).join(', ')}
              </Link>
            </li>
          );
        })}
      </ol>
    </div>
  );
}
