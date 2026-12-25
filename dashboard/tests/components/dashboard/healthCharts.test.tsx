/*
 * The charts draw what was counted, at its own size.
 *
 *   - Biggest movers showed an agent's whole pass rate as a rise when the
 *     period before held no run of it.
 *   - The pass-rate trend was a filled area on a floor worked out from the
 *     data, so a fall from 100% to 80% filled most of the plot.
 *   - A rule deployed after the last bucket was not marked, and the note said
 *     no rule had been deployed.
 *   - The change sentence drew a rise in cost, and in failures, green.
 */
import React from 'react';
import { describe, it, expect } from 'vitest';
import { render } from '@testing-library/react';
import { MemoryRouter } from 'react-router';
import { BiggestMoversTable, computeMovers } from '../../../src/components/dashboard/charts/BiggestMoversTable';
import { PassRateAreaChart } from '../../../src/components/dashboard/charts/PassRateAreaChart';
import { ChangeBanner } from '../../../src/components/dashboard/charts/ChangeBanner';
import { HorizontalBarChart } from '../../../src/components/dashboard/charts/HorizontalBarChart';
import { bucketByDay } from '../../../src/components/dashboard/charts/StackedBarByDay';
import type { AuditLogEntry, DecisionMoment, DriftComparison, EvalTrendPoint, MomentVerdict } from '../../../src/api/types';

const DAY = 86_400_000;
const now = Date.now();
const since = new Date(now - 7 * DAY).toISOString();
const ago = (days: number): string => new Date(now - days * DAY).toISOString();

let n = 0;
const moment = (agentName: string, daysAgo: number, verdict: MomentVerdict): DecisionMoment => {
  n += 1;
  return {
    id: `m-${n}`,
    traceId: `t-${n}`,
    agentName,
    timestamp: ago(daysAgo),
    verdict,
    overallScore: 0.9,
    evalCount: verdict === 'unevaluated' ? 0 : 1,
    ruleSnapshot: { failed: verdict === 'fail' ? ['min_output_length'] : [], skipped: [], passed: [], passedCount: 0, totalCount: 1 },
    significance: verdict === 'fail' ? { kind: 'normal-fail', score: 0.5, label: 'Fail', reason: 'f' } : { kind: 'normal-pass', score: 0.1, label: 'Pass', reason: 'f' },
  };
};
const runs = (agent: string, daysAgo: number, passed: number, failed: number): DecisionMoment[] => [
  ...Array.from({ length: passed }, () => moment(agent, daysAgo, 'pass')),
  ...Array.from({ length: failed }, () => moment(agent, daysAgo, 'fail')),
];

describe('Biggest movers', () => {
  it('an agent with no run in the period before has no change to show', () => {
    expect(computeMovers(runs('new-agent', 1, 9, 1), [], since, now)).toEqual([]);
    expect(computeMovers(runs('thin-agent', 1, 9, 1), runs('thin-agent', 9, 2, 0), since, now)).toEqual([]);
  });

  it('a run nobody judged is neither a pass nor a failure, so it does not make up the number', () => {
    const unjudged = [1, 2, 3].map(() => moment('quiet', 9, 'unevaluated'));
    expect(computeMovers(runs('quiet', 1, 3, 0), unjudged, since, now)).toEqual([]);
  });

  it('shows the counts a change was worked out from, in points', () => {
    const { container } = render(
      <MemoryRouter>
        <BiggestMoversTable currentMoments={runs('support', 1, 3, 1)} priorMoments={runs('support', 9, 5, 0)} since={since} periodLabel="7d" />
      </MemoryRouter>,
    );
    const row = container.querySelector('[data-mover="support"]');
    expect(row?.querySelector('[data-mover-counts]')?.textContent).toBe('5 of 5 → 3 of 4');
    expect(row?.textContent).toContain('-25 pts');
  });

  it('a stretch with no run is left out of the line, not drawn as zero', () => {
    const [mover] = computeMovers([...runs('support', 6.5, 2, 0), ...runs('support', 0.5, 2, 0)], runs('support', 9, 3, 0), since, now);
    expect(mover?.series).toEqual([1, 1]);
  });
});

const bucket = (daysAgo: number, evalCount: number, passed: number, notChecked = 0): EvalTrendPoint => ({
  timestamp: ago(daysAgo),
  evalCount,
  passed,
  notChecked,
  passRate: passed / evalCount,
  avgScore: 0.9,
});

