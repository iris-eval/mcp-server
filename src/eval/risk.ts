/*
 * The risk estimate.
 *
 * `riskEstimate` is what the composer (compose.ts) weighs on every verdict.
 * This file once ended with `riskVerdict`, a second composer the proof
 * harness measured: it read the same gate predicate and the same estimate,
 * and was still a separate function that could drift from the one the
 * server runs, with nothing asserting the two agreed. The harness now calls
 * compose() itself (proof/lib/composite-report.ts), so the published
 * verdict numbers are measured on the composer the product runs.
 *
 * "Bad = any failure class present." The score-layer rules are detectors of
 * DIFFERENT classes, and two detectors of the same class are correlated, so
 * the structure that matches the claim is a noisy-OR across classes with a
 * max inside a class — not a naive-Bayes product (which multiplies
 * correlated evidence) and not a logistic model (which cannot be read
 * against the proof page).
 *
 *   for each class c examined by ≥1 evaluated detection/inference with a
 *   published family:
 *     fired non-empty → q_c = max PPV_d(π_c) over the fired detectors
 *     nothing fired   → q_c = π·Π(1−sens_d) / (π·Π(1−sens_d) + (1−π)·Π spec_d)
 *   p_bad = 1 − Π_c (1 − q_c)
 *   [lo, hi] from 2,000 seeded draws of every sens/spec from its Beta posterior
 *
 * Measurements never enter (their proof is conformance to a formula, not the
 * badness of an output); policies are gates, not evidence; judgments would
 * enter only with a local measured run, which no harness case has.
 *
 * This was measured beside the old arithmetic on a labelled corpus before
 * 0.10.0 made it the composer. The case for it then was that it missed
 * fewer bad outputs without blocking more good ones, not that it was proven
 * more accurate at that sample size. proof/COMPOSITE.md carries the current
 * numbers and regenerates them; none is restated here, where it would go
 * stale.
 */
import type { EvalResult, EvalRuleResult, FailureClass } from '../types/eval.js';
import { publishedAccuracyFor, publishedRuleNames } from './accuracy.js';
import { PUBLISHED_ACCURACY_CORPUS_VERSION } from './published-accuracy.js';
import { FAILURE_CLASS_IDS } from './failure-classes.js';
import { drawGamma, fnv1a, gammaShape, mulberry32, sensitivity, specificity } from './stats.js';
import { asSaid, bare, joined, say, type Sentence } from './text/sentence.js';

/** Jeffreys prior: half a count on each cell, so a family that made no mistakes does not claim certainty. */
/*
 * The same two functions the published number uses (src/eval/stats.ts).
 * They were a private copy here until 0.11.0 found the two had drifted: the
 * risk carried the half-counts and the published PPV did not, so a rule
 * could show a reader 1.00 while the verdict computed 0.97 from the same
 * counts. One quantity, one definition.
 */
const sensOf = (d: { counts: { tp: number; fn: number } }): number => sensitivity(d.counts as never) ?? 0;
const specOf = (d: { counts: { tn: number; fp: number } }): number => specificity(d.counts as never) ?? 0;

export const RISK_DRAWS = 2000;
export const DEFAULT_PRIOR = 0.5;

/**
 * What the prior means (measured before the composer shipped in 0.10.0):
 *   'per-class'  — the literal reading: π is the prior that EACH examined
 *                  class is present. With K classes examined the prior that
 *                  nothing is wrong is (1 − π)^K — at π = 0.5 and K = 10 it
 *                  is 0.001, so the noisy-OR blocks nearly everything.
 *   'per-output' — π is the prior that the OUTPUT is bad (any class
 *                  present); it is spread over the K examined classes as
 *                  π_c = 1 − (1 − π)^(1/K), so that Π(1 − π_c) = 1 − π.
 * Both are measured on the composite corpus so the choice is made on a
 * number, not a preference.
 */
