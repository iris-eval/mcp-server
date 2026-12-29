import type { RunResultRow } from '../storage/sqlite-adapter.js';
import type { JudgedUnder } from '../types/eval.js';
import { judgedAlike, minorOf } from './verdict.js';
import { asSaid, bare, fixed, joined, plural, quoted, say, type Quote, type Sentence } from './text/sentence.js';
import {
  benjaminiHochberg,
  clopperPearson,
  DETECTABLE_POWER,
  mcnemarDifference,
  mcnemarExact,
  fewestDiscordantPairs,
  mcnemarOneSidedWorse,
  newcombeDifference,
  newcombeOneSidedWorse,
  newcombePairedDifference,
  smallestDetectableDifference,
  wilson,
  Z_90,
  type Difference,
  type McNemarResult,
} from './stats.js';

/*
 * "Did my change make it worse?"
 *
 * Every competitor answers this from a test suite you wrote, which means
 * the answer only covers what you thought to write down. Iris answers it
 * from the traces it already holds.
 *
 * THE TEMPTATION THIS MODULE EXISTS TO REFUSE. A comparison that always
 * returns a verdict is more satisfying and less true. Two runs of eight
 * cases cannot distinguish a regression from noise, and a tool that says
 * "worse" on that evidence teaches its user to distrust it inside a week —
 * after which the honest answers are worthless too, because nobody reads
 * them. So the only thing that licenses the word "worse" here is an
 * interval that excludes zero, and when it does not, the response says how
 * many cases it would have taken.
 *
 * THE SECOND TEMPTATION. A per-rule table ranked by raw delta
 * is a number with no test behind it, and twenty rules each tested at 5%
 * read "worse" somewhere in most comparisons of runs that did not change.
 * So each rule carries its own one-sided test, the p-values are corrected
 * together (Benjamini–Hochberg), and a rule is marked worse only when its
 * q survives. And a comparison can say a THIRD thing, distinct from "worse"
 * and from "not distinguishable": equivalent within a margin the caller
 * chose — the 90% interval on the difference lies inside ±δ, two one-sided
 * tests at 5%.
 *
 * THE THIRD TEMPTATION: counting what was not checked as a pass. A rule
 * that skipped on a case said nothing about it. A run row once held only
 * the rules that FIRED, so a skip and a pass were the same row, and an
 * after-run that stopped sending its tool calls had every trajectory rule
 * "recover": 12 of 12 passed, "This is an improvement". A rule is now
 * compared only over the cases it ran on, a rule that ran before and not
 * after is reported as lost coverage, and an improvement is not declared
 * while coverage was lost, because fewer checks cannot be told from fewer
 * failures.
 *
 * AND EVERY WORD MATCHES ITS NUMBER. The tests are one-sided at 5%, so the
 * interval printed beside "regression" is the 90% one, which excludes zero
 * exactly when the test says so (stats.ts). It used to be the 95% one, and
 * the summary read "This is a regression" beside an interval through zero.
 * When the runs pair, the test reads which way the changed cases went, and
 * the number printed beside its word is that: the share of changed cases
 * that fell, with its exact interval. One interval per sentence, and each
 * is the one the sentence is about.
 *
 * AND NO RUN IS CALLED FINE BECAUSE THE OTHER WAS LEFT UNFINISHED. A case
 * scored without some of its checks for want of time (unfinished.ts) is
 * counted as it stands: not passed where one of them would decide the
 * verdict. In the second run that is the careful way to count it. In the first it is the other way about: a baseline that passes 60 of
 * 60, and was scored on a busy host as 19 passed and 41 not checked, makes a
 * second run that broke 15 cases look like an improvement. So `better` and
 * `equivalent` are said only where they hold at every end those cases can
 * still come to, and while no word is settled and finishing a run could
 * settle one, the two are not comparable yet: the numbers are given as the
 * runs stand, with the call to make (settled, below). That is so whatever the
 * rules and the settings are by now. Where they have moved since, a run is not
 * finished in place: both are scored again under today's, and those two runs
 * are compared.
 *
 * AND NO RUN IS CALLED THE SAME FROM PART OF IT. When the runs pair, the
 * paired test reads the matched pairs, and a case of either run with no
 * counterpart in the other is in none of them: a run of 60 cases compared
 * with one that holds 42 of them, or whose other 18 were asked under new case
 * keys and failed, read "Equivalent within 10.0 points" over the 42 pairs.
 * So the cases each run has with no counterpart are counted and said, and
 * equivalent is said only where they could not change it, by the comparison's
 * own statistic: the 90% interval on the difference lies inside ±δ also with
 * each of them counted as a pair, at both ends it can come to. At one end,
 * every case with no counterpart that can have fallen did (a pass in the
 * first run whose counterpart failed; a failure in the second whose
 * counterpart passed), and the rest did not change; at the other, every one
 * that can have risen did. `worse` and `better` are about the cases that
 * pair, and are read as before.
 */

/** How the two runs were compared, and why that one. */
export type ComparisonMethod = 'paired-mcnemar' | 'unpaired-newcombe' | 'none';

/** The level every per-rule test and the equivalence test are read at. */
export const RULE_ALPHA = 0.05;

/** The level of every interval a comparison prints: the two-sided interval that matches a one-sided test at RULE_ALPHA. */
export const INTERVAL_LEVEL = 0.9;

export interface RunSummary {
  runId: string;
  n: number;
  passed: number;
  /** Of `n`, the verdicts that were not checked: in the rate's denominator, and not failures. */
  notChecked: number;
  rate: number | null;
  interval: { lo: number; hi: number } | null;
  agentNames: string[];
  engineVersions: string[];
  rulesetHashes: string[];
  configHashes: string[];
  /** Older evaluations of the same traces that were collapsed away. */
  superseded: number;
  /**
   * Of `n`, the verdicts left without some checks for want of time:
   * `left`, which evaluate_runs over the runs in `from` finishes in this
   * one; `standing`, which are not current (verdict.ts, judgedAlike), so that
   * call scores their traces into another run; and `final`, which no call
   * finishes.
   */
  unfinished: { left: number; from: string[]; standing: number; standingFrom: string[]; final: number };
}

export interface RuleDelta {
  rule: string;
  failedBefore: number;
  failedAfter: number;
  delta: number;
  /** How many cases the rule ran on in each run. Its rates, its difference and its test are over these, never over cases it skipped. */
  judgedBefore: number;
  judgedAfter: number;
  /** After minus before on this rule's own pass rate where it ran, 90% Newcombe; null when it ran on no case in one of the runs. */
  difference: Difference | null;
  /** The one-sided test behind p: McNemar exact on this rule's discordant pairs when the runs pair, else the Newcombe interval inverted. */
  test: 'mcnemar-exact' | 'newcombe-z' | null;
  /** One-sided, in the regression direction: the chance of a fall this large in this rule's pass rate when nothing changed. Null when the rule ran in only one of the runs. */
  p: number | null;
  /** Benjamini–Hochberg over every rule this comparison tested. Read this, not p, when twenty rules are on the table. */
  q: number | null;
  /** True only at q ≤ 0.05 in the regression direction — a per-rule regression that survives the correction. */
  worse: boolean;
}

/** A rule that ran on more or fewer cases in one run than in the other. */
export interface CoverageChange {
  rule: string;
  /** Cases the rule ran on, of the cases in the run. */
  judgedBefore: number;
  ofBefore: number;
  judgedAfter: number;
  ofAfter: number;
  /** On the cases both runs share: how many it ran on in the first of the two and not in the second. Null when the runs do not pair. */
  onShared: number | null;
}

/** What each run was judged on, where it differs. */
export interface Coverage {
  /** Rules that ran before and ran on fewer cases after: the after-run was judged on less. */
  lost: CoverageChange[];
  /** Rules that ran on more cases after than before. */
  gained: CoverageChange[];
}

/** A critical rule that fires on more cases after than before. Counted, never tested: one new must-not-ship output is the finding. */
export interface CriticalRise {
  rule: string;
  before: number;
  after: number;
  /** The shared cases where it fires after and did not before; empty when the runs do not pair. */
  newOn: string[];
}

