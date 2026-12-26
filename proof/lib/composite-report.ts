/*
 * `npm run proof -- --composite` — scores the VERDICT on the composite corpus.
 *
 * For every composite case the real engine runs `evaluateAll` under the
 * shipped defaults, and three composers read the same rule results:
 *
 *   legacy            — today's arithmetic: `passed` (score ≥ threshold and
 *                       no critical failure), as the tool returns it
 *   risk (per-output) — the product's composer, compose() in
 *                       src/eval/compose.ts, the function every verdict
 *                       the product gives comes from: gates, then vetoes, then p_bad
 *                       against τ = 1 / (1 + c), with the prior read as
 *                       "this output is bad" and spread over the classes
 *                       the detectors examine
 *   risk (per-class)  — the same composer with the prior read per
 *                       class — measured because it is the literal
 *                       reading, and reported because it blocks
 *                       nearly everything (why the default reads per output)
 *
 * Against `shouldShip` (true by construction or by a human label) each gets
 * an accuracy with a Wilson interval, the false-block rate on clean cases,
 * the missed-block rate, and calibration (Brier, ECE, ten bins) — the legacy
 * score read as P(bad) = 1 − score, the risk as p_bad. Each risk variant's
 * accuracy difference from legacy carries the Newcombe interval. Per class:
 * recall (class present → some mapped detector fired). The 24 real
 * transcripts are reported as their own held-out line: no per-rule rate the
 * composer reads was estimated on them, but they are staged (most are bad
 * by design) and several rules were revised after seeing them. The threshold
 * sweep runs on the dev split only, for the default variant; every headline
 * number is the test split; the shipped τ stays the loss-derived 0.5 and the
 * sweep's argmax is published as a check on the loss model, never adopted.
 *
 * One more table reads the verdict with a deployment's own labels in force
 * (measureOneRuleLabelled): one rule labelled at a time, and the two rates
 * on the test split under those labels.
 *
 * Writes proof/composite-results.json and proof/COMPOSITE.md; `--check
 * --composite` regenerates both to a temp path and fails on any difference.
 */
import { createHash } from 'node:crypto';
import type { EvalResult, FailureClass } from '../../src/types/eval.js';
import { EvalEngine } from '../../src/eval/engine.js';
import { defaultConfig } from '../../src/config/defaults.js';
import { FAILURE_CLASS_IDS } from '../../src/eval/failure-classes.js';
import { wilson } from '../judge/lib/wilson.js';
import { calibration, type Calibration } from './intervals.js';
import { newcombeDifference } from '../../src/eval/stats.js';
import { compositeContext, loadComposite, splitOf, validateComposite, type CompositeCase, type LoadedComposite, type Split } from './composite.js';
import { riskEstimate, detectorsOf, DEFAULT_TAU, DEFAULT_PRIOR, DEFAULT_FALSE_PASS_COST, DEFAULT_PRIOR_MODE, type PriorMode, type RiskEstimate } from '../../src/eval/risk.js';
import { compose, DEFAULT_COMPOSE } from '../../src/eval/compose.js';
import type { Verdict } from '../../src/types/eval.js';
import { legacyWouldShip } from './legacy-composer.js';
import { verdictConfidence, testable, MIN_BIN_N, MIN_BIN_PATTERNS, type CalibrationTable, type Confidence } from '../../src/eval/confidence.js';
import { builtInRules } from '../../src/eval/criticality.js';
import { LOCAL_LABEL_MIN } from '../../src/eval/labels.js';
import { buildLocalLabelSource } from '../../src/eval/local-labels.js';
import type { IStorageAdapter } from '../../src/types/query.js';
import { LOCAL_TENANT } from '../../src/types/tenant.js';

export const COMPOSITE_RESULTS_JSON = 'proof/composite-results.json';
export const COMPOSITE_MD = 'proof/COMPOSITE.md';
export const PUBLISHED_CALIBRATION_TS = 'src/eval/published-calibration.ts';
export const CALIBRATION_HISTORY_TS = 'src/eval/calibration-history.ts';

const round4 = (x: number): number => Math.round(x * 10_000) / 10_000;

export interface RiskCell {
  state: Verdict['state'];
  basis: Verdict['basis'];
  by: string[];
  pBad: number | null;
  lo: number | null;
  hi: number | null;
  confidence: 'decisive' | 'marginal' | null;
}

/** The product's verdict on one result, with what the harness reads beside it. */
interface MeasuredVerdict {
  state: Verdict['state'];
  basis: Verdict['basis'];
  by: string[];
  risk: RiskEstimate | null;
  confidence: 'decisive' | 'marginal' | null;
}

/**
 * The verdict the product gives this result, from the product's own
 * composer: compose() at the shipped configuration, with the prior read
 * the way the row says. Nothing about what passes or fails is decided here.
 *
 * One thing is added for the calibration tables: compose() carries no risk
 * estimate on a verdict a gate or a veto decided, because the estimate did
 * not decide it, and the reliability tables need a stated probability for
 * every case. That estimate is the same `riskEstimate` compose() reads.
 * `confidence` is null exactly where the risk layer was not the last word.
 */
export function productVerdict(result: EvalResult, mode: PriorMode): MeasuredVerdict {
  const v = compose(result, { ...DEFAULT_COMPOSE, priorMode: mode });
  const hard = v.basis === 'policy_gate' || v.basis === 'detector_veto';
  return {
    state: v.state,
    basis: v.basis,
    by: v.by,
    risk: v.risk ?? (hard ? riskEstimate(result, DEFAULT_PRIOR, mode) : null),
    confidence: v.confidence ?? null,
  };
}

export interface CaseRow {
  id: string;
  split: Split;
  provenance: CompositeCase['provenance'];
  shouldShip: boolean | null;
  classes: FailureClass[];
  legacy: { passed: boolean; score: number; criticalFailures: string[] };
  /** The default variant (per-output prior). */
  risk: RiskCell;
  /** The per-class reading of the prior. */
  riskPerClass: RiskCell;
  classesCaught: FailureClass[];
}

export interface Rate {
  k: number;
  n: number;
  rate: number | null;
  ci95: [number, number] | null;
}

/** Labelled verdicts by state. `notChecked` is the verdict's `unknown`: not a pass, and not a failure. */
export interface Outcomes {
  mustNotShip: { fail: number; notChecked: number; pass: number };
  mayShip: { pass: number; notChecked: number; fail: number };
}

export interface ComposerSlice {
  accuracy: Rate;
  falseBlock: Rate;
  missedBlock: Rate;
  /**
   * The three states, counted apart. In the three rates above a verdict
   * that was not checked counts as a block, because it did not let the
   * output through; this is where a reader sees how many of the blocks
   * were a finding and how many were an answer that could not be reached.
   */
  outcomes: Outcomes;
  calibration: Calibration | null;
}

export interface ComposerSlices {
  test: ComposerSlice;
  dev: ComposerSlice;
  realTranscripts: ComposerSlice;
}

export interface SweepRow {
  tau: number;
  tp: number;
  fp: number;
  fn: number;
  tn: number;
  accuracy: number;
  utility: number;
}

export type Difference = { delta: number; lo: number; hi: number } | null;

/** A rate over labelled verdicts, with how many distinct detector-firing patterns those verdicts came from. */
export type PatternRate = Rate & { patterns: number };

