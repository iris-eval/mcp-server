/*
 * DriftView — what's changing this week and why (?view=drift).
 *
 * Wireframed redesign:
 *
 *   §1 WHAT CHANGED        ChangeBanner — one-line narrative summary of
 *                          the 3 most important deltas vs prior period.
 *
 *   §2 PATTERN OVER TIME   StackedBarByDay — verdict mix per day, the
 *                          anchor visualization for the comparison story.
 *
 *   §3 SLICED TWO WAYS     Cost-by-agent + Failures-by-category bars.
 *                          Same data, different cuts.
 *
 *   §4 PER-RULE PERFORMANCE PerRuleMeterGrid — meter + sparkline + drift
 *                          arrow per built-in rule, grouped by category.
 *
 * Every section asks one question. Every section drills through to a
 * pre-filtered Decision Moments view.
 */
import { useMemo } from 'react';
import { useSearchParams } from 'react-router';
import { CADENCE, useCostByAgent, useDrift, useEvalRules, useEvalStats, useEvalTrend, useMoments } from '../../api/hooks';
import { useRuleCategoryMap } from '../../hooks/useRuleCategoryMap';
import {
  resolvePeriod,
  periodToDays,
  PeriodSelector,
} from './PeriodSelector';
import { usePeriodWindow } from '../../hooks/usePeriodWindow';
import { drillToMoments } from '../../utils/drillThrough';
import { comparePeriods } from '../../utils/periodComparison';
import { MOMENTS_PER_READ, newestOf } from '../../utils/windowRead';
import { SectionHeader } from './SectionHeader';
import { panelId, tabId } from './ViewTabs';
import { ChangeBanner } from './charts/ChangeBanner';
import { CohortSelector, resolveCohort } from './CohortSelector';
import { CohortPanels } from './CohortPanels';
import { StackedBarByDay } from './charts/StackedBarByDay';
import { HorizontalBarChart } from './charts/HorizontalBarChart';
import { PerRuleMeterGrid } from './charts/PerRuleMeterGrid';
import { formatCost } from '../../utils/formatters';
import { getSignificanceVisual } from '../moments/significance';
import type { MomentSignificanceKind } from '../../api/types';

const styles = {
  view: {
    display: 'flex',
    flexDirection: 'column',
    gap: 'var(--space-3)',
  } as const,
  rowSplit2: {
    display: 'grid',
    gridTemplateColumns: '1fr 1fr',
    gap: 'var(--space-3)',
  } as const,
};

const FAILURE_KINDS: MomentSignificanceKind[] = [
  'safety-violation',
  'cost-spike',
  'regression-alarm',
  'rule-collision',
  'normal-fail',
  'first-failure',
  'novel-pattern',
];

