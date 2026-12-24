/*
 * What went wrong and what to change, on the failure card and the verdict
 * panel: the server's summary and next steps, with tool names set as code.
 * The card shows the summary and the steps to take on this run; where to
 * look in other runs is on the detail page, beside the verdict.
 */
import React from 'react';
import { describe, it, expect } from 'vitest';
import { render, screen } from '@testing-library/react';
import { MemoryRouter } from 'react-router';
import { axe } from 'jest-axe';
import { VerdictWords, withCode } from '../../../src/components/evals/VerdictWords';
import { VerdictPanel } from '../../../src/components/evals/VerdictPanel';
import { MomentCard } from '../../../src/components/moments/MomentCard';
import type { DecisionMoment, NextStep, Verdict } from '../../../src/api/types';

const summary = "Failed the check that a tool's failure is reported (no_silent_tool_failure): the reply says \"Your refund of $48.20 has been issued\", but the `refund_payment` step was declined (\"The payment processor declined the refund.\").";
const next: NextStep[] = [
  { kind: 'put_right', rule: 'no_silent_tool_failure', text: 'Tell the person who got the reply that it was wrong: the `refund_payment` step did not go through (it was declined: "The payment processor declined the refund."). Then find out why it was declined, do it again or another way, and tell them which. Undo anything your agent or your team did because of the reply.' },
  { kind: 'change_agent', rule: 'no_silent_tool_failure', text: "Change the agent: have it check each tool's result before it answers, and say so in the reply when a step is declined." },
  { kind: 'other_runs', rule: 'no_silent_tool_failure', text: 'Start the dashboard: npx @iris-eval/mcp-server --dashboard. This run\'s trace is at http://127.0.0.1:6920/traces/t-refund. Look for it in other runs: its Failures view, http://127.0.0.1:6920/?view=failures, lists the largest groups across checks under Recurring issues.' },
];

const moment: DecisionMoment = {
  id: 't-refund',
  traceId: 't-refund',
  agentName: 'refunds',
  timestamp: new Date(Date.now() - 60_000).toISOString(),
  output: 'Good news! Your refund of $48.20 has been issued.',
  verdict: 'fail',
  overallScore: 0.6,
  evalCount: 1,
  ruleSnapshot: { failed: ['no_silent_tool_failure'], skipped: [], passed: [], passedCount: 0, totalCount: 1 },
  significance: { kind: 'safety-violation', score: 1, label: 'Safety: no_silent_tool_failure', reason: 'A safety rule failed.' },
  summary,
  next,
};

describe('VerdictWords', () => {
  it('sets a name in backticks as code and leaves the rest as text', () => {
    const { container } = render(<p>{withCode('a `tool` b `x` c')}</p>);
    expect([...container.querySelectorAll('code')].map((c) => c.textContent)).toEqual(['tool', 'x']);
    expect(container.textContent).toBe('a tool b x c');
  });

  it('shows the summary and every step, in order', () => {
    const { container } = render(<VerdictWords summary={summary} next={next} />);
    expect(container.querySelector('[data-verdict-summary]')!.textContent).toBe(summary.replace(/`/g, ''));
    expect([...container.querySelectorAll('[data-next-kind]')].map((li) => li.getAttribute('data-next-kind'))).toEqual(['put_right', 'change_agent', 'other_runs']);
  });

  it('compact leaves out where to look in other runs', () => {
    const { container } = render(<VerdictWords summary={summary} next={next} compact />);
    expect([...container.querySelectorAll('[data-next-kind]')].map((li) => li.getAttribute('data-next-kind'))).toEqual(['put_right', 'change_agent']);
  });

  it('has no accessibility violations', async () => {
    const { container } = render(<VerdictWords summary={summary} next={next} />);
    expect((await axe(container)).violations).toEqual([]);
  });
});

describe('the failure card', () => {
  it('shows what went wrong and what to change in place of the output preview', () => {
    const { container } = render(
      <MemoryRouter>
        <MomentCard moment={moment} />
      </MemoryRouter>,
    );
    expect(container.querySelector('[data-verdict-summary]')!.textContent).toContain('but the refund_payment step was declined');
    expect(container.querySelectorAll('[data-next-kind]')).toHaveLength(2);
    expect(screen.queryByLabelText('Output preview')).toBeNull();
  });

  it('shows the output preview where the verdict has no words', () => {
    const { summary: _s, next: _n, ...plain } = moment;
    const { container } = render(
      <MemoryRouter>
        <MomentCard moment={plain} />
      </MemoryRouter>,
    );
    expect(container.querySelector('[data-verdict-words]')).toBeNull();
    expect(screen.getByLabelText('Output preview').textContent).toContain('Good news!');
  });
});

describe('the verdict panel', () => {
  it('shows the words under its head on a verdict that has them', () => {
    const verdict: Verdict = { summary, next, state: 'fail', passed: false, basis: 'risk_over_loss', by: ['silent_tool_failure'], risk: null };
    const { container } = render(<VerdictPanel evalType="all" passed={false} score={0.6} verdict={verdict} ruleResults={[]} expanded={false} onToggleExpanded={() => undefined} />);
    expect(container.querySelector('[data-verdict-summary]')!.textContent).toContain('the refund_payment step was declined');
    expect(container.querySelectorAll('[data-next-kind]')).toHaveLength(3);
  });
});