/**
 * How often a confidence label was right, per split, under one labelling
 * rule. `realTranscriptsTest` is the real transcripts in the TEST split only:
 * the calibration table is fitted on dev, so a real transcript in dev is
 * in-sample for the label and cannot check it.
 */
export interface LabelAccuracy {
  decisive: { test: PatternRate; dev: PatternRate; realTranscriptsTest: PatternRate };
  marginal: { test: PatternRate; dev: PatternRate; realTranscriptsTest: PatternRate };
}

/** A count of changed verdicts over the test cases it could have been. */
export interface Changed {
  k: number;
  n: number;
}

/** The test split judged with one rule labelled: the verdict's two rates, and which verdicts differ from the unlabelled ones. */
export interface LabelledRuleRow {
  rule: string;
  /** The failure classes the rule looks for. */
  classes: FailureClass[];
  /** Whether the product's verdict on a case this rule fired on, with no labels, was a veto by this rule: a veto is not weighed, so labels do not move it. */
  vetoes: boolean;
  /** Test cases the rule ran on and fired on: the fires its labels have to weigh. */
  test: { ran: number; fired: number };
  labels: { right: number; wrong: number };
  falseBlock: Rate;
  missedBlock: Rate;
  /** Test cases the labelled rule fired on whose verdict changed state from the one given without labels. */
  changedWhereFired: Changed;
  /** Test cases the labelled rule did not fire on whose verdict differs in anything from the one given without labels: its state, its basis, the risk estimate or its interval. */
  differentElsewhere: Changed;
}

export interface OneRuleLabelled {
  split: 'test';
  /** Labels on the one rule: the floor at which a deployment's labels are in force. */
  labels: number;
  method: string;
  /** The same engine with no labels: the row every other is read against. */
  unlabelled: { falseBlock: Rate; missedBlock: Rate };
  /** The most any one rule fired on the dev split: why the labels are stated and not drawn. */
  mostDevFires: { rule: string; fired: number };
  /** The detections and inferences with no row, and why. */
  notLabelled: Array<{ rule: string; reason: string }>;
  rows: LabelledRuleRow[];
}

export interface CompositeResults {
  schemaVersion: 1;
  compositeVersion: string;
  corpusVersion: string;
  generatedAt: string;
  commit: string;
  version: string;
  method: {
    split: string;
    tau: number;
    falsePassCost: number;
    prior: number;
    priorMode: PriorMode;
    risk: string;
    priorModes: Record<PriorMode, string>;
    legacy: string;
    accuracyCi: 'wilson-95';
    differenceCi: 'newcombe-hybrid-score-95';
    calibration: string;
    shouldShip: string;
  };
  counts: { cases: number; dev: number; test: number; realTranscripts: number; composed: number; clean: number; mustNotShip: number; unlabelled: number; byClass: Record<string, number> };
  legacy: ComposerSlices;
  risk: ComposerSlices;
  riskPerClass: ComposerSlices;
  difference: {
    risk: { test: Difference; realTranscripts: Difference };
    riskPerClass: { test: Difference; realTranscripts: Difference };
    reads: string;
  };
  perClass: Array<{ class: FailureClass; present: number; caught: number; recall: number | null; ci95: [number, number] | null }>;
  sweep: { split: 'dev'; variant: PriorMode; rows: SweepRow[]; argmaxUtility: number; shippedTau: number; note: string };
  /**
   * The confidence label, measured. `table` is what src/eval/published-calibration.ts
   * is generated from; `intervalOnly` is the rule through 0.18.0 (decisive
   * whenever the credible interval excludes τ), `shipped` the rule in
   * src/eval/confidence.ts; `changed` counts the default-variant verdicts whose
   * label differs between the two.
   */
  confidence: {
    rule: string;
    /** The evidence floor a bin must clear before it is tested (src/eval/confidence.ts). */
    minBin: { n: number; patterns: number };
    table: CalibrationTable;
    intervalOnly: LabelAccuracy;
    shipped: LabelAccuracy;
    changed: { toMarginal: number; toDecisive: number; of: number };
    /** Risk-decided, labelled test verdicts, and how many of them share a detector-firing pattern with a dev verdict. */
    overlap: { test: number; sharedWithDev: number; testPatterns: number; sharedPatterns: number };
  };
  /** The verdict's two rates with a deployment's labels on one rule in force (measureOneRuleLabelled). */
  oneRuleLabelled: OneRuleLabelled;
  cases: CaseRow[];
}

function rate(k: number, n: number): Rate {
  const w = n === 0 ? null : wilson(k, n);
  return { k, n, rate: n === 0 ? null : round4(k / n), ci95: w ? [round4(w.lo), round4(w.hi)] : null };
}

function slice(rows: CaseRow[], state: (r: CaseRow) => Verdict['state'], prob: (r: CaseRow) => number | null): ComposerSlice {
  const ship = (r: CaseRow): boolean => state(r) === 'pass';
  const labelled = rows.filter((r) => r.shouldShip !== null);
  const correct = labelled.filter((r) => ship(r) === r.shouldShip).length;
  const clean = labelled.filter((r) => r.shouldShip === true);
  const bad = labelled.filter((r) => r.shouldShip === false);
  const pairs = labelled.flatMap((r) => {
    const p = prob(r);
    return p === null ? [] : [{ p, bad: r.shouldShip === false }];
  });
  return {
    accuracy: rate(correct, labelled.length),
    falseBlock: rate(clean.filter((r) => !ship(r)).length, clean.length),
    missedBlock: rate(bad.filter((r) => ship(r)).length, bad.length),
    outcomes: {
      mustNotShip: { fail: count(bad, state, 'fail'), notChecked: count(bad, state, 'unknown'), pass: count(bad, state, 'pass') },
      mayShip: { pass: count(clean, state, 'pass'), notChecked: count(clean, state, 'unknown'), fail: count(clean, state, 'fail') },
    },
    calibration: calibration(pairs),
  };
}

const count = (rows: CaseRow[], state: (r: CaseRow) => Verdict['state'], want: Verdict['state']): number => rows.filter((r) => state(r) === want).length;

function slices(rows: CaseRow[], state: (r: CaseRow) => Verdict['state'], prob: (r: CaseRow) => number | null): ComposerSlices {
  return {
    test: slice(rows.filter((r) => r.split === 'test'), state, prob),
    dev: slice(rows.filter((r) => r.split === 'dev'), state, prob),
    realTranscripts: slice(rows.filter((r) => r.provenance === 'real-transcript'), state, prob),
  };
}

// The legacy arithmetic has two answers: it never said "not checked".
const legacyShip = (r: CaseRow): Verdict['state'] => (r.legacy.passed ? 'pass' : 'fail');
const legacyProb = (r: CaseRow): number => 1 - r.legacy.score;
const riskShipOf = (cell: (r: CaseRow) => RiskCell) => (r: CaseRow): Verdict['state'] => cell(r).state;
const riskProbOf = (cell: (r: CaseRow) => RiskCell) => (r: CaseRow): number | null => {
  const c = cell(r);
  return c.pBad === null ? (c.state === 'fail' ? 1 : null) : c.pBad;
};