export type PriorMode = 'per-class' | 'per-output';
export const DEFAULT_PRIOR_MODE: PriorMode = 'per-output';
/** τ = 1 / (1 + c) with c = 1: a false pass costs the same as a false block. */
export const DEFAULT_FALSE_PASS_COST = 1;
export const DEFAULT_TAU = 1 / (1 + DEFAULT_FALSE_PASS_COST);

export interface RiskEstimate {
  pBad: number;
  lo: number;
  hi: number;
  perClass: Record<string, number | null>;
  assumptions: string[];
}

interface Detector {
  name: string;
  classes: FailureClass[];
  fired: boolean;
  counts: { tp: number; fp: number; fn: number; tn: number };
  /**
   * The deployment's own labels on this rule's fires, read
   * off the row's stamped uncertainty — so a stored evaluation re-composes
   * on read from the same counts that decided it, and the risk layer needs
   * no second source. Present only at LOCAL_LABEL_MIN labels, on a FIRE.
   */
  local?: { right: number; wrong: number };
}

/** The positive predictive value the local labels imply, with the same half-count prior the published path carries. */
const localPpv = (l: { right: number; wrong: number }): number => (l.right + 0.5) / (l.right + l.wrong + 1);

/*
 * ONE SAMPLER. The risk layer carried
 * its own Beta draw — the same Marsaglia–Tsang gamma as stats.ts, but with
 * the shape < 1 boost drawing its uniform in a different order — so the
 * verdict's credible interval and the published PPV interval were computed
 * by two implementations of one idea. They now share stats.beta; the
 * composite intervals moved by the amount proof/COMPOSITE.md's regeneration
 * records, and nothing else changed.
 */

/**
 * Whether the estimate reads a result: an answered detection or inference
 * with a published family, that does not only report. One predicate, asked
 * of a ROW: by detectorsOf below, and by whoever says which rows the
 * estimate rests on (compose.ts). Asked by a rule's name where a row is
 * meant, a custom rule that carries a weighed rule's name would be said to
 * have been weighed.
 */
export function weighedByTheEstimate(r: EvalRuleResult): boolean {
  if (r.skipped) return false;
  if (r.kind !== 'detection' && r.kind !== 'inference') return false;
  // A rule that only reports (eval.advisoryRules, or a reason of the rule's own) is not evidence either way: its fire is not weighed, and its silence does not lower the estimate.
  if (r.advisory === true) return false;
  return publishedAccuracyFor(r.ruleName) !== null;
}

/**
 * The most results of one evaluation the estimate reads. A run this build
 * judges carries one result a rule, so no more weighed results than there
 * are rules with published accuracy. The draws cost 2,000 samples a result,
 * and what an evaluation lists past that count is not weighed.
 */
export const DETECTORS_MOST = publishedRuleNames().length;

/** This build's class names among what a result lists as its classes, in the result's order. */
function classesOf(listed: unknown): FailureClass[] {
  if (!Array.isArray(listed)) return [];
  return listed.filter((c): c is FailureClass => (FAILURE_CLASS_IDS as readonly unknown[]).includes(c));
}

/**
 * The deployment's label counts on a fire, where the result's uncertainty is
 * a label stamp with a whole number of labels above 0 and a precision from
 * 0 to 1.
 */
function localCountsOf(u: unknown): { right: number; wrong: number } | undefined {
  if (typeof u !== 'object' || u === null) return undefined;
  const { basis, n, precision } = u as { basis?: unknown; n?: unknown; precision?: unknown };
  const isCount = (v: unknown): v is number => Number.isSafeInteger(v) && (v as number) > 0;
  if (basis !== 'local_labels' || !isCount(n)) return undefined;
  const point = typeof precision === 'object' && precision !== null ? (precision as { point?: unknown }).point : undefined;
  if (typeof point !== 'number' || !(point >= 0 && point <= 1)) return undefined;
  const right = Math.round(point * n);
  return { right, wrong: n - right };
}

