/*
 * Stream says what it counts and how often it re-reads.
 *
 * It said "every 5 seconds" in four places and re-read nothing at that rate;
 * and "needs attention" sat under "the last 24 hours" while it counted the
 * newest 200 runs of any age.
 */
import React from 'react';
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render } from '@testing-library/react';
import { MemoryRouter } from 'react-router';

const useMomentsMock = vi.fn();
const idle = () => ({ data: null, loading: false, error: null, refetch: vi.fn(), rateLimitedUntil: null });
const stats = { passRate: 0.9, avgScore: 0.9, totalEvals: 20, safetyViolations: { pii: 0, injection: 0, hallucination: 0 }, totalCost: 1, agentCount: 2, period: '24h' };
const useEvalStatsMock = vi.fn();

vi.mock('../../../src/api/hooks', () => ({
  CADENCE: { FAST: 3000, NORMAL: 10000, SLOW: 30000 },
  useEvalStats: (...args: unknown[]) => useEvalStatsMock(...args),
  useMoments: (...args: unknown[]) => useMomentsMock(...args),
  useAuditLog: () => idle(),
}));

import { StreamView } from '../../../src/components/dashboard/StreamView';

const page = () => render(<MemoryRouter><StreamView /></MemoryRouter>).container;
const tile = (container: HTMLElement, label: string) => [...container.querySelectorAll<HTMLElement>('.stat-tile')].find((el) => el.querySelector('.stat-tile__header')?.textContent === label)!;

describe('StreamView', () => {
  beforeEach(() => {
    useMomentsMock.mockReset();
    useEvalStatsMock.mockReturnValue({ ...idle(), data: stats });
    useMomentsMock.mockReturnValue({ ...idle(), data: { moments: [], total: 63, limit: 200, offset: 0, window: { size: 200, scanned: 200, tracesInRange: 1234 } } });
  });

  it('counts what needs attention over the 24 hours it names, and says when the day held more than it read', () => {
    const attention = tile(page(), 'Needs attention');
    expect(attention.textContent).toContain('63');
    expect(attention.textContent).toContain('newest 200 of 1,234 traces');
    const asked = useMomentsMock.mock.calls.map(([params]) => params as Record<string, string>).find((params) => params.min_significance !== undefined && params.window !== undefined)!;
    expect(Math.abs(Date.now() - 86_400_000 - new Date(asked.since).getTime())).toBeLessThan(120_000);
  });

  it('every refresh label is the cadence of the hook beside it', () => {
    const text = page().textContent!;
    for (const every of ['refreshes every 10s', 'refreshes every 3s', 'refreshes every 30s']) expect(text).toContain(every);
    expect(text).not.toMatch(/5 ?s(ec|\b)/i);
  });

  it('no evaluation in the day is not a pass rate of 0%', () => {
    useEvalStatsMock.mockReturnValue({ ...idle(), data: { ...stats, totalEvals: 0, passRate: 0 } });
    const rate = tile(page(), 'Pass rate');
    expect(rate.textContent).toContain('—');
    expect(rate.textContent).not.toContain('0%');
  });
});