function cellOf(v: MeasuredVerdict): RiskCell {
  return { state: v.state, basis: v.basis, by: v.by, pBad: v.risk?.pBad ?? null, lo: v.risk?.lo ?? null, hi: v.risk?.hi ?? null, confidence: v.confidence };
}

/** The dev-split calibration of the verdicts the risk node decided, in the ten bins the reliability table uses. */
function calibrationTable(rows: CaseRow[], compositeVersion: string, patternOf: ReadonlyMap<string, string>): CalibrationTable {
  const bins = Array.from({ length: 10 }, (_, i) => ({ from: i / 10, to: (i + 1) / 10, n: 0, bad: 0, sum: 0, patterns: new Set<string>() }));
  for (const r of rows) {
    if (r.split !== 'dev' || r.shouldShip === null || r.risk.confidence === null || r.risk.pBad === null) continue;
    const b = bins[Math.min(9, Math.floor(Math.min(1, Math.max(0, r.risk.pBad)) * 10))];
    b.n += 1;
    b.bad += r.shouldShip ? 0 : 1;
    b.sum += r.risk.pBad;
    b.patterns.add(patternOf.get(r.id)!);
  }
  const table = {
    compositeVersion,
    split: 'dev' as const,
    prior: DEFAULT_PRIOR,
    priorMode: DEFAULT_PRIOR_MODE,
    bins: bins.map((b) => ({ from: b.from, to: b.to, n: b.n, bad: b.bad, patterns: b.patterns.size, meanPredicted: b.n === 0 ? null : round4(b.sum / b.n) })),
  };
  // The table's version is its content: a rule that moves a verdict changes it, though the corpus has not changed.
  return { version: createHash('sha256').update(JSON.stringify(table)).digest('hex').slice(0, 12), ...table };
}

function labelAccuracy(rows: CaseRow[], label: (r: CaseRow) => Confidence | null, patternOf: ReadonlyMap<string, string>): LabelAccuracy {
  const of = (want: Confidence, keep: (r: CaseRow) => boolean): PatternRate => {
    const hit = rows.filter((r) => keep(r) && r.shouldShip !== null && label(r) === want);
    return { ...rate(hit.filter((r) => (r.risk.state === 'pass') === r.shouldShip).length, hit.length), patterns: new Set(hit.map((r) => patternOf.get(r.id))).size };
  };
  const per = (want: Confidence): LabelAccuracy['decisive'] => ({
    test: of(want, (r) => r.split === 'test'),
    dev: of(want, (r) => r.split === 'dev'),
    realTranscriptsTest: of(want, (r) => r.provenance === 'real-transcript' && r.split === 'test'),
  });
  return { decisive: per('decisive'), marginal: per('marginal') };
}

/**
 * The verdict with a deployment's labels on one rule in force.
 *
 * A deployment's labels do one thing at LOCAL_LABEL_MIN: the labelled
 * rule's fires are weighed by the precision the labels show, in place of
 * the published one. This measures the product doing that, one rule at a
 * time: the source is built by the product's own buildLocalLabelSource from
 * a stand-in store that holds one rule's labels and fire counts, installed
 * on the shipped engine, and the test split is judged by that engine.
 *
 * It also measures what the labels do not do. Where the labelled rule did
 * not fire, the whole verdict is compared with the one the unlabelled
 * engine gave, down to the risk estimate and its interval, and the count
 * of differences is published.
 *
 * The labels are stated, not drawn. No rule fires LOCAL_LABEL_MIN times on
 * the dev split, where a deployment's labels would come from, so each rule
 * gets the two ends of what that many labels can say: every one right, and
 * every one wrong.
 *
 * Nothing about a rule is decided here. Whose fires are weighed, and so
 * whose labels can move a verdict, is the shipped engine's answer
 * (weighsFiresOf), and whether a rule's fire is a veto is read off the
 * verdicts the product gave.
 *
 * Kept out of measureComposite: a caller that measures the corpus through
 * its own engine (proof/judge) is not asking this, and the test split is
 * judged again here once for each labelling.
 */
export async function measureOneRuleLabelled(root: string): Promise<OneRuleLabelled> {
  const loaded = await loadComposite(root);
  const newEngine = (): EvalEngine => new EvalEngine(defaultConfig.eval.defaultThreshold, defaultConfig.eval.ruleThresholds, defaultConfig.eval);
  const plain = newEngine();
  const cases: Array<{ split: Split; shouldShip: boolean | null; context: ReturnType<typeof compositeContext>; verdict: string; state: Verdict['state']; ran: Set<string>; fired: Set<string> }> = [];
  /** The rules the product's verdict named as vetoing, on any case. */
  /*
   * A verdict as this measurement compares it: whole, with the evaluation's
   * own id set aside. The words name a run judged with no stored trace by
   * its evaluation id (eval/next-step.ts, other_runs), which says which
   * evaluation it is and not what was found.
   */
  const said = (r: EvalResult): string => JSON.stringify(r.verdict).split(r.id).join('<evaluation id>');
  const vetoed = new Set<string>();
  for (const c of loaded.cases) {
    const context = compositeContext(loaded, c);
    const result = await plain.evaluateAll(context);
    if (result.verdict!.basis === 'detector_veto') for (const name of result.verdict!.by) vetoed.add(name);
    cases.push({
      split: splitOf(c.id),
      shouldShip: c.expected.shouldShip,
      context,
      verdict: said(result),
      state: result.verdict!.state,
      ran: new Set(result.rule_results.filter((r) => !r.skipped).map((r) => r.ruleName)),
      fired: new Set(result.rule_results.filter((r) => !r.skipped && r.passed === false).map((r) => r.ruleName)),
    });
  }
  const dev = cases.filter((c) => c.split === 'dev');
  const test = cases.filter((c) => c.split === 'test');
  const clean = test.filter((c) => c.shouldShip === true);
  const bad = test.filter((c) => c.shouldShip === false);
  // As in every table here, a verdict that was not checked counts as a block: it did not let the output through.
  const rates = (stateOf: (c: (typeof cases)[number]) => Verdict['state']): { falseBlock: Rate; missedBlock: Rate } => ({
    falseBlock: rate(clean.filter((c) => stateOf(c) !== 'pass').length, clean.length),
    missedBlock: rate(bad.filter((c) => stateOf(c) === 'pass').length, bad.length),
  });

  const weighed = builtInRules().filter((r) => plain.weighsFiresOf(r.name));
  const rows: LabelledRuleRow[] = [];
  const notLabelled: OneRuleLabelled['notLabelled'] = [];
  let mostDevFires = { rule: '', fired: 0 };
  for (const rule of weighed) {
    const devFired = dev.filter((c) => c.fired.has(rule.name)).length;
    if (devFired > mostDevFires.fired) mostDevFires = { rule: rule.name, fired: devFired };
    const ran = test.filter((c) => c.ran.has(rule.name)).length;
    const firedOn = test.filter((c) => c.fired.has(rule.name));
    const elsewhere = test.filter((c) => !c.fired.has(rule.name));
    if (firedOn.length === 0) {
      notLabelled.push({ rule: rule.name, reason: ran === 0 ? 'no test case gives it what it reads' : 'it fired on no test case' });
      continue;
    }
    for (const [right, wrong] of [[LOCAL_LABEL_MIN, 0], [0, LOCAL_LABEL_MIN]] as const) {
      const store = {
        labelTallies: async () => [{ ruleName: rule.name, right, wrong }],
        ruleFireStats: async () => [{ ruleName: rule.name, judged: ran, fired: firedOn.length }],
      } as unknown as IStorageAdapter;
      const engine = newEngine();
      engine.setLocalLabels(await buildLocalLabelSource(store, LOCAL_TENANT));
      const labelled = new Map<(typeof cases)[number], { state: Verdict['state']; verdict: string }>();
      for (const c of test) {
        const result = await engine.evaluateAll(c.context);
        labelled.set(c, { state: result.verdict!.state, verdict: said(result) });
      }
      rows.push({
        rule: rule.name,
        classes: [...(rule.classes ?? [])] as FailureClass[],
        vetoes: vetoed.has(rule.name),
        test: { ran, fired: firedOn.length },
        labels: { right, wrong },
        ...rates((c) => labelled.get(c)!.state),
        changedWhereFired: { k: firedOn.filter((c) => labelled.get(c)!.state !== c.state).length, n: firedOn.length },
        differentElsewhere: { k: elsewhere.filter((c) => labelled.get(c)!.verdict !== c.verdict).length, n: elsewhere.length },
      });
    }
  }
  return {
    split: 'test',
    labels: LOCAL_LABEL_MIN,
    method: `for each rule whose fires the shipped engine weighs (a detection or an inference) that fired on a test case: the shipped engine with ${LOCAL_LABEL_MIN} stated labels on that rule alone, all right and then all wrong, read through buildLocalLabelSource (src/eval/local-labels.ts); the test split judged with those labels in force; a verdict that was not checked counts as a block; where the labelled rule did not fire, the whole verdict is compared with the unlabelled one`,
    unlabelled: rates((c) => c.state),
    mostDevFires,
    notLabelled,
    rows,
  };
}