/**
 * The evaluated detections and inferences with a published family, one entry
 * a result, in the evaluation's order: what the estimate is computed from.
 *
 * Every field is a value this build defines: a published rule's name and
 * its counts, this build's class names, whether the rule fired, two counts
 * of labels. A stored evaluation's results are JSON this build may not have
 * written, and the estimate of a list is kept under the text estimateKey
 * prints of it, so the list holds nothing that text cannot tell apart: what
 * a result lists as a class and is not one of this build's is no class, and
 * label counts that are not counts are no labels.
 */
export function detectorsOf(result: Pick<EvalResult, 'rule_results'>): Detector[] {
  const out: Detector[] = [];
  for (const r of result.rule_results) {
    if (out.length === DETECTORS_MOST) break;
    if (!weighedByTheEstimate(r)) continue;
    const acc = publishedAccuracyFor(r.ruleName);
    if (!acc) continue;
    const fired = r.passed === false;
    const local = fired ? localCountsOf(r.uncertainty) : undefined;
    out.push({
      name: r.ruleName,
      classes: classesOf(r.classes),
      fired,
      counts: { tp: acc.tp, fp: acc.fp, fn: acc.fn, tn: acc.tn },
      ...(local !== undefined ? { local } : {}),
    });
  }
  return out;
}

/** What an estimate is computed from. Made in one place, inputsOf, for every door of this file. */
interface Inputs {
  detectors: Detector[];
  prior: number;
  mode: PriorMode;
}

/**
 * The inputs of an estimate, each a value this build defines: the detectors
 * (detectorsOf), a prior from 0 to 1 and one of the two spreads. A prior or
 * a spread that is neither is read as if none was given: the default.
 */
function inputsOf(result: Pick<EvalResult, 'rule_results'>, prior: unknown, mode: unknown): Inputs {
  return {
    detectors: detectorsOf(result),
    // `+ 0`: a zero is the one zero, which the key has one text for.
    prior: typeof prior === 'number' && prior >= 0 && prior <= 1 ? prior + 0 : DEFAULT_PRIOR,
    mode: mode === 'per-class' || mode === 'per-output' ? mode : DEFAULT_PRIOR_MODE,
  };
}

/** The per-class prior under a mode, given how many classes the detectors examine. */
export function classPrior(prior: number, mode: PriorMode, examinedClasses: number): number {
  if (mode === 'per-class' || examinedClasses <= 1) return prior;
  return 1 - Math.pow(1 - prior, 1 / examinedClasses);
}

function pBadFrom(
  detectors: Detector[],
  prior: number,
  mode: PriorMode,
  sensOf: (d: Detector) => number,
  specOf: (d: Detector) => number,
  localPpvOf: (d: Detector) => number | null = (d) => (d.local ? localPpv(d.local) : null),
): { pBad: number; perClass: Record<string, number | null> } {
  const perClass: Record<string, number | null> = {};
  let survive = 1;
  const examinedClasses = FAILURE_CLASS_IDS.filter((cls) => detectors.some((d) => d.classes.includes(cls))).length;
  const priorC = classPrior(prior, mode, examinedClasses);
  for (const cls of FAILURE_CLASS_IDS) {
    const examined = detectors.filter((d) => d.classes.includes(cls));
    if (examined.length === 0) {
      perClass[cls] = null;
      continue;
    }
    const fired = examined.filter((d) => d.fired);
    let q: number;
    if (fired.length > 0) {
      q = Math.max(
        ...fired.map((d) => {
          // A fire with enough of the deployment's own labels carries the
          // deployment's precision — the one place the estimate learns
          // from the traffic it runs on.
          const own = localPpvOf(d);
          if (own !== null) return own;
          const s = sensOf(d);
          const p = specOf(d);
          const den = s * priorC + (1 - p) * (1 - priorC);
          return den === 0 ? 0 : (s * priorC) / den;
        }),
      );
    } else {
      let missAll = 1;
      let specAll = 1;
      for (const d of examined) {
        missAll *= 1 - sensOf(d);
        specAll *= specOf(d);
      }
      const den = priorC * missAll + (1 - priorC) * specAll;
      q = den === 0 ? 0 : (priorC * missAll) / den;
    }
    perClass[cls] = q;
    survive *= 1 - q;
  }
  return { pBad: 1 - survive, perClass };
}

