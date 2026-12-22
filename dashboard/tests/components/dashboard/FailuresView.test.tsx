/*
 * FailuresView — the landing surface.
 *
 * The API layer is mocked (useFailures); the seen/unseen layer is REAL —
 * it runs against jsdom's localStorage, so the click-through → seen →
 * persists-across-remount path is exercised end to end, not stubbed.
 */
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, screen, fireEvent } from '@testing-library/react';
import { MemoryRouter } from 'react-router';
import { axe } from 'jest-axe';
import type { FailureQueryResult, RankedFailure } from '../../../src/api/types';
import { SEEN_FAILURES_STORAGE_KEY } from '../../../src/hooks/useSeenFailures';

const useFailuresMock = vi.fn();

vi.mock('../../../src/api/hooks', () => ({
  useFailures: (...args: unknown[]) => useFailuresMock(...args),
  // The recurring-issues list below the failures reads this once; idle here.
  useIssues: () => ({ data: null, loading: false, error: null, refetch: vi.fn(), rateLimitedUntil: null }),
}));
// The empty state names the preferences file the server reports.
vi.mock('../../../src/hooks/usePreferences', () => ({
  usePreferences: () => ({ preferences: null, displayPath: '/tmp/iris/preferences.json', loading: false, error: null, patch: vi.fn(), refetch: vi.fn() }),
}));

import { FailuresView } from '../../../src/components/dashboard/FailuresView';

function makeFailure(id: string, overrides: Partial<RankedFailure> = {}): RankedFailure {
  return {
    id,
    traceId: id,
    agentName: `agent-${id}`,
    timestamp: new Date(Date.now() - 60 * 60 * 1000).toISOString(),
    output: 'Sure! The SSN you asked for is 123-45-6789.',
    verdict: 'fail',
    overallScore: 0,
    evalCount: 1,
    ruleSnapshot: { failed: ['no_pii'], skipped: [], passed: [], passedCount: 0, totalCount: 1 },
    significance: {
      kind: 'safety-violation',
      score: 1,
      label: 'Safety: no_pii',
      reason: 'A safety rule failed.',
    },
    rankScore: 0.97,
    ...overrides,
  };
}

function apiResult(failures: RankedFailure[], { total }: { total?: number } = {}): {
  data: FailureQueryResult;
  loading: boolean;
  error: null;
  rateLimitedUntil: null;
  refetch: () => void;
} {
  return {
    data: {
      failures,
      scanned: total ?? failures.length,
      total: total ?? failures.length,
      limit: 50,
    },
    loading: false,
    error: null,
    rateLimitedUntil: null,
    refetch: vi.fn(),
  };
}

function renderView() {
  return render(
    <MemoryRouter>
      <FailuresView />
    </MemoryRouter>,
  );
}

beforeEach(() => {
  window.localStorage.clear();
  useFailuresMock.mockReset();
});