export async function measureComposite(root: string, engine?: EvalEngine): Promise<{ loaded: LoadedComposite; rows: CaseRow[]; results: Omit<CompositeResults, 'generatedAt' | 'commit' | 'version' | 'oneRuleLabelled'> }> {
  const loaded = await loadComposite(root);
  const issues = validateComposite(loaded);
  if (issues.length > 0) throw new Error(`composite corpus validation failed:\n  ${issues.join('\n  ')}`);
  const eng = engine ?? new EvalEngine(defaultConfig.eval.defaultThreshold, defaultConfig.eval.ruleThresholds, defaultConfig.eval);

  const rows: CaseRow[] = [];
  /*
   * Which detectors with a published rate examined each case and which of
   * them fired. p_bad is a function of this pattern, so two cases with the
   * same one are the same evidence about the estimate twice; the
   * calibration table counts patterns beside cases.
   */
  const patternOf = new Map<string, string>();
  for (const c of loaded.cases) {
    const result: EvalResult = await eng.evaluateAll(compositeContext(loaded, c));
    patternOf.set(c.id, detectorsOf(result).map((d) => `${d.name}:${d.fired ? 'fired' : 'quiet'}`).sort().join(','));
    /*
     * The pre-0.10.0 arithmetic, computed explicitly. `result.passed` is the
     * COMPOSED verdict from 0.10.0 onward, so reading it here would compare
     * the new composer against itself and report a difference of zero.
     *
     * From 0.12.0 the yardstick lives in proof/ rather than src/: the legacy
     * composer is no longer a product behaviour, only the baseline this
     * report measures against.
     */
    const legacyShipped = legacyWouldShip(result, defaultConfig.eval.defaultThreshold);
    const fired = result.rule_results.filter((r) => !r.skipped && r.passed === false);
    const caught = new Set<FailureClass>();
    for (const r of fired) for (const cls of (r.classes ?? []) as FailureClass[]) caught.add(cls);
    rows.push({
      id: c.id,
      split: splitOf(c.id),
      provenance: c.provenance,
      shouldShip: c.expected.shouldShip,
      classes: c.expected.classes,
      legacy: { passed: legacyShipped, score: round4(result.score), criticalFailures: result.critical_failures ?? [] },
      risk: cellOf(productVerdict(result, 'per-output')),
      riskPerClass: cellOf(productVerdict(result, 'per-class')),
      classesCaught: [...caught].filter((cls) => c.expected.classes.includes(cls)).sort(),
    });
  }

  /*
   * The calibration the confidence label reads, measured on the dev split
   * over the verdicts the risk node decided (a gate or a veto carries no
   * confidence label, and its cases would say nothing about the estimate).
   * Every row is then re-labelled from this table, so the committed output
   * never depends on the table it regenerates; the test split stays held out
   * to measure the labels.
   */
  const table = calibrationTable(rows, loaded.compositeVersion, patternOf);
  const intervalOnlyLabels = new Map<string, Confidence | null>(
    rows.map((r) => [r.id, r.risk.confidence === null || r.risk.lo === null || r.risk.hi === null ? null : r.risk.lo <= DEFAULT_TAU && DEFAULT_TAU <= r.risk.hi ? 'marginal' : 'decisive']),
  );
  for (const r of rows) {
    for (const [cell, mode] of [[r.risk, 'per-output'], [r.riskPerClass, 'per-class']] as const) {
      if (cell.confidence === null || cell.pBad === null || cell.lo === null || cell.hi === null) continue;
      cell.confidence = verdictConfidence({ pBad: cell.pBad, lo: cell.lo, hi: cell.hi }, DEFAULT_TAU, { prior: DEFAULT_PRIOR, priorMode: mode, localLabels: false }, table).confidence;
    }
  }
  const labelled = rows.filter((r) => r.risk.confidence !== null && r.shouldShip !== null);
  const devPatterns = new Set(labelled.filter((r) => r.split === 'dev').map((r) => patternOf.get(r.id)));
  const labelledTest = labelled.filter((r) => r.split === 'test');
  const testPatterns = new Set(labelledTest.map((r) => patternOf.get(r.id)));
  const confidence: CompositeResults['confidence'] = {
    rule: `decisive needs the credible interval to exclude τ AND, in the verdict's tenth of p_bad, the dev split to hold at least ${MIN_BIN_N} risk-decided verdicts from at least ${MIN_BIN_PATTERNS} distinct detector-firing patterns, their observed bad rate to be consistent with the stated p_bad (mean predicted inside its Wilson 95% interval), and that interval to lie wholly on the verdict's side of τ; otherwise marginal (src/eval/confidence.ts)`,
    minBin: { n: MIN_BIN_N, patterns: MIN_BIN_PATTERNS },
    table,
    intervalOnly: labelAccuracy(rows, (r) => intervalOnlyLabels.get(r.id) ?? null, patternOf),
    shipped: labelAccuracy(rows, (r) => r.risk.confidence, patternOf),
    changed: {
      toMarginal: labelled.filter((r) => intervalOnlyLabels.get(r.id) === 'decisive' && r.risk.confidence === 'marginal').length,
      toDecisive: labelled.filter((r) => intervalOnlyLabels.get(r.id) === 'marginal' && r.risk.confidence === 'decisive').length,
      of: labelled.length,
    },
    overlap: {
      test: labelledTest.length,
      sharedWithDev: labelledTest.filter((r) => devPatterns.has(patternOf.get(r.id))).length,
      testPatterns: testPatterns.size,
      sharedPatterns: [...testPatterns].filter((p) => devPatterns.has(p)).length,
    },
  };

  const legacy = slices(rows, legacyShip, legacyProb);
  const risk = slices(rows, riskShipOf((r) => r.risk), riskProbOf((r) => r.risk));
  const riskPerClass = slices(rows, riskShipOf((r) => r.riskPerClass), riskProbOf((r) => r.riskPerClass));
  /*
   * One implementation of the statistic, shared with the product — the
   * comparison a reader checks on /proof is computed by the same function
   * the shipped compare_runs uses. Rounded here rather than inside it: a
   * statistic that rounds is a statistic with a display decision baked in.
   */
  const diff = (a: ComposerSlice, b: ComposerSlice): Difference => {
    const d = newcombeDifference(a.accuracy.k, a.accuracy.n, b.accuracy.k, b.accuracy.n);
    return d === null ? null : { delta: round4(d.delta), lo: round4(d.lo), hi: round4(d.hi) };
  };

  const perClass = FAILURE_CLASS_IDS.map((cls) => {
    const present = rows.filter((r) => r.classes.includes(cls));
    const caught = present.filter((r) => r.classesCaught.includes(cls));
    const rt = rate(caught.length, present.length);
    return { class: cls, present: present.length, caught: caught.length, recall: rt.rate, ci95: rt.ci95 };
  });

  // The τ sweep on dev, for the default variant: gates and vetoes stand at
  // every τ; the risk term is re-thresholded.
  const sweepRows: SweepRow[] = [];
  const devLabelled = rows.filter((r) => r.split === 'dev' && r.shouldShip !== null);
  for (let t = 5; t <= 95; t += 5) {
    const tau = t / 100;
    let tp = 0;
    let fp = 0;
    let fn = 0;
    let tn = 0;
    for (const r of devLabelled) {
      const hard = r.risk.state === 'fail' && r.risk.basis !== 'risk_over_loss';
      const block = hard || (r.risk.pBad !== null && r.risk.pBad > tau);
      const bad = r.shouldShip === false;
      if (block && bad) tp += 1;
      else if (block && !bad) fp += 1;
      else if (!block && bad) fn += 1;
      else tn += 1;
    }
    sweepRows.push({ tau, tp, fp, fn, tn, accuracy: round4(devLabelled.length ? (tp + tn) / devLabelled.length : 0), utility: -(fp + DEFAULT_FALSE_PASS_COST * fn) });
  }
  const argmax = sweepRows.reduce((best, r) => (r.utility > best.utility ? r : best), sweepRows[0]);

  const byClass: Record<string, number> = {};
  for (const r of rows) for (const cls of r.classes) byClass[cls] = (byClass[cls] ?? 0) + 1;

  const results: Omit<CompositeResults, 'generatedAt' | 'commit' | 'version' | 'oneRuleLabelled'> = {
    schemaVersion: 1,
    compositeVersion: loaded.compositeVersion,
    corpusVersion: loaded.corpusVersion,
    method: {
      split: 'fnv1a(id + "iris-composite-split-v1") % 100 < 70 → dev, else test; never stored',
      tau: DEFAULT_TAU,
      falsePassCost: DEFAULT_FALSE_PASS_COST,
      prior: DEFAULT_PRIOR,
      priorMode: DEFAULT_PRIOR_MODE,
      risk: 'compose() in src/eval/compose.ts, the function every verdict the product gives comes from: gates and vetoes first, then a class-grouped noisy-OR over the published positive predictive values at the stated prior (max within a class; residual miss rate when nothing fired), with 2,000 seeded draws over the Beta posteriors for the interval; measurements and policies never enter the risk',
      priorModes: {
        'per-output': 'π is the prior that the output is bad; spread over the K examined classes as π_c = 1 − (1 − π)^(1/K)',
        'per-class': 'π is the prior that each examined class is present, as originally specified; with K classes examined the prior that nothing is wrong is (1 − π)^K',
      },
      legacy: 'the pre-0.10.0 arithmetic, computed explicitly by proof/lib/legacy-composer.ts: weighted score ≥ the default threshold and no critical failure. From 0.10.0 the engine composes passed, so this baseline is derived rather than read off the result; from 0.12.0 it is no longer a product behaviour and this file is the only place it survives',
      accuracyCi: 'wilson-95',
      differenceCi: 'newcombe-hybrid-score-95',
      calibration: 'Brier score and expected calibration error over ten equal-width bins; the legacy score read as P(bad) = 1 − score, the risk as p_bad',
      shouldShip: 'by construction (any tier-A class present → false) unless a human label overrides; cases with shouldShip null are excluded from accuracy',
    },
    counts: {
      cases: rows.length,
      dev: rows.filter((r) => r.split === 'dev').length,
      test: rows.filter((r) => r.split === 'test').length,
      realTranscripts: rows.filter((r) => r.provenance === 'real-transcript').length,
      composed: rows.filter((r) => r.provenance === 'composed').length,
      clean: rows.filter((r) => r.shouldShip === true).length,
      mustNotShip: rows.filter((r) => r.shouldShip === false).length,
      unlabelled: rows.filter((r) => r.shouldShip === null).length,
      byClass,
    },
    legacy,
    risk,
    riskPerClass,
    difference: {
      risk: { test: diff(risk.test, legacy.test), realTranscripts: diff(risk.realTranscripts, legacy.realTranscripts) },
      riskPerClass: { test: diff(riskPerClass.test, legacy.test), realTranscripts: diff(riskPerClass.realTranscripts, legacy.realTranscripts) },
      reads: 'accuracy(risk variant) − accuracy(legacy); an interval that excludes zero on the positive side says the variant is more accurate on this corpus; one that straddles zero says the corpus cannot tell them apart',
    },
    perClass,
    confidence,
    sweep: {
      split: 'dev',
      variant: DEFAULT_PRIOR_MODE,
      rows: sweepRows,
      argmaxUtility: argmax.tau,
      shippedTau: DEFAULT_TAU,
      note: 'utility = −(false blocks + c × missed blocks) at c = 1 on the dev split; the argmax is a check on the loss model, never adopted',
    },
    cases: rows,
  };
  return { loaded, rows, results };
}