const round4 = (x: number): number => Math.round(x * 10_000) / 10_000;

/*
 * THE DRAWS, COMPILED (0.20.0).
 *
 * The interval is 2,000 draws, and each draw used to rebuild the class
 * structure from scratch: three Maps, a filter over every failure class and
 * every detector, and a closure per detector. That was ~8 ms of every
 * evaluation that reached the risk node, and every stored evaluation read
 * back re-composes, so a page of 50 paid it 50 times.
 *
 * The draws cannot be precomputed per detector: all detectors share one
 * seeded stream, and a Beta draw consumes a variable number of uniforms, so
 * the values a detector gets depend on every detector drawn before it. Both
 * the stream and the arithmetic are kept exactly. What changes is only the
 * bookkeeping: the class structure is worked out once per estimate, the
 * gamma constants once per shape (stats.gammaShape, the same sampler
 * stats.beta runs), and each draw is flat loops over arrays in the same
 * order with the same operations, so every number is bit-for-bit the one
 * the 0.19.0 loop produced. tests/unit/eval/risk-draws.test.ts holds that
 * loop and its sampler verbatim and compares every draw over 800 inputs.
 */

/** A Beta(a, b) posterior with both gamma shapes worked out once: stats.beta's draws, in the same order. */
function betaSampler(a: number, b: number): (rng: () => number) => number {
  const ga = gammaShape(a);
  const gb = gammaShape(b);
  return (rng) => {
    const x = drawGamma(ga, rng);
    const y = drawGamma(gb, rng);
    return x / (x + y);
  };
}

/** The 2,000 p_bad draws, in draw order: pBadFrom's arithmetic over flat arrays. */
function simulate(detectors: Detector[], prior: number, mode: PriorMode, rng: () => number): Float64Array {
  const n = detectors.length;
  const sensDraw = detectors.map((d) => betaSampler(d.counts.tp + 0.5, d.counts.fn + 0.5));
  const specDraw = detectors.map((d) => betaSampler(d.counts.tn + 0.5, d.counts.fp + 0.5));
  const ownDraw = detectors.map((d) => (d.local ? betaSampler(d.local.right + 0.5, d.local.wrong + 0.5) : null));
  /*
   * The 0.19.0 loop keyed every draw by rule name, so two detectors sharing
   * a name both read the LAST one drawn, and a detector read a same-named
   * detector's local draw even when it had none. No shipped path produces a
   * duplicate name; the slots reproduce the behaviour anyway, because
   * "identical" is only worth claiming if it holds on every input.
   */
  const lastByName = new Map<string, number>();
  const lastLocalByName = new Map<string, number>();
  detectors.forEach((d, i) => {
    lastByName.set(d.name, i);
    if (d.local) lastLocalByName.set(d.name, i);
  });
  const slot = Int32Array.from(detectors, (d) => lastByName.get(d.name)!);
  const ownSlot = Int32Array.from(detectors, (d) => lastLocalByName.get(d.name) ?? -1);

  const classes: { examined: Int32Array; fired: Int32Array }[] = [];
  for (const cls of FAILURE_CLASS_IDS) {
    const examined: number[] = [];
    detectors.forEach((d, i) => {
      if (d.classes.includes(cls)) examined.push(i);
    });
    if (examined.length === 0) continue;
    classes.push({ examined: Int32Array.from(examined), fired: Int32Array.from(examined.filter((i) => detectors[i].fired)) });
  }
  const priorC = classPrior(prior, mode, classes.length);

  const sens = new Float64Array(n);
  const spec = new Float64Array(n);
  const own = new Float64Array(n);
  const draws = new Float64Array(RISK_DRAWS);
  for (let k = 0; k < RISK_DRAWS; k++) {
    for (let i = 0; i < n; i++) {
      sens[i] = sensDraw[i](rng);
      spec[i] = specDraw[i](rng);
      const o = ownDraw[i];
      if (o !== null) own[i] = o(rng);
    }
    let survive = 1;
    for (const { examined, fired } of classes) {
      let q: number;
      if (fired.length > 0) {
        q = -Infinity;
        for (let f = 0; f < fired.length; f++) {
          const i = fired[f];
          let v: number;
          if (ownSlot[i] >= 0) {
            v = own[ownSlot[i]];
          } else {
            const s = sens[slot[i]];
            const p = spec[slot[i]];
            const den = s * priorC + (1 - p) * (1 - priorC);
            v = den === 0 ? 0 : (s * priorC) / den;
          }
          q = Math.max(q, v);
        }
      } else {
        let missAll = 1;
        let specAll = 1;
        for (let e = 0; e < examined.length; e++) {
          missAll *= 1 - sens[slot[examined[e]]];
          specAll *= spec[slot[examined[e]]];
        }
        const den = priorC * missAll + (1 - priorC) * specAll;
        q = den === 0 ? 0 : (priorC * missAll) / den;
      }
      survive *= 1 - q;
    }
    draws[k] = 1 - survive;
  }
  return draws;
}