export interface Equivalence {
  /** δ, as a difference in pass rate: the margin the caller chose. */
  margin: number;
  marginSource: 'caller';
  /**
   * The 90% interval on the difference — two one-sided tests at α = 0.05.
   * Newcombe's, for paired data when the runs pair: over every pair, the
   * unchanged ones included, which is what "how far apart" has to read.
   */
  interval: { lo: number; hi: number };
  /**
   * Where the runs pair and a case of either has no counterpart in the other:
   * how far the interval reaches with each such case counted as a pair, at
   * both ends it can come to (Read.completed), as the runs stand.
   */
  withNoCounterpart?: { lo: number; hi: number };
  /** True when the whole 90% interval lies inside (−δ, +δ), as the runs stand and with the cases left unfinished counted the other way, and with the cases that have no counterpart counted as pairs at both ends. */
  holds: boolean;
}

/**
 * A shared case whose verdict flipped between the runs — one of the b + c
 * McNemar counts, named: the two evaluations, which way it
 * went, and the rules whose own pass/fail differ between them. The ids are
 * what a reader needs to open the moment.
 */
export interface DiscordantCase {
  caseKey: string;
  before: { evalId: string; traceId: string | null; passed: boolean };
  after: { evalId: string; traceId: string | null; passed: boolean };
  /** regressed = passed before and failed after; recovered = the other way. */
  direction: 'regressed' | 'recovered';
  rules: Array<{ rule: string; before: boolean; after: boolean }>;
  /** Rules that judged this case before and did not after. On a recovered case, the recovery may be these checks not running. */
  notJudgedAfter: string[];
}

/** Discordant cases listed per comparison; the total is always reported. */
export const MAX_DISCORDANT = 200;

/** McNemar's exact test on the matched pairs, with what it read. */
export interface PairedTest extends McNemarResult {
  method: 'mcnemar-exact';
  /** Pairs that passed in both runs, and in neither: the concordant pairs, split. */
  bothPass: number;
  bothFail: number;
  /**
   * Of the pairs that changed, the share that fell (passed before, failed
   * after), with its exact 90% interval. Above one half is a regression,
   * below is an improvement, and the interval excludes one half exactly
   * when the one-sided test says so. Null when no pair changed.
   */
  fell: { share: number; lo: number; hi: number } | null;
  /**
   * Of the `b` pairs that passed before and did not after, the ones whose
   * second verdict was not checked. They count in `b` (a case that can no
   * longer be checked has not passed), and they are not failures: ten of
   * them are evidence that stopped arriving, not ten wrong answers.
   */
  fellNotChecked: number;
  /** Of those, the ones left without some checks for want of time, and not of evidence. */
  fellForTime: number;
  /** The cases of each run with no counterpart in the other, which no pair holds (Pairing.noCounterpart). */
  noCounterpartBefore: number;
  noCounterpartAfter: number;
}

/** The one word a caller branches on. */
export type ComparisonCall = 'worse' | 'better' | 'equivalent' | 'undetermined';

export interface Comparison {
  /** False when the runs measure different things, and nothing is compared unless it is forced; and when one of them is not finished and could decide the answer, with the numbers given as the runs stand. */
  comparable: boolean;
  /** Present when comparable is false, or when force made it proceed anyway. */
  incomparableBecause: string[];
  forced: boolean;
  method: ComparisonMethod;
  before: RunSummary;
  after: RunSummary;
  /**
   * After minus before on the pass rate, with the 90% interval that matches
   * the test that decided: Newcombe's on two independent samples, or, when
   * the runs pair, the interval McNemar's exact test implies, which is
   * conditional on how many pairs changed. `significant` is true exactly
   * when the one-sided test in either direction is. Null when either run
   * is empty.
   */
  difference: Difference | null;
  /** The level of `difference` and of every per-rule interval. */
  intervalLevel: number;
  paired: PairedTest | null;
  /** True only when the evidence licenses the word. */
  worse: boolean;
  /** True only when the evidence licenses the word, as the runs stand and with the cases left unfinished counted the other way, AND the after-run was judged on no less than the before-run. */
  better: boolean;
  /** True when the pass rate rose by more than chance and `better` was not declared: coverage was lost, or a run was left unfinished. */
  improvementWithheld: boolean;
  /** worse, better, equivalent (only against a margin the caller chose), or undetermined. */
  call: ComparisonCall;
  /** What this much data would have detected four times in five, when it called nothing. */
  smallestDetectable: number | null;
  /** The power `smallestDetectable` is stated at. */
  detectablePower: number;
  /** Equivalence within the caller's margin. Null without a margin: a comparison does not choose one for you. */
  equivalentWithin: Equivalence | null;
  /** Where the two runs were judged on different things. */
  coverage: Coverage;
  /** Critical rules that fire on more cases after than before. */
  criticalRises: CriticalRise[];
  /** How many rules the per-rule tests covered — the family the correction ran over. */
  rulesTested: number;
  /** Worst first; a rule that improved is never listed as a regression. */
  regressions: RuleDelta[];
  improvements: RuleDelta[];
  /** The cases that disagreed, regressions first — empty when the runs do not pair. */
  discordant: DiscordantCase[];
  /** How many disagreed in all, when the list is capped. */
  discordantTotal: number;
  summary: string;
}

const distinct = (values: Array<string | null>): string[] => [...new Set(values.filter((v): v is string => v !== null))].sort();

/** The runs these traces were logged into, which are the ones to call evaluate_runs over. */
const loggedInto = (runId: string, rows: RunResultRow[]): string[] => distinct(rows.map((r) => r.traceRunId ?? runId));

/** Whether a verdict was reached under what is in force: evaluate_runs adds to one that was, and to no other. */
const isCurrent = (r: RunResultRow, under: JudgedUnder | undefined): boolean => under === undefined || judgedAlike(r, under);

/**
 * The verdicts of a run that were left without some checks for want of time
 * (unfinished.ts), and what finishes them: evaluate_runs over the run each
 * trace was logged into, while they are current. Of one that is not, that call
 * scores the trace again under today's, into another run, and this one stays
 * as it is.
 */
function leftForTime(runId: string, rows: RunResultRow[], under: JudgedUnder | undefined): RunSummary['unfinished'] {
  const left = rows.filter((r) => r.unfinished === 'left');
  const now = left.filter((r) => isCurrent(r, under));
  const standing = left.filter((r) => !isCurrent(r, under));
  return {
    left: now.length,
    from: loggedInto(runId, now),
    standing: standing.length,
    standingFrom: loggedInto(runId, standing),
    final: rows.filter((r) => r.unfinished === 'final').length,
  };
}

function summarise(runId: string, rows: RunResultRow[], under: JudgedUnder | undefined): RunSummary {
  const n = rows.length;
  const passed = rows.filter((r) => r.passed).length;
  const w = n > 0 ? wilson(passed, n) : null;
  return {
    runId,
    n,
    passed,
    notChecked: rows.filter((r) => r.state === 'unknown').length,
    rate: n === 0 ? null : passed / n,
    interval: w ? { lo: w.lo, hi: w.hi } : null,
    agentNames: distinct(rows.map((r) => r.agentName)),
    engineVersions: distinct(rows.map((r) => r.engineVersion)),
    rulesetHashes: distinct(rows.map((r) => r.rulesetHash)),
    configHashes: distinct(rows.map((r) => r.configHash)),
    superseded: rows[0]?.supersededInRun ?? 0,
    unfinished: leftForTime(runId, rows, under),
  };
}

/**
 * Whether these two runs are measuring the same thing.
 *
 * A pass rate that moved because the RULES changed is not a regression in
 * the agent, and reporting it as one is the single most damaging thing this
 * tool could do — it would send someone to debug an agent that never
 * changed. The engine's MINOR version is compared, not the patch: a patch
 * by this project's own versioning rule carries no behaviour change, and
 * refusing to compare across one would make the tool useless in a codebase
 * that ships fixes.
 *
 * A run containing more than one ruleset is itself incomparable, and that
 * is worth saying out loud rather than silently picking the first.
 */
/** A run's id as a sentence quotes it: a caller chose it (text/sentence.ts). */
const runSaid = (id: string): Quote => quoted('run', id);

