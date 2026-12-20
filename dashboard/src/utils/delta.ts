/*
 * How a change is written and drawn, for every tile, chart and banner.
 *
 * A change in a rate is in points ("-4 pts"): "-4%" of a 90% pass rate
 * reads as 86.4%. A change in an amount is relative, in percent. The
 * direction is read from the number as printed, so a change that prints as
 * zero has no arrow, no sign and no colour wherever it shows.
 */
import { Minus, TrendingDown, TrendingUp, type LucideIcon } from 'lucide-react';

export interface Change {
  label: string;
  /** null when there is nothing to compare with. */
  direction: 'up' | 'down' | 'flat' | null;
}

const NOTHING: Change = { label: '—', direction: null };

function written(value: number | undefined, unit: (n: number) => string): Change {
  if (value === undefined || !Number.isFinite(value)) return NOTHING;
  // `|| 0` turns the -0 that Math.round(-0.3) gives into 0.
  const n = Math.round(value) || 0;
  return {
    label: `${n > 0 ? '+' : ''}${n.toLocaleString('en-US')}${unit(n)}`,
    direction: n > 0 ? 'up' : n < 0 ? 'down' : 'flat',
  };
}

/** A change between two rates in [0, 1], in points. */
export function pointsChange(delta: number | undefined): Change {
  return written(delta === undefined ? undefined : delta * 100, (n) => (Math.abs(n) === 1 ? ' pt' : ' pts'));
}

/** A relative change (0.5 is half as much again), in percent. */
export function percentChange(relative: number | undefined): Change {
  return written(relative === undefined ? undefined : relative * 100, () => '%');
}

/** A change in a count. */
export function countChange(n: number | undefined): Change {
  return written(n, () => '');
}

/** Undefined when there is nothing before to be relative to. */
export function relativeChange(current: number, prior: number | undefined): number | undefined {
  return prior !== undefined && prior > 0 ? (current - prior) / prior : undefined;
}

const ICON: Record<'up' | 'down' | 'flat', LucideIcon> = { up: TrendingUp, down: TrendingDown, flat: Minus };
const GOOD = { fg: 'var(--eval-pass)', bg: 'rgba(34, 197, 94, 0.12)' };
const BAD = { fg: 'var(--eval-fail)', bg: 'rgba(239, 68, 68, 0.12)' };
const PLAIN = { fg: 'var(--text-secondary)', bg: 'var(--bg-surface)' };
const QUIET = { fg: 'var(--text-muted)', bg: 'var(--bg-surface)' };

/**
 * The arrow says which way; the colour says whether that is good, and only
 * the caller knows. `unjudged` draws the arrow without a colour: a cost that
 * rose with the traffic, or a difference no test has called.
 */
export function drawChange(change: Change, rise: 'good' | 'bad' | 'unjudged'): { icon: LucideIcon; fg: string; bg: string } {
  if (change.direction === null || change.direction === 'flat') return { icon: Minus, ...QUIET };
  const icon = ICON[change.direction];
  if (rise === 'unjudged') return { icon, ...PLAIN };
  return { icon, ...((change.direction === 'up') === (rise === 'good') ? GOOD : BAD) };
}