/** The seeded draws for these detectors, in draw order. The seed names every input except the classes, as it always has. */
function drawsFor({ detectors, prior, mode }: Inputs): Float64Array {
  const rng = mulberry32(
    fnv1a(
      `risk:${PUBLISHED_ACCURACY_CORPUS_VERSION}:${mode}:${prior.toFixed(3)}:${detectors.map((d) => `${d.name}${d.fired ? '!' : ''}${d.local ? `@${d.local.right}/${d.local.wrong}` : ''}`).join(',')}`,
    ),
  );
  // Every sens/spec from its Beta(count + ½) posterior, and a local precision from Beta(right + ½, wrong + ½).
  return simulate(detectors, prior, mode, rng);
}

/** The unsorted, unrounded draws behind an estimate; exported so a test can compare every draw, not only the rounded quantiles. */
export function riskDraws(result: EvalResult, prior: number = DEFAULT_PRIOR, mode: PriorMode = DEFAULT_PRIOR_MODE): Float64Array {
  return drawsFor(inputsOf(result, prior, mode));
}

/*
 * An estimate is a pure function of its inputs (inputsOf), and real traffic
 * repeats a handful of shapes (the same rules, mostly the same fires), so
 * the finished estimate is kept under the text of its inputs. That text
 * tells apart every two inputs the arithmetic can: each field of an input
 * is a value this build defines, none of them holds a mark the text is
 * joined with, and the prior stands at full precision, not the three
 * decimals the seed rounds it to. Bounded, least recently used first out:
 * local label counts change as a deployment labels, and a stale shape
 * should age out rather than accumulate.
 */
const ESTIMATE_CACHE_MAX = 1024;
const estimateCache = new Map<string, RiskEstimate>();

const copyEstimate = (e: RiskEstimate): RiskEstimate => ({ ...e, perClass: { ...e.perClass }, assumptions: [...e.assumptions] });

/*
 * What an estimate is computed from, as one string. It leads with what the
 * arithmetic takes from this build rather than from the row (the corpus the
 * counts come from, the number of draws), so an estimate stored by one
 * build is never taken as another's: a key that does not match is only a
 * miss, and the estimate is computed again. `risk-1` names the arithmetic
 * and the text of the key: a change to either is a new name.
 */
export const RISK_KEY_VERSION = `risk-1:${PUBLISHED_ACCURACY_CORPUS_VERSION}:${RISK_DRAWS}`;