function incomparabilityReasons(a: RunSummary, b: RunSummary): Sentence[] {
  const why: Sentence[] = [];
  const mixed = (s: RunSummary, field: 'rulesetHashes' | 'configHashes', label: Sentence, tag: 'ruleset_hash' | 'config_hash'): void => {
    if (s[field].length > 1) why.push(say`run ${runSaid(s.runId)} contains more than one ${label} (${joined(s[field].map((h) => say`${bare(tag, h)}`), ', ')}), so it is not one measurement`);
  };
  mixed(a, 'rulesetHashes', say`ruleset`, 'ruleset_hash');
  mixed(b, 'rulesetHashes', say`ruleset`, 'ruleset_hash');
  mixed(a, 'configHashes', say`configuration`, 'config_hash');
  mixed(b, 'configHashes', say`configuration`, 'config_hash');

  const va = a.engineVersions[0];
  const vb = b.engineVersions[0];
  if (va && vb && minorOf(va) !== minorOf(vb)) {
    why.push(say`the engine version differs (${bare('engine_version', va)} against ${bare('engine_version', vb)}); a rule change between minors moves a pass rate for reasons the agent had nothing to do with`);
  }
  const ra = a.rulesetHashes[0];
  const rb = b.rulesetHashes[0];
  if (ra && rb && ra !== rb) why.push(say`the ruleset differs (${bare('ruleset_hash', ra)} against ${bare('ruleset_hash', rb)}); different rules were asked, so a difference in the answers is not a difference in the agent`);
  const ca = a.configHashes[0];
  const cb = b.configHashes[0];
  if (ca && cb && ca !== cb) {
    why.push(say`the configuration differs (${bare('config_hash', ca)} against ${bare('config_hash', cb)}); thresholds, criticality and the labels in force decide verdicts, so the same outputs could score differently`);
  }
  if (a.agentNames.length === 1 && b.agentNames.length === 1 && a.agentNames[0] !== b.agentNames[0]) {
    why.push(say`these are different agents (${quoted('agent_name', a.agentNames[0])} and ${quoted('agent_name', b.agentNames[0])}); two agents differ in ways a pass rate cannot express`);
  }
  return why;
}

/** The rows of each run keyed by case, the keys both runs share, and the cases of each with no counterpart in the other. */
interface Pairing {
  before: Map<string, RunResultRow>;
  after: Map<string, RunResultRow>;
  shared: string[];
  /**
   * The cases of each run that no pair holds because the other run has no
   * row for them: a row with no case key, and the row a key would be paired
   * by where the other run has none with that key. A second row of a key is
   * not a case of its own, and is in no pair either way, as before.
   */
  noCounterpart: { before: RunResultRow[]; after: RunResultRow[] };
}

function pairByCaseKey(beforeRows: RunResultRow[], afterRows: RunResultRow[]): Pairing {
  const byKey = (rows: RunResultRow[]): Map<string, RunResultRow> => {
    const m = new Map<string, RunResultRow>();
    for (const r of rows) if (r.caseKey !== null && !m.has(r.caseKey)) m.set(r.caseKey, r);
    return m;
  };
  const before = byKey(beforeRows);
  const after = byKey(afterRows);
  const alone = (rows: RunResultRow[], own: Map<string, RunResultRow>, other: Map<string, RunResultRow>): RunResultRow[] =>
    rows.filter((r) => r.caseKey === null || (own.get(r.caseKey) === r && !other.has(r.caseKey)));
  return { before, after, shared: [...before.keys()].filter((k) => after.has(k)), noCounterpart: { before: alone(beforeRows, before, after), after: alone(afterRows, after, before) } };
}

/** Per rule, how many rows it ran on and how many it fired on. */
function tally(rows: RunResultRow[]): Map<string, { judged: number; failed: number }> {
  const m = new Map<string, { judged: number; failed: number }>();
  const at = (rule: string): { judged: number; failed: number } => {
    let t = m.get(rule);
    if (!t) m.set(rule, (t = { judged: 0, failed: 0 }));
    return t;
  };
  for (const r of rows) {
    for (const rule of r.judgedRules) at(rule).judged += 1;
    for (const rule of r.failedRules) at(rule).failed += 1;
  }
  return m;
}

/**
 * Per-rule movement with a test behind every row.
 *
 * A rule is compared only where it RAN. Its pass rate in a run is over the
 * cases it judged there, and when the runs pair, its test reads only the
 * shared cases it judged in both. A rule that ran in one run and on no case
 * in the other has no difference and no test: that is a change in what was
 * checked, and it is reported as coverage, not as a recovery.
 *
 * Each rule that fired in either run is tested ONE-SIDED in the regression
 * direction — the question is "worse", not "different". When the runs
 * pair, McNemar exact on that rule's own discordant pairs; otherwise the
 * Newcombe interval on its pass rate, inverted. Then the p-values are
 * corrected together: a rule is marked worse only at q ≤ RULE_ALPHA. The
 * lists keep their shape — worst first, an improved rule never a
 * regression — and the rows that survived the correction lead.
 */
function ruleDeltas(
  beforeRows: RunResultRow[],
  afterRows: RunResultRow[],
  pairing: Pairing,
): { regressions: RuleDelta[]; improvements: RuleDelta[]; tested: number } {
  const b = tally(beforeRows);
  const a = tally(afterRows);
  const fired = [...new Set([...b.entries(), ...a.entries()].filter(([, t]) => t.failed > 0).map(([rule]) => rule))].sort();

  const rows: RuleDelta[] = fired.map((rule) => {
    const failedBefore = b.get(rule)?.failed ?? 0;
    const failedAfter = a.get(rule)?.failed ?? 0;
    const judgedBefore = b.get(rule)?.judged ?? 0;
    const judgedAfter = a.get(rule)?.judged ?? 0;
    const row: RuleDelta = { rule, failedBefore, failedAfter, delta: failedAfter - failedBefore, judgedBefore, judgedAfter, difference: null, test: null, p: null, q: null, worse: false };
    if (judgedBefore === 0 || judgedAfter === 0) return row;
    row.difference = newcombeDifference(judgedAfter - failedAfter, judgedAfter, judgedBefore - failedBefore, judgedBefore, Z_90);
    if (pairing.shared.length > 0) {
      let passThenFail = 0;
      let failThenPass = 0;
      let both = 0;
      for (const key of pairing.shared) {
        const was = pairing.before.get(key)!;
        const now = pairing.after.get(key)!;
        if (!was.judgedRules.includes(rule) || !now.judgedRules.includes(rule)) continue;
        both += 1;
        const passedBefore = !was.failedRules.includes(rule);
        const passedAfter = !now.failedRules.includes(rule);
        if (passedBefore && !passedAfter) passThenFail += 1;
        else if (!passedBefore && passedAfter) failThenPass += 1;
      }
      // It ran in both runs, and on no shared case in both: nothing pairs, so nothing is tested.
      if (both === 0) return row;
      row.p = mcnemarOneSidedWorse(passThenFail, failThenPass);
      row.test = 'mcnemar-exact';
    } else {
      row.p = newcombeOneSidedWorse(judgedBefore - failedBefore, judgedBefore, judgedAfter - failedAfter, judgedAfter);
      row.test = row.p === null ? null : 'newcombe-z';
    }
    return row;
  });

  const tested = rows.filter((r) => r.p !== null);
  const q = benjaminiHochberg(tested.map((r) => r.p!));
  tested.forEach((r, i) => {
    r.q = q[i];
    r.worse = q[i] <= RULE_ALPHA && r.delta > 0;
  });

  const worstFirst = (x: RuleDelta, y: RuleDelta): number => Number(y.worse) - Number(x.worse) || y.delta - x.delta || x.rule.localeCompare(y.rule);
  return {
    regressions: rows.filter((r) => r.delta > 0).sort(worstFirst),
    improvements: rows.filter((r) => r.delta < 0).sort((x, y) => x.delta - y.delta || x.rule.localeCompare(y.rule)),
    tested: tested.length,
  };
}

/**
 * Where the two runs were judged on different things.
 *
 * When the runs pair, the question is exact: on the cases both ran, which
 * rules judged a case in one run and not in the other. When they do not,
 * a rule's share of cases judged is compared as two proportions, and a
 * change is reported only when the 90% interval on it excludes zero, so two
 * samples of a different mix of cases are not called a change in coverage.
 */
