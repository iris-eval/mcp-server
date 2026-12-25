/*
 * MakeRuleModal — the composer must tell the truth about what it deploys.
 *
 *   - Severity: v0.5.0 turned high/critical from a sort key into a hard
 *     veto. The dropdown used to render bare `low/medium/high/critical`
 *     with no label, hint or tooltip (#375 item 3).
 *   - Cost pre-fill: a moment where cost_under_threshold failed used to
 *     pre-fill a rule NAMED cost cap whose check type was max_length with
 *     value 0.05 — "output must be at most 0.05 characters".
 *   - Cost cap: it then suggested $0.05 whatever the run, under what a normal
 *     run of that agent cost, and failed about half the runs it was previewed
 *     on. It starts from the threshold the run failed.
 *   - Confirm: the box opened under the form's fold with focus left on a
 *     button that was gone, and "last 7d" stood for the newest 1,000 traces.
 */
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, screen, fireEvent, waitFor } from '@testing-library/react';
import { MemoryRouter } from 'react-router';
import { axe } from 'jest-axe';
import type { DecisionMomentDetail, EvalRuleResult, RulePreviewResult } from '../../../src/api/types';

const previewMock = vi.fn();
vi.mock('../../../src/api/client', async (importOriginal) => {
  const original = await importOriginal<typeof import('../../../src/api/client')>();
  return { ...original, api: { ...original.api, previewCustomRule: (...args: unknown[]) => previewMock(...args) } };
});

import {
  MakeRuleModal,
  buildDefinition,
  noneCheckedWords,
  notJudgedSentence,
  outOfTimeSentence,
  previewScope,
  suggestInitialState,
} from '../../../src/components/moments/MakeRuleModal';
import { SCORE_ONLY_SENTENCE, VETO_SENTENCE } from '../../../src/components/shared/tooltipText';

function moment(failed: string[]): DecisionMomentDetail {
  return {
    id: 'moment-1',
    traceId: 'trace-1',
    agentName: 'support-triage',
    timestamp: '2026-09-01T12:00:00Z',
    verdict: failed.length ? 'partial' : 'pass',
    overallScore: 0.6,
    evalCount: 1,
    ruleSnapshot: { failed, skipped: [], passed: [], passedCount: 3, totalCount: 3 + failed.length },
    significance: { kind: 'normal-fail', score: 0.4, label: 'Partial', reason: 'fixture' },
    evals: [],
  };
}

/** A moment whose run cost $0.14 under a $0.10 threshold, as the engine stamps it. */
function overCap(threshold: number): DecisionMomentDetail {
  const row: EvalRuleResult = {
    ruleName: 'cost_under_threshold',
    passed: false,
    score: 0,
    message: `cost $0.14 exceeds threshold $${threshold}`,
    evidence: [{ type: 'count', stat: 'cost', unit: 'usd', value: 0.14, threshold, thresholdSource: 'default' }],
  };
  return {
    ...moment(['cost_under_threshold']),
    evals: [{ id: 'e-1', evalType: 'all', score: 0.9, passed: true, ruleResults: [row], createdAt: '2026-09-01T12:00:00Z' }],
  };
}

function renderModal(m: DecisionMomentDetail) {
  return render(
    <MemoryRouter>
      <MakeRuleModal moment={m} onClose={vi.fn()} onDeployed={vi.fn()} />
    </MemoryRouter>,
  );
}

