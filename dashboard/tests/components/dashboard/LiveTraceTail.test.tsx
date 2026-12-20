/*
 * The live trace tail survives a trace that recorded no cost.
 *
 * The API serializes a missing cost as `costUsd: null`, not undefined —
 * the shape every REST or CLI ingest without a price produces. The tail
 * guarded only `undefined`, so one such trace threw `null.toFixed` and the
 * whole Stream view showed the error boundary; the labels state spec's own
 * stored trace found it on the Firefox half of CI.
 *
 * And each row says whether the run was judged: a run logged without asking
 * for a verdict looked the same as one that passed.
 */
import React from 'react';
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render } from '@testing-library/react';
import { MemoryRouter } from 'react-router';
import { axe } from 'jest-axe';
import type { DecisionMoment } from '../../../src/api/types';

const useMomentsMock = vi.fn();
vi.mock('../../../src/api/hooks', () => ({
  useMoments: (...args: unknown[]) => useMomentsMock(...args),
  CADENCE: { FAST: 3000, NORMAL: 10000, SLOW: 30000 },
}));

import { LiveTraceTail, TAIL_LIMIT } from '../../../src/components/dashboard/charts/LiveTraceTail';

function trace(id: string, extra: Partial<DecisionMoment> = {}): DecisionMoment {
  return {
    id,
    traceId: id,
    agentName: `agent-${id}`,
    timestamp: new Date(Date.now() - 60_000).toISOString(),
    verdict: 'pass',
    overallScore: 1,
    evalCount: 1,
    ruleSnapshot: { failed: [], skipped: [], passed: ['no_pii'], passedCount: 1, totalCount: 1 },
    significance: { kind: 'normal-pass', score: 0.1, label: 'Pass', reason: 'fixture' },
    ...extra,
  };
}

const query = (moments: DecisionMoment[]) => ({ data: { moments, total: moments.length, limit: TAIL_LIMIT, offset: 0 }, loading: false, error: null, refetch: vi.fn(), rateLimitedUntil: null });

describe('LiveTraceTail: a trace with no cost', () => {
  beforeEach(() => {
    useMomentsMock.mockReset();
  });

  it('renders "—" for a null cost — the shape the server actually serializes — and the priced rows beside it', () => {
    useMomentsMock.mockReturnValue(query([trace('t-null', { costUsd: null as unknown as number }), trace('t-priced', { costUsd: 0.0123 })]));
    const { container } = render(<MemoryRouter><LiveTraceTail /></MemoryRouter>);
    expect(container.querySelector('[data-tail-cost="t-null"]')?.textContent).toBe('—');
    expect(container.querySelector('[data-tail-cost="t-priced"]')?.textContent).toBe('$0.0123');
  });

  it('renders "—" for an absent cost too', () => {
    useMomentsMock.mockReturnValue(query([trace('t-none')]));
    const { container } = render(<MemoryRouter><LiveTraceTail /></MemoryRouter>);
    expect(container.querySelector('[data-tail-cost="t-none"]')?.textContent).toBe('—');
  });

  it('has no axe violations', async () => {
    useMomentsMock.mockReturnValue(query([trace('t-null', { costUsd: null as unknown as number }), trace('t-none', { verdict: 'unevaluated', evalCount: 0 })]));
    const { container } = render(<MemoryRouter><LiveTraceTail /></MemoryRouter>);
    expect((await axe(container)).violations).toEqual([]);
  });
});

describe('LiveTraceTail: whether each run was judged', () => {
  it('tells a run nobody asked to judge from one that passed, failed or could not be checked', () => {
    useMomentsMock.mockReturnValue(
      query([
        trace('t-pass'),
        trace('t-fail', { verdict: 'fail', significance: { kind: 'normal-fail', score: 0.5, label: 'Fail', reason: 'fixture' } }),
        trace('t-not-asked', { verdict: 'unevaluated', evalCount: 0 }),
        trace('t-not-checked', { verdict: 'unevaluated', evalCount: 1 }),
      ]),
    );
    const { container } = render(<MemoryRouter><LiveTraceTail /></MemoryRouter>);
    expect([...container.querySelectorAll('[data-tail-verdict]')].map((el) => el.textContent)).toEqual(['PASS', 'FAIL', 'NOT EVALUATED', 'NOT CHECKED']);
  });

  it('says how often it re-reads, from the cadence it re-reads at', () => {
    useMomentsMock.mockReturnValue(query([trace('t-pass')]));
    const { container } = render(<MemoryRouter><LiveTraceTail /></MemoryRouter>);
    expect(useMomentsMock).toHaveBeenCalledWith({ limit: String(TAIL_LIMIT) }, 3000);
    expect(container.textContent).toContain('3s');
    expect(container.textContent).not.toMatch(/5\s?s\b/i);
  });
});
