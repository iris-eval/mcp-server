/*
 * HealthView — aggregate Dashboard view (?view=health).
 *
 * Restored composition (an earlier pass stripped out the gauge + verdict
 * donut + KPI strip — the visuals that actually worked).
 *
 * The page now reads as a sectioned story BUT keeps the dense BI layout:
 *
 *   §1 HEADLINE          4 scannable KPI tiles (pass rate, evals, cost,
 *                        agents) — at-a-glance summary with deltas.
 *
 *   §2 TRAJECTORY        PassRateGauge (semicircle meter, ~280px left) +
 *                        PassRateAreaChart with audit annotations
 *                        (fills remainder, right). Two complementary
 *                        lenses on the same number — gauge shows
 *                        threshold position, chart shows trend.
 *
 *   §3 FAILURE BREAKDOWN Verdict donut + Significance donut, side by
 *                        side. Verdict = "did it pass?" Significance =
 *                        "what was it flagged for?", passes included.
 *
 *   §4 ACTIONABLE        Top failing rules + Biggest movers, side by
 *                        side. The two "where do I act?" surfaces.
 *
 * Multiple visualizations of the same metric (KPI tile + gauge + chart)
 * are intentional — each is a different lens. Density is a feature
 * for BI dashboards, not a bug.
 */
import { useMemo } from 'react';
import { useSearchParams } from 'react-router';
import { CADENCE,
  useEvalStats,
  useEvalTrend,
  useEvalRules,
  useMoments,
  useAuditLog,
} from '../../api/hooks';
import { formatCost } from '../../utils/formatters';
import { percentChange, pointsChange } from '../../utils/delta';
import { comparePeriods, passedOf } from '../../utils/periodComparison';
import { MOMENTS_PER_READ, newestOf } from '../../utils/windowRead';
import { drillToMoments } from '../../utils/drillThrough';
import { usePeriodWindow } from '../../hooks/usePeriodWindow';
import { resolvePeriod, periodToDays, PeriodSelector } from './PeriodSelector';
import { SectionHeader } from './SectionHeader';
import { panelId, tabId } from './ViewTabs';
import { StatTile } from './StatTile';
import { PassRateGauge } from './charts/PassRateGauge';
import { PassRateAreaChart } from './charts/PassRateAreaChart';
import { Donut } from './charts/Donut';
import type { DonutSlice } from './charts/Donut';
import { TopFailingRulesBars } from './charts/TopFailingRulesBars';
import { BiggestMoversTable } from './charts/BiggestMoversTable';
import { useRuleCategoryMap } from '../../hooks/useRuleCategoryMap';
import { RecentMomentsRow } from './RecentMomentsRow';
import { RateLimitBanner } from '../shared/RateLimitBanner';
import { STATE_TEXT, notCheckedSuffix } from '../evals/verdictText';
import {
  getVerdictVisual,
  getSignificanceVisual,
} from '../moments/significance';
import {
  CheckCircle2,
  AlertTriangle,
  DollarSign,
  Users,
} from 'lucide-react';
import type { DecisionMoment, MomentSignificanceKind } from '../../api/types';

/*
 * Layout classes live in utilities.css: .iris-stack for the view rhythm,
 * .iris-grid-kpis / .iris-grid-split reflow via auto-fit (a narrow
 * window gets fewer columns instead of crushed ones — the old hard
 * repeat(4, 1fr) crushed), .iris-grid-gauge stacks below 960px.
 */

/* The kinds that flag a trace — drops normal-pass, which would dominate
 * visually (90% pass = giant slice) and crowd out actionable categories.
 * Flagged is not failed: a cost spike or a regression alarm can sit on a
 * trace that passed. */
const FLAGGED_KINDS: readonly MomentSignificanceKind[] = [
  'safety-violation',
  'cost-spike',
  'regression-alarm',
  'rule-collision',
  'first-failure',
  'novel-pattern',
  'normal-fail',
];

/** "12 failed · 9 passed" over the flagged moments, so the count is never read as failures. */
export function flaggedSummary(moments: DecisionMoment[]): string {
  const flagged = moments.filter((m) => FLAGGED_KINDS.includes(m.significance.kind));
  const failed = flagged.filter((m) => m.verdict === 'fail' || m.verdict === 'partial').length;
  const passed = flagged.filter((m) => m.verdict === 'pass').length;
  const noVerdict = flagged.length - failed - passed;
  return [`${failed} failed`, `${passed} passed`, ...(noVerdict > 0 ? [`${noVerdict} no verdict`] : [])].join(' · ');
}

