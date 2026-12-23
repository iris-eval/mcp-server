/*
 * The comparison vocabulary: the verdict word from the tool's booleans,
 * and the number formats.
 */
import { describe, it, expect } from 'vitest';
import {
  EQUIVALENCE_TEXT,
  METHOD_TEXT,
  PER_RULE_TEXT,
  VERDICT_TEXT,
  comparisonVerdict,
  equivalenceFinding,
  fmtDifference,
  fmtEquivalence,
  fmtFailedOfJudged,
  fmtFell,
  fmtP,
  fmtQ,
  fmtRate,
  fmtSmallestDetectable,
  noCounterpart,
} from '../../../src/components/runs/compareText';

describe('compareText', () => {
  it('the verdict word follows the tool: not compared, worse, better, else not distinguishable', () => {
    const base = { comparable: true, forced: false, worse: false, better: false, method: 'paired-mcnemar' as const };
    expect(comparisonVerdict(base)).toBe('same');
    expect(comparisonVerdict({ ...base, worse: true })).toBe('worse');
    expect(comparisonVerdict({ ...base, better: true })).toBe('better');
    expect(comparisonVerdict({ ...base, comparable: false, method: 'none' })).toBe('incomparable');
    expect(comparisonVerdict({ ...base, comparable: false, forced: true, worse: true })).toBe('worse');
    // A rise the tool would not call better, because the second run was judged on less.
    expect(comparisonVerdict({ ...base, improvement_withheld: true, call: 'undetermined' })).toBe('withheld');
    expect(comparisonVerdict({ ...base, improvement_withheld: true, coverage: { lost: [{ rule: 'no_pii', judged_before: 12, of_before: 12, judged_after: 0, of_after: 12, on_shared: 12 }], gained: [] } })).toBe('withheld');
    expect(comparisonVerdict({ ...base, call: 'equivalent' })).toBe('equivalent');
    expect(comparisonVerdict({ ...base, call: 'undetermined' })).toBe('same');
  });

  it('a run that was left unfinished gives no verdict: not finished while a call can finish it, whatever the numbers say as they stand, and not settled when none can', () => {
    const base = { comparable: false, forced: false, worse: false, better: false, method: 'paired-mcnemar' as const, coverage: { lost: [], gained: [] } };
    for (const now of [{}, { improvement_withheld: true }, { worse: true, call: 'worse' as const }, { method: 'unpaired-newcombe' as const }]) expect(comparisonVerdict({ ...base, ...now })).toBe('unfinished');
    expect(comparisonVerdict({ ...base, comparable: true, improvement_withheld: true })).toBe('unsettled');
    expect(comparisonVerdict({ ...base, forced: true, improvement_withheld: true })).toBe('unsettled');
    expect(comparisonVerdict({ ...base, forced: true })).toBe('same');
    expect(fmtEquivalence({ margin: 0.1, margin_source: 'caller', interval: { lo: -0.043, hi: 0.043 }, holds: false })).toBe('interval inside ±10.0 pts as the runs stand');
  });

  it('every method and every verdict has a sentence', () => {
    for (const s of [...Object.values(METHOD_TEXT), ...Object.values(VERDICT_TEXT)]) expect(s).toMatch(/\.$/);
    expect(Object.keys(METHOD_TEXT).sort()).toEqual(['none', 'paired-mcnemar', 'unpaired-newcombe']);
  });

  it('formats', () => {
    expect(fmtRate(0.8, { lo: 0.49, hi: 0.943 })).toBe('80.0% [49.0%, 94.3%]');
    expect(fmtRate(null, null)).toBe('no evaluations');
    expect(fmtDifference({ delta: -0.1, lo: -0.35, hi: 0.15, significant: false })).toBe('-10.0 pts [-35.0, 15.0]');
    expect(fmtDifference(null)).toBe('—');
    // Paired: the point alone; the interval the test read is on the share that fell.
    expect(fmtDifference({ delta: -0.1, lo: -0.1, hi: -0.02, significant: true }, true)).toBe('-10.0 pts');
    expect(fmtFell({ method: 'mcnemar-exact', b: 6, c: 0, concordant: 44, pairs: 50, p_value: 0.031, significant: true, fell: { share: 1, lo: 0.607, hi: 1 } })).toBe('6 of 6 changed cases fell [60.7%, 100.0%]');
    expect(fmtFell({ method: 'mcnemar-exact', b: 0, c: 0, concordant: 12, pairs: 12, p_value: 1, significant: false, fell: null })).toBe('no case changed');
    expect(fmtFailedOfJudged(3, 20)).toBe('3 of 20');
    expect(fmtFailedOfJudged(0, 0)).toBe('not run');
    expect(fmtFailedOfJudged(3, undefined)).toBe('3');
    expect(fmtP(0.0004)).toBe('p < 0.001');
    expect(fmtP(0.25)).toBe('p = 0.250');
    expect(fmtSmallestDetectable(0.42)).toBe('42.0 pts');
    expect(fmtSmallestDetectable(null)).toBe('—');
  });

  it('q prints like p, the equivalence chip names the margin, and the per-rule and equivalence sentences end', () => {
    expect(fmtQ(0.0004)).toBe('q < 0.001');
    expect(fmtQ(0.0667)).toBe('q = 0.067');
    expect(fmtQ(null)).toBe('—');
    expect(fmtEquivalence({ margin: 0.12, margin_source: 'caller', interval: { lo: -0.1, hi: 0.05 }, holds: true })).toBe('interval inside ±12.0 pts');
    expect(fmtEquivalence({ margin: 0.05, margin_source: 'caller', interval: { lo: -0.1, hi: 0.05 }, holds: false })).toBe('interval reaches outside ±5.0 pts');
    expect(fmtEquivalence(null)).toBe('—');
    for (const s of [PER_RULE_TEXT, ...Object.values(EQUIVALENCE_TEXT)]) expect(s).toMatch(/\.$/);
    expect(PER_RULE_TEXT).toContain('Benjamini–Hochberg');
  });

  it('cases with no counterpart: the finding names them where they keep the runs from equivalent, and the pairs line counts them', () => {
    const pairs = { margin: 0.1, margin_source: 'caller' as const, interval: { lo: -0.06, hi: 0.06 } };
    // Inside over the pairs, outside with the cases that have no counterpart counted as pairs.
    const apart = { ...pairs, with_no_counterpart: { lo: -0.4, hi: 0.04 }, holds: false };
    expect(equivalenceFinding(apart)).toBe('overThePairs');
    expect(fmtEquivalence(apart)).toBe('interval inside ±10.0 pts over the pairs alone');
    expect(EQUIVALENCE_TEXT.overThePairs).toContain('no counterpart');
    // Inside both ways, and still not held: a run left unfinished, as before.
    expect(equivalenceFinding({ ...pairs, with_no_counterpart: { lo: -0.08, hi: 0.06 }, holds: false })).toBe('asItStands');
    expect(equivalenceFinding({ ...pairs, with_no_counterpart: { lo: -0.08, hi: 0.06 }, holds: true })).toBe('holds');
    expect(equivalenceFinding({ ...pairs, interval: { lo: -0.2, hi: 0.06 }, with_no_counterpart: { lo: -0.4, hi: 0.06 }, holds: false })).toBe('fails');
    const paired = { method: 'mcnemar-exact' as const, b: 0, c: 0, concordant: 42, pairs: 42, p_value: 1, significant: false, fell: null };
    expect(noCounterpart({ ...paired, no_counterpart_before: 18, no_counterpart_after: 0 })).toBe(' 18 cases of the first run have no counterpart in the second, and are in no pair.');
    expect(noCounterpart({ ...paired, no_counterpart_before: 0, no_counterpart_after: 1 })).toBe(' 1 case of the second run has no counterpart in the first, and is in no pair.');
    expect(noCounterpart({ ...paired, no_counterpart_before: 1, no_counterpart_after: 2 })).toBe(' 1 case of the first run and 2 of the second have no counterpart in the other, and are in no pair.');
    expect(noCounterpart({ ...paired, no_counterpart_before: 0, no_counterpart_after: 0 })).toBe('');
    // From a server that does not send them.
    expect(noCounterpart(paired)).toBe('');
  });
});