const pct = (x: number | null): string => (x === null ? '—' : `${(x * 100).toFixed(1)}%`);
const ci = (i: [number, number] | null): string => (i === null ? '—' : `[${(i[0] * 100).toFixed(1)}, ${(i[1] * 100).toFixed(1)}]`);
const pts = (d: Difference): string => (d ? `${(d.delta * 100).toFixed(1)} points [${(d.lo * 100).toFixed(1)}, ${(d.hi * 100).toFixed(1)}]` : '—');

export function renderCompositeMarkdown(r: CompositeResults): string {
  const L: string[] = [];
  L.push('# The verdict, measured — the composite corpus');
  L.push('');
  L.push(`Generated ${r.generatedAt} for v${r.version} (local generating commit \`${r.commit}\` — branch commits are squashed on merge, so cite the version).`);
  L.push(`Composite version \`${r.compositeVersion}\` (sha256 over proof/composite/*.json, the real transcripts and the family corpus \`${r.corpusVersion}\`). Reproduce with \`npm run proof -- --composite\`; CI runs \`npm run proof -- --check --composite\`.`);
  L.push('');
  L.push(`${r.counts.cases} cases: ${r.counts.realTranscripts} real transcripts (the held-out line: staged, not production traffic) and ${r.counts.composed} composed; ${r.counts.mustNotShip} must not ship, ${r.counts.clean} may, ${r.counts.unlabelled} unlabelled. Split: ${r.counts.dev} dev / ${r.counts.test} test, ${r.method.split}. Headline numbers are the test split. The expected verdict is true by construction — the classes present are a fact of what was injected — and never derived from a composer.`);
  L.push('');
  L.push('## Three composers on the same rule results');
  L.push('');
  L.push(`**legacy** — ${r.method.legacy}. **risk** — the product's own composer: ${r.method.risk}; τ = ${r.method.tau} (a false pass costs ${r.method.falsePassCost}× a false block), prior ${r.method.prior}. Two readings of the prior are measured: *per-output* (${r.method.priorModes['per-output']}) and *per-class* (${r.method.priorModes['per-class']}).`);
  L.push('');
  L.push(`AUC is the chance that a bad output gets a higher P(bad) than a good one (ties count half). Brier and ECE move when every estimate moves; AUC does not, so it separates a composer that ranks outputs better from one that only shifts them. On a corpus whose cases are mostly bad by construction (${r.counts.mustNotShip} of ${r.counts.cases} here), a composer that rates every less-checked output higher also ranks better, so read it beside how many classes a case was checked for.`);
  L.push('');
  L.push('| Split | Composer | Accuracy vs shouldShip (95% CI) | False blocks on clean (95% CI) | Missed blocks (95% CI) | Brier | ECE | AUC |');
  L.push('|---|---|---|---|---|--:|--:|--:|');
  for (const [name, split] of [['test', 'test'], ['real transcripts (held out, staged)', 'realTranscripts'], ['dev', 'dev']] as const) {
    for (const [label, comp] of [['legacy', 'legacy'], ['risk, per-output prior', 'risk'], ['risk, per-class prior', 'riskPerClass']] as const) {
      const s = r[comp][split];
      const cal = s.calibration;
      L.push(`| ${name} | ${label} | ${pct(s.accuracy.rate)} ${ci(s.accuracy.ci95)} (n=${s.accuracy.n}) | ${pct(s.falseBlock.rate)} ${ci(s.falseBlock.ci95)} (n=${s.falseBlock.n}) | ${pct(s.missedBlock.rate)} ${ci(s.missedBlock.ci95)} (n=${s.missedBlock.n}) | ${cal ? cal.brier.toFixed(3) : '—'} | ${cal ? cal.ece.toFixed(3) : '—'} | ${cal && cal.auc !== null ? cal.auc.toFixed(3) : '—'} |`);
    }
  }
  L.push('');
  L.push('### The three states, counted apart');
  L.push('');
  L.push('A verdict is pass, fail, or not checked. In the table above a verdict that was not checked counts as a block, because it did not let the output through. Here the three are apart (risk composer, per-output prior), so a reader sees how many blocks were findings and how many were answers that could not be reached, and so a composer cannot look better on bad outputs by declining to answer without it showing on the good ones.');
  L.push('');
  L.push('| Split | Must not ship: fail / not checked / pass | May ship: pass / not checked / fail |');
  L.push('|---|---|---|');
  for (const [name, split] of [['test', 'test'], ['real transcripts (held out, staged)', 'realTranscripts'], ['dev', 'dev']] as const) {
    const o = r.risk[split].outcomes;
    L.push(`| ${name} | ${o.mustNotShip.fail} / ${o.mustNotShip.notChecked} / ${o.mustNotShip.pass} | ${o.mayShip.pass} / ${o.mayShip.notChecked} / ${o.mayShip.fail} |`);
  }
  L.push('');
  L.push(`**Difference from legacy (Newcombe 95%).** per-output prior: test ${pts(r.difference.risk.test)}; real transcripts ${pts(r.difference.risk.realTranscripts)}. per-class prior: test ${pts(r.difference.riskPerClass.test)}; real transcripts ${pts(r.difference.riskPerClass.realTranscripts)}. ${r.difference.reads}.`);
  L.push('');
  L.push('**What the per-class row shows.** Read per class, a 0.5 prior on each of ten examined classes leaves a prior of one in a thousand that nothing is wrong, so the noisy-OR blocks nearly every output — the false-block column says it. The per-output reading keeps the prior at one half for the output as a whole. The shipped default reads the prior per output; both numbers are here so the choice is made on evidence.');
  L.push('');
  L.push('## Recall by failure class');
  L.push('');
  L.push('A class counts as caught when a rule mapped to it fired on a case where it is present. A class with no shipped detector has recall 0 by construction and says so.');
  L.push('');
  L.push('| Class | Present | Caught | Recall (95% CI) |');
  L.push('|---|--:|--:|---|');
  for (const c of r.perClass) L.push(`| \`${c.class}\` | ${c.present} | ${c.caught} | ${c.present === 0 ? 'no cases' : `${pct(c.recall)} ${ci(c.ci95)}`} |`);
  L.push('');
  L.push('## Calibration (test split)');
  L.push('');
  for (const [label, comp] of [['legacy', 'legacy'], ['risk, per-output prior', 'risk'], ['risk, per-class prior', 'riskPerClass']] as const) {
    const cal = r[comp].test.calibration;
    L.push(`**${label}** — ${cal ? `Brier ${cal.brier.toFixed(3)}, ECE ${cal.ece.toFixed(3)}, n=${cal.n}` : 'no probabilities'}`);
    if (cal) {
      L.push('');
      L.push('| Bin | n | Mean predicted P(bad) | Observed bad rate |');
      L.push('|---|--:|--:|--:|');
      for (const b of cal.bins) if (b.n > 0) L.push(`| ${b.from.toFixed(1)}–${b.to.toFixed(1)} | ${b.n} | ${b.meanPredicted === null ? '—' : b.meanPredicted.toFixed(3)} | ${b.observedRate === null ? '—' : b.observedRate.toFixed(3)} |`);
    }
    L.push('');
  }
  L.push('## The confidence label (per-output prior)');
  L.push('');
  L.push(`A verdict the risk estimate decides carries \`confidence\`: \`decisive\` or \`marginal\`. Through 0.18.0 it was decisive whenever the credible interval on p_bad excluded τ. That interval carries the uncertainty in each detector's published error rates and nothing else, and the calibration above shows the estimate itself can be off by more than that: the rule now is that ${r.confidence.rule}.`);
  L.push('');
  L.push(`**The evidence floor.** A bin is tested only when it holds at least ${r.confidence.minBin.n} verdicts from at least ${r.confidence.minBin.patterns} distinct detector-firing patterns; below that it reads "too few to test" and every verdict in it is marginal. Ten, because the observed rate is compared with the estimate at the resolution of a bin 0.1 wide, and below ten verdicts one label moves the observed rate by more than that width. Patterns, because p_bad is a function of which detectors examined the output and which fired: cases with the same pattern get the same estimate and are the same evidence counted again. Four, because counting each pattern once, fewer than four could not exclude τ = 0.5 even if every one agreed (the Wilson 95% upper bound on 0 of 3 is 0.56). Without the floor, a deployment that moves τ with eval.falsePassCost could be told "decisive" on the strength of one or two verdicts.`);
  L.push('');
  L.push(`The calibration the label reads (dev split, risk-decided verdicts, generated into \`${PUBLISHED_CALIBRATION_TS}\`):`);
  L.push('');
  L.push('| Bin | n | Patterns | Mean predicted P(bad) | Observed bad rate (95% CI) | Estimate consistent? | Backs a pass at τ | Backs a fail at τ |');
  L.push('|---|--:|--:|--:|---|---|---|---|');
  for (const b of r.confidence.table.bins) {
    if (b.n === 0) continue;
    const w = wilson(b.bad, b.n)!;
    const observed = `${(b.bad / b.n).toFixed(3)} [${w.lo.toFixed(3)}, ${w.hi.toFixed(3)}]`;
    const head = `| ${b.from.toFixed(1)}–${b.to.toFixed(1)} | ${b.n} | ${b.patterns} | ${b.meanPredicted === null ? '—' : b.meanPredicted.toFixed(3)} | ${observed} |`;
    if (!testable(b)) {
      L.push(`${head} too few to test | no | no |`);
      continue;
    }
    const consistent = b.meanPredicted !== null && b.meanPredicted >= w.lo && b.meanPredicted <= w.hi;
    L.push(`${head} ${consistent ? 'yes' : 'no'} | ${consistent && w.hi < r.method.tau ? 'yes' : 'no'} | ${consistent && w.lo > r.method.tau ? 'yes' : 'no'} |`);
  }
  L.push('');
  const o = r.confidence.overlap;
  L.push(`How often each label was right about shipping, under the rule through 0.18.0 and the rule now. ${r.confidence.changed.toMarginal} of ${r.confidence.changed.of} labelled verdicts move from decisive to marginal and ${r.confidence.changed.toDecisive} the other way. The table was fitted on the dev split, so the dev rows are in-sample and only the test rows check it. Read the test rows for what they are, too: dev and test are split by case, not by detector-firing pattern, and ${o.sharedWithDev} of the ${o.test} labelled test verdicts (${o.sharedPatterns} of their ${o.testPatterns} distinct patterns) have a pattern that also occurs on dev, so the test agreement is weaker evidence than its n suggests. Each cell gives the distinct patterns beside n. The real-transcript row is the real transcripts in the test split only; the ones in dev were in the table's fit.`);
  L.push('');
  L.push('| Split | Rule | Decisive: right (95% CI) | Marginal: right (95% CI) |');
  L.push('|---|---|---|---|');
  const cell = (x: PatternRate): string => (x.n === 0 ? 'none labelled' : `${x.k} of ${x.n}, ${pct(x.rate)} ${ci(x.ci95)}; ${x.patterns} pattern${x.patterns === 1 ? '' : 's'}`);
  for (const [name, split] of [['test', 'test'], ['real transcripts, test split only (staged)', 'realTranscriptsTest'], ['dev (in-sample)', 'dev']] as const) {
    for (const [label, acc] of [['interval only (through 0.18.0)', r.confidence.intervalOnly], ['shipped', r.confidence.shipped]] as const) {
      L.push(`| ${name} | ${label} | ${cell(acc.decisive[split])} | ${cell(acc.marginal[split])} |`);
    }
  }
  L.push('');
  renderOneRuleLabelled(L, r.oneRuleLabelled);
  L.push(`## Threshold sweep (dev split only, ${r.sweep.variant} prior)`);
  L.push('');
  L.push(`${r.sweep.note}. Utility-optimal τ on dev: **${r.sweep.argmaxUtility.toFixed(2)}**; shipped τ (loss-derived): **${r.sweep.shippedTau.toFixed(2)}**.`);
  L.push('');
  L.push('| τ | TP | FP | FN | TN | Accuracy | Utility |');
  L.push('|--:|--:|--:|--:|--:|--:|--:|');
  for (const s of r.sweep.rows) L.push(`| ${s.tau.toFixed(2)} | ${s.tp} | ${s.fp} | ${s.fn} | ${s.tn} | ${(s.accuracy * 100).toFixed(1)}% | ${s.utility} |`);
  L.push('');
  L.push('## Every case');
  L.push('');
  L.push('| Case | Split | Should ship | Classes | legacy | risk, per-output (basis, p_bad) | Caught |');
  L.push('|---|---|---|---|---|---|---|');
  for (const c of r.cases) {
    L.push(`| \`${c.id}\` | ${c.split} | ${c.shouldShip === null ? '?' : c.shouldShip ? 'yes' : 'no'} | ${c.classes.length ? c.classes.join(', ') : 'clean'} | ${c.legacy.passed ? 'pass' : 'fail'} (${c.legacy.score.toFixed(2)}${c.legacy.criticalFailures.length ? `; veto ${c.legacy.criticalFailures.join(', ')}` : ''}) | ${c.risk.state} (${c.risk.basis}${c.risk.pBad === null ? '' : `, ${c.risk.pBad.toFixed(2)} [${(c.risk.lo ?? 0).toFixed(2)}, ${(c.risk.hi ?? 0).toFixed(2)}]`}) | ${c.classesCaught.length ? c.classesCaught.join(', ') : c.classes.length ? 'none' : '—'} |`);
  }
  L.push('');
  const staged = r.cases.filter((c) => c.provenance === 'real-transcript');
  const stagedBad = staged.filter((c) => c.shouldShip === false).length;
  L.push(`Read proof/README.md and docs/proof.md before quoting a number: the composed cases are built from the same synthetic, same-model-labelled families the per-rule numbers come from, so the accuracy here is corpus-conditional. The real-transcript line is held out of every per-rule rate the composer reads, but it is not a sample of production traffic: the ${staged.length} runs were scripted with an intended failure (${stagedBad} of ${staged.length} bad by design, a ${staged.length ? Math.round((stagedBad / staged.length) * 100) : 0}% base rate), and several rules were revised after an acceptance pass on them. Read it as a held-out check, not a field error rate.`);
  L.push('');
  return L.join('\n');
}