describe('Pass rate trend', () => {
  const trend = [bucket(6, 20, 18), bucket(4, 20, 20), bucket(2, 20, 16)];
  const audit = (entry: Partial<AuditLogEntry>): AuditLogEntry => ({ ts: ago(0), action: 'rule.deploy', user: 'local', ruleId: 'r1', ruleName: 'my_rule', ...entry });
  const chart = (entries: AuditLogEntry[]) => render(<MemoryRouter><PassRateAreaChart trend={trend} auditEntries={entries} periodLabel="7d" since={since} /></MemoryRouter>).container;

  it('is drawn on an axis from 0 to 100%', () => {
    const labels = [...chart([]).querySelectorAll('svg text')].map((t) => t.textContent);
    expect(labels).toContain('0%');
    expect(labels).toContain('100%');
    // The line is drawn on that axis too: it starts on the first measured point.
    const svg = chart([]).querySelector('svg[role="img"]')!;
    const first = svg.querySelector('circle')!;
    const [x, y] = /^M([\d.]+),([\d.]+)/.exec(svg.querySelector('path[fill="none"]')!.getAttribute('d')!)!.slice(1).map(Number);
    expect(x).toBeCloseTo(Number(first.getAttribute('cx')), 1);
    expect(y).toBeCloseTo(Number(first.getAttribute('cy')), 1);
  });

  it('marks a rule deployed a moment ago, after the last bucket', () => {
    const container = chart([audit({ ts: new Date(now - 1000).toISOString() })]);
    expect(container.querySelector('desc')?.textContent).toContain('1 rule change in this window');
    expect(container.textContent).not.toContain('No rule was deployed');
  });

  it('keeps the count of a cluster on the right edge inside the picture', () => {
    const container = chart(['a', 'b', 'c'].map((id) => audit({ ruleId: id, ruleName: id })));
    const count = [...container.querySelectorAll('text')].find((t) => t.textContent === '×3')!;
    expect(count.getAttribute('text-anchor')).toBe('end');
    expect(Number(count.getAttribute('x'))).toBeLessThan(0);
  });

  it('says no rule changed only when none did', () => {
    expect(chart([]).textContent).toContain('No rule was deployed');
    expect(chart([audit({ ts: ago(20) })]).textContent).toContain('No rule was deployed');
  });

  it('does not mark a change that was recorded and not made', () => {
    const notMade = audit({ ts: new Date(now - 1000).toISOString(), notMade: { ts: new Date(now - 900).toISOString(), reason: 'the rules file could not be written (ENOSPC)' } });
    expect(chart([notMade]).textContent).toContain('No rule was deployed');
    expect(chart([notMade, audit({ ts: new Date(now - 2000).toISOString(), ruleId: 'r2' })]).querySelector('desc')?.textContent).toContain('1 rule change in this window');
  });
});

describe('What changed', () => {
  const drift: DriftComparison = {
    period: '7d',
    run: null,
    current: { since, until: null, evaluated: 40, passed: 30, passRate: 0.75, interval: { lo: 0.6, hi: 0.86 } },
    prior: { since: ago(14), until: since, evaluated: 40, passed: 34, passRate: 0.85, interval: { lo: 0.71, hi: 0.93 } },
    difference: { delta: -0.1, lo: -0.271, hi: 0.079, significant: false },
    enoughEvidence: true,
    minimumPerWindow: 10,
    smallestDetectable: 0.3,
  } as DriftComparison;

  it('a rise in cost or in failures is never green, and an uncalled change has no colour', () => {
    const { container } = render(
      <MemoryRouter>
        <ChangeBanner currentMoments={runs('a', 1, 1, 1)} priorMoments={runs('a', 9, 2, 0)} periodLabel="7d" drift={drift} costChange={0.5} />
      </MemoryRouter>,
    );
    const pill = (what: string) => container.querySelector<HTMLElement>(`[data-change="${what}"]`)!;
    expect(pill('cost').textContent).toBe('+50%');
    expect(pill('cost').getAttribute('style')).not.toMatch(/eval-(pass|fail)/);
    expect(pill('categories').textContent).toBe('+1');
    expect(pill('categories').getAttribute('style')).toContain('--eval-fail');
    expect(pill('pass-rate').getAttribute('style')).not.toMatch(/eval-(pass|fail)/);
  });

  it('writes the interval and the detectable change in points', () => {
    const { container } = render(
      <MemoryRouter>
        <ChangeBanner currentMoments={runs('a', 1, 1, 1)} priorMoments={runs('a', 9, 2, 0)} periodLabel="7d" drift={drift} />
      </MemoryRouter>,
    );
    expect(container.textContent).toContain('95% interval -27.1 to 7.9 pts');
    expect(container.textContent).toContain('a change smaller than 30.0 pts');
  });
});

describe('Verdicts per day and ranked bars', () => {
  it('a day holds every evaluation of it, the part that was not checked named apart', () => {
    const days = bucketByDay([bucket(1, 10, 7, 1)], since, new Date(now));
    expect(days.reduce((a, d) => a + d.total, 0)).toBe(10);
    const day = days.find((d) => d.total > 0)!;
    expect([day.pass, day.fail, day.unknown]).toEqual([7, 2, 1]);
  });

  it('says how many bars it left out', () => {
    const bars = Array.from({ length: 11 }, (_, i) => ({ id: `r${i}`, label: `rule_${i}`, value: 11 - i }));
    const { container } = render(<MemoryRouter><HorizontalBarChart title="Top failing rules" bars={bars} /></MemoryRouter>);
    expect(container.textContent).toContain('top 8 of 11');
  });
});
