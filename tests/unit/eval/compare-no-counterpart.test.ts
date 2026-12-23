/*
 * The cases of either run with no counterpart in the other.
 *
 * The paired test reads the matched pairs, and a case of one run that the
 * other has no row for is in none of them. A run of 60 cases compared with
 * one that held 42 of them read "Equivalent within 10.0 points" over the 42
 * pairs, and said nothing of the 18; so did one whose other 18 were asked
 * under new case keys and failed. Now the cases with no counterpart are
 * counted and said, and equivalent is given only where they could not change
 * it: with each counted as a pair, at the end where every one that can have
 * fallen did and at the end where every one that can have risen did, the 90%
 * interval still lies inside the margin (compare.ts, the top of the file).
 */
import { describe, expect, it } from 'vitest';
import { compareRuns } from '../../../src/eval/compare.js';
import { newcombePairedDifference, Z_90, type Difference } from '../../../src/eval/stats.js';
import type { RunResultRow } from '../../../src/storage/sqlite-adapter.js';

let seq = 0;
function row(caseKey: string | null, passed: boolean, over: Partial<RunResultRow> = {}): RunResultRow {
  seq += 1;
  return {
    evalId: `e${seq}`,
    traceId: `t${seq}`,
    caseKey,
    agentName: 'bot',
    passed,
    state: passed ? 'pass' : 'fail',
    failedRules: passed ? [] : ['no_pii'],
    judgedRules: ['no_pii'],
    criticalFailed: [],
    engineVersion: '0.24.0',
    rulesetHash: 'rs',
    configHash: 'cfg',
    createdAt: '2026-12-22T00:00:00.000Z',
    ...over,
  };
}
/** `n` cases keyed `${prefix}-${i}`, from `from`, each passed or not. */
const cases = (n: number, passed: boolean, prefix = 'case', from = 0): RunResultRow[] => Array.from({ length: n }, (_, i) => row(`${prefix}-${from + i}`, passed));
/** How far the interval reaches over the ends given, each as (both passed, fell, rose, both failed). */
const reach = (...ends: Array<[number, number, number, number]>): { lo: number; hi: number } => {
  const read = ends.map(([p, f, r, n]) => newcombePairedDifference(p, f, r, n, Z_90) as Difference);
  return { lo: Math.min(...read.map((d) => d.lo)), hi: Math.max(...read.map((d) => d.hi)) };
};

