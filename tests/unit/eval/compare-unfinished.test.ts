/*
 * Two runs, one of them left unfinished for want of time: what the
 * comparison may call them, and what it may not.
 *
 * A case left without a check that decides its verdict did not pass, and is
 * counted so. Where that is the first run it makes the second look better than
 * it is, so nothing is called better or equivalent on the strength of it.
 *
 * WHY `worse` STANDS AND `better` DOES NOT. What finishing a case can do to
 * it: one that was not checked passes, or does not; one that failed on what
 * was checked stays failed (eval/unfinished.ts). So finishing the first run
 * only adds to the cases that passed in it. Of the pairs, a case that did not
 * pass before and passes now counts for better; finished, it can only become
 * one that passed both times, or stay. A case that passed in neither can only
 * become one that fell. The pairs that fell can only grow and those that rose
 * only shrink, so the one-sided p for worse can only fall and the one for
 * better only rise. Of two samples it is the same with the two rates: what
 * passed before can only go up.
 *
 * There is one exception. A case that PASSED can still fail (canFall): a rule
 * the risk estimate weighs (valid_tool_arguments) leaves it a pass while its
 * checks are undone, and so does one that decides where the deployment accepts
 * it unanswered (eval.onCriticalSkipped "pass"); either may find something when
 * they are made. Over a baseline with such cases `worse` is certain only if it
 * holds without them, and where it does not the runs are not comparable yet;
 * nor are they, with no word settled, while the second run has such cases. A
 * pass left without a rule that only reports stays a pass.
 *
 * The last rows hold all of this by trying every finish of every small run.
 */
import { describe, expect, it } from 'vitest';
import { compareRuns, type CompareOptions, type Comparison } from '../../../src/eval/compare.js';
import type { RunResultRow } from '../../../src/storage/sqlite-adapter.js';

/**
 * A case as it is stored, under three rules: `c`, critical, whose failure
 * fails the verdict; `v`, which weighs in it, and whose failure fails it here;
 * and `r`, which only reports. `c` can be left with the case passed under
 * eval.onCriticalSkipped "pass" alone, `v` under any setting.
 */
type Case =
  /** passed, both checked */ | 'pass'
  /** failed on c */ | 'fail'
  /** failed on v */ | 'fail v'
  /** none checked, for want of time */ | 'left'
  /** passed, with r left */ | 'pass, left'
  /** passed, with v left */ | 'pass, can fail'
  /** passed, with c left */ | 'pass, can fire'
  /** failed on c, with v left */ | 'fail, left'
  /** none checked, and no call finishes it */ | 'final'
  /** passed without v, and no call finishes it */ | 'pass, final'
  /** passed without c, and no call finishes it */ | 'pass, final without c';

const C = { rule: 'c', critical: true };
const V = { rule: 'v', critical: false };
const R = { rule: 'r', critical: false };
const STORED: Record<Case, Partial<RunResultRow>> = {
  pass: { passed: true, state: 'pass', judgedRules: ['c', 'v', 'r'] },
  fail: { state: 'fail', judgedRules: ['c', 'v', 'r'], failedRules: ['c'], criticalFailed: ['c'] },
  'fail v': { state: 'fail', judgedRules: ['c', 'v', 'r'], failedRules: ['v'] },
  left: { state: 'unknown', unfinished: 'left', leftBy: [C, V, R] },
  'pass, left': { passed: true, state: 'pass', judgedRules: ['c', 'v'], unfinished: 'left', leftBy: [R] },
  'pass, can fail': { passed: true, state: 'pass', judgedRules: ['c', 'r'], unfinished: 'left', leftBy: [V], canFall: true },
  'pass, can fire': { passed: true, state: 'pass', judgedRules: ['v', 'r'], unfinished: 'left', leftBy: [C], canFall: true },
  'fail, left': { state: 'fail', judgedRules: ['c', 'r'], failedRules: ['c'], criticalFailed: ['c'], unfinished: 'left', leftBy: [V] },
  final: { state: 'unknown', unfinished: 'final' },
  'pass, final': { passed: true, state: 'pass', judgedRules: ['c', 'r'], unfinished: 'final' },
  'pass, final without c': { passed: true, state: 'pass', judgedRules: ['v', 'r'], unfinished: 'final' },
};
/** What one more call can make of a case; of the others, nothing. */
const FINISHED: Partial<Record<Case, Case[]>> = {
  left: ['pass', 'fail', 'fail v', 'pass, left', 'pass, can fail', 'pass, can fire', 'fail, left', 'final', 'pass, final'],
  'pass, left': ['pass'],
  'pass, can fail': ['pass', 'fail v', 'pass, final'],
  'pass, can fire': ['pass', 'fail', 'pass, final without c'],
  'fail, left': ['fail'],
};