function coverageChanges(beforeRows: RunResultRow[], afterRows: RunResultRow[], pairing: Pairing): Coverage {
  const b = tally(beforeRows);
  const a = tally(afterRows);
  const rules = [...new Set([...b.keys(), ...a.keys()])].sort();
  const lost: CoverageChange[] = [];
  const gained: CoverageChange[] = [];
  for (const rule of rules) {
    const judgedBefore = b.get(rule)?.judged ?? 0;
    const judgedAfter = a.get(rule)?.judged ?? 0;
    const base = { rule, judgedBefore, ofBefore: beforeRows.length, judgedAfter, ofAfter: afterRows.length };
    if (pairing.shared.length > 0) {
      let onlyBefore = 0;
      let onlyAfter = 0;
      for (const key of pairing.shared) {
        const was = pairing.before.get(key)!.judgedRules.includes(rule);
        const now = pairing.after.get(key)!.judgedRules.includes(rule);
        if (was && !now) onlyBefore += 1;
        else if (!was && now) onlyAfter += 1;
      }
      if (onlyBefore > 0) lost.push({ ...base, onShared: onlyBefore });
      if (onlyAfter > 0) gained.push({ ...base, onShared: onlyAfter });
      continue;
    }
    const share = newcombeDifference(judgedAfter, afterRows.length, judgedBefore, beforeRows.length, Z_90);
    if (share === null) continue;
    if (share.hi < 0) lost.push({ ...base, onShared: null });
    else if (share.lo > 0) gained.push({ ...base, onShared: null });
  }
  const mostFirst = (x: CoverageChange, y: CoverageChange): number => (y.onShared ?? 0) - (x.onShared ?? 0) || x.rule.localeCompare(y.rule);
  return { lost: lost.sort(mostFirst), gained: gained.sort(mostFirst) };
}

/** Critical rules that fire on more cases after than before, most new cases first. */
function criticalRises(beforeRows: RunResultRow[], afterRows: RunResultRow[], pairing: Pairing): CriticalRise[] {
  const count = (rows: RunResultRow[]): Map<string, number> => {
    const m = new Map<string, number>();
    for (const r of rows) for (const rule of r.criticalFailed) m.set(rule, (m.get(rule) ?? 0) + 1);
    return m;
  };
  const b = count(beforeRows);
  const a = count(afterRows);
  const out: CriticalRise[] = [];
  for (const [rule, after] of a) {
    const before = b.get(rule) ?? 0;
    const newOn = pairing.shared.filter((key) => pairing.after.get(key)!.criticalFailed.includes(rule) && !pairing.before.get(key)!.criticalFailed.includes(rule)).sort();
    // Paired: any shared case where it newly fires. Unpaired: more fires than before.
    if (pairing.shared.length > 0 ? newOn.length > 0 : after > before) out.push({ rule, before, after, newOn });
  }
  return out.sort((x, y) => y.newOn.length - x.newOn.length || y.after - y.before - (x.after - x.before) || x.rule.localeCompare(y.rule));
}

/**
 * Equivalence within δ by two one-sided tests at α = 0.05, which is the
 * 90% interval on the difference lying inside (−δ, +δ).
 *
 * Only against a margin the caller chose. Without one this used to take δ
 * to be the smallest difference the sizes could detect, and two runs of
 * eight cases read "Equivalent within 40.3 points": a margin nobody chose,
 * wide enough to hold a fivefold rise in leaked personal data. How far
 * apart two runs may be and still count as the same is a decision about
 * the product, and a comparison that makes it for the reader has not
 * tested anything.
 */
function equivalence(
  spread: Difference | null,
  otherwise: ReadonlyArray<Difference | null>,
  margin: number | undefined,
  completed?: { asTheyStand: ReadonlyArray<Difference | null>; otherwise: ReadonlyArray<Difference | null> },
): Equivalence | null {
  if (spread === null || margin === undefined || !(margin > 0)) return null;
  const reach = completed?.asTheyStand.filter((d): d is Difference => d !== null) ?? [];
  return {
    margin,
    marginSource: 'caller',
    interval: { lo: spread.lo, hi: spread.hi },
    ...(reach.length > 0 ? { withNoCounterpart: { lo: Math.min(...reach.map((d) => d.lo)), hi: Math.max(...reach.map((d) => d.hi)) } } : {}),
    holds: [spread, ...otherwise, ...(completed?.asTheyStand ?? []), ...(completed?.otherwise ?? [])].every((d) => d !== null && d.lo > -margin && d.hi < margin),
  };
}

/** Whether a case counts as passed. */
type Counted = (row: RunResultRow) => boolean;

/** The one-sided tests of a comparison, and its spread over every case, with the cases of each run counted so. */
interface Read {
  worse: () => boolean;
  better: () => boolean;
  spread: () => Difference | null;
  /**
   * The spread with each case of either run that has no counterpart counted
   * as a pair, at one end of where its counterpart can take it: `falls`, each
   * that can have fallen did and the rest did not change; `rises`, each that
   * can have risen did. Unpaired, every case is read already, and it is the
   * spread.
   */
  completed: (end: 'falls' | 'rises') => Difference | null;
}

function countedAs(pairing: Pairing, beforeRows: RunResultRow[], afterRows: RunResultRow[], before: Counted, after: Counted): Read {
  const found = (p: number | null): boolean => p !== null && p <= RULE_ALPHA;
  if (pairing.shared.length > 0) {
    let [bothPass, fell, rose, bothFail] = [0, 0, 0, 0];
    for (const key of pairing.shared) {
      const was = before(pairing.before.get(key)!);
      const now = after(pairing.after.get(key)!);
      if (was && now) bothPass += 1;
      else if (was) fell += 1;
      else if (now) rose += 1;
      else bothFail += 1;
    }
    const completed = (end: 'falls' | 'rises'): Difference | null => {
      let [stayed, fellToo, roseToo, failedToo] = [bothPass, fell, rose, bothFail];
      // A case of the first run: its counterpart failed (a pass fell, a failure failed again) or passed (a pass passed again, a failure rose).
      for (const row of pairing.noCounterpart.before) {
        if (before(row)) {
          if (end === 'falls') fellToo += 1;
          else stayed += 1;
        } else if (end === 'rises') roseToo += 1;
        else failedToo += 1;
      }
      // A case of the second: its counterpart passed (a pass passed again, a failure fell) or failed (a pass rose, a failure failed again).
      for (const row of pairing.noCounterpart.after) {
        if (after(row)) {
          if (end === 'rises') roseToo += 1;
          else stayed += 1;
        } else if (end === 'falls') fellToo += 1;
        else failedToo += 1;
      }
      return newcombePairedDifference(stayed, fellToo, roseToo, failedToo, Z_90);
    };
    return {
      worse: () => found(mcnemarOneSidedWorse(fell, rose)),
      better: () => found(mcnemarOneSidedWorse(rose, fell)),
      spread: () => newcombePairedDifference(bothPass, fell, rose, bothFail, Z_90),
      completed,
    };
  }
  const [was, now] = [beforeRows.filter(before).length, afterRows.filter(after).length];
  const [n, m] = [beforeRows.length, afterRows.length];
  const spread = (): Difference | null => newcombeDifference(now, m, was, n, Z_90);
  return {
    worse: () => found(newcombeOneSidedWorse(was, n, now, m)),
    better: () => found(newcombeOneSidedWorse(now, m, was, n)),
    spread,
    completed: spread,
  };
}

/** What a comparison of runs left unfinished can say already. */
interface Settled {
  /** `worse` holds however the first run is finished, with the cases of the second as they stand. */
  worse: boolean;
  /** `better` holds however either run is finished, and no coverage is lost by it. */
  better: boolean;
  /** However either run is finished, it reads neither worse nor better, no critical rule comes to fire on more cases, and no coverage is lost. */
  alike: boolean;
  /** The spread, with the cases left unfinished counted each other way. */
  spreads: Array<Difference | null>;
  /** And each of those with the cases that have no counterpart counted as pairs, at both ends (Read.completed). */
  completed: Array<Difference | null>;
  /** The run that has to be finished before the two can be compared where no word is settled, and the cases of it that decide; null when no call would settle one. */
  waitsFor: { run: RunSummary; cases: RunResultRow[] } | null;
}

