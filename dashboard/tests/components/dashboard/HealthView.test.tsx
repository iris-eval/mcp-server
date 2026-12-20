/*
 * HealthView — the total-cost tile names the estimated part of the total.
 *
 * Since 0.20.0 a trace that reports no cost is stored with one Iris
 * estimated from its tokens at list price; GET /api/v1/eval-stats carries
 * that part as `estimatedCost`. The tile must say how much of its total is
 * an estimate, and say nothing when none of it is. The API layer is mocked.
 *
 * And the page counts one window: every part of it that says how many
 * evaluations there were says the same number.
 */
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render } from '@testing-library/react';
import { MemoryRouter } from 'react-router';
import type { DecisionMoment, EvalStats } from '../../../src/api/types';

const useEvalStatsMock = vi.fn();
const useMomentsMock = vi.fn();
const idle = () => ({ data: null, loading: false, error: null, refetch: vi.fn(), rateLimitedUntil: null });

vi.mock('../../../src/api/hooks', () => ({
  CADENCE: { NORMAL: 10_000, SLOW: 30_000, FAST: 5_000 },
  useEvalStats: (...args: unknown[]) => useEvalStatsMock(...args),
  useEvalTrend: () => idle(),
  useMoments: (...args: unknown[]) => useMomentsMock(...args),
  useEvalRules: () => idle(),
  useAuditLog: () => idle(),
  useBuiltInRules: () => idle(),
}));

import { HealthView, flaggedSummary } from '../../../src/components/dashboard/HealthView';

const stats = (over: Partial<EvalStats>): EvalStats => ({
  passRate: 0.9,
  avgScore: 0.9,
  totalEvals: 10,
  safetyViolations: { pii: 0, injection: 0, hallucination: 0 },
  totalCost: 0.0385,
  agentCount: 1,
  period: '30d',
  ...over,
});

function costTile(container: HTMLElement): HTMLElement {
  const tile = [...container.querySelectorAll<HTMLElement>('.stat-tile')].find((el) => el.querySelector('.stat-tile__header')?.textContent === 'Total cost');
  expect(tile, 'the Total cost tile renders').toBeDefined();
  return tile!;
}

describe('HealthView · total cost', () => {
  beforeEach(() => {
    useEvalStatsMock.mockReset();
    useMomentsMock.mockImplementation(idle);
  });

  it('names the estimated part of the total as est.', () => {
    useEvalStatsMock.mockReturnValue({ ...idle(), data: stats({ estimatedCost: 0.0285 }) });
    const { container } = render(<MemoryRouter><HealthView /></MemoryRouter>);
    const tile = costTile(container);
    expect(tile.textContent).toContain('$0.0385');
    expect(tile.textContent).toContain('· $0.0285 est.');
  });

  it('says nothing about estimates when none of the total was estimated, or the server does not report it', () => {
    for (const data of [stats({ estimatedCost: 0 }), stats({})]) {
      useEvalStatsMock.mockReturnValue({ ...idle(), data });
      const { container, unmount } = render(<MemoryRouter><HealthView /></MemoryRouter>);
      const tile = costTile(container);
      expect(tile.textContent).toContain('$0.0385');
      expect(tile.textContent).not.toContain('est.');
      unmount();
    }
  });
});

const flagged = (id: string, verdict: 'pass' | 'fail', kind: DecisionMoment['significance']['kind']): DecisionMoment => ({
  id,
  traceId: id,
  agentName: 'support',
  timestamp: new Date().toISOString(),
  verdict,
  overallScore: 0.9,
  evalCount: 1,
  ruleSnapshot: { failed: [], skipped: [], passed: [], passedCount: 0, totalCount: 1 },
  significance: { kind, score: 0.9, label: 'fixture', reason: 'fixture' },
});

describe('HealthView · one window', () => {
  beforeEach(() => {
    useEvalStatsMock.mockReset();
    useEvalStatsMock.mockImplementation((period: string) => ({
      ...idle(),
      data: period === '7d' ? stats({ totalEvals: 158, passed: 144, notChecked: 4, passRate: 144 / 158, totalCost: 10 }) : stats({ totalEvals: 258, passed: 235, totalCost: 14 }),
    }));
    // The list beside the tiles holds its newest 200 of more: no count may come from it as if it were the period.
    useMomentsMock.mockReturnValue({ ...idle(), data: { moments: [flagged('a', 'pass', 'cost-spike'), flagged('b', 'fail', 'normal-fail')], total: 163, limit: 200, offset: 0 } });
  });

  const page = () => render(<MemoryRouter initialEntries={['/?view=health&period=7d']}><HealthView /></MemoryRouter>).container;
  const donut = (container: HTMLElement, title: string) => container.querySelector<HTMLElement>(`[role="region"][aria-label="${title}"]`)!;

  it('the verdict mix holds the evaluations the tiles count, and adds up to them', () => {
    const container = page();
    const tile = [...container.querySelectorAll<HTMLElement>('.stat-tile')].find((el) => el.querySelector('.stat-tile__header')?.textContent === 'Total evals');
    expect(tile?.textContent).toContain('158');
    const mix = donut(container, 'Verdict mix').textContent!;
    expect(mix).toContain('158');
    expect(mix).not.toContain('163');
    for (const part of ['144', '10', '4']) expect(mix).toContain(part);
  });

  it('every list on the page is asked for from the same moment, seven days back from now', () => {
    page();
    const asked = useMomentsMock.mock.calls.map(([params]) => params as { since: string; until?: string });
    const starts = new Set(asked.filter((a) => a.until === undefined).map((a) => a.since));
    expect(starts.size).toBe(1);
    const since = new Date([...starts][0]!).getTime();
    expect(Math.abs(Date.now() - 7 * 86_400_000 - since)).toBeLessThan(120_000);
  });

  it('flagged is not failed: a flagged run that passed is counted as one', () => {
    expect(flaggedSummary([flagged('a', 'pass', 'cost-spike'), flagged('b', 'fail', 'normal-fail'), flagged('c', 'pass', 'normal-pass')])).toBe('1 failed · 1 passed');
    const mix = donut(page(), 'Significance mix').textContent!;
    expect(mix).toContain('flagged');
    expect(mix).toContain('1 failed · 1 passed');
    expect(mix).toContain('newest 2 of 163 traces');
  });

  it('a change of nothing is written the same way on the tile and on the gauge', () => {
    useEvalStatsMock.mockImplementation((period: string) => ({ ...idle(), data: period === '7d' ? stats({ totalEvals: 100, passed: 90, passRate: 0.9 }) : stats({ totalEvals: 200, passed: 180, passRate: 0.9 }) }));
    const text = page().textContent!;
    // The tile, the gauge, and the gauge's own description.
    expect(text.match(/(?<!\d)0 pts/g)).toHaveLength(3);
    expect(text).not.toMatch(/[+-]0/);
  });
});