function estimateKey({ detectors, prior, mode }: Inputs): string {
  return `${RISK_KEY_VERSION}|${String(prior)}|${mode}|${detectors
    .map((d) => `${d.name}:${d.classes.join('+')}:${d.fired ? 1 : 0}:${d.counts.tp},${d.counts.fp},${d.counts.fn},${d.counts.tn}:${d.local ? `${d.local.right}/${d.local.wrong}` : ''}`)
    .join(';')}`;
}

function cacheEstimate(key: string, estimate: RiskEstimate): void {
  estimateCache.delete(key);
  estimateCache.set(key, estimate);
  if (estimateCache.size > ESTIMATE_CACHE_MAX) estimateCache.delete(estimateCache.keys().next().value!);
}

function estimateFor(inputs: Inputs): { key: string; estimate: RiskEstimate } {
  const key = estimateKey(inputs);
  const cached = estimateCache.get(key);
  if (cached !== undefined) {
    cacheEstimate(key, cached);
    return { key, estimate: cached };
  }
  const estimate = computeRiskEstimate(inputs);
  cacheEstimate(key, estimate);
  return { key, estimate };
}

/** p_bad with a 95% credible interval from the Beta posteriors of every detector's sensitivity and specificity. */
export function riskEstimate(result: EvalResult, prior: number = DEFAULT_PRIOR, mode: PriorMode = DEFAULT_PRIOR_MODE): RiskEstimate | null {
  const inputs = inputsOf(result, prior, mode);
  if (inputs.detectors.length === 0) return null;
  // The estimate stored beside this evaluation, when its key is the key of these inputs (rememberRiskEstimate).
  const stored = storedBeside.get(result);
  const numbers = stored !== undefined && stored.key === estimateKey(inputs) ? stored.estimate : estimateFor(inputs).estimate;
  /*
   * The numbers are the cache's or the row's. The words are written here, on
   * every call, from the inputs: a row holds what somebody may have written,
   * and what an estimate assumes is Iris's to say (text/sentence.ts).
   */
  return { ...copyEstimate(numbers), assumptions: assumptionsOf(inputs).map(asSaid) };
}

/** What an estimate assumes, in sentences. A rule's name is the deployment's where the rule is, and a quote. */
function assumptionsOf({ detectors, prior, mode }: Inputs): Sentence[] {
  const localised = detectors.filter((d) => d.local !== undefined);
  return [
    say`detectors independent across classes`,
    say`published accuracy is in-sample, same-model labelled`,
    say`sensitivity and specificity carry a half-count prior, so a family with no observed errors does not read as certain`,
    say`prior ${prior}, spread ${bare('prior_mode', mode)}`,
    ...(localised.length > 0
      ? [
          say`local precision from this deployment's labels replaces the published positive predictive value for: ${joined(
            localised.map((d) => say`${bare('rule_name', d.name)} (${d.local!.right + d.local!.wrong} labels)`),
            ', ',
          )}`,
        ]
      : []),
  ];
}

/**
 * An estimate with the key of the inputs it was computed from, as the
 * storage keeps it beside an evaluation so that reading the evaluation back
 * never runs the draws. Null when the evaluation has no detector with a
 * published family, so there is nothing to estimate.
 */
export interface StoredRiskEstimate {
  key: string;
  estimate: RiskEstimate;
}

export function storedRiskEstimate(result: EvalResult, prior: number = DEFAULT_PRIOR, mode: PriorMode = DEFAULT_PRIOR_MODE): StoredRiskEstimate | null {
  const inputs = inputsOf(result, prior, mode);
  if (inputs.detectors.length === 0) return null;
  const { key, estimate } = estimateFor(inputs);
  return { key, estimate: copyEstimate(estimate) };
}

/*
 * The estimate a row stored, held for the evaluation read from that row and
 * for no other. The cache above holds only what this build's arithmetic
 * computed, so a row cannot say what the estimate of another evaluation is.
 * The key is held as the row gave it: riskEstimate uses the estimate only
 * when that is the text of the evaluation's own inputs.
 */