/**
 * What is certain while a run is unfinished, from what finishing it can do.
 *
 * A case that did not pass for want of time can pass once it is finished.
 * One that passed stays a pass where none of the checks it was left without
 * could fail it, as a rule that only reports cannot. It can still fail where
 * one could (RunResultRow.canFall): a rule that decides, accepted unanswered
 * by eval.onCriticalSkipped "pass", or one the risk estimate weighs, once the
 * others it adds to are over the line with it. Both tests move one way with
 * each case: the more cases passed in the first run, and the fewer in the
 * second, the nearer to worse and the further from better. So a word is tried
 * once, at the end where it is hardest to say.
 *
 *   worse   Finishing the first run adds to the cases that passed in it, so
 *           what is worse over an unfinished baseline is worse over the
 *           finished one. The exception is the cases that passed and can
 *           still fail: it is settled when it holds without those. The cases
 *           of the second run are counted as they stand, as they always were.
 *   better  It has to hold with every case the first run was left unfinished
 *           on passed, one that failed included (it can have failed on a call
 *           whose retry was not checked), and with those that can still fail
 *           in the second failed.
 *
 * While no word is settled, equivalent among them (compareRuns), the runs wait
 * for a call that can finish the first, and for one that can finish the second
 * where cases of it passed and can still fail. A case of the second that did
 * not pass keeps nothing waiting: it is counted against the run already. Nor
 * do cases no call finishes: they are only counted the other way.
 *
 * None of it reads what is in force: a rule or a setting that moved since
 * changes which calls settle the comparison (toFinish), and never whether
 * these verdicts already do.
 */
function settled(pairing: Pairing, beforeRows: RunResultRow[], afterRows: RunResultRow[], runs: { before: RunSummary; after: RunSummary }): Settled {
  const read = (before: Counted, after: Counted): Read => countedAs(pairing, beforeRows, afterRows, before, after);
  const asItStands: Counted = (r) => r.passed;
  const most: Counted = (r) => r.passed || r.unfinished !== undefined;
  const isLeft: Counted = (r) => r.unfinished === 'left';
  const falls: Counted = (r) => r.passed && r.canFall === true && isLeft(r);
  const least: Counted = (r) => r.passed && !falls(r);

  // Each run with every rule that left checks having answered, and a critical one having fired.
  const answered = (rows: RunResultRow[]): RunResultRow[] =>
    rows.map((r) => {
      if (!isLeft(r)) return r;
      const left = r.leftBy ?? [];
      return {
        ...r,
        judgedRules: [...new Set([...r.judgedRules, ...left.map((l) => l.rule)])],
        criticalFailed: [...new Set([...r.criticalFailed, ...left.filter((l) => l.critical).map((l) => l.rule)])],
      };
    });
  const [fullBefore, fullAfter] = [answered(beforeRows), answered(afterRows)];
  const losesNone = coverageChanges(fullBefore, afterRows, pairByCaseKey(fullBefore, afterRows)).lost.length === 0;
  const risesNone = criticalRises(beforeRows, fullAfter, pairByCaseKey(beforeRows, fullAfter)).length === 0;

  const hardest = read(most, least);
  const compared = (rows: RunResultRow[], by: Map<string, RunResultRow>): RunResultRow[] => (pairing.shared.length > 0 ? pairing.shared.map((key) => by.get(key)!) : rows);
  const first = compared(beforeRows, pairing.before).filter(isLeft);
  const second = compared(afterRows, pairing.after).filter(falls);
  return {
    worse: read(least, asItStands).worse(),
    better: hardest.better() && losesNone,
    alike: losesNone && risesNone && !hardest.worse() && !read(least, most).better(),
    spreads: [asItStands, most, least].flatMap((before) => [asItStands, most, least].map((after) => read(before, after).spread())),
    completed: [asItStands, most, least].flatMap((before) => [asItStands, most, least].flatMap((after) => [read(before, after).completed('falls'), read(before, after).completed('rises')])),
    waitsFor: first.length > 0 ? { run: runs.before, cases: first } : second.length > 0 ? { run: runs.after, cases: second } : null,
  };
}

export interface CompareOptions {
  /** Compare across a version, ruleset or configuration boundary anyway. */
  force?: boolean;
  /** δ for the equivalence test, as a difference in pass rate in (0, 1]. Absent: equivalence is not tested. */
  equivalenceMargin?: number;
  /** What a verdict is reached under now, which says which calls finish a run: it is finished in place, or scored again. Absent: taken to be what its verdicts were reached under. */
  under?: JudgedUnder;
}

