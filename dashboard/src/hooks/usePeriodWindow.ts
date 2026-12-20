import { useMemo, useState } from 'react';
import { periodToDays, type Period } from '../components/dashboard/PeriodSelector';
import { usePolling } from './usePolling';

const MINUTE = 60_000;
const DAY = 86_400_000;

export interface PeriodWindow {
  /** Where this period starts: `period` before now, to the minute. */
  since: string;
  /** Where the period before it starts. */
  priorSince: string;
}

export function periodWindow(period: Period, now: number): PeriodWindow {
  const end = Math.floor(now / MINUTE) * MINUTE;
  const length = periodToDays(period) * DAY;
  return { since: new Date(end - length).toISOString(), priorSince: new Date(end - 2 * length).toISOString() };
}

/**
 * The one window every figure on a page is read over. The server counts a
 * period back from the moment it is asked; a list asked for from midnight
 * covered up to a day more and disagreed with the tiles beside it. Moves
 * on once a minute, so a page left open keeps agreeing and its queries are
 * not new ones on every render.
 */
export function usePeriodWindow(period: Period): PeriodWindow {
  const [now, setNow] = useState(() => Date.now());
  usePolling(() => setNow(Date.now()), MINUTE);
  return useMemo(() => periodWindow(period, now), [period, now]);
}