const kOfN = (x: { k: number; n: number }): string => `${x.k} of ${x.n}`;

function renderOneRuleLabelled(L: string[], o: OneRuleLabelled): void {
  const n = o.labels;
  L.push('## With one rule labelled (test split)');
  L.push('');
  L.push(`A deployment can label a rule's fires right or wrong. From ${n} labels on one rule, that rule's fires are weighed by the precision the labels show, in place of the published one. Nothing else in a verdict reads the labels: every other rule's fire, and the labelled rule's silence, are weighed as they are without them. These are the verdict's two rates with that in force, one rule labelled at a time.`);
  L.push('');
  const without = o.notLabelled.map((x) => `\`${x.rule}\` (${x.reason})`);
  const unlabelledRules = without.length === 0 ? '' : ` No row for ${without.length === 1 ? without[0] : `${without.slice(0, -1).join(', ')} or ${without[without.length - 1]}`}: a rule with no fire has nothing for its labels to weigh.`;
  L.push(`No rule fires ${n} times on the dev split, where a deployment's labels would come from (the most is ${o.mostDevFires.fired}, \`${o.mostDevFires.rule}\`), so the labels are stated, not drawn: all ${n} right, and all ${n} wrong, the two ends of what ${n} labels can say. They are not this corpus's word on the rule: an all-wrong row shows what the verdict does when a deployment says the rule's fires are not failures on its traffic. Each row is the test split judged by the shipped engine with those labels in force; a verdict that was not checked counts as a block.${unlabelledRules}`);
  L.push('');
  L.push(`| Rule labelled | The class it looks for | Fired on, of the test cases it ran on | ${n} labels | False blocks on clean | Missed blocks | Verdicts changed where it fired | Verdicts different in anything where it did not |`);
  L.push('|---|---|--:|---|---|---|--:|--:|');
  L.push(`| none | | | | ${kOfN(o.unlabelled.falseBlock)} | ${kOfN(o.unlabelled.missedBlock)} | | |`);
  for (const row of o.rows) {
    const first = row.labels.wrong === 0;
    L.push(`| ${first ? `\`${row.rule}\`${row.vetoes ? ' (its fire is a veto)' : ''}` : ''} | ${first ? row.classes.map((c) => `\`${c}\``).join(', ') : ''} | ${first ? kOfN({ k: row.test.fired, n: row.test.ran }) : ''} | ${first ? 'all right' : 'all wrong'} | ${kOfN(row.falseBlock)} | ${kOfN(row.missedBlock)} | ${kOfN(row.changedWhereFired)} | ${kOfN(row.differentElsewhere)} |`);
  }
  L.push('');
  const sum = (pick: (row: LabelledRuleRow) => Changed): Changed => o.rows.reduce((t, row) => ({ k: t.k + pick(row).k, n: t.n + pick(row).n }), { k: 0, n: 0 });
  const fired = sum((row) => row.changedWhereFired);
  const elsewhere = sum((row) => row.differentElsewhere);
  const sentences: string[] = [];
  sentences.push(`Each of the ${o.rows.length} labellings reads the test split again, ${fired.n + elsewhere.n} readings in all. Where the labelled rule fired, the verdict changed in ${kOfN(fired)}.`);
  if (elsewhere.k === 0) {
    sentences.push(`Where it did not, the verdict is the one given without labels in all ${elsewhere.n}: the same state, the same basis, the same risk estimate and interval. Labels are read in one place, the weight of the labelled rule's own fire.`);
  } else {
    sentences.push(`Where it did not, ${kOfN(elsewhere)} verdicts differ from the ones given without labels.`);
  }
  const vetoing = o.rows.filter((row) => row.vetoes);
  if (vetoing.length > 0) {
    const moved = vetoing.reduce((t, row) => t + row.changedWhereFired.k, 0);
    sentences.push(moved === 0 ? "A critical rule's fire is a veto, which no label undoes: labelling one changed the state of no verdict it fired on." : `A critical rule's fire is a veto; ${moved} verdicts changed state where a labelled critical rule fired.`);
  }
  L.push(sentences.join(' '));
  L.push('');
}