describe('cases with no counterpart are counted, said, and read before equivalent', () => {
  it('60 cases against 42 of them: 18 counted, and not called equivalent over the 42 pairs', () => {
    const c = compareRuns('a', cases(60, true), 'b', cases(42, true), { equivalenceMargin: 0.1 });
    expect(c.paired).toMatchObject({ pairs: 42, concordant: 42, noCounterpartBefore: 18, noCounterpartAfter: 0 });
    // The pairs alone lie well inside the margin, as they did.
    const pairs = newcombePairedDifference(42, 0, 0, 0, Z_90)!;
    expect(c.equivalentWithin!.interval).toEqual({ lo: pairs.lo, hi: pairs.hi });
    expect(pairs.lo).toBeGreaterThan(-0.1);
    // Counted as pairs: each of the 18 fell, or each passed again.
    expect(c.equivalentWithin!.withNoCounterpart).toEqual(reach([42, 18, 0, 0], [60, 0, 0, 0]));
    expect(c.equivalentWithin!.withNoCounterpart!.lo).toBeLessThan(-0.1);
    expect(c.equivalentWithin!.holds).toBe(false);
    expect(c.call).toBe('undetermined');
    expect(c.summary).toContain('18 cases of "a" have no counterpart in "b", and are in no pair, so the test above does not read them.');
    expect(c.summary).toContain(
      `The 90% interval on the difference over all 42 pairs [-6.1, +6.1] lies inside the ±10.0 points you supplied, and the runs are not called equivalent: with the 18 cases that have no counterpart counted as pairs, at either end they can come to, it reaches [${(c.equivalentWithin!.withNoCounterpart!.lo * 100).toFixed(1)}, +${(c.equivalentWithin!.withNoCounterpart!.hi * 100).toFixed(1)}], outside it.`,
    );
    expect(c.summary).not.toContain('Equivalent within');
  });

  it('the other 18 asked under new case keys, and failing: 18 of each counted, and not called equivalent', () => {
    const c = compareRuns('a', cases(60, true), 'b', [...cases(42, true), ...cases(18, false, 'renamed')], { equivalenceMargin: 0.1 });
    expect(c.paired).toMatchObject({ pairs: 42, noCounterpartBefore: 18, noCounterpartAfter: 18 });
    expect(c.equivalentWithin!.withNoCounterpart).toEqual(reach([42, 36, 0, 0], [60, 0, 0, 18]));
    expect(c).toMatchObject({ call: 'undetermined', equivalentWithin: { holds: false } });
    expect(c.summary).toContain('18 cases of "a" and 18 of "b" have no counterpart in the other run, and are in no pair, so the test above does not read them.');
  });

  it('each case with no counterpart is counted at each end by what it can have done', () => {
    // 200 pairs: 178 passed both times, 2 fell, 20 failed both times. Then of the first run with no counterpart, 3 passes and 2
    // failures; of the second, 1 pass and 4 failures.
    const before = [...cases(178, true), ...cases(2, true, 'case', 178), ...cases(20, false, 'case', 180), ...cases(3, true, 'first'), ...cases(2, false, 'first', 3)];
    const after = [...cases(178, true), ...cases(2, false, 'case', 178), ...cases(20, false, 'case', 180), ...cases(1, true, 'second'), ...cases(4, false, 'second', 1)];
    const c = compareRuns('a', before, 'b', after, { equivalenceMargin: 0.2 });
    expect(c.paired).toMatchObject({ pairs: 200, b: 2, c: 0, noCounterpartBefore: 5, noCounterpartAfter: 5 });
    // Where each that can fall did: a pass of the first fell, a failure of the first failed again, a pass of the second passed
    // both times, a failure of the second fell. Where each that can rise did: a pass of the first passed again, a failure of the
    // first rose, a pass of the second rose, a failure of the second failed both times.
    const falls: [number, number, number, number] = [178 + 1, 2 + 3 + 4, 0, 20 + 2];
    const rises: [number, number, number, number] = [178 + 3, 2, 2 + 1, 20 + 4];
    expect(c.equivalentWithin!.withNoCounterpart).toEqual(reach(falls, rises));
    // Inside a margin of 20 points at both ends: equivalent, and the summary says the cases with no counterpart were read.
    expect(c).toMatchObject({ call: 'equivalent', equivalentWithin: { holds: true } });
    expect(c.summary).toContain('5 cases of "a" and 5 of "b" have no counterpart in the other run, and are in no pair');
    expect(c.summary).toMatch(/Equivalent within 20\.0 points, the margin you supplied: the 90% interval on the difference over all 200 pairs \[[^\]]+\] lies inside ±20\.0 points, and so it does with the 10 cases that have no counterpart counted as pairs, at either end they can come to, it reaches \[[^\]]+\]\./);
  });

  it('where they could not change it, equivalent stands: 400 pairs and 2 with no counterpart', () => {
    const c = compareRuns('a', cases(402, true), 'b', cases(400, true), { equivalenceMargin: 0.1 });
    expect(c.paired).toMatchObject({ pairs: 400, noCounterpartBefore: 2, noCounterpartAfter: 0 });
    expect(c.equivalentWithin!.withNoCounterpart).toEqual(reach([400, 2, 0, 0], [402, 0, 0, 0]));
    expect(c).toMatchObject({ call: 'equivalent', equivalentWithin: { holds: true } });
    expect(c.summary).toContain('2 cases of "a" have no counterpart in "b", and are in no pair');
    expect(c.summary).toContain('and so it does with the 2 cases that have no counterpart counted as pairs');
  });

  it('one case with no counterpart is said as one', () => {
    const c = compareRuns('a', cases(400, true), 'b', cases(401, true), { equivalenceMargin: 0.1 });
    expect(c.paired).toMatchObject({ noCounterpartBefore: 0, noCounterpartAfter: 1 });
    expect(c.summary).toContain('1 case of "b" has no counterpart in "a", and is in no pair, so the test above does not read it.');
    expect(c.summary).toContain('with the 1 case that has no counterpart counted as pairs, at either end it can come to');
  });

  it('a row with no case key has no counterpart; a second row of a key is not a case of its own', () => {
    const before = [...cases(100, true), row('case-0', false), row(null, true)];
    const c = compareRuns('a', before, 'b', cases(100, true), { equivalenceMargin: 0.1 });
    expect(c.paired).toMatchObject({ pairs: 100, noCounterpartBefore: 1, noCounterpartAfter: 0 });
  });

  it('with every case paired, the answer is as it was: no count above 0, no reach, no sentence', () => {
    const c = compareRuns('a', cases(200, true), 'b', [...cases(198, true), ...cases(2, false, 'case', 198)], { equivalenceMargin: 0.1 });
    expect(c.paired).toMatchObject({ noCounterpartBefore: 0, noCounterpartAfter: 0 });
    expect(c.equivalentWithin).not.toHaveProperty('withNoCounterpart');
    expect(c.call).toBe('equivalent');
    expect(c.summary).not.toContain('counterpart');
  });

  it('unpaired, every case is read already: nothing is counted apart', () => {
    const keyless = (n: number): RunResultRow[] => Array.from({ length: n }, () => row(null, true));
    const c = compareRuns('a', keyless(60), 'b', keyless(42), { equivalenceMargin: 0.2 });
    expect(c.method).toBe('unpaired-newcombe');
    expect(c.paired).toBeNull();
    expect(c.equivalentWithin).not.toHaveProperty('withNoCounterpart');
    expect(c.summary).not.toContain('counterpart');
  });

  it('worse and better read the pairs, as before', () => {
    const worse = compareRuns('a', [...cases(40, true), ...cases(18, true, 'gone')], 'b', [...cases(31, true), ...cases(9, false, 'case', 31)]);
    expect(worse).toMatchObject({ worse: true, call: 'worse', paired: { b: 9, noCounterpartBefore: 18 } });
    const better = compareRuns('a', [...cases(31, true), ...cases(9, false, 'case', 31), ...cases(18, true, 'gone')], 'b', cases(40, true));
    expect(better).toMatchObject({ better: true, call: 'better', paired: { c: 9, noCounterpartBefore: 18 } });
  });

  it('with a run left unfinished, the cases with no counterpart are counted as pairs under each way of finishing it', () => {
    // 100 pairs that passed both times; one case of the first run left unchecked for want of time, which passed in the second;
    // and 6 passes of the first run with no counterpart. As the runs stand, the unchecked case rose and offsets the 6 at the end
    // where they fell, and the reach is inside ±10 points. With it passed, as finishing it can make it, it does not.
    const left = row('case-100', false, { state: 'unknown', failedRules: [], unfinished: 'left', leftBy: [{ rule: 'no_pii', critical: true }] });
    const before = [...cases(100, true), left, ...cases(6, true, 'gone')];
    const after = cases(101, true);
    const c = compareRuns('a', before, 'b', after, { equivalenceMargin: 0.1 });
    expect(c.equivalentWithin!.withNoCounterpart).toEqual(reach([100, 6, 1, 0], [106, 0, 1, 0]));
    expect(c.equivalentWithin!.withNoCounterpart!.lo).toBeGreaterThan(-0.1);
    expect(newcombePairedDifference(101, 6, 0, 0, Z_90)!.lo).toBeLessThan(-0.1);
    expect(c).toMatchObject({ call: 'undetermined', equivalentWithin: { holds: false } });
    expect(c.summary).toContain('and the runs are not called equivalent: with the cases left without checks for want of time counted the other way, and the cases with no counterpart counted as pairs, it reaches outside.');
  });
});