describe('MakeRuleModal — severity', () => {
  it('labels the field, describes each option, and explains the selected value', () => {
    renderModal(moment(['min_output_length']));
    const select = screen.getByLabelText(/Severity — what a failure does/) as HTMLSelectElement;
    expect(select.value).toBe('medium');

    const labels = Array.from(select.options).map((o) => o.text);
    expect(labels).toEqual([
      'low — score only',
      'medium — score only',
      'high — hard-fail (veto)',
      'critical — hard-fail (veto)',
    ]);

    // Hint is wired to the select via aria-describedby and states the
    // score-only semantics for medium…
    const hint = document.getElementById(select.getAttribute('aria-describedby') as string);
    expect(hint).not.toBeNull();
    expect(hint!.textContent).toContain(SCORE_ONLY_SENTENCE);

    // …and flips to the hard-fail wording the moment critical is chosen.
    fireEvent.change(select, { target: { value: 'critical' } });
    expect(hint!.textContent).toContain(VETO_SENTENCE);
    // A person choosing a severity is told the verdict, not the API's field names.
    expect(document.body.innerHTML).not.toMatch(/passed=false|critical_failures/);
    expect(select.title).toBe(VETO_SENTENCE);
  });

  it('a safety-derived moment pre-fills high and shows the hard-fail hint immediately', () => {
    renderModal(moment(['no_pii']));
    const select = screen.getByLabelText(/Severity/) as HTMLSelectElement;
    expect(select.value).toBe('high');
    const hint = document.getElementById(select.getAttribute('aria-describedby') as string);
    expect(hint!.textContent).toContain(VETO_SENTENCE);
  });

  it('has no axe violations open', async () => {
    const { container } = renderModal(moment(['no_pii']));
    const results = await axe(container);
    expect(results.violations).toEqual([]);
  });
});

describe('MakeRuleModal — cost-spike pre-fill', () => {
  it('pre-fills a cost_threshold rule, not max_length, at the threshold the run failed', () => {
    const state = suggestInitialState(overCap(0.1));
    expect(state).toMatchObject({
      name: 'my_cost_cap',
      evalType: 'cost',
      ruleType: 'cost_threshold',
      configValue: '0.1',
    });
    expect(buildDefinition(state)).toEqual({
      name: 'my_cost_cap',
      type: 'cost_threshold',
      config: { max_cost: 0.1 },
    });
    expect(suggestInitialState(overCap(2.5)).configValue).toBe('2.5');
  });

  it('suggests no figure of its own when the run carries no threshold', () => {
    expect(suggestInitialState(moment(['cost_under_threshold'])).configValue).toBe('');
    renderModal(moment(['cost_under_threshold']));
    expect((screen.getByLabelText('max_cost') as HTMLInputElement).placeholder).not.toMatch(/\d/);
    expect(screen.getByText(/USD ceiling per trace/).textContent).not.toMatch(/\d/);
  });

  it('renders the cost check type with its max_cost field', () => {
    renderModal(overCap(0.1));
    const type = screen.getByLabelText('Check type') as HTMLSelectElement;
    expect(type.value).toBe('cost_threshold');
    const config = screen.getByLabelText('max_cost') as HTMLInputElement;
    expect(config.value).toBe('0.1');
    expect(screen.getByText(/USD ceiling per trace/)).toBeInTheDocument();
  });

  it('accepts a zero ceiling and rejects a negative or empty one', () => {
    const base = suggestInitialState(moment(['cost_under_threshold']));
    expect(buildDefinition({ ...base, configValue: '0' })?.config).toEqual({ max_cost: 0 });
    expect(buildDefinition({ ...base, configValue: '-1' })).toBeNull();
    expect(buildDefinition({ ...base, configValue: '' })).toBeNull();
    expect(buildDefinition({ ...base, configValue: 'abc' })).toBeNull();
  });
});