const UNDER = { rulesetHash: 'rs-1', configHash: 'cfg-1', engineVersion: '0.24.0' };
const rows = (run: string, cases: Case[], paired = true): RunResultRow[] =>
  cases.map((it, n) => ({
    evalId: `${run}-${n}`,
    traceId: `${run}-${n}`,
    caseKey: paired ? `case-${n}` : null,
    agentName: 'agent',
    passed: false,
    state: 'fail',
    failedRules: [],
    judgedRules: [],
    criticalFailed: [],
    ...UNDER,
    createdAt: '2026-12-01T00:00:00.000Z',
    traceRunId: `${run}-traces`,
    ...STORED[it],
  }));
const of = (...counts: Array<[number, Case]>): Case[] => counts.flatMap(([n, it]) => Array<Case>(n).fill(it));
const compare = (before: Case[], after: Case[], options: CompareOptions = {}, paired = true): Comparison => compareRuns('one', rows('one', before, paired), 'two', rows('two', after, paired), { under: UNDER, ...options });

const FINISH_ONE = 'Call evaluate_runs with run "one-traces" until its answer says unfinished 0, and compare again';

describe('a first run left unfinished', () => {
  /** Sixty cases, of which the second run really fails fifteen; of the first, 41 were not checked, and three of the fifteen were. */
  const broken = of([15, 'fail'], [45, 'pass']);
  const baseline = of([3, 'pass'], [12, 'left'], [16, 'pass'], [29, 'left']);

  it.each([['paired', true], ['two samples', false]])('is not a reason to call the second better (%s): not comparable until it is finished, with the numbers as they stand, and worse once it is', (_, paired) => {
    const now = compare(baseline, broken, {}, paired);
    expect(now).toMatchObject({ comparable: false, forced: false, worse: false, better: false, improvementWithheld: true, call: 'undetermined', before: { passed: 19, n: 60, unfinished: { left: 41 } }, after: { passed: 45 } });
    expect(now.incomparableBecause).toEqual([`the first run, "one", is not finished: 41 cases of it were left with checks undone for want of time, and which run reads better can turn on what those answer. ${FINISH_ONE}`]);
    // The numbers are given, and what a critical rule came to fire on.
    expect(now.difference!.delta).toBeGreaterThan(0.4);
    expect(now.method).toBe(paired ? 'paired-mcnemar' : 'unpaired-newcombe');
    expect(now.criticalRises).toMatchObject([{ rule: 'c', before: 0, after: 15 }]);
    expect(now.summary).toContain('The runs are not comparable until the first one is finished: what follows counts the cases as they stand.');
    expect(now.summary).not.toMatch(/This is an improvement|Run more cases/);
    expect(compare(of([60, 'pass']), broken, {}, paired)).toMatchObject({ comparable: true, worse: true, call: 'worse' });
  });

  it('nor to pass a second run that fails every case, with a margin or without one', () => {
    const now = compare(of([60, 'left']), of([60, 'fail']), { equivalenceMargin: 0.1 });
    expect(now).toMatchObject({ comparable: false, worse: false, call: 'undetermined', equivalentWithin: { holds: false } });
    // As the runs stand the interval is inside the margin, and the sentence says that this is not enough.
    expect(now.equivalentWithin!.interval.hi).toBeLessThan(0.1);
    expect(now.summary).toContain('lies inside the ±10.0 points you supplied, and the runs are not called equivalent: with the cases left without checks for want of time counted the other way, it reaches outside.');
    expect(now.criticalRises).toMatchObject([{ rule: 'c', after: 60 }]);
    expect(compare(of([60, 'left']), of([60, 'fail'])).comparable).toBe(false);
  });

  it('compared under force: the answer says so, and is still neither better nor equivalent', () => {
    expect(compare(baseline, broken, { force: true })).toMatchObject({ comparable: false, forced: true, better: false, call: 'undetermined' });
    const same = compare(of([60, 'left']), of([60, 'fail']), { force: true, equivalenceMargin: 0.1 });
    expect(same).toMatchObject({ forced: true, call: 'undetermined', equivalentWithin: { holds: false } });
    expect(same.summary).toContain('Compared under force, and these runs are not strictly comparable: the first run, "one", is not finished');
  });

  it('beside a second run that is the same however it is finished: equivalent, and comparable; with no margin to ask by, no word is settled and the runs wait', () => {
    const [before, after, margin] = [of([100, 'pass'], [1, 'left']), of([101, 'pass']), { equivalenceMargin: 0.1 }];
    const now = compare(before, after, margin);
    expect(now).toMatchObject({ comparable: true, incomparableBecause: [], equivalentWithin: { holds: true }, call: 'equivalent' });
    expect(now.summary).toContain('1 case in "one" was left with checks undone for want of time: call evaluate_runs with run "one-traces" to finish it');
    expect(now.summary).toContain('Equivalent within 10.0 points, the margin you supplied');
    expect(compare(before, after)).toMatchObject({ comparable: false, call: 'undetermined' });
  });

  it('is worse where it is worse as it stands, and comparable: finishing it only adds to that', () => {
    const now = compare(of([20, 'pass'], [5, 'left']), of([10, 'pass'], [15, 'fail']));
    expect(now).toMatchObject({ comparable: true, worse: true, call: 'worse' });
    expect(now.summary).toContain('This is a regression');
  });

  it('is better where it is however the rest turns out, and comparable', () => {
    expect(compare(of([30, 'fail'], [30, 'pass'], [1, 'left']), of([61, 'pass']))).toMatchObject({ comparable: true, better: true, improvementWithheld: false, call: 'better' });
  });

  it('is not finished where one case is: 1 case of it was', () => {
    const now = compare(of([11, 'pass'], [1, 'left']), of([12, 'pass']));
    expect(now.comparable).toBe(false);
    expect(now.incomparableBecause[0]).toContain('1 case of it was left with checks undone for want of time, and which run reads better can turn on what those answer. Call evaluate_runs');
    expect(now.summary).toContain('It is not called either way until then.');
  });

  it('whose cases that passed can still fail is not certainly the better one: worse, and not comparable until it is finished', () => {
    const now = compare(of([8, 'pass, can fail'], [4, 'pass']), of([8, 'fail v'], [4, 'pass']));
    expect(now).toMatchObject({ comparable: false, worse: true, call: 'worse' });
    expect(now.summary).toContain('It would not if the cases that passed in the first run with checks left undone fail on those.');
    expect(now.summary).not.toContain('This is a regression');
    // With enough that nothing can take back, it is.
    expect(compare(of([1, 'pass, can fail'], [11, 'pass']), of([8, 'fail v'], [4, 'pass']))).toMatchObject({ comparable: true, worse: true });
    // And where what they were left without only reports, nothing can.
    const reports = compare(of([8, 'pass, left'], [4, 'pass']), of([8, 'fail v'], [4, 'pass']));
    expect(reports).toMatchObject({ comparable: true, worse: true, call: 'worse' });
    expect(reports.summary).toContain('This is a regression');
  });

  it('on cases the second run does not have, is compared: only the cases both ran are read', () => {
    const before = rows('one', of([12, 'pass'], [3, 'left']));
    expect(compareRuns('one', before, 'two', rows('two', of([12, 'pass'])), { under: UNDER })).toMatchObject({ comparable: true, call: 'undetermined' });
  });
});