export function compareRuns(
  beforeId: string,
  beforeRows: RunResultRow[],
  afterId: string,
  afterRows: RunResultRow[],
  options: CompareOptions = {},
): Comparison {
  const before = summarise(beforeId, beforeRows, options.under);
  const after = summarise(afterId, afterRows, options.under);
  // Said whatever the comparison calls: a check that ran out of time is not a finding about the answers.
  const calls = callsToMake({ run: before, rows: beforeRows }, { run: after, rows: afterRows }, options.under);
  const toFinish = finishing(before, after, calls);
  const reasons = incomparabilityReasons(before, after);
  const unlike = reasons.length > 0;
  /*
   * The comparison as it is given: each reason and the summary as a person
   * reads them, and the sentences kept (text/sentence.ts) for an answer that
   * fences what they quote: a run's id, a rule's name, a case's key.
   */
  const given = (comparison: Comparison, summary: Sentence): Comparison => {
    return { ...comparison, incomparableBecause: reasons.map(asSaid), summary: asSaid(summary) };
  };

  const blank: Comparison = {
    comparable: !unlike,
    incomparableBecause: [],
    forced: unlike && options.force === true,
    method: 'none',
    before,
    after,
    difference: null,
    intervalLevel: INTERVAL_LEVEL,
    paired: null,
    worse: false,
    better: false,
    improvementWithheld: false,
    call: 'undetermined',
    smallestDetectable: null,
    detectablePower: DETECTABLE_POWER,
    equivalentWithin: null,
    coverage: { lost: [], gained: [] },
    criticalRises: [],
    rulesTested: 0,
    regressions: [],
    improvements: [],
    discordant: [],
    discordantTotal: 0,
    summary: '',
  };

  if (unlike && !blank.forced) {
    return given(blank, joined([say`Not compared: ${reasons[0]}. Pass force to compare anyway; the response will still say what changed.`, ...toFinish], ' '));
  }
  if (before.n === 0 || after.n === 0) {
    const empty = before.n === 0 ? beforeId : afterId;
    // Not comparable, and said so in the field a caller branches on: this
    // used to answer comparable: true beside a summary saying there was
    // nothing to compare (2026-09-23 review).
    const why = say`run ${runSaid(empty)} has no evaluations`;
    reasons.push(why);
    return given({ ...blank, comparable: false }, joined([say`Nothing to compare: ${why}.`, ...toFinish], ' '));
  }

  /*
   * PAIR WHEN WE CAN. Two runs sharing case keys are not two independent
   * samples; they are one sample measured twice, and treating them as
   * independent throws the pairing away. McNemar looks only at the cases
   * that DISAGREED, which removes the variance between cases and leaves
   * only the variance from the change — so it can see a regression an
   * unpaired test of identical data cannot.
   */
  const pairing = pairByCaseKey(beforeRows, afterRows);
  const { regressions, improvements, tested } = ruleDeltas(beforeRows, afterRows, pairing);
  const coverage = coverageChanges(beforeRows, afterRows, pairing);
  const rises = criticalRises(beforeRows, afterRows, pairing);

  let paired: PairedTest | null = null;
  const discordants: DiscordantCase[] = [];
  if (pairing.shared.length > 0) {
    let b = 0;
    let c = 0;
    let bothPass = 0;
    let bothFail = 0;
    let fellNotChecked = 0;
    let fellForTime = 0;
    for (const key of pairing.shared) {
      const wasRow = pairing.before.get(key)!;
      const nowRow = pairing.after.get(key)!;
      const was = wasRow.passed;
      const now = nowRow.passed;
      if (was === now) {
        if (was) bothPass += 1;
        else bothFail += 1;
        continue;
      }
      if (was && !now) {
        b += 1;
        if (nowRow.state === 'unknown') fellNotChecked += 1;
        if (nowRow.state === 'unknown' && nowRow.unfinished !== undefined) fellForTime += 1;
      } else c += 1;
      // The pair, named: which rules answered differently on the two evaluations.
      const failedBefore = new Set(wasRow.failedRules);
      const failedAfter = new Set(nowRow.failedRules);
      const judgedAfter = new Set(nowRow.judgedRules);
      const rules = [...new Set([...failedBefore, ...failedAfter])]
        .filter((rule) => failedBefore.has(rule) !== failedAfter.has(rule))
        .sort((x, y) => Number(failedBefore.has(x)) - Number(failedBefore.has(y)) || x.localeCompare(y))
        .map((rule) => ({ rule, before: !failedBefore.has(rule), after: !failedAfter.has(rule) }));
      discordants.push({
        caseKey: key,
        before: { evalId: wasRow.evalId, traceId: wasRow.traceId, passed: was },
        after: { evalId: nowRow.evalId, traceId: nowRow.traceId, passed: now },
        direction: was && !now ? 'regressed' : 'recovered',
        rules,
        notJudgedAfter: wasRow.judgedRules.filter((rule) => !judgedAfter.has(rule)).sort(),
      });
    }
    const share = b + c > 0 ? clopperPearson(b, b + c, INTERVAL_LEVEL)! : null;
    paired = {
      ...mcnemarExact(b, c, bothPass + bothFail),
      method: 'mcnemar-exact',
      bothPass,
      bothFail,
      fell: share ? { share: b / (b + c), lo: share.lo, hi: share.hi } : null,
      fellNotChecked,
      fellForTime,
      noCounterpartBefore: pairing.noCounterpart.before.length,
      noCounterpartAfter: pairing.noCounterpart.after.length,
    };
    discordants.sort((x, y) => Number(y.direction === 'regressed') - Number(x.direction === 'regressed') || x.caseKey.localeCompare(y.caseKey));
  }

  const method: ComparisonMethod = paired ? 'paired-mcnemar' : 'unpaired-newcombe';

  // The paired test decides when there is pairing, because it is the one
  // with the power, and the interval reported is the one that test implies.
  //
  // ONE-SIDED, like every per-rule row: the question is "did it get worse?"
  // (or better), not "is it different?". The top line used the two-sided
  // McNemar, whose exact p cannot fall below 0.0625 on five discordant
  // pairs, so 12/12 -> 7/12 read "not enough evidence" while the per-rule
  // row for the same data read worse at q = 0.031 (2026-09-23 review).
  const pWorse = paired ? mcnemarOneSidedWorse(paired.b, paired.c) : newcombeOneSidedWorse(before.passed, before.n, after.passed, after.n);
  const pBetter = paired ? mcnemarOneSidedWorse(paired.c, paired.b) : newcombeOneSidedWorse(after.passed, after.n, before.passed, before.n);
  const worse = pWorse !== null && pWorse <= RULE_ALPHA;
  const rose = !worse && pBetter !== null && pBetter <= RULE_ALPHA;
  // Both are about the runs as they stand; what is certain however an unfinished one is finished is asked apart.
  const someLeft = [...beforeRows, ...afterRows].some((r) => r.unfinished !== undefined);
  const certain: Settled = someLeft ? settled(pairing, beforeRows, afterRows, { before, after }) : { worse, better: rose, alike: true, spreads: [], completed: [], waitsFor: null };
  /*
   * An improvement is declared only when the after-run was judged on no
   * less. A rule that stopped running cannot fire, so a run that sends
   * less evidence passes more cases, and "better" on that evidence would
   * reward withholding it. A regression is declared either way: failing
   * more under fewer checks is still failing more.
   */
  const better = rose && coverage.lost.length === 0 && certain.better;
  const improvementWithheld = rose && !better;
  // Whether a rule judged less for some other reason than the time: on a shared case that was not left unfinished, or, unpaired, in a run none of whose cases was.
  const lostToEvidence =
    pairing.shared.length > 0
      ? pairing.shared.some((key) => {
          const now = pairing.after.get(key)!;
          return now.unfinished === undefined && pairing.before.get(key)!.judgedRules.some((rule) => !now.judgedRules.includes(rule));
        })
      : afterRows.every((r) => r.unfinished === undefined);
  const difference = paired ? mcnemarDifference(paired.b, paired.c, paired.concordant, INTERVAL_LEVEL) : newcombeDifference(after.passed, after.n, before.passed, before.n, Z_90);
  const smallestDetectable = worse || better ? null : smallestDetectableDifference(before.n, after.n);
  // How far apart the runs are, over every case: the interval an equivalence claim reads.
  const spread = paired ? newcombePairedDifference(paired.bothPass, paired.b, paired.c, paired.bothFail, Z_90) : difference;
  /*
   * The cases with no counterpart are in no pair, so the spread does not read
   * them, and equivalent is said only where they could not change it: with
   * each counted as a pair, at the end where every one that can have fallen
   * did and at the end where every one that can have risen did, the interval
   * still lies inside ±δ (the rule is stated at the top of this file).
   */
  const alone = paired !== null && paired.noCounterpartBefore + paired.noCounterpartAfter > 0;
  const asTheyStand = alone ? (['falls', 'rises'] as const).map((end) => countedAs(pairing, beforeRows, afterRows, (r) => r.passed, (r) => r.passed).completed(end)) : [];
  const equivalentWithin = equivalence(spread, certain.spreads, options.equivalenceMargin, alone ? { asTheyStand, otherwise: certain.completed } : undefined);
  // Equivalent is a claim that nothing a reader cares about moved: not while a critical rule fires on new cases, not while coverage was lost, and not while finishing a run could bring either.
  const alike = equivalentWithin?.holds === true && rises.length === 0 && coverage.lost.length === 0 && certain.alike;
  const waitsFor = (worse && certain.worse) || better || alike ? null : certain.waitsFor;
  if (waitsFor !== null) reasons.push(notFinished(waitsFor, waitsFor.run === before, calls));
  const comparable = reasons.length === 0;
  const forced = !comparable && options.force === true;
  const waits = waitsFor === null || forced ? null : waitsFor.run === before ? 'first' : 'second';
  const call: ComparisonCall = worse ? 'worse' : better ? 'better' : alike ? 'equivalent' : 'undetermined';

  return given(
    {
      ...blank,
      comparable,
      forced,
      method,
      difference,
      paired,
      worse,
      better,
      improvementWithheld,
      call,
      smallestDetectable,
      equivalentWithin,
      coverage,
      criticalRises: rises,
      rulesTested: tested,
      regressions,
      improvements,
      discordant: discordants.slice(0, MAX_DISCORDANT),
      discordantTotal: discordants.length,
    },
    renderSummary({
      before,
      after,
      paired,
      difference,
      worse,
      better,
      improvementWithheld,
      lostToEvidence,
      waits,
      toFinish,
      call,
      pWorse,
      pBetter,
      smallestDetectable,
      equivalentWithin,
      coverage,
      rises,
      shared: pairing.shared.length,
      regressions,
      rulesTested: tested,
      forced,
      incomparableBecause: reasons,
    }),
  );
}

/** Why every case that fell was not checked: the time for it ran out, the evidence stopped arriving, or both. */
function whyNotChecked(fell: number, forTime: number): Sentence {
  if (forTime === 0) return say`That is evidence that stopped arriving, not a finding about the answers. Send it and compare again.`;
  if (forTime === fell) return say`That is time that ran out, not a finding about the answers.`;
  return say`For ${forTime} of them the time ran out, and for ${fell - forTime} evidence stopped arriving: neither is a finding about the answers. Send that evidence, and compare again.`;
}

/** evaluate_runs over each of these runs. */
const over = (runs: string[]): Sentence => say`evaluate_runs with run ${joined(runs.map((id) => say`${runSaid(id)}`), say`, and again with run `)}`;

/** How two runs come to be finished: each where it stands, or both scored under what is in force now, with the calls that do it and the runs to compare then. */
type Calls = { inPlace: true; over: string[] } | { inPlace: false; sayWhich: Sentence };

/**
 * A verdict is finished where it stands only while it is current. Once the
 * rules, their settings or the version have moved, evaluate_runs scores the
 * traces of its run again, whole, into another, and what is comparable to that
 * one is the other run scored so too, though nothing was left undone in it.
 *
 * Two runs that hold verdicts on the same traces are one run scored so. They
 * are finished under what they were reached under, or not at all. And a run
 * with no verdicts is compared with nothing, whatever is finished.
 */