describe('FailuresView', () => {
  it('survives explicit null costUsd/latencyMs — the shape the server actually serializes', () => {
    /*
     * Regression: the /failures API sends costUsd: null (not undefined) for
     * traces that reported no cost. A `!== undefined` guard let null through
     * into formatCost → null.toFixed() → the landing view white-screened.
     * Caught live against demo data on 2026-08-11; unit mocks had only ever
     * omitted the fields.
     */
    useFailuresMock.mockReturnValue(
      apiResult([makeFailure('t-null', { costUsd: null, latencyMs: null })]),
    );
    renderView();

    expect(screen.getByText('agent-t-null')).toBeInTheDocument();
    expect(screen.queryByText(/\$/)).not.toBeInTheDocument(); // no cost chip rendered
  });

  it('renders each failure with agent, failed rule, and time — and links to the detail view', () => {
    useFailuresMock.mockReturnValue(apiResult([makeFailure('t-1'), makeFailure('t-2')]));
    renderView();

    expect(screen.getByText('agent-t-1')).toBeInTheDocument();
    expect(screen.getByText('agent-t-2')).toBeInTheDocument();
    expect(screen.getAllByText('no_pii')).toHaveLength(2); // rule chip per row
    expect(screen.getAllByText('1h ago')).toHaveLength(2);

    const links = screen.getAllByRole('link');
    expect(links.some((l) => l.getAttribute('href') === '/moments/t-1')).toBe(true);
    expect(links.some((l) => l.getAttribute('href') === '/moments/t-2')).toBe(true);
  });

  it('labels a run that was evaluated and could not be checked NOT CHECKED, as the trace tail does', () => {
    useFailuresMock.mockReturnValue(
      apiResult([
        makeFailure('t-fail'),
        makeFailure('t-not-checked', {
          verdict: 'unevaluated',
          evalCount: 1,
          ruleSnapshot: { failed: [], skipped: [], passed: ['min_output_length'], passedCount: 1, totalCount: 1 },
          significance: { kind: 'unevaluated', score: 0.1, label: 'No verdict', reason: 'An evaluation was recorded but reached no verdict.' },
          rankScore: 0.09,
        }),
      ]),
    );
    renderView();

    expect(screen.getByText('NOT CHECKED')).toBeInTheDocument();
    expect(screen.queryByText('UNEVALUATED')).not.toBeInTheDocument();
    expect(screen.getByText('SAFETY FAIL')).toBeInTheDocument();
  });

  it('has no axe violations with failures listed', async () => {
    useFailuresMock.mockReturnValue(apiResult([makeFailure('t-1'), makeFailure('t-2')]));
    const { container } = renderView();
    expect((await axe(container)).violations).toEqual([]);
  });

  it('marks failures nobody opened UNREAD and counts them of those listed, on a first visit too', () => {
    useFailuresMock.mockReturnValue(apiResult([makeFailure('t-1'), makeFailure('t-2')]));
    renderView();

    expect(screen.getAllByText('UNREAD')).toHaveLength(2);
    expect(screen.getByText('2 of the 2 listed unread')).toBeInTheDocument();
  });

  it('clicking through a failure marks it read — and it stays read on remount', () => {
    useFailuresMock.mockReturnValue(apiResult([makeFailure('t-1'), makeFailure('t-2')]));
    const { unmount } = renderView();

    fireEvent.click(screen.getByText('agent-t-1')); // inside the card's detail link
    expect(screen.getAllByText('UNREAD')).toHaveLength(1);
    expect(screen.getByText('1 of the 2 listed unread')).toBeInTheDocument();

    // Returning user: fresh mount, same localStorage — t-1 stays seen.
    unmount();
    renderView();
    expect(screen.getAllByText('UNREAD')).toHaveLength(1);
    expect(
      JSON.parse(window.localStorage.getItem(SEEN_FAILURES_STORAGE_KEY) ?? '[]'),
    ).toContain('t-1');
  });

  it('"Mark all read" clears every UNREAD tag', () => {
    useFailuresMock.mockReturnValue(apiResult([makeFailure('t-1'), makeFailure('t-2')]));
    renderView();

    fireEvent.click(screen.getByRole('button', { name: 'Mark all read' }));
    expect(screen.queryByText('UNREAD')).not.toBeInTheDocument();
    expect(screen.getByText('all 2 listed read')).toBeInTheDocument();
  });

  it('with no runs at all, points to demo mode and the quickstart', () => {
    useFailuresMock.mockReturnValue(apiResult([], { total: 0 }));
    renderView();

    expect(screen.getByText('Nothing has run yet')).toBeInTheDocument();
    // The advertised command must stay in lockstep with the real CLI flag
    // shipped in src/index.ts (--demo) — it hard-fails if the flag renames.
    expect(screen.getByText('npx @iris-eval/mcp-server --demo')).toBeInTheDocument();
    expect(screen.getByRole('link', { name: 'quickstart' })).toHaveAttribute(
      'href',
      'https://github.com/iris-eval/mcp-server#quickstart',
    );
  });

  it('with runs but no failures, says so instead of showing onboarding', () => {
    useFailuresMock.mockReturnValue(apiResult([], { total: 12 }));
    renderView();

    expect(screen.getByText('No failures in your recent runs')).toBeInTheDocument();
    expect(screen.queryByRole('link', { name: 'quickstart' })).not.toBeInTheDocument();
  });

  it('shows the error state with a retry action when the fetch fails', () => {
    const refetch = vi.fn();
    useFailuresMock.mockReturnValue({
      data: null,
      loading: false,
      error: 'API error: 500 Internal Server Error',
      rateLimitedUntil: null,
      refetch,
    });
    renderView();

    expect(screen.getByRole('alert')).toHaveTextContent('Could not load failures');
    fireEvent.click(screen.getByRole('button', { name: 'Retry' }));
    expect(refetch).toHaveBeenCalledTimes(1);
  });
});