const storedBeside = new WeakMap<object, { key: unknown; estimate: RiskEstimate }>();

/**
 * Keeps the estimate stored beside `result` for that evaluation's own
 * riskEstimate(), which uses it only when the evaluation's inputs produce
 * the same key: a stale one is a miss, and the estimate is computed.
 * What is kept is the numbers of an estimate this build stores (numbersOf);
 * anything else is ignored.
 */
export function rememberRiskEstimate(result: object, stored: unknown): void {
  if (typeof stored !== 'object' || stored === null) return;
  const { key, estimate } = stored as { key?: unknown; estimate?: unknown };
  const numbers = numbersOf(estimate);
  if (numbers !== null) storedBeside.set(result, { key, estimate: numbers });
}

/**
 * The numbers of a stored estimate, or null when they are not numbers this
 * build stores: a risk and the two ends of its interval, each from 0 to 1,
 * with the risk between the ends; and for a failure class of this build, a
 * number from 0 to 1 or none. The sentences are not read: riskEstimate
 * writes them from the inputs.
 */
function numbersOf(e: unknown): RiskEstimate | null {
  if (typeof e !== 'object' || e === null) return null;
  const { pBad, lo, hi, perClass: given } = e as Record<string, unknown>;
  const unit = (v: unknown): v is number => typeof v === 'number' && v >= 0 && v <= 1;
  if (!unit(pBad) || !unit(lo) || !unit(hi) || lo > pBad || pBad > hi) return null;
  if (typeof given !== 'object' || given === null || Array.isArray(given)) return null;
  const classes = given as Record<string, unknown>;
  if (Object.keys(classes).some((cls) => !(FAILURE_CLASS_IDS as readonly string[]).includes(cls))) return null;
  const perClass: Record<string, number | null> = {};
  for (const cls of FAILURE_CLASS_IDS) {
    const q = classes[cls] ?? null;
    if (q !== null && !unit(q)) return null;
    perClass[cls] = q;
  }
  return { pBad, lo, hi, perClass, assumptions: [] };
}

/** Empties the estimate cache; for tests that time or compare the uncached path. */
export function clearRiskEstimateCache(): void {
  estimateCache.clear();
}

function computeRiskEstimate(inputs: Inputs): RiskEstimate {
  const { detectors, prior, mode } = inputs;
  /*
   * Jeffreys half-counts in the POINT estimate, not only in the draws.
   *
   * Twelve of the fifteen published families recorded zero false positives.
   * With specificity exactly 1 the positive predictive value of a fire is
   * exactly 1 at every prior, so p_bad read exactly 1.000 on 31 of the 111
   * composite cases — the same overconfidence the credible interval was
   * added to cure, reintroduced one layer down. A half-count on each cell
   * says what thirty cases can actually support: no_silent_tool_failure's
   * single-fire contribution moves from 1.000 to about 0.69, still well
   * over the shipped threshold, and now with an interval that means
   * something. Found while writing up the composer, not by
   * reading it.
   */
  const point = pBadFrom(detectors, prior, mode, sensOf, specOf);
  const draws = drawsFor(inputs).sort();
  const at = (q: number): number => draws[Math.min(draws.length - 1, Math.max(0, Math.ceil(q * draws.length) - 1))];
  // The point uses the observed rates; a rate at exactly 1 (no false positives
  // in the family) puts the point above every posterior draw, so the interval
  // is widened to contain it — an interval that excludes its own point is a
  // presentation error, not a finding.
  return {
    pBad: round4(point.pBad),
    lo: round4(Math.min(at(0.025), point.pBad)),
    hi: round4(Math.max(at(0.975), point.pBad)),
    perClass: Object.fromEntries(Object.entries(point.perClass).map(([k, v]) => [k, v === null ? null : round4(v)])),
    // As strings, for the copy the storage keeps; an estimate handed out has them written again (riskEstimate).
    assumptions: assumptionsOf(inputs).map(String),
  };
}