export function HealthView() {
  const [searchParams] = useSearchParams();
  const period = resolvePeriod(searchParams, '30d');
  const days = periodToDays(period);
  const { since: periodStartIso, priorSince: priorPeriodStartIso } = usePeriodWindow(period);

  const statsRes = useEvalStats(period);
  const trendRes = useEvalTrend(period);
  const auditRes = useAuditLog({
    limit: '500',
    since: periodStartIso,
  });
  const currentMomentsRes = useMoments({ limit: String(MOMENTS_PER_READ), since: periodStartIso }, CADENCE.NORMAL);
  const priorMomentsRes = useMoments(
    { limit: String(MOMENTS_PER_READ), since: priorPeriodStartIso, until: periodStartIso },
    CADENCE.NORMAL,
  );
  const rulesRes = useEvalRules(period);
  const priorPeriodKey = `${days * 2}d`;
  const priorStatsRes = useEvalStats(priorPeriodKey);
  const ruleCategories = useRuleCategoryMap();

  const { data: stats } = statsRes;
  const { data: trend } = trendRes;
  const { data: audit } = auditRes;
  const { data: currentMoments } = currentMomentsRes;
  const { data: priorMoments } = priorMomentsRes;
  const { data: priorStats } = priorStatsRes;
  const { data: rules } = rulesRes;

  // Earliest active rate-limit window across the page's hooks. If multiple
  // hooks are limited, one banner covers them all — the server told each
  // one roughly the same reset time. Retry on the banner triggers every
  // hook that's still limited.
  const rateLimitedUntil = [
    statsRes.rateLimitedUntil,
    trendRes.rateLimitedUntil,
    auditRes.rateLimitedUntil,
    currentMomentsRes.rateLimitedUntil,
    priorMomentsRes.rateLimitedUntil,
    priorStatsRes.rateLimitedUntil,
    rulesRes.rateLimitedUntil,
  ]
    .filter((v): v is number => typeof v === 'number')
    .reduce<number | null>((min, v) => (min === null || v < min ? v : min), null);
  const retryAll = () => {
    // Skip if any source is still in its rate-limit window. Without this
    // guard, clicking "Retry now" while rate-limited just immediately
    // re-throws RateLimitError on every fetcher; the user sees a stuck
    // banner with no spinner. Wait for the soonest reset to pass.
    if (rateLimitedUntil !== null && Date.now() < rateLimitedUntil) return;
    statsRes.refetch();
    trendRes.refetch();
    auditRes.refetch();
    currentMomentsRes.refetch();
    priorMomentsRes.refetch();
    priorStatsRes.refetch();
    rulesRes.refetch();
  };

  const kpis = useMemo(() => {
    if (!stats) return null;
    const change = comparePeriods(stats, priorStats);
    return {
      passRate: stats.passRate,
      passRateDelta: change.passRate,
      // Verdicts that were not checked: in the rate's denominator, and not failures.
      notChecked: stats.notChecked,
      totalEvals: stats.totalEvals,
      evalsDelta: change.evals,
      totalCost: stats.totalCost,
      estimatedCost: stats.estimatedCost ?? 0,
      costDelta: change.cost,
      agentCount: stats.agentCount,
    };
  }, [stats, priorStats]);

  /*
   * The tiles' own counts, not a tally of the moments read beside them: that
   * list stops at 200, and it lists traces where the tiles count evaluations.
   */
  const verdictSlices: DonutSlice[] = useMemo(() => {
    const total = stats?.totalEvals ?? 0;
    const passed = stats ? passedOf(stats) : 0;
    const notChecked = stats?.notChecked ?? 0;
    const unchecked = getVerdictVisual('unevaluated');
    const slices: Array<Omit<DonutSlice, 'href'> & { verdict: 'pass' | 'fail' | 'unevaluated' }> = [
      { id: 'pass', verdict: 'pass', label: getVerdictVisual('pass').label, value: passed, color: getVerdictVisual('pass').color },
      { id: 'fail', verdict: 'fail', label: getVerdictVisual('fail').label, value: Math.max(0, total - passed - notChecked), color: getVerdictVisual('fail').color },
      { id: 'not-checked', verdict: 'unevaluated', label: STATE_TEXT.unknown.label, value: notChecked, color: unchecked.color },
    ];
    return slices.map(({ verdict, ...slice }) => ({
      ...slice,
      href: slice.value > 0 ? drillToMoments({ verdict, since: periodStartIso }) : undefined,
    }));
  }, [stats, periodStartIso]);

  const significanceSlices: DonutSlice[] = useMemo(() => {
    const counts: Partial<Record<MomentSignificanceKind, number>> = {};
    for (const m of currentMoments?.moments ?? []) {
      counts[m.significance.kind] = (counts[m.significance.kind] ?? 0) + 1;
    }
    return FLAGGED_KINDS.map((kind) => {
      const visual = getSignificanceVisual(kind);
      const value = counts[kind] ?? 0;
      return {
        id: kind,
        label: visual.name,
        value,
        color: visual.color,
        href: value > 0 ? drillToMoments({ kind, since: periodStartIso }) : undefined,
      };
    });
  }, [currentMoments, periodStartIso]);

  const newestCurrent = newestOf(currentMoments);

  return (
    <div className="iris-stack" role="tabpanel" id={panelId('health')} aria-labelledby={tabId('health')}>
      {rateLimitedUntil && (
        <RateLimitBanner until={rateLimitedUntil} onRetry={retryAll} />
      )}

      {/* §1 HEADLINE — scannable KPI strip */}
      <SectionHeader title="Headline" trailing={`window: ${period}`} />
      <div className="iris-grid-kpis">
        {/*
         * No evals is NOT a 0% pass rate. With totalEvals === 0 the API
         * returns passRate: 0, which rendered as a red "0%" — the first
         * number a new user sees, telling them every agent is failing when
         * in fact nothing has run yet. PassRateGauge below already gets
         * this right ("No evals yet in {period}"), so the same metric was
         * contradicting itself on one screen. Show the same em dash used
         * while loading, with a neutral accent.
         */}
        <StatTile
          label="Pass rate"
          icon={CheckCircle2}
          value={kpis && kpis.totalEvals > 0 ? `${Math.round(kpis.passRate * 100)}%` : '—'}
          sub={
            kpis && kpis.totalEvals === 0
              ? `no evals in ${period}`
              : `${pointsChange(kpis?.passRateDelta).label} vs prior ${period}${notCheckedSuffix(kpis?.notChecked)}`
          }
          accent={
            !kpis || kpis.totalEvals === 0
              ? 'iris'
              : kpis.passRate >= 0.9
                ? 'pass'
                : kpis.passRate >= 0.7
                  ? 'warn'
                  : 'fail'
          }
        />
        <StatTile
          label="Total evals"
          icon={AlertTriangle}
          value={kpis ? kpis.totalEvals.toLocaleString() : '—'}
          sub={`${percentChange(kpis?.evalsDelta).label} vs prior ${period}`}
          accent="iris"
        />
        <StatTile
          label="Total cost"
          icon={DollarSign}
          value={kpis ? formatCost(kpis.totalCost) : '—'}
          // The estimated part is named: an estimate is Iris's price for a trace that reported none, not a bill.
          sub={`${percentChange(kpis?.costDelta).label} vs prior ${period}${kpis && kpis.estimatedCost > 0 ? ` · ${formatCost(kpis.estimatedCost)} est.` : ''}`}
          accent="iris"
        />
        <StatTile
          label="Active agents"
          icon={Users}
          value={kpis ? kpis.agentCount.toLocaleString() : '—'}
          sub={`unique in ${period}`}
          accent="neutral"
        />
      </div>

      {/* §2 TRAJECTORY — gauge (threshold lens) + annotated trend (time lens) */}
      <SectionHeader title="Trajectory" question="Where is pass rate now and how did it get there?" />
      <div className="iris-grid-gauge">
        <PassRateGauge
          value={kpis?.passRate}
          delta={kpis?.passRateDelta}
          totalEvals={kpis?.totalEvals}
          agentCount={kpis?.agentCount}
          periodLabel={period}
        />
        <PassRateAreaChart
          trend={trend ?? undefined}
          auditEntries={audit?.entries}
          periodLabel={period}
          since={periodStartIso}
        />
      </div>

      {/* §3 WHAT STOOD OUT — Decision Moments, the category-defining
       * artifact. Without this section the dashboard reads as generic
       * BI; surfacing significance-classified moments here makes the
       * Iris differentiator visible from the executive view. */}
      <SectionHeader
        title="What stood out"
        question="The traces classified as significant — safety violations, cost spikes, novel patterns."
      />
      <RecentMomentsRow since={periodStartIso} periodLabel={period} />

      {/* §4 FAILURE BREAKDOWN — verdict mix (overall) + significance mix (what was flagged, passes included) */}
      <SectionHeader title="Failure breakdown" question="How did the verdicts fall, and which traces were flagged?" />
      <div className="iris-grid-split">
        <Donut
          title="Verdict mix"
          slices={verdictSlices}
          centerLabel="evals"
          emptyMessage="No evals in this window yet."
        />
        <Donut
          title="Significance mix"
          slices={significanceSlices}
          centerLabel="flagged"
          detail={flaggedSummary(currentMoments?.moments ?? [])}
          note={newestCurrent ? `Counted from the ${newestCurrent} in this window.` : undefined}
          emptyMessage="No trace was flagged in this window."
        />
      </div>

      {/* §5 ACTIONABLE — what's broken + who's moving */}
      <SectionHeader title="Where to act" question="Which rules failed most and which agents shifted most?" />
      <div className="iris-grid-split">
        <TopFailingRulesBars
          rules={rules ?? undefined}
          periodStartIso={periodStartIso}
          periodLabel={period}
          ruleCategories={ruleCategories}
        />
        <BiggestMoversTable
          currentMoments={currentMoments?.moments}
          priorMoments={priorMoments?.moments}
          since={periodStartIso}
          periodLabel={period}
          note={newestCurrent || newestOf(priorMoments) ? `Each period read from its newest ${MOMENTS_PER_READ} traces.` : undefined}
        />
      </div>
    </div>
  );
}

export function HealthViewToolbar() {
  return <PeriodSelector defaultPeriod="30d" />;
}