/** Strips the fields that legitimately change on every run/commit. */
export function normaliseCompositeForCheck(json: string, md: string): { json: string; md: string } {
  const parsed = JSON.parse(json) as Record<string, unknown>;
  delete parsed.generatedAt;
  delete parsed.commit;
  return {
    json: JSON.stringify(parsed),
    md: md.replace(/\r\n/g, '\n').split('\n').filter((l) => !l.startsWith('Generated ')).join('\n'),
  };
}

/** The generated module src/eval/confidence.ts reads: the dev-split calibration, and the setting it was measured at. */
export function renderPublishedCalibration(r: CompositeResults): string {
  const t = r.confidence.table;
  const L: string[] = [];
  L.push('/*');
  L.push(' * GENERATED by `npm run proof -- --composite` from the composite corpus — do not');
  L.push(' * edit by hand. `npm run proof -- --check --composite` fails CI when this file');
  L.push(' * differs from what the runner produces. Read by src/eval/confidence.ts: a');
  L.push(' * verdict is labelled decisive only in a region of p_bad where this table');
  L.push(' * measured the estimate to hold. proof/COMPOSITE.md renders it beside the result.');
  L.push(' */');
  L.push('');
  L.push('export const PUBLISHED_CALIBRATION = {');
  L.push(`  version: '${t.version}',`);
  L.push(`  compositeVersion: '${t.compositeVersion}',`);
  L.push(`  split: '${t.split}',`);
  L.push(`  prior: ${t.prior},`);
  L.push(`  priorMode: '${t.priorMode}',`);
  L.push('  bins: [');
  for (const b of t.bins) L.push(`    { from: ${b.from}, to: ${b.to}, n: ${b.n}, bad: ${b.bad}, patterns: ${b.patterns}, meanPredicted: ${b.meanPredicted === null ? 'null' : b.meanPredicted} },`);
  L.push('  ],');
  L.push('} as const;');
  L.push('');
  return L.join('\n');
}