export function DriftView() {
  const [searchParams] = useSearchParams();
  const period = resolvePeriod(searchParams, '7d');
  const cohort = resolveCohort(searchParams);
  const doubledPeriod = `${periodToDays(period) * 2}d`;
  const { since: periodStartIso, priorSince: priorPeriodStartIso } = usePeriodWindow(period);

  const { data: currentMoments } = useMoments({ limit: String(MOMENTS_PER_READ), since: periodStartIso }, CADENCE.NORMAL);
  const { data: priorMoments } = useMoments(
    { limit: String(MOMENTS_PER_READ), since: priorPeriodStartIso, until: periodStartIso },
    CADENCE.NORMAL,
  );
  // Counted by the server over every evaluation and trace in the period, as the Health tiles are.
  const { data: stats } = useEvalStats(period);
  const { data: doubledStats } = useEvalStats(doubledPeriod);
  const { data: trend } = useEvalTrend(period);
  const { data: rules } = useEvalRules(period);
  const { data: doubledRules } = useEvalRules(doubledPeriod);
  const { data: agentCosts } = useCostByAgent(period);
  // The pass-rate comparison is computed server-side, with both
  // denominators and an interval — see ChangeBanner's header.
  const { data: drift } = useDrift({ period });
  const ruleCategories = useRuleCategoryMap();

  const costBars = useMemo(
    () =>
      (agentCosts ?? [])
        .filter((a) => a.totalCostUsd > 0)
        .map((a) => ({
          id: a.agent,
          label: a.agent,
          value: a.totalCostUsd,
          href: drillToMoments({ agent: a.agent, since: periodStartIso }),
        })),
    [agentCosts, periodStartIso],
  );

  const failureBars = useMemo(() => {
    const counts: Partial<Record<MomentSignificanceKind, number>> = {};
    for (const m of currentMoments?.moments ?? []) {
      if (m.verdict !== 'fail' && m.verdict !== 'partial') continue;
      counts[m.significance.kind] = (counts[m.significance.kind] ?? 0) + 1;
    }
    return FAILURE_KINDS.filter((k) => (counts[k] ?? 0) > 0).map((k) => {
      const visual = getSignificanceVisual(k);
      return {
        id: k,
        label: visual.name,
        value: counts[k] ?? 0,
        color: visual.color,
        href: drillToMoments({ kind: k, since: periodStartIso }),
      };
    });
  }, [currentMoments, periodStartIso]);
  const newestCurrent = newestOf(currentMoments);

  return (
    <div style={styles.view} role="tabpanel" id={panelId('drift')} aria-labelledby={tabId('drift')}>
      {/* §1 WHAT CHANGED — narrative summary */}
      <SectionHeader
        title="What changed"
        question="The headline delta vs the prior equivalent window."
        trailing={`vs prior ${period}`}
      />
      <ChangeBanner
        currentMoments={currentMoments?.moments}
        priorMoments={priorMoments?.moments}
        periodLabel={period}
        drift={drift ?? undefined}
        costChange={stats ? comparePeriods(stats, doubledStats).cost : undefined}
        note={newestCurrent || newestOf(priorMoments) ? `Failure categories are counted in the newest ${MOMENTS_PER_READ} traces of each period.` : undefined}
      />

      {/* §1b BY RUN — the split compare_runs tests, so the picture and the test agree on "before" */}
      <SectionHeader
        title="By run"
        question="Did every run move the same way, or did two runs average into a flat line?"
        trailing={<CohortSelector />}
      />
      {cohort === 'run' ? (
        <CohortPanels period={period} since={periodStartIso} />
      ) : (
        <p style={{ margin: 0, color: 'var(--text-muted)', fontSize: 'var(--text-caption)' }} data-cohort-hint="true">
          Split by run to see each cohort's n and the interval on its pass rate, this {period} against the prior {period}.
        </p>
      )}
      {/* §2 PATTERN OVER TIME */}
      <SectionHeader
        title="Pattern over time"
        question="Which days carried the load and which days carried the failures?"
      />
      <StackedBarByDay
        trend={trend ?? undefined}
        since={periodStartIso}
        periodLabel={period}
      />

      {/* §3 SLICED TWO WAYS */}
      <SectionHeader
        title="Sliced two ways"
        question="Where did the spend land, and which failure categories grew?"
      />
      <div style={styles.rowSplit2}>
        <HorizontalBarChart
          title="Cost by agent"
          hint={`top spenders · ${period}`}
          bars={costBars}
          formatValue={formatCost}
          emptyMessage="No agent spend yet — run an agent through Iris to see costs land here."
        />
        <HorizontalBarChart
          title="Failures by category"
          hint={newestCurrent ? `${newestCurrent} · ${period}` : `failed traces · ${period}`}
          bars={failureBars}
          emptyMessage="No evaluated trace failed in this window."
        />
      </div>

      {/* §4 PER-RULE PERFORMANCE */}
      <SectionHeader
        title="Per-rule performance"
        question={`How is each of the ${__IRIS_RULE_COUNT__} built-in rules performing, and which moved?`}
      />
      <PerRuleMeterGrid
        rules={rules ?? undefined}
        doubledRules={doubledRules ?? undefined}
        evaluated={stats?.totalEvals ?? 0}
        moments={currentMoments?.moments}
        periodStartIso={periodStartIso}
        periodLabel={period}
        ruleCategories={ruleCategories}
      />
    </div>
  );
}

export function DriftViewToolbar() {
  return <PeriodSelector defaultPeriod="7d" />;
}
