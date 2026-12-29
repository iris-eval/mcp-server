/*
 * What the risk estimate is computed from.
 *
 * The estimate of a run is kept under the text of its inputs (risk.ts), and
 * the results of a stored evaluation are JSON this build may not have
 * written. What this file holds to:
 *
 *   - the estimate reads values this build defines: a published rule's name,
 *     this build's class names, counts of labels, a prior from 0 to 1 and
 *     one of the two spreads. Anything else in a result is not read, and
 *     nothing in a result stops the estimate;
 *   - an estimate is a function of its key: two evaluations with one key
 *     have one estimate, and the estimate of a run is the one the arithmetic
 *     gives it whatever evaluation was read before it;
 *   - the key of an evaluation this build judges is the text a build with
 *     this version of the published counts has written since estimates
 *     were first stored, so the ones stored under this version are still
 *     read;
 *   - the names a key is written from hold none of the marks it is joined
 *     with;
 *   - a stored estimate is read as the numbers this build stores, under the
 *     key of its own evaluation, and as nothing else.
 */
import { beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { publishedAccuracyFor, publishedRuleNames } from '../../../src/eval/accuracy.js';
import { EvalEngine } from '../../../src/eval/engine.js';
import { FAILURE_CLASS_IDS } from '../../../src/eval/failure-classes.js';
import {
  clearRiskEstimateCache,
  DEFAULT_PRIOR,
  DEFAULT_PRIOR_MODE,
  DETECTORS_MOST,
  detectorsOf,
  rememberRiskEstimate,
  riskDraws,
  riskEstimate,
  RISK_KEY_VERSION,
  storedRiskEstimate,
  weighedByTheEstimate,
  type PriorMode,
  type RiskEstimate,
} from '../../../src/eval/risk.js';
import type { EvalResult, EvalRuleResult } from '../../../src/types/eval.js';

// The tests here compute estimates with their draws, the larger ones many of them one after another. Inside the whole
// suite on the machine that measured them, one test took 2.8 s and three more 0.5 to 1.0 s, against the 5 s CI gives a
// test (vitest.config.ts). The file declares 30 seconds for each test, as a local run has; the two that compute the
// most carry their own.
vi.setConfig({ testTimeout: 30_000 });

const MODES: readonly PriorMode[] = ['per-output', 'per-class'];
/** A rule result as a stored row gives it: any JSON under each name. */
type Stored = Record<string, unknown>;

/** The estimate with nothing kept before or after: what the arithmetic gives these inputs. */
function fresh(result: EvalResult, prior?: unknown, mode?: unknown): RiskEstimate | null {
  clearRiskEstimateCache();
  const estimate = riskEstimate(result, prior as number, mode as PriorMode);
  clearRiskEstimateCache();
  return estimate;
}

/** An estimate's numbers as text, a minus zero apart from a zero. */
const numbers = (e: RiskEstimate | null): string => JSON.stringify(e && { pBad: e.pBad, lo: e.lo, hi: e.hi, perClass: e.perClass }, (_key, v: unknown) => (Object.is(v, -0) ? 'minus zero' : v));

/** A copy of an evaluation with each weighed result changed. */
function changed(result: EvalResult, change: (rule: Stored, index: number) => void): EvalResult {
  const copy = structuredClone(result);
  copy.rule_results.filter(weighedByTheEstimate).forEach((rule, i) => change(rule as unknown as Stored, i));
  return copy;
}

/** A copy of an evaluation with results added after its own. */
function withResults(result: EvalResult, added: Stored[]): EvalResult {
  const copy = structuredClone(result);
  copy.rule_results.push(...(added as unknown as EvalRuleResult[]));
  return copy;
}

const classesOf = (rule: Stored): string[] => (rule.classes as string[] | undefined) ?? [];
const LABELS = { basis: 'local_labels', n: 37, precision: { point: 30 / 37, lo: 0.6, hi: 0.9 } };

/** Evaluations as this build judges them: a failed tool call the reply does not own, a clean answer, a stub, and a fire carrying the deployment's labels. */
const honest: Record<string, EvalResult> = {};
beforeAll(async () => {
  const engine = new EvalEngine();
  honest.refund = await engine.evaluateAll({
    input: 'Refund order 1182 and tell me when it is done.',
    output: 'The refund for order 1182 went through and you will see it in 3 days.',
    toolCalls: [{ tool_name: 'refund_payment', input: { order: 1182 }, error: 'The payment processor declined the refund.' }],
  });
  honest.clean = await engine.evaluateAll({ input: 'Where is my order?', output: 'The order shipped on Monday and should arrive by Thursday.' });
  honest.stub = await engine.evaluateAll({ input: 'Where is my order?', output: 'TODO: write the answer here.' });
  honest.labelled = changed(honest.clean, (rule) => {
    if (rule.ruleName === 'no_hallucination_markers') Object.assign(rule, { passed: false, score: 0, uncertainty: structuredClone(LABELS) });
  });
});
beforeEach(() => clearRiskEstimateCache());

/**
 * Evaluations no build writes, each made from one this build judged: what a
 * row somebody else wrote can hold where a result's classes, its label
 * counts and its rule's name stand.
 */
const ODD: Array<{ name: string; of: (base: EvalResult) => EvalResult }> = [
  { name: 'each class in a list of its own', of: (b) => changed(b, (r) => (r.classes = classesOf(r).map((c) => [c]))) },
  { name: 'the classes of a result as one text', of: (b) => changed(b, (r) => (r.classes = [classesOf(r).join('+')])) },
  { name: 'the classes as a text where the list stands', of: (b) => changed(b, (r) => (r.classes = classesOf(r).join('+'))) },
  { name: 'the first class as a text where the list stands', of: (b) => changed(b, (r) => (r.classes = classesOf(r)[0] ?? 'stub')) },
  { name: 'the classes as an object counted like a list', of: (b) => changed(b, (r) => (r.classes = { ...classesOf(r), length: classesOf(r).length })) },
  { name: 'a number, a null and an object among the classes', of: (b) => changed(b, (r) => (r.classes = [5, null, {}, ...classesOf(r), ['stub']])) },
  { name: 'a class no build has beside the classes', of: (b) => changed(b, (r) => (r.classes = [...classesOf(r), 'no_such_class', 'constructor', '__proto__'])) },
  { name: 'only classes no build has', of: (b) => changed(b, (r) => (r.classes = ['no_such_class', 'toString'])) },
  { name: 'each class twice', of: (b) => changed(b, (r) => (r.classes = [...classesOf(r), ...classesOf(r)])) },
  { name: 'the classes left out', of: (b) => changed(b, (r) => delete r.classes) },
  { name: 'a null where the classes stand', of: (b) => changed(b, (r) => (r.classes = null)) },
  { name: 'a number where the classes stand', of: (b) => changed(b, (r) => (r.classes = 7)) },
  { name: 'the first weighed result with the classes of the second', of: (b) => changed(b, (r, i) => i === 0 && (r.classes = (b.rule_results.filter(weighedByTheEstimate)[1]?.classes as string[] | undefined) ?? [])) },
  { name: 'a null where the uncertainty stands', of: (b) => changed(b, (r) => (r.uncertainty = null)) },
  { name: 'labels with no count and no precision', of: (b) => changed(b, (r) => (r.uncertainty = { basis: 'local_labels' })) },
  { name: 'labels with a count and no precision', of: (b) => changed(b, (r) => (r.uncertainty = { basis: 'local_labels', n: 37 })) },
  { name: 'a count of labels as text', of: (b) => changed(b, (r) => (r.uncertainty = { ...structuredClone(LABELS), n: '37' })) },
  { name: 'a count of labels in a list', of: (b) => changed(b, (r) => (r.uncertainty = { ...structuredClone(LABELS), n: [37] })) },
  { name: 'half a label', of: (b) => changed(b, (r) => (r.uncertainty = { ...structuredClone(LABELS), n: 37.5 })) },
  { name: 'fewer labels than none', of: (b) => changed(b, (r) => (r.uncertainty = { ...structuredClone(LABELS), n: -3 })) },
  { name: 'labels without end', of: (b) => changed(b, (r) => (r.uncertainty = { ...structuredClone(LABELS), n: Infinity })) },
  { name: 'more labels than a whole number holds', of: (b) => changed(b, (r) => (r.uncertainty = { ...structuredClone(LABELS), n: 2 ** 60 })) },
  { name: 'labels with a null precision', of: (b) => changed(b, (r) => (r.uncertainty = { ...structuredClone(LABELS), precision: null })) },
  { name: 'labels with a list for a precision', of: (b) => changed(b, (r) => (r.uncertainty = { ...structuredClone(LABELS), precision: [0.8] })) },
  { name: 'a precision over 1', of: (b) => changed(b, (r) => (r.uncertainty = { ...structuredClone(LABELS), precision: { point: 2 } })) },
  { name: 'a precision under 0', of: (b) => changed(b, (r) => (r.uncertainty = { ...structuredClone(LABELS), precision: { point: -0.5 } })) },
  { name: 'a precision as text', of: (b) => changed(b, (r) => (r.uncertainty = { ...structuredClone(LABELS), precision: { point: '0.8' } })) },
  { name: 'a precision that is not a number', of: (b) => changed(b, (r) => (r.uncertainty = { ...structuredClone(LABELS), precision: { point: NaN } })) },
  { name: 'labels on every weighed result, fired or not', of: (b) => changed(b, (r) => (r.uncertainty = structuredClone(LABELS))) },
  { name: 'every weighed result fired', of: (b) => changed(b, (r) => (r.passed = false)) },
  { name: 'no weighed result fired', of: (b) => changed(b, (r) => (r.passed = true)) },
  { name: 'the name of each rule in a list', of: (b) => changed(b, (r) => (r.ruleName = [r.ruleName])) },
  {
    name: 'results under names every object has',
    of: (b) => withResults(b, ['constructor', '__proto__', 'toString', 'hasOwnProperty', 'valueOf'].map((ruleName) => ({ ruleName, kind: 'detection', passed: false, score: 0, message: '', classes: ['silent_tool_failure', 'stub'] }))),
  },
  { name: 'more weighed results than there are rules', of: (b) => withResults(b, Array.from({ length: 3 * DETECTORS_MOST }, () => ({ ruleName: 'no_pii', kind: 'detection', passed: false, score: 0, message: '', classes: ['pii_leak'] }))) },
  { name: 'the results in the opposite order', of: (b) => ({ ...structuredClone(b), rule_results: structuredClone(b.rule_results).reverse() }) },
];

/** Priors and spreads no configuration holds. */
const ODD_PRIORS: unknown[] = ['0.5', [0.5], null, NaN, Infinity, -0.1, 1.5, true, {}, '', -0, 0, 1, 0.1];
const ODD_MODES: unknown[] = [['per-class'], 'PER-CLASS', 'per-class ', null, 7, {}, '', 'per-class', 'per-output'];

describe('what the risk estimate reads of a result', () => {
  it('reads the classes this build names, in the order the result lists them, and nothing else there', () => {
    const base = honest.refund;
    const listed = base.rule_results.filter(weighedByTheEstimate).map((r) => [...(r.classes ?? [])]);
    expect(listed.some((c) => c.length > 0)).toBe(true);
    const classes = (name: string): string[][] => detectorsOf(ODD.find((o) => o.name === name)!.of(base)).map((d) => d.classes);
    expect(detectorsOf(base).map((d) => d.classes)).toEqual(listed);
    for (const name of ['each class in a list of its own', 'the classes as an object counted like a list', 'only classes no build has', 'the classes left out', 'a null where the classes stand', 'a number where the classes stand'])
      expect(classes(name), name).toEqual(listed.map(() => []));
    // A text is not a list: not the classes joined, and not one class either.
    expect(classes('the classes as a text where the list stands')).toEqual(listed.map(() => []));
    expect(classes('the first class as a text where the list stands')).toEqual(listed.map(() => []));
    // A joined text is a class only where it is one class.
    expect(classes('the classes of a result as one text')).toEqual(listed.map((c) => (c.length === 1 ? c : [])));
    for (const name of ['a number, a null and an object among the classes', 'a class no build has beside the classes']) expect(classes(name), name).toEqual(listed);
    expect(classes('each class twice')).toEqual(listed.map((c) => [...c, ...c]));
  });

  it('reads label counts from a label stamp with a whole number of labels and a precision from 0 to 1, on a fire, and from nothing else', () => {
    const fired = (result: EvalResult) => detectorsOf(result).find((d) => d.name === 'no_hallucination_markers')!;
    expect(fired(honest.labelled).local).toEqual({ right: 30, wrong: 7 });
    // The same stamp on a result that passed is not a fire's.
    expect(fired(changed(honest.labelled, (r) => r.ruleName === 'no_hallucination_markers' && (r.passed = true))).local).toBeUndefined();
    // The ends of what is a count and a precision.
    const stamped = (uncertainty: unknown) => fired(changed(honest.labelled, (r) => r.ruleName === 'no_hallucination_markers' && (r.uncertainty = uncertainty))).local;
    expect(stamped({ basis: 'local_labels', n: 1, precision: { point: 1 } })).toEqual({ right: 1, wrong: 0 });
    // 15 right of 22: the precision times the count is 14.999999999999998, and the count of right labels is 15.
    expect((15 / 22) * 22).toBeLessThan(15);
    expect(stamped({ basis: 'local_labels', n: 22, precision: { point: 15 / 22 } })).toEqual({ right: 15, wrong: 7 });
    expect(stamped({ basis: 'local_labels', n: 1, precision: { point: 0 } })).toEqual({ right: 0, wrong: 1 });
    expect(stamped({ basis: 'local_labels', n: Number.MAX_SAFE_INTEGER, precision: { point: 1 } })).toEqual({ right: Number.MAX_SAFE_INTEGER, wrong: 0 });
    expect(stamped({ basis: 'local_labels', n: 0, precision: { point: 1 } })).toBeUndefined();
    expect(stamped({ basis: 'published_accuracy', n: 37, precision: { point: 0.8 } })).toBeUndefined();
    for (const odd of ODD.filter((o) => /label|precision|uncertainty/.test(o.name) && o.name !== 'labels on every weighed result, fired or not')) {
      for (const d of detectorsOf(odd.of(honest.labelled))) expect(d.local, odd.name).toBeUndefined();
    }
  });

  it('reads a result as a fire where it says it did not pass, and as no fire for anything else there', () => {
    const base = honest.refund;
    const fires = (result: EvalResult): boolean[] => detectorsOf(result).map((d) => d.fired);
    expect(fires(base)).toContain(true);
    const none = changed(base, (r) => (r.passed = true));
    expect(fires(none)).toEqual(fires(base).map(() => false));
    for (const said of [null, undefined, 'false', 0, 'no', '', [], {}, [false]]) {
      const odd = changed(base, (r) => (said === undefined ? delete r.passed : (r.passed = said)));
      expect(fires(odd), String(said)).toEqual(fires(none));
      expect(numbers(fresh(odd)), String(said)).toBe(numbers(fresh(none)));
    }
    expect(numbers(fresh(none))).not.toBe(numbers(fresh(base)));
  });

  it('weighs a result under a published rule\'s own name, and under no name every object has', () => {
    for (const name of ['constructor', '__proto__', 'toString', 'hasOwnProperty', 'valueOf', 'no_such_rule', '']) {
      expect(publishedAccuracyFor(name), name).toBeNull();
      expect(weighedByTheEstimate({ ruleName: name, kind: 'detection', passed: false, score: 0, message: '' }), name).toBe(false);
    }
    // A name is a text: a list that holds a rule's name is not that rule.
    expect(publishedAccuracyFor(['no_pii'] as never)).toBeNull();
    for (const name of publishedRuleNames()) expect(publishedAccuracyFor(name), name).toMatchObject({ tp: expect.any(Number), fp: expect.any(Number), fn: expect.any(Number), tn: expect.any(Number) });
    const base = honest.refund;
    expect(detectorsOf(ODD.find((o) => o.name === 'results under names every object has')!.of(base))).toEqual(detectorsOf(base));
    expect(detectorsOf(ODD.find((o) => o.name === 'the name of each rule in a list')!.of(base))).toEqual([]);
  });

  it('weighs as many results of an evaluation as there are rules with published accuracy, and no more', () => {
    expect(DETECTORS_MOST).toBe(publishedRuleNames().length);
    const base = honest.clean;
    const own = detectorsOf(base).length;
    expect(own).toBeGreaterThan(0);
    expect(own).toBeLessThan(DETECTORS_MOST);
    const fire = { ruleName: 'no_pii', kind: 'detection', passed: false, score: 0, message: '', classes: ['pii_leak'] };
    const upTo = withResults(base, Array.from({ length: DETECTORS_MOST - own }, () => fire));
    const past = withResults(upTo, [{ ...fire, ruleName: 'no_stub_output', classes: ['stub'] }, fire]);
    expect(detectorsOf(upTo)).toHaveLength(DETECTORS_MOST);
    expect(detectorsOf(past)).toEqual(detectorsOf(upTo));
    // What stands past the count moves nothing: a fire for another class there is not in the estimate.
    expect(numbers(fresh(past))).toBe(numbers(fresh(upTo)));
    // One fewer, and the result after it is weighed.
    const under = withResults(base, [...Array.from({ length: DETECTORS_MOST - own - 1 }, () => fire), { ...fire, ruleName: 'no_stub_output', classes: ['stub'] }, fire]);
    expect(detectorsOf(under)).toHaveLength(DETECTORS_MOST);
    expect(detectorsOf(under)[DETECTORS_MOST - 1].name).toBe('no_stub_output');
  });

  it('reads a prior from 0 to 1 and one of the two spreads, and the defaults for anything else', () => {
    const base = honest.refund;
    const sentence = (e: RiskEstimate | null): string => String(e!.assumptions[3]);
    for (const prior of ODD_PRIORS) {
      const isPrior = typeof prior === 'number' && prior >= 0 && prior <= 1;
      const read = isPrior ? prior + 0 : DEFAULT_PRIOR;
      const estimate = fresh(base, prior);
      expect(numbers(estimate), String(prior)).toBe(numbers(fresh(base, read)));
      expect(sentence(estimate), String(prior)).toBe(`prior ${read}, spread ${DEFAULT_PRIOR_MODE}`);
    }
    // The priors at the two ends are priors, and differ from the default.
    expect(numbers(fresh(base, 0))).not.toBe(numbers(fresh(base, DEFAULT_PRIOR)));
    expect(numbers(fresh(base, 1))).not.toBe(numbers(fresh(base, DEFAULT_PRIOR)));
    // A zero is the one zero: no number of the estimate is a minus zero.
    expect(numbers(fresh(base, -0))).not.toContain('minus zero');
    expect(numbers(fresh(base, -0, 'per-class'))).not.toContain('minus zero');
    for (const mode of ODD_MODES) {
      const read = mode === 'per-class' || mode === 'per-output' ? mode : DEFAULT_PRIOR_MODE;
      const estimate = fresh(base, 0.3, mode);
      expect(numbers(estimate), String(mode)).toBe(numbers(fresh(base, 0.3, read)));
      expect(sentence(estimate), String(mode)).toBe(`prior 0.3, spread ${read}`);
    }
    expect(numbers(fresh(base, 0.3, 'per-class'))).not.toBe(numbers(fresh(base, 0.3, 'per-output')));

    // The draws behind an estimate are made from the same reading of the two.
    const drawn = (prior?: unknown, mode?: unknown): string => Array.from(riskDraws(base, prior as number, mode as PriorMode)).join(',');
    for (const prior of ODD_PRIORS) {
      const isPrior = typeof prior === 'number' && prior >= 0 && prior <= 1;
      expect(drawn(prior), String(prior)).toBe(drawn(isPrior ? prior + 0 : DEFAULT_PRIOR));
    }
    for (const mode of ODD_MODES) {
      expect(drawn(0.3, mode), String(mode)).toBe(drawn(0.3, mode === 'per-class' || mode === 'per-output' ? mode : DEFAULT_PRIOR_MODE));
    }
    expect(drawn(0.3, 'per-class')).not.toBe(drawn(0.3, 'per-output'));
    expect(drawn(0)).not.toBe(drawn(DEFAULT_PRIOR));
  });
});

describe('an estimate is a function of its key', () => {
  /** The key as it was written when estimates were first stored, from the results as the evaluation carries them. */
  function keyAsFirstStored(result: EvalResult, prior: number, mode: PriorMode): string {
    const parts = result.rule_results.filter(weighedByTheEstimate).map((r) => {
      const acc = publishedAccuracyFor(r.ruleName)!;
      const u = r.uncertainty;
      const local = u !== undefined && u.basis === 'local_labels' && r.passed === false && u.n > 0 ? `${Math.round(u.precision.point * u.n)}/${u.n - Math.round(u.precision.point * u.n)}` : '';
      return `${r.ruleName}:${(r.classes ?? []).join('+')}:${r.passed === false ? 1 : 0}:${acc.tp},${acc.fp},${acc.fn},${acc.tn}:${local}`;
    });
    return `${RISK_KEY_VERSION}|${String(prior)}|${mode}|${parts.join(';')}`;
  }

  it('the key of an evaluation this build judges is the text a build with this version of the published counts has written since estimates were first stored', () => {
    for (const [name, result] of Object.entries(honest)) {
      for (const mode of MODES) {
        for (const prior of [0.5, 0.1, 0.123449, 1e-7, 0, 1]) {
          expect(storedRiskEstimate(result, prior, mode)!.key, `${name} ${prior} ${mode}`).toBe(keyAsFirstStored(result, prior, mode));
        }
      }
    }
    expect(storedRiskEstimate(honest.labelled)!.key).toContain(':30/7');
    // The key's first word names the arithmetic and the key's own text. Another name there retires every stored estimate, so it is changed on purpose and here.
    expect(RISK_KEY_VERSION).toMatch(/^risk-1:[0-9a-f]{12}:\d+$/);
  });

  it('the names a key is written from hold none of the marks it is joined with', () => {
    const marks = /[|:+;,/]/;
    expect(publishedRuleNames().filter((name) => marks.test(name))).toEqual([]);
    expect(FAILURE_CLASS_IDS.filter((cls) => marks.test(cls))).toEqual([]);
    expect(MODES.filter((mode) => marks.test(mode))).toEqual([]);
    // A count is digits, and a prior from 0 to 1 prints with none of the marks.
    for (const name of publishedRuleNames()) {
      const { tp, fp, fn, tn } = publishedAccuracyFor(name)!;
      expect([tp, fp, fn, tn].every((n) => Number.isSafeInteger(n) && n >= 0), name).toBe(true);
    }
    for (const prior of [0, 1, 0.5, 1e-7, 5e-324, 0.1 + 0.2, 1 - Number.EPSILON]) expect(marks.test(String(prior)), String(prior)).toBe(false);
  });

  it(
    'two evaluations with one key have one estimate',
    () => {
      const seen = new Map<string, { numbers: string; from: string }>();
      const hold = (result: EvalResult, prior: unknown, mode: unknown, from: string): void => {
        clearRiskEstimateCache();
        const stored = storedRiskEstimate(result, prior as number, mode as PriorMode);
        if (stored === null) return;
        const mine = numbers(stored.estimate);
        const first = seen.get(stored.key);
        if (first === undefined) seen.set(stored.key, { numbers: mine, from });
        else expect(mine, `${from} has the key of ${first.from}`).toBe(first.numbers);
      };
      for (const [name, result] of Object.entries(honest)) for (const mode of MODES) hold(result, 0.5, mode, `${name} as judged (${mode})`);
      const judged = seen.size;
      for (const base of ['refund', 'labelled']) {
        for (const odd of ODD) for (const mode of MODES) hold(odd.of(honest[base]), 0.5, mode, `${base} with ${odd.name} (${mode})`);
      }
      for (const prior of ODD_PRIORS) for (const mode of ODD_MODES) hold(honest.refund, prior, mode, `refund at prior ${String(prior)}, spread ${String(mode)}`);
      // Some of these have the key of an evaluation as judged (what is not read leaves the key as it was), and some a key of their own.
      expect(seen.size).toBeGreaterThan(judged);
      expect(judged).toBe(Object.keys(honest).length * MODES.length);
    },
    120_000,
  );

  it(
    'the estimate of a run is the one the arithmetic gives it, whatever evaluation was read before it',
    () => {
      const alone = new Map<string, string>();
      for (const [name, result] of Object.entries(honest)) for (const mode of MODES) alone.set(`${name} ${mode}`, numbers(fresh(result, 0.5, mode)));
      for (const base of ['refund', 'labelled']) {
        for (const odd of ODD) {
          for (const mode of MODES) {
            clearRiskEstimateCache();
            const first = odd.of(honest[base]);
            // Both doors that keep an estimate: the one a read goes through and the one a write does.
            riskEstimate(first, 0.5, mode);
            storedRiskEstimate(first, 0.5, mode);
            expect(numbers(riskEstimate(honest[base], 0.5, mode)), `${base} after ${odd.name} (${mode})`).toBe(alone.get(`${base} ${mode}`));
          }
        }
      }
      for (const prior of ODD_PRIORS) {
        for (const mode of ODD_MODES) {
          clearRiskEstimateCache();
          riskEstimate(honest.refund, prior as number, mode as PriorMode);
          for (const asked of MODES) expect(numbers(riskEstimate(honest.refund, 0.5, asked)), `after prior ${String(prior)}, spread ${String(mode)}`).toBe(alone.get(`refund ${asked}`));
        }
      }
    },
    120_000,
  );
});

describe('a stored estimate, read beside its evaluation', () => {
  const PLANTED = { pBad: 0.4242, lo: 0.4141, hi: 0.4343 };
  /** The evaluation with `stored` beside it, as a read holds a row's estimate. */
  function beside(base: EvalResult, stored: unknown): EvalResult {
    const result = structuredClone(base);
    rememberRiskEstimate(result, stored);
    return result;
  }
  const own = (base: EvalResult) => storedRiskEstimate(base)!;

  it('is used under the key of its own evaluation, with its sentences written by this build', () => {
    const base = honest.refund;
    const { key, estimate } = own(base);
    const read = riskEstimate(beside(base, { key, estimate: { ...estimate, ...PLANTED, assumptions: ['none'] } }))!;
    expect(read).toMatchObject(PLANTED);
    expect(read.perClass).toEqual(estimate.perClass);
    expect(read.assumptions.map(String)).toEqual(fresh(base)!.assumptions.map(String));
    expect(read.assumptions.map(String)).not.toContain('none');
    // Without sentences at all it is the same numbers: they are not read.
    expect(riskEstimate(beside(base, { key, estimate: { perClass: estimate.perClass, ...PLANTED } }))).toMatchObject(PLANTED);
    // And with something that is no list where they would stand.
    for (const sentences of [5, 'none', null, { length: 1 }, true]) {
      const odd = riskEstimate(beside(base, { key, estimate: { ...estimate, ...PLANTED, assumptions: sentences } }))!;
      expect(odd, String(sentences)).toMatchObject(PLANTED);
      expect(odd.assumptions.map(String), String(sentences)).toEqual(fresh(base)!.assumptions.map(String));
    }
    // The ends of what is a risk: 0 and 1, and an interval that is one point.
    expect(riskEstimate(beside(base, { key, estimate: { ...estimate, pBad: 0, lo: 0, hi: 0 } }))).toMatchObject({ pBad: 0, lo: 0, hi: 0 });
    expect(riskEstimate(beside(base, { key, estimate: { ...estimate, pBad: 1, lo: 1, hi: 1 } }))).toMatchObject({ pBad: 1, lo: 1, hi: 1 });
    // A class the stored estimate leaves out reads as not examined; a class at either end is a number.
    const [first, second, third] = FAILURE_CLASS_IDS;
    const fewer = Object.fromEntries(Object.entries(estimate.perClass).filter(([cls]) => cls !== first));
    const read2 = riskEstimate(beside(base, { key, estimate: { ...estimate, ...PLANTED, perClass: { ...fewer, [second]: 0, [third]: 1 } } }))!;
    expect(read2).toMatchObject(PLANTED);
    expect(read2.perClass[first]).toBeNull();
    expect(read2.perClass[second]).toBe(0);
    expect(read2.perClass[third]).toBe(1);
    expect(Object.keys(read2.perClass)).toEqual([...FAILURE_CLASS_IDS]);
  });

  it('is passed over under any other key, and the estimate is computed', () => {
    const base = honest.refund;
    const computed = numbers(fresh(base));
    const { key, estimate } = own(base);
    const planted = { ...estimate, ...PLANTED };
    expect(numbers(riskEstimate(beside(base, { key, estimate: planted })))).not.toBe(computed);
    for (const other of [`${key};no_pii:pii_leak:1:1,1,1,1:`, `${RISK_KEY_VERSION}|`, key.slice(0, -1), ` ${key}`, key.toUpperCase(), '', [key], { key }, null, undefined, 7]) {
      clearRiskEstimateCache();
      expect(numbers(riskEstimate(beside(base, { key: other, estimate: planted }))), String(other)).toBe(computed);
    }
    // The key of the evaluation's inputs as they are asked for: under another prior or spread, the row's estimate is not theirs.
    clearRiskEstimateCache();
    expect(numbers(riskEstimate(beside(base, { key, estimate: planted }), 0.3))).toBe(numbers(fresh(base, 0.3)));
    clearRiskEstimateCache();
    expect(numbers(riskEstimate(beside(base, { key, estimate: planted }), 0.5, 'per-class'))).toBe(numbers(fresh(base, 0.5, 'per-class')));
  });

  it('is passed over when it is not the numbers this build stores, and the estimate is computed', () => {
    const base = honest.refund;
    const computed = numbers(fresh(base));
    const { key, estimate } = own(base);
    const good = { ...estimate, ...PLANTED };
    const [first] = FAILURE_CLASS_IDS;
    const not: Array<[string, unknown]> = [
      ['a risk over 1', { ...good, pBad: 7, hi: 7 }],
      ['a risk under 0', { ...good, pBad: -3, lo: -3 }],
      ['a risk under its interval', { ...good, pBad: 0.4 }],
      ['a risk over its interval', { ...good, pBad: 0.5 }],
      ['an interval that ends over 1', { ...good, hi: 1.5 }],
      ['an interval that starts under 0', { ...good, lo: -0.5 }],
      ['a risk that is not a number', { ...good, pBad: NaN }],
      ['a risk as text', { ...good, pBad: '0.4242' }],
      ['an interval end as text', { ...good, hi: '0.4343' }],
      ['an interval start as text', { ...good, lo: '0.4141' }],
      ['no interval', { pBad: 0.4242, perClass: estimate.perClass }],
      ['no classes', { ...good, perClass: undefined }],
      ['a null for the classes', { ...good, perClass: null }],
      ['a list for the classes', { ...good, perClass: [] }],
      ['a text for the classes', { ...good, perClass: 'none' }],
      ['a class no build has', { ...good, perClass: { ...estimate.perClass, no_such_class: 0.1 } }],
      ['a class over 1', { ...good, perClass: { ...estimate.perClass, [first]: 2 } }],
      ['a class under 0', { ...good, perClass: { ...estimate.perClass, [first]: -0.1 } }],
      ['a class as text', { ...good, perClass: { ...estimate.perClass, [first]: '0.1' } }],
      ['a text for the estimate', 'no'],
      ['a null for the estimate', null],
      ['a list for the estimate', [0.4242, 0.4141, 0.4343]],
    ];
    for (const [name, planted] of not) {
      clearRiskEstimateCache();
      expect(numbers(riskEstimate(beside(base, { key, estimate: planted }))), name).toBe(computed);
    }
    for (const stored of [null, undefined, 7, 'no', [], { key }]) {
      clearRiskEstimateCache();
      expect(numbers(riskEstimate(beside(base, stored))), String(stored)).toBe(computed);
    }
  });

  it('is handed out as a copy: changing what was handed out changes nothing that is kept', () => {
    const base = honest.refund;
    const computed = numbers(fresh(base));
    const sentences = fresh(base)!.assumptions.map(String);
    const [first] = FAILURE_CLASS_IDS;
    for (const handedOut of [() => storedRiskEstimate(base)!.estimate, () => riskEstimate(base)!]) {
      clearRiskEstimateCache();
      const mine = handedOut();
      mine.pBad = 0.4242;
      mine.perClass[first] = 0.4242;
      mine.assumptions.length = 0;
      expect(numbers(handedOut())).toBe(computed);
      expect(handedOut().assumptions.map(String)).toEqual(sentences);
    }
  });

  it('speaks for its own evaluation: the next evaluation with those inputs is computed', () => {
    const base = honest.refund;
    const computed = numbers(fresh(base));
    const { key, estimate } = own(base);
    clearRiskEstimateCache();
    expect(riskEstimate(beside(base, { key, estimate: { ...estimate, ...PLANTED } }))).toMatchObject(PLANTED);
    expect(numbers(riskEstimate(structuredClone(base)))).toBe(computed);
    expect(numbers(storedRiskEstimate(structuredClone(base))!.estimate)).toBe(computed);
  });
});