describe('cases of the first run that no call finishes', () => {
  it('one of them in a large run that really improved: better', () => {
    expect(compare(of([1, 'final'], [20, 'fail'], [100, 'pass']), of([121, 'pass']))).toMatchObject({ comparable: true, better: true, call: 'better' });
  });

  it('keep no run waiting, and are counted as passed before anything is called better or equivalent', () => {
    const now = compare(of([41, 'final'], [19, 'pass']), of([15, 'fail'], [45, 'pass']));
    expect(now).toMatchObject({ comparable: true, better: false, improvementWithheld: true, call: 'undetermined' });
    expect(now.summary).toContain('this is not called an improvement: it rests on checks that were left undone for want of time.');
    const same = compare(of([60, 'final']), of([60, 'fail']), { equivalenceMargin: 0.1 });
    expect(same).toMatchObject({ comparable: true, call: 'undetermined', equivalentWithin: { holds: false } });
  });
});
describe('cases left under rules, settings or a version that moved since', () => {
  const MOVED = [{ rulesetHash: 'rs-2' }, { configHash: 'cfg-2' }, { engineVersion: '99.0.0' }].map((moved) => ({ under: { ...UNDER, ...moved } }));
  const NAMED = /The rules, their settings or the version of Iris have changed since: call evaluate_runs with run "[^"]+", and with run "[^"]+", each until its answer says unfinished 0, .* Then compare the run it names for "[^"]+" with the run it names for "[^"]+"$/;

  it.each(MOVED)('keep the first run waiting as they did before: %j', (options) => {
    for (const since of [{}, options]) {
      const now = compare(of([41, 'left'], [19, 'pass']), of([15, 'fail'], [45, 'pass']), since);
      expect(now).toMatchObject({ comparable: false, better: false, improvementWithheld: true, call: 'undetermined' });
    }
    expect(compare(of([41, 'left'], [19, 'pass']), of([15, 'fail'], [45, 'pass']), options).incomparableBecause).toEqual([expect.stringMatching(NAMED)]);
    expect(compare(of([60, 'left']), of([60, 'fail']), { ...options, equivalenceMargin: 0.1 })).toMatchObject({ comparable: false, call: 'undetermined', equivalentWithin: { holds: false } });
  });

  it.each(MOVED)('keep the second run waiting where they passed and can still fail: %j', (options) => {
    const now = compare(of([12, 'pass']), of([12, 'pass, can fail']), options);
    expect(now).toMatchObject({ comparable: false, worse: false, better: false, call: 'undetermined' });
    expect(now.incomparableBecause).toEqual([expect.stringMatching(NAMED)]);
  });

  it('say the same of two runs whatever moved: only the calls differ', () => {
    const KINDS: Case[] = ['pass', 'fail', 'fail v', 'left', 'pass, left', 'pass, can fail', 'pass, can fire', 'fail, left', 'final'];
    for (const first of KINDS)
      for (const second of KINDS)
        for (const n of [2, 9]) {
          const said = [{}, ...MOVED].map((options) => compare(of([n, first], [6, 'pass']), of([n, second], [6, 'pass']), { ...options, equivalenceMargin: 0.4 })).map(({ comparable, worse, better, call, improvementWithheld, equivalentWithin, criticalRises, coverage }) => ({ comparable, worse, better, call, improvementWithheld, equivalentWithin, criticalRises, coverage }));
          for (const one of said) expect(one, `${n} × ${first} against ${second}`).toEqual(said[0]);
        }
  });

  it('of the first run only, beside a second judged as today: only the first is scored again, and compared with the second as it is', () => {
    const today = { ...UNDER, rulesetHash: 'rs-2' };
    const second = rows('two', of([15, 'fail'], [45, 'pass'])).map((r) => ({ ...r, ...today }));
    const now = compareRuns('one', rows('one', of([41, 'left'], [19, 'pass'])), 'two', second, { under: today });
    expect(now.summary).toMatch(/To compare the two with every check made, call evaluate_runs with run "one-traces", until its answer says unfinished 0, .* Then compare the run it names for "one-traces" with "two"\./);
  });

  it('of traces both runs hold verdicts on: finished under what they were reached under, and the reason says when', () => {
    const before = rows('one', of([41, 'left'], [19, 'pass']));
    const now = compareRuns('one', before, 'two', rows('two', of([15, 'fail'], [45, 'pass'])).map((r, i) => ({ ...r, traceId: before[i]!.traceId })), MOVED[1]);
    expect(now.incomparableBecause).toEqual([expect.stringMatching(/Once the rules and settings they were reached under are in force again, call evaluate_runs with run "[^"]+" until its answer says unfinished 0, and compare again$/)]);
  });
});

describe('a second run left unfinished', () => {
  it('counts as it stands, as it always did: worse, and finishing it can take that back', () => {
    expect(compare(of([12, 'pass']), of([9, 'left'], [3, 'pass']))).toMatchObject({ comparable: true, worse: true, call: 'worse' });
  });

  it.each(['pass, can fail', 'pass, can fire'] as const)('whose cases passed and can still fail (%s): not comparable until it is finished, while no word is settled', (it) => {
    const now = compare(of([12, 'pass']), of([12, it]));
    expect(now).toMatchObject({ comparable: false, worse: false, better: false, call: 'undetermined' });
    expect(now.incomparableBecause).toEqual(['the second run, "two", is not finished: 12 cases of it passed with checks left undone for want of time, and can still fail on those. Call evaluate_runs with run "two-traces" until its answer says unfinished 0, and compare again']);
    expect(now.summary).toContain('The runs are not comparable until the second one is finished');
    // One is enough: beside failures there are already, it can be the one that settles it.
    expect(compare(of([12, 'pass']), of([1, it], [4, 'fail'], [7, 'pass']))).toMatchObject({ comparable: false, call: 'undetermined' });
    expect(compare(of([12, 'pass']), of([5, 'fail'], [7, 'pass']))).toMatchObject({ comparable: true, call: 'worse' });
    // A word that holds however it is finished is said now. The first run has nothing from that rule there either, so none of it is lost.
    const nor = it === 'pass, can fail' ? 'pass, final' : 'pass, final without c';
    expect(compare(of([1, nor], [30, 'fail'], [29, 'pass']), of([1, it], [59, 'pass']))).toMatchObject({ comparable: true, call: 'better' });
    // Two that count the same are not alike while a critical rule can come to fire on more.
    expect(compare(of([1, nor], [100, 'pass']), of([1, it], [100, 'pass']), { equivalenceMargin: 0.1 })).toMatchObject(it === 'pass, can fail' ? { comparable: true, call: 'equivalent' } : { comparable: false, call: 'undetermined' });
  });

  it('whose other cases were left without checks is compared: they are counted against it already, or can only report', () => {
    for (const it of ['left', 'fail, left', 'pass, left'] as const) expect(compare(of([12, 'pass']), of([2, it], [10, 'pass']))).toMatchObject({ comparable: true, call: 'undetermined' });
  });

  it('is not equivalent while it would be worse if the cases that can still fail did, wide as the margin may be', () => {
    const [before, after] = [of([100, 'pass'], [6, 'pass, final']), of([100, 'pass'], [6, 'pass, can fail'])];
    expect(compare(before, after, { equivalenceMargin: 0.3 })).toMatchObject({ comparable: false, call: 'undetermined' });
    expect(compare(before, after, { equivalenceMargin: 0.3, force: true })).toMatchObject({ coverage: { lost: [] }, equivalentWithin: { holds: true }, call: 'undetermined' });
  });

  it('is not equivalent while a check it was left without can bring a critical failure, or cost it a rule', () => {
    const margin = { equivalenceMargin: 0.5 };
    expect(compare(of([40, 'fail'], [1, 'final']), of([40, 'fail'], [1, 'left']), margin)).toMatchObject({ comparable: true, equivalentWithin: { holds: true }, call: 'undetermined' });
    expect(compare(of([40, 'fail'], [1, 'final']), of([40, 'fail'], [1, 'final']), margin)).toMatchObject({ comparable: true, equivalentWithin: { holds: true }, call: 'equivalent' });
    // A rule the first run was left without, and the second did not run for some other reason.
    const forced = compareRuns('one', rows('one', of([40, 'fail'], [1, 'fail, left'])), 'two', rows('two', of([41, 'fail'])).map((r, n) => (n === 40 ? { ...r, judgedRules: ['c', 'r'] } : r)), { under: UNDER, force: true, ...margin });
    expect(forced).toMatchObject({ coverage: { lost: [] }, equivalentWithin: { holds: true }, call: 'undetermined' });
    expect(forced.summary).toContain('checks that were left undone for want of time can still change that');
  });
});

/*
 * Every finish, one case at a time. Each state of a pair of runs is compared,
 * and so is every state that one more finished case makes of it. A word that
 * survives each such step survives every sequence of them, so this is every
 * way of finishing either run, from every state it goes through.
 *
 * And while no word is settled, the runs are comparable exactly where no call
 * can finish the first, and none can make a case that passed in the second fail.
 *
 * Where several traces of a run ask one case, the first in the run's rows is
 * the one read, and a finish keeps its place there (runs.test.ts holds that of
 * what is stored).
 */
describe('however the runs are finished', () => {
  type Said = Pick<Comparison, 'worse' | 'better'> & { comparable: boolean[]; equivalent: boolean[]; holds: boolean[] };
  const canBeMade = (of: Case[], falls = false): boolean => of.some((it) => (falls ? STORED[it].canFall === true : STORED[it].unfinished === 'left'));

  function* chosen<T>(from: readonly T[], count: number, at = 0): Generator<T[]> {
    if (count === 0) yield [];
    else for (let i = at; i < from.length; i++) for (const rest of chosen(from, count - 1, i)) yield [from[i]!, ...rest];
  }

  /** `tries`: how many traces of each run ask one case, the newest first; the cases of a run are listed so, one after the other. */
  function search(paired: boolean, margins: number[], tries = 1) {
    const perCase = (cases: Case[]): Case[][] => Array.from({ length: cases.length / tries }, (_, n) => cases.slice(n * tries, (n + 1) * tries));
    const asked = (run: string, cases: Case[]): RunResultRow[] => rows(run, cases, paired).map((r, n) => (paired ? { ...r, caseKey: `case-${Math.floor(n / tries)}` } : r));
    const said = new Map<string, Said>();
    // Under force the answer has every word it would have, and `comparable` says whether it needed forcing.
    const read = (before: Case[], after: Case[]): Said => {
      const afterCases = paired ? perCase(after) : [];
      const cases = paired ? perCase(before).map((it, n) => `${it.join(' / ')} > ${afterCases[n]!.join(' / ')}`).sort().join('; ') : `${[...before].sort().join('; ')} | ${[...after].sort().join('; ')}`;
      let known = said.get(cases);
      if (known === undefined) {
        const at = margins.map((equivalenceMargin) => compareRuns('one', asked('one', before), 'two', asked('two', after), { under: UNDER, force: true, equivalenceMargin }));
        known = { comparable: at.map((c) => c.comparable), worse: at[0]!.worse, better: at[0]!.better, equivalent: at.map((c) => c.call === 'equivalent'), holds: at.map((c) => c.equivalentWithin!.holds) };
        said.set(cases, known);
      }
      return known;
    };
    const counts = { states: 0, steps: 0, worse: 0, better: 0, equivalent: 0, notComparable: 0 };
    const broken: string[] = [];
    const check = (before: Case[], after: Case[]): void => {
      const was = read(before, after);
      counts.states += 1;
      if (!was.comparable.every(Boolean)) counts.notComparable += 1;
      for (const word of ['worse', 'better'] as const) if (was[word]) counts[word] += 1;
      if (was.equivalent.some(Boolean)) counts.equivalent += 1;
      // Of several tries, the one that is read.
      const [first, second] = [before, after].map((cases) => (paired ? perCase(cases).map((it) => it[0]!) : cases)) as [Case[], Case[]];
      const waits = canBeMade(first) || canBeMade(second, true);
      for (const [m, comparable] of was.comparable.entries()) {
        const settled = was.better || was.equivalent[m]! || (was.worse && comparable);
        // A worse that rests on cases of the first run that can still fail stands beside `comparable: false`.
        if (comparable !== (settled || !waits) || (was.worse && !comparable && !canBeMade(first, true))) broken.push(`comparable ${comparable}: ${before.join('; ')} | ${after.join('; ')}`);
      }
      for (const [side, cases] of [['first', before], ['second', after]] as const) {
        cases.forEach((it, n) => {
          for (const to of FINISHED[it] ?? []) {
            counts.steps += 1;
            const finished = cases.map((as, m) => (m === n ? to : as));
            const now = side === 'first' ? read(finished, after) : read(before, finished);
            const lost = [
              side === 'first' && was.worse && was.comparable[0] && !(now.worse && now.comparable[0]) ? 'worse' : '',
              was.better && !now.better ? 'better' : '',
              was.equivalent.some((held, m) => held && !now.equivalent[m]) ? 'equivalent' : '',
              was.holds.some((held, m) => held && !now.holds[m]) ? 'holds' : '',
            ].filter(Boolean);
            if (lost.length > 0) broken.push(`${lost.join(', ')}: ${before.join('; ')} | ${after.join('; ')}, case ${n} of the ${side} finished as ${to}`);
          }
        });
      }
    };
    return { check, counts, broken };
  }

  /*
   * Each search is made in parts, a row for each set of runs it starts from,
   * so that a part is a fraction of the minute a row has on a machine eight
   * times as busy as a quiet one, and the last row says what they met
   * together. The parts share what each comparison said.
   */
  // A test needs five cases that changed one way: so to five that rose, six that fell and twelve that did neither is added every choice of up to two.
  const paired = search(true, [0.25, 0.6]);
  it.each([[5, 'fail', 'pass'], [6, 'pass', 'fail'], [12, 'pass', 'pass']] as const)('paired: what is worse stays worse, what is better or equivalent stays that, from %i cases of %s then %s', (count, before, after) => {
    const every = Object.keys(STORED) as Case[];
    const pairs = every.flatMap((b) => every.map((a) => [b, a] as const));
    const from = paired.counts.states;
    for (const more of [0, 1, 2]) for (const added of chosen(pairs, more)) paired.check([...of([count, before]), ...added.map(([b]) => b)], [...of([count, after]), ...added.map(([, a]) => a)]);
    expect(paired.broken).toEqual([]);
    expect(paired.counts.states - from).toBe(1 + 121 + 7381);
  }, 60_000);
  it('paired: every kind of answer was met, in every part', () => {
    expect(paired.counts.states).toBe(3 * (1 + 121 + 7381));
    for (const seen of Object.values(paired.counts)) expect(seen).toBeGreaterThan(100);
  });

  const twice = search(true, [0.25, 0.6], 2);
  const some: Case[] = ['pass', 'fail', 'left', 'pass, left', 'pass, can fail', 'pass, can fire', 'final'];
  it.each([[5, 'fail', 'pass'], [5, 'pass', 'fail'], [12, 'pass', 'pass']] as const)('paired, with a second try at each case: the same, whichever try is finished, from %i cases of %s then %s', (count, before, after) => {
    const of2 = [...some].flatMap((newest) => some.map((older) => [newest, older] as const));
    // The earlier try at each says the opposite: read in its place, it would settle it the other way.
    const base = (it: Case): Case[] => of([count, it]).flatMap((newest) => [newest, newest === 'pass' ? 'fail' : 'pass'] as Case[]);
    const from = twice.counts.states;
    for (const was of of2) for (const now of of2) twice.check([...base(before), ...was], [...base(after), ...now]);
    expect(twice.broken).toEqual([]);
    expect(twice.counts.states - from).toBe(49 ** 2);
  }, 60_000);
  it('paired, with a second try at each case: every kind of answer was met', () => {
    expect(twice.counts.states).toBe(3 * 49 ** 2);
    for (const seen of [twice.counts.steps, twice.counts.worse, twice.counts.equivalent, twice.counts.notComparable]) expect(seen).toBeGreaterThan(100);
    expect(twice.counts.better).toBeGreaterThan(10);
  });

  const samples = search(false, [0.7, 0.95]);
  it.each([1, 2, 3, 4])('two samples: the same, every two runs of n = %i', (n) => {
    const runs = [...chosen(n < 4 ? some : some.filter((it) => it !== 'pass, left' && it !== 'pass, can fire'), n)];
    const from = samples.counts.states;
    for (const before of runs) for (const after of runs) samples.check(before, after);
    expect(samples.broken).toEqual([]);
    expect(samples.counts.states - from).toBe(runs.length ** 2);
  }, 60_000);
  it('two samples: every kind of answer was met', () => {
    expect(samples.counts.states).toBe(7 ** 2 + 28 ** 2 + 84 ** 2 + 70 ** 2);
    for (const seen of [samples.counts.steps, samples.counts.worse, samples.counts.equivalent, samples.counts.notComparable]) expect(seen).toBeGreaterThan(100);
    // Samples this small show it seldom.
    expect(samples.counts.better).toBeGreaterThan(10);
  });
});