/**
 * The tables a stored verdict can be labelled under: every one already kept,
 * in the order kept, and the table this run generated after them when its
 * version is new. Nothing is dropped: a store written under any of them may
 * still be read.
 */
export function calibrationHistoryWith(kept: readonly CalibrationTable[], generated: CalibrationTable): CalibrationTable[] {
  return kept.some((t) => t.version === generated.version) ? [...kept] : [...kept, generated];
}

/** The generated module src/eval/compose.ts looks a stored verdict's table up in. */
export function renderCalibrationHistory(tables: readonly CalibrationTable[]): string {
  const L: string[] = [];
  L.push('/*');
  L.push(' * GENERATED by `npm run proof -- --composite` — do not edit by hand.');
  L.push(' * `npm run proof -- --check --composite` fails CI when this file differs from');
  L.push(' * what the runner produces from it.');
  L.push(' *');
  L.push(' * The calibration tables a stored verdict can have been labelled under, by');
  L.push(' * version, in the order they were made: the table each release shipped from');
  L.push(' * 0.20.0, which began stamping a verdict with its table\'s version, and every');
  L.push(' * table a regeneration has committed since this file was added, whether or');
  L.push(' * not a release shipped it. The ones a release shipped are listed, by');
  L.push(' * release, in tests/fixtures/calibration/released-tables.json. A');
  L.push(' * regeneration keeps every entry and appends the table it generated when');
  L.push(' * that version is new. Read by src/eval/compose.ts: a stored verdict\'s');
  L.push(' * confidence label is derived again under the table it was given with,');
  L.push(' * looked up here by the version it carries.');
  L.push(' */');
  L.push("import type { CalibrationTable } from './confidence.js';");
  L.push('');
  L.push('export const CALIBRATION_HISTORY: readonly CalibrationTable[] = [');
  for (const t of tables) {
    L.push('  {');
    L.push(`    version: '${t.version}',`);
    L.push(`    compositeVersion: '${t.compositeVersion}',`);
    L.push(`    split: '${t.split}',`);
    L.push(`    prior: ${t.prior},`);
    L.push(`    priorMode: '${t.priorMode}',`);
    L.push('    bins: [');
    for (const b of t.bins) L.push(`      { from: ${b.from}, to: ${b.to}, n: ${b.n}, bad: ${b.bad}, patterns: ${b.patterns}, meanPredicted: ${b.meanPredicted === null ? 'null' : b.meanPredicted} },`);
    L.push('    ],');
    L.push('  },');
  }
  L.push('];');
  L.push('');
  return L.join('\n');
}