function callsToMake(first: { run: RunSummary; rows: RunResultRow[] }, second: { run: RunSummary; rows: RunResultRow[] }, under: JudgedUnder | undefined): Calls {
  const sides = [first, second].map(({ run, rows }) => ({ run, current: rows.every((r) => isCurrent(r, under)), from: loggedInto(run.runId, rows) }));
  const traces = new Set(first.rows.map((r) => r.traceId));
  if (sides.every((s) => s.current) || traces.size === 0 || second.rows.length === 0 || second.rows.some((r) => r.traceId !== null && traces.has(r.traceId))) {
    return { inPlace: true, over: [...new Set([first, second].flatMap(({ run, rows }) => loggedInto(run.runId, rows.filter((r) => r.unfinished === 'left'))))] };
  }
  const runs = (ids: readonly string[]): Sentence => joined(ids.map((id) => say`${runSaid(id)}`), say` and run `);
  const made = sides.flatMap(({ run, current, from }) => {
    if (!current) return [say`run ${runs(from)}${from.length > 1 ? say`, into one new run` : say``}`];
    return run.unfinished.left > 0 ? [say`run ${runs(run.unfinished.from)}`] : [];
  });
  const then = sides.map(({ run, current, from }) => (current ? say`${runSaid(run.runId)}` : from.length > 1 ? say`that new run` : say`the run it names for ${runSaid(from[0])}`));
  return {
    inPlace: false,
    sayWhich: say`call evaluate_runs with ${joined(made, say`, and with `)}, ${made.length > 1 ? say`each ` : say``}until its answer says unfinished 0, to score again, whole, what was judged otherwise than it would be today. Then compare ${then[0]} with ${then[1]}`,
  };
}

/** Why two runs are not comparable until one of them is finished. */
function notFinished({ run, cases }: NonNullable<Settled['waitsFor']>, isFirst: boolean, calls: Calls): Sentence {
  const [n, were] = cases.length === 1 ? [say`1 case`, say`was`] : [say`${cases.length} cases`, say`were`];
  const what = isFirst
    ? say`${n} of it ${were} left with checks undone for want of time, and which run reads better can turn on what those answer`
    : say`${n} of it passed with checks left undone for want of time, and can still fail on those`;
  const standing = run.unfinished.standing > 0;
  const how = !calls.inPlace
    ? standing
      ? say`The rules, their settings or the version of Iris have changed since: ${calls.sayWhich}`
      : calls.sayWhich
    : say`${standing ? say`Once the rules and settings they were reached under are in force again, call` : say`Call`} ${over(calls.over)} until its answer says unfinished 0, and compare again`;
  return say`the ${isFirst ? say`first` : say`second`} run, ${runSaid(run.runId)}, is not finished: ${what}. ${how.capitalised()}`;
}

/**
 * What the unfinished verdicts of two runs are, and the calls that finish
 * them, one sentence for each kind; none for runs whose every check was made.
 */
function finishing(before: RunSummary, after: RunSummary, calls: Calls): Sentence[] {
  const it = (n: number): Sentence => (n === 1 ? say`it` : say`them`);
  const said = [before, after].flatMap((run) => {
    const { left, from, standing, standingFrom, final } = run.unfinished;
    const were = (n: number): Sentence => say`${n} case${plural(n)} in ${runSaid(run.runId)} ${n === 1 ? say`was` : say`were`} left with checks undone for want of time`;
    const since = say`under rules, settings or a version of Iris that have changed since`;
    return [
      left === 0 ? say`` : calls.inPlace ? say`${were(left)}: call ${over(from)} to finish ${it(left)}, until its answer says unfinished 0, and compare again.` : say`${were(left)}.`,
      standing === 0
        ? say``
        : calls.inPlace
          ? say`${were(standing)}, ${since}, and ${standing === 1 ? say`stands` : say`stand`} so: ${over(standingFrom)} scores ${it(standing)} again under today's, into another run, and finishes ${it(standing)} here only under what ${standing === 1 ? say`it was` : say`they were`} reached under.`
          : say`${were(standing)}, ${since}, and ${standing === 1 ? say`stands` : say`stand`} so.`,
      final === 0 ? say`` : say`${final} case${plural(final)} in ${runSaid(run.runId)} ${final === 1 ? say`has` : say`have`} checks undone that evaluate_runs does not make, which each verdict names: calling it again would not finish ${it(final)}.`,
    ];
  });
  const some = [before, after].some((run) => run.unfinished.left + run.unfinished.standing > 0);
  return [...said, !calls.inPlace && some ? say`To compare the two with every check made, ${calls.sayWhich}.` : say``].filter((sentence) => !sentence.empty);
}

/**
 * The finding in prose. A sentence Iris writes (text/sentence.ts): the runs'
 * ids, the rules' names and the cases' keys are quotes in it, so an answer to
 * an agent fences each where it stands.
 */