describe('MakeRuleModal — preview and confirm', () => {
  const answer = (over: Partial<RulePreviewResult> = {}): RulePreviewResult => ({
    tracesEvaluated: 155,
    tracesInWindow: 155,
    wouldFail: 1,
    wouldPass: 154,
    wouldSkip: 0,
    wouldSkipBy: {},
    notJudged: 0,
    notJudgedBy: {},
    examples: [],
    windowSinceIso: '2026-08-25T12:00:00Z',
    ...over,
  });
  const scrolled = vi.fn();

  beforeEach(() => {
    previewMock.mockReset();
    scrolled.mockReset();
    Element.prototype.scrollIntoView = scrolled;
  });

  async function confirmStep(result: RulePreviewResult) {
    previewMock.mockResolvedValue(result);
    renderModal(overCap(0.1));
    fireEvent.click(screen.getByRole('button', { name: /preview/i }));
    await waitFor(() => expect(screen.getByText(/^Of .+ in the last 7 days:$/)).toBeInTheDocument());
    fireEvent.click(screen.getByRole('button', { name: /^deploy/i }));
    return screen.getByRole('group', { name: 'Confirm deploy' });
  }

  it('the confirm step scrolls into view and takes focus', async () => {
    const box = await confirmStep(answer());
    expect(document.activeElement).toBe(box);
    expect(scrolled.mock.instances).toContain(box);
  });

  it('reads as a sentence at one, and says when the rule runs the way the server runs it', async () => {
    const box = await confirmStep(answer());
    expect(box.textContent).toContain('Of the 155 traces in the last 7 days, 1 would have failed it.');
    expect(box.textContent).not.toMatch(/1 traces|passed=false/);
    for (const door of ['evaluate_output', 'log_trace', 'HTTP', 'OpenTelemetry']) expect(box.textContent).toContain(door);
  });

  it('names the traces it read when the window held more', () => {
    expect(previewScope(answer({ tracesEvaluated: 1000, tracesInWindow: 4210 }))).toBe('the newest 1,000 of 4,210 traces in the last 7 days');
    expect(previewScope(answer({ tracesEvaluated: 1, tracesInWindow: 1 }))).toBe('the 1 trace in the last 7 days');
  });

  /*
   * A trace the preview could not check, where the deployed rule may, such
   * as one whose match a busy host held up, or one the replay's shared
   * breaker left unrun, is neither a pass nor a fail: the confirm step
   * counts failures over the traces the preview checked, and says how many
   * it could not check and why. Each count says who stops: the rule would
   * skip, the preview could not check.
   */
  const twelve = { tracesEvaluated: 12, tracesInWindow: 12 };
  it.each([
    ['none', answer(), 'Of the 155 traces in the last 7 days, 1 would have failed it.'],
    ['none, the rule skipping all,', answer({ ...twelve, wouldFail: 0, wouldPass: 0, wouldSkip: 12, wouldSkipBy: { not_applicable: 12 } }), 'Of the 12 traces in the last 7 days, 0 would have failed it.'],
    [
      'some',
      answer({ ...twelve, wouldFail: 4, wouldPass: 5, notJudged: 3, notJudgedBy: { host: 3 } }),
      'Of the 12 traces in the last 7 days, 4 of the 9 the preview checked would have failed it. The preview could not check 3 traces (the machine running Iris was too busy to run the pattern), and a deployed rule that finds the machine this busy reports that evaluation not checked, with the reason.',
    ],
    [
      'all',
      answer({ ...twelve, wouldFail: 0, wouldPass: 0, notJudged: 12, notJudgedBy: { host: 12 } }),
      'Of the 12 traces in the last 7 days, the preview could not check any (the machine running Iris was too busy to run the pattern), and a deployed rule that finds the machine this busy reports that evaluation not checked, with the reason.',
    ],
    [
      'the shared breaker',
      answer({ ...twelve, wouldFail: 0, wouldPass: 0, wouldSkip: 3, wouldSkipBy: { pattern: 3 }, notJudged: 9, notJudgedBy: { breaker: 9 } }),
      'Of the 12 traces in the last 7 days, the rule would skip 3 and the preview could not check 9 (the preview stopped running the pattern once it had run out of its matching time on 3 traces).',
    ],
  ])('with %s of the traces not checked, the confirm step counts failures only over those it checked', async (_state, result, sentence) => {
    const box = await confirmStep(result);
    expect(box.textContent).toContain(sentence);
    if (result.notJudged > 0) expect(box.textContent).not.toMatch(/Of the 12 traces in the last 7 days, 0 would have failed/);
    // The scope leads the count line, where it is not read as a count.
    const counts = screen.getByText(`Of ${previewScope(result)}:`).parentElement!.textContent!;
    const checked = result.wouldFail + result.wouldPass;
    if (result.notJudged > 0 && checked === 0) {
      // Where it checked none, the line says what happened, in the confirm step's words, with no count of failures to be read as none failing, and the sentence that would repeat it is not shown.
      expect(counts).toBe(`Of ${previewScope(result)}:${noneCheckedWords(result)}`);
      expect(sentence).toContain(`, ${noneCheckedWords(result)}.`);
      expect(screen.queryByText(notJudgedSentence(result))).toBeNull();
      return;
    }
    expect(counts).toContain(`${result.wouldSkip} the rule would skip`);
    expect(counts).toContain(`${result.notJudged} the preview could not check`);
    expect(counts.match(/could not check/g)).toHaveLength(1);
    // The preview's count before the rule's on every screen, and a count above none is not grey.
    expect(counts.indexOf('the preview could not check')).toBeLessThan(counts.indexOf('the rule would skip'));
    expect(screen.getByText(/the preview could not check$/).style.color).toBe(result.notJudged === 0 ? 'var(--text-muted)' : '');
    expect(screen.getByText(/the preview could not check$/).querySelector('strong') === null).toBe(result.notJudged === 0);
    expect(screen.getByText(/\d the rule would skip/).style.color).toBe(result.wouldSkip === 0 ? 'var(--text-muted)' : '');
    // Beside traces it could not check, the count of failures is over those it checked.
    if (result.notJudged > 0) expect(counts).toContain(`${result.wouldFail} of the ${checked} checked would fail`);
    else expect(counts).toContain(`${result.wouldFail} would fail`);
    // Beside the counts too, where the author reads them before deploying.
    if (result.notJudged > 0) expect(screen.getByText(notJudgedSentence(result))).toBeInTheDocument();
  });

  it('names each limit that left traces not checked, with its count, and what a deployed rule does on a machine as busy', () => {
    expect(notJudgedSentence(answer({ notJudged: 3, notJudgedBy: { host: 2, request_time: 1 } }))).toBe(
      'The preview could not check 3 traces (2: the machine running Iris was too busy to run the pattern; 1: the time for the checks was spent), and a deployed rule that finds the machine this busy reports that evaluation not checked, with the reason.',
    );
    expect(notJudgedSentence(answer({ notJudged: 4, notJudgedBy: { host: 2, request_time: 1, evaluation_time: 1 } }))).toBe(
      'The preview could not check 4 traces (2: the machine running Iris was too busy to run the pattern; 2: the time for the checks was spent), and a deployed rule that finds the machine this busy reports that evaluation not checked, with the reason.',
    );
    expect(notJudgedSentence(answer({ notJudged: 1, notJudgedBy: { start_waits: 1 } }))).toBe(
      'The preview could not check 1 trace (the machine running Iris was too busy to start the pattern), and a deployed rule that finds the machine this busy reports that evaluation not checked, with the reason.',
    );
    expect(notJudgedSentence(answer({ notJudged: 1, notJudgedBy: { evaluation_time: 1 } }))).toBe('The preview could not check 1 trace (the time for the checks was spent).');
    expect(notJudgedSentence(answer({ notJudged: 9, notJudgedBy: { breaker: 9 } }))).toBe('The preview could not check 9 traces (the preview stopped running the pattern once it had run out of its matching time on 3 traces).');
    expect(notJudgedSentence(answer())).toBe('');
  });

  it('tells the author a pattern that ran out of its own matching time to rewrite it', async () => {
    const result = answer({ ...twelve, wouldFail: 4, wouldPass: 5, wouldSkip: 3, wouldSkipBy: { pattern: 3 } });
    const sentence = 'The pattern ran out of the 100 ms one match may take on 3 traces, so the deployed rule would skip them. Rewrite the pattern so that no two parts of it can match the same characters, and bound how often each may repeat (\\d{1,15}, not \\d+).';
    expect(outOfTimeSentence(result)).toBe(sentence);
    expect(outOfTimeSentence(answer())).toBe('');
    await confirmStep(result);
    expect(screen.getByText(sentence)).toBeInTheDocument();
  });

  it('a count made for one check does not stand beside another', async () => {
    await confirmStep(answer());
    fireEvent.change(screen.getByLabelText('max_cost'), { target: { value: '0.01' } });
    expect(screen.queryByText(/the rule would skip/)).toBeNull();
    expect(screen.queryByRole('group', { name: 'Confirm deploy' })).toBeNull();
  });
});