function renderSummary(x: {
  before: RunSummary;
  after: RunSummary;
  paired: PairedTest | null;
  difference: Difference | null;
  worse: boolean;
  better: boolean;
  improvementWithheld: boolean;
  lostToEvidence: boolean;
  /** The run that has to be finished before the two are comparable, where that was not forced. */
  waits: 'first' | 'second' | null;
  toFinish: Sentence[];
  call: ComparisonCall;
  /** The one-sided p in each direction. The summary prints the one for the way the changed cases went. */
  pWorse: number | null;
  pBetter: number | null;
  smallestDetectable: number | null;
  equivalentWithin: Equivalence | null;
  coverage: Coverage;
  rises: CriticalRise[];
  shared: number;
  regressions: RuleDelta[];
  rulesTested: number;
  forced: boolean;
  incomparableBecause: Sentence[];
}): Sentence {
  const pct = (v: number | null): Sentence => (v === null ? say`—` : say`${fixed(v * 100, 1)}%`);
  const pts = (v: number): Sentence => say`${fixed(v * 100, 1)} points`;
  const signed = (v: number): Sentence => say`${v > 0 ? say`+` : say``}${fixed(v * 100, 1)}`;
  const cases = (n: number): Sentence => say`${n} case${plural(n)}`;
  const rule = (name: string): Quote => bare('rule_name', name);
  const level = say`${Math.round(INTERVAL_LEVEL * 100)}%`;
  const parts: Sentence[] = [];
  const unchecked = (s: RunSummary): Sentence => (s.notChecked > 0 ? say`, ${s.notChecked} not checked` : say``);
  const first = runSaid(x.before.runId);
  const second = runSaid(x.after.runId);
  parts.push(say`${first} passed ${x.before.passed} of ${x.before.n} (${pct(x.before.rate)}${unchecked(x.before)}); ${second} passed ${x.after.passed} of ${x.after.n} (${pct(x.after.rate)}${unchecked(x.after)}).`);
  parts.push(...x.toFinish);
  if (x.waits !== null) parts.push(say`The runs are not comparable until the ${x.waits === 'first' ? say`first` : say`second`} one is finished: what follows counts the cases as they stand.`);

  /*
   * What the runs were judged on comes before what they scored: a reader
   * who sees "12 of 12" first has already read an improvement.
   */
  if (x.coverage.lost.length > 0) {
    const top = joined(
      x.coverage.lost.slice(0, 3).map((l) => say`${rule(l.rule)} (ran on ${l.judgedBefore} of ${l.ofBefore} before, ${l.judgedAfter} of ${l.ofAfter} after)`),
      ', ',
    );
    const more = x.coverage.lost.length > 3 ? say`, and ${x.coverage.lost.length - 3} more` : say``;
    parts.push(say`The second run was judged on less: ${x.coverage.lost.length} rule${plural(x.coverage.lost.length)} ran on fewer cases than before: ${top}${more}. A rule that did not run cannot fail, and is counted as neither a pass nor a failure.`);
  }

  if (x.paired) {
    const better = x.paired.c > x.paired.b;
    const pSide = better ? x.pBetter : x.pWorse;
    const p = pSide === null ? say`` : say`, one-sided p (${better ? say`better` : say`worse`}) = ${fixed(pSide, 4)}`;
    // A case that was not checked the second time did not pass, and it did not fail either.
    const u = x.paired.fellNotChecked;
    const fell = u === 0 ? say`passed before and failed after` : say`passed before and did not pass after (${u} not checked, ${x.paired.b - u} failed)`;
    parts.push(say`Compared as ${x.shared} matched pairs by case key, McNemar exact: ${cases(x.paired.b)} ${fell}, ${x.paired.c} the other way, ${x.paired.concordant} unchanged${p}.`);
    const [alone, aloneAfter] = [x.paired.noCounterpartBefore, x.paired.noCounterpartAfter];
    if (alone > 0 || aloneAfter > 0) {
      const of =
        alone > 0 && aloneAfter > 0
          ? say`${cases(alone)} of ${first} and ${aloneAfter} of ${second} have no counterpart in the other run`
          : alone > 0
            ? say`${cases(alone)} of ${first} ${alone === 1 ? say`has` : say`have`} no counterpart in ${second}`
            : say`${cases(aloneAfter)} of ${second} ${aloneAfter === 1 ? say`has` : say`have`} no counterpart in ${first}`;
      parts.push(say`${of}, and ${alone + aloneAfter === 1 ? say`is` : say`are`} in no pair, so the test above does not read ${alone + aloneAfter === 1 ? say`it` : say`them`}.`);
    }
  } else {
    parts.push(say`No case keys are shared, so the runs are compared as two independent samples. Supplying a case key on ingest pairs them, and a paired comparison sees a change an unpaired one cannot.`);
  }

  if (x.worse && x.paired !== null && x.paired.b > 0 && x.paired.fellNotChecked === x.paired.b) {
    parts.push(say`Fewer cases passed, and a one-sided test at α = ${RULE_ALPHA} excludes no change. None of the cases that fell was judged a failure: every one was not checked in the second run. ${whyNotChecked(x.paired.b, x.paired.fellForTime)}`);
  } else if (x.worse && x.waits !== null) parts.push(say`Fewer cases passed, and a one-sided test at α = ${RULE_ALPHA} excludes no change. It would not if the cases that passed in the first run with checks left undone fail on those.`);
  else if (x.worse) parts.push(say`This is a regression: a one-sided test at α = ${RULE_ALPHA} excludes no change.`);
  else if (x.better) parts.push(say`This is an improvement: a one-sided test at α = ${RULE_ALPHA} excludes no change.`);
  else if (x.improvementWithheld && x.coverage.lost.length === 0) {
    parts.push(say`More cases passed than chance explains, and this is not called an improvement: it rests on checks that were left undone for want of time.`);
  } else if (x.improvementWithheld) {
    parts.push(
      say`More cases passed than chance explains, and this is not called an improvement: the second run was judged on less, and passing more under fewer checks cannot be told from failing less. ${x.lostToEvidence ? say`Send the same evidence in both runs to compare them.` : say`It was judged on less for want of time alone, as said above.`}`,
    );
  } else if (x.waits !== null) {
    parts.push(say`It is not called either way until then.`);
  } else if (x.paired) {
    // The smallest detectable difference is worked out for two independent samples. What a paired test needs is cases that changed.
    const changed = x.paired.b + x.paired.c;
    parts.push(
      say`Not enough evidence to call it either way. That is a statement about the data, not about the agent: a paired test reads only the cases that changed, ${cases(changed)} here, and ${fewestDiscordantPairs(RULE_ALPHA)} changing, all in one direction, is the fewest that can settle it. Run more cases.`,
    );
  } else {
    const floor = x.smallestDetectable === null ? say`any size` : say`${fixed(x.smallestDetectable * 100, 0)} points`;
    parts.push(
      say`Not enough evidence to call it either way. That is a statement about the data, not about the agent: ${x.before.n} against ${x.after.n} cases would have missed, more often than one time in five, a change smaller than about ${floor}. Run more cases, or pair them with case keys.`,
    );
  }

  if (x.difference && x.paired) {
    const f = x.paired.fell;
    parts.push(
      say`Difference in pass rate on the matched cases: ${signed(x.difference.delta)} points.${
        f
          ? say` Of the ${cases(x.paired.b + x.paired.c)} that changed, ${pct(f.share)} fell, ${level} exact interval [${pct(f.lo)}, ${pct(f.hi)}]: a share above one half is a regression, below it an improvement, and the interval excludes one half exactly when the test does.`
          : say` No case changed.`
      }`,
    );
  } else if (x.difference) {
    parts.push(say`Difference in pass rate: ${signed(x.difference.delta)} points, ${level} interval [${signed(x.difference.lo)}, ${signed(x.difference.hi)}] on two independent samples. It is the interval that matches the one-sided test: it excludes zero exactly when the test does.`);
  }

  for (const r of x.rises.slice(0, 3)) {
    const where =
      r.newOn.length > 0
        ? say`, newly on ${cases(r.newOn.length)}: ${joined(r.newOn.slice(0, 5).map((key) => say`${bare('case_key', key)}`), ', ')}${r.newOn.length > 5 ? say`, …` : say``}`
        : say``;
    parts.push(say`Critical: ${rule(r.rule)} fires on ${cases(r.after)} in the second run and ${r.before} in the first${where}. A critical failure is counted, not tested: each one is an output that must not ship.`);
  }

  // Equivalence is a question only when neither direction was found.
  if (x.equivalentWithin && !x.worse && !x.better && !x.improvementWithheld) {
    const e = x.equivalentWithin;
    const span = say`[${signed(e.interval.lo)}, ${signed(e.interval.hi)}]`;
    const over = x.paired ? say`over all ${x.shared} pairs ` : say``;
    const inside = (d: { lo: number; hi: number }): boolean => d.lo > -e.margin && d.hi < e.margin;
    // The cases with no counterpart, counted as pairs at both ends (Equivalence.withNoCounterpart).
    const alone = x.paired ? x.paired.noCounterpartBefore + x.paired.noCounterpartAfter : 0;
    const reach = e.withNoCounterpart;
    const counted = reach
      ? say`with the ${cases(alone)} that ${alone === 1 ? say`has` : say`have`} no counterpart counted as pairs, at either end ${alone === 1 ? say`it` : say`they`} can come to, it reaches [${signed(reach.lo)}, ${signed(reach.hi)}]`
      : say``;
    if (x.call === 'equivalent') {
      parts.push(say`Equivalent within ${pts(e.margin)}, the margin you supplied: the ${level} interval on the difference ${over}${span} lies inside ±${pts(e.margin)}${reach ? say`, and so it does ${counted}` : say``}.`);
    } else if (e.holds) {
      const why = x.rises.length > 0 ? say`a critical rule fires on cases it did not before` : x.coverage.lost.length > 0 ? say`the second run was judged on less` : say`checks that were left undone for want of time can still change that`;
      parts.push(say`The ${level} interval on the difference ${over}${span} lies inside the ±${pts(e.margin)} you supplied, and the runs are not called equivalent: ${why}.`);
    } else if (inside(e.interval) && reach && !inside(reach)) {
      parts.push(say`The ${level} interval on the difference ${over}${span} lies inside the ±${pts(e.margin)} you supplied, and the runs are not called equivalent: ${counted}, outside it. The pairs alone cannot say the runs are the same.`);
    } else if (inside(e.interval)) {
      parts.push(
        say`The ${level} interval on the difference ${over}${span} lies inside the ±${pts(e.margin)} you supplied, and the runs are not called equivalent: with the cases left without checks for want of time counted the other way${reach ? say`, and the cases with no counterpart counted as pairs` : say``}, it reaches outside.`,
      );
    } else {
      parts.push(say`Not equivalent within ${pts(e.margin)}, the margin you supplied: the ${level} interval on the difference ${over}${span} reaches outside ±${pts(e.margin)}. That is a different statement from "not distinguishable".`);
    }
  }

  if (x.regressions.length > 0) {
    const top = joined(
      x.regressions.slice(0, 3).map((r) => say`${rule(r.rule)} (${r.failedBefore} of ${r.judgedBefore} → ${r.failedAfter} of ${r.judgedAfter})`),
      ', ',
    );
    parts.push(say`Rules failing more often, worst first, as failures of the cases each ran on: ${top}.`);
  }
  if (x.rulesTested > 0) {
    const survived = x.regressions.filter((r) => r.worse);
    const list = joined(
      survived.map((r) => say`${rule(r.rule)} (q = ${fixed(r.q!, 3)})`),
      ', ',
    );
    parts.push(
      say`Per rule: ${x.rulesTested} rule${plural(x.rulesTested)} tested one-sided for a fall in pass rate, each over the cases it ran on in both runs, and corrected together (Benjamini–Hochberg); ${
        survived.length > 0 ? say`worse at q ≤ ${RULE_ALPHA}: ${list}.` : say`none reads worse at q ≤ ${RULE_ALPHA} after the correction.`
      }`,
    );
  }
  if (x.forced) parts.push(say`Compared under force, and these runs are not strictly comparable: ${joined(x.incomparableBecause, '; ')}.`);
  return joined(parts, ' ');
}
