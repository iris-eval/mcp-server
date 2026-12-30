/*
 * The verdict, the coverage and the provenance — computed once, derived on
 * read, never fabricated.
 *
 * An audit on 2026-09-05 found the same fact encoded three ways
 * (`insufficient_data`, `critical_skipped`, `rule_results[].budgetExceeded`),
 * the verdict's basis nowhere (a reader could not tell a veto from a low
 * score without knowing the rule library), coverage counted in rules rather
 * than evaluation questions, and no stored evaluation carrying the version,
 * ruleset or thresholds that produced it — "why did this pass on that day"
 * was unanswerable from Iris alone.
 *
 * This module answers those from what the engine already knows: coverage,
 * provenance, and the hashes that let one verdict be compared with another.
 *
 * The verdict itself is composed in compose.ts. `deriveVerdict` used to
 * live here — the pre-0.10.0 weighted-mean arithmetic, kept for the two
 * minors 0.10.0 promised — and went in 0.12.0 with the composer that
 * selected it. Its one exclusive basis, `score_below_threshold`, went with
 * it rather than staying in the union as a value nothing can produce.
 */
import { createHash } from 'node:crypto';
import type { Coverage, EvalRule, EvalRuleResult, EvidenceRecord, JudgedUnder, Need, Provenance, StoppedBy } from '../types/eval.js';
import { brokenOf, captureSaid, observedNoToolCalls } from './evidence.js';
import type { EffectiveCriticality } from './criticality.js';
import { RULE_QUESTION_IDS } from './questions.js';
import { NEEDS } from './failure-classes.js';
import { publishedProvenance } from './accuracy.js';
import { bare, joined, own, say, asSaid, saidOr, type Sentence } from './text/sentence.js';

/**
 * Why the defeated rules among `rows` could not judge, in the words a
 * coverage line carries. A row stored before the throw and the cut were
 * flagged says only that it was defeated, and carries the one flag there
 * was then: the sandbox budget's. A row with no flag at all is a rule that
 * said it could not judge (0.22.0), and its skip reason says why.
 */
function defeatedBy(rows: readonly EvalRuleResult[]): string {
  const defeated = rows.filter((r) => r.skipClass === 'defeated');
  // Each limit in its own words; the sandbox budget's are those of the patterns' own cost, and of a row stored before the limit was named (types/eval.ts, StoppedBy). The words follow the throw and the cut where the row carries those.
  const stoppedBy = (r: EvalRuleResult): string | undefined => (r.budgetExceeded !== true || r.threw === true || r.evidenceIncomplete === true ? undefined : LIMIT_WORDS[r.stoppedBy ?? 'pattern']);
  const flagged = (r: EvalRuleResult): boolean => r.threw === true || r.evidenceIncomplete === true || r.budgetExceeded === true;
  const limits = new Set(defeated.map(stoppedBy));
  const causes = [
    ...(defeated.some((r) => r.threw === true) ? ['the rule threw'] : []),
    ...(defeated.some((r) => r.evidenceIncomplete === true) ? ['the evidence it reads was cut'] : []),
    ...[...new Set(Object.values(LIMIT_WORDS))].filter((words) => limits.has(words)),
    ...(defeated.some((r) => !flagged(r)) ? ['the rule could not judge this input'] : []),
  ];
  return causes.join('; ');
}

/** What each limit is called on the coverage line (defeatedBy). */
const LIMIT_WORDS: Record<StoppedBy, string> = {
  pattern: 'sandbox budget',
  breaker: 'sandbox budget',
  host: 'the host was too busy to run its match',
  start_waits: 'the host was too busy to start its match',
  request_time: 'the time for its checks was spent',
  evaluation_time: 'the time for its checks was spent',
  schema_check: 'the time for its checks was spent',
  sandbox_error: 'its match threw in the sandbox',
};

/**
 * Which evaluation questions were judged, which were not and why. At write
 * time the engine passes the inputs the call carried, and a read passes the
 * same from the stored evidence record. A row stored before that record
 * existed reconstructs them as the union of what the rules saw (a rule that
 * saw an input proves the call carried it; one that did not cannot prove
 * the reverse).
 *
 * A question about tool use on a turn whose capture source records every
 * call and recorded none is not applicable rather than unjudged: there was
 * no tool use to judge, and the record says so.
 */
export function deriveCoverage(ruleResults: readonly EvalRuleResult[], present?: ReadonlySet<Need>, evidence?: EvidenceRecord): Coverage {
  /*
   * A line's reason is a sentence Iris writes (text/sentence.ts): the rules'
   * ids, what a rule stored as its reason for skipping, and the capture
   * source's name are quotes in it, so an answer to an agent fences each
   * where it stands. The line carries the sentence as a person reads it.
   */
  type Line = Coverage['questions'][number];
  const because = (line: Line, why: Sentence): Line => ({ ...line, why: asSaid(why) });
  const rules = (names: readonly string[]): Sentence => joined(names.map((n) => say`${bare('rule_name', n)}`), ', ');
  // A reason a rule gave while this answer was made is the sentence the rule said; one read from a stored row is a quote.
  const reasons = (texts: readonly string[]): Sentence => joined(texts.map((t) => saidOr('skip_reason', t)), '; ');
  const fields = (names: readonly string[]): Sentence => joined(names.map((n) => say`${bare('evidence', n)}`), ' and ');
  const inputs = {} as Record<Need, boolean>;
  const seen = new Set<Need>(present ?? []);
  if (!present) for (const r of ruleResults) for (const n of r.saw ?? []) seen.add(n);
  for (const n of NEEDS) inputs[n] = seen.has(n);

  const questions: Coverage['questions'] = [];
  for (const id of RULE_QUESTION_IDS) {
    const rows = ruleResults.filter((r) => r.question === id);
    if (rows.length === 0) {
      questions.push(because({ id, status: 'not_applicable' }, say`no rule that answers this question ran in the selected bundles`));
      continue;
    }
    const evaluated = rows.filter((r) => !r.skipped).length;
    if (evaluated > 0) {
      // "judged" used to mean "at least one rule ran". With the counts a
      // reader can see 1 of 3, and the sentence names what the others lacked.
      const lacking = [...new Set(rows.filter((r) => r.skipped).map((r) => r.skipReason ?? r.skipClass ?? 'skipped'))];
      const judged: Line = { id, status: 'judged', evaluated, of: rows.length };
      // The reasons follow a colon, as they do after `not supplied`: wrapped in brackets, a reason that ends in its own bracket closed twice.
      questions.push(evaluated < rows.length ? because(judged, say`partial: ${rows.length - evaluated} of ${rows.length} rules skipped: ${reasons(lacking)}`) : judged);
      continue;
    }
    const defeated = rows.filter((r) => r.skipClass === 'defeated').map((r) => r.ruleName);
    const broken = rows.filter((r) => r.skipClass === 'config_invalid').map((r) => r.ruleName);
    if (defeated.length > 0) {
      questions.push(because({ id, status: 'unjudged' }, say`defeated: ${rules(defeated)} could not judge this output (${own(defeatedBy(rows))})`));
      continue;
    }
    if (broken.length > 0) {
      questions.push(because({ id, status: 'unjudged' }, say`config_invalid: ${rules(broken)} has a broken definition`));
      continue;
    }
    if (observedNoToolCalls(evidence) && rows.every((r) => r.skipClass === 'not_applicable' && (r.saw ?? []).includes('tool_calls'))) {
      questions.push(because({ id, status: 'not_applicable' }, say`no tool was called: ${captureSaid(evidence?.capture)} records every tool call and recorded none`));
      continue;
    }
    // What the rules lacked is a field the capture source promised: the record is incomplete, which is not the agent's to send.
    const hole = brokenOf(evidence).filter((f) => rows.some((r) => (r.lacked ?? []).includes(f)));
    if (hole.length > 0) {
      questions.push(
        because(
          { id, status: 'unjudged' },
          say`the record is incomplete: ${captureSaid(evidence?.capture)} declares it records ${fields(hole)} in full, and this trace does not carry ${hole.length === 1 ? say`it` : say`them`}`,
        ),
      );
      continue;
    }
    const missing = new Set<string>();
    for (const r of rows) {
      const saw = new Set(r.saw ?? []);
      // The rule's needs are not on the result; what it lacked is what its
      // skip reason names. Prefer the structured form when the stamp gave
      // us `saw`: anything in NEEDS the call did not carry and this rule's
      // family is known to read. Fall back to the skip reason text.
      if (r.skipReason) missing.add(r.skipReason);
      else for (const n of NEEDS) if (!saw.has(n) && !seen.has(n)) missing.add(n);
    }
    questions.push(because({ id, status: 'unjudged' }, say`not supplied: ${reasons([...missing])}`));
  }
  return { inputs, questions };
}

/** The critical rules that skipped — derived from the stamped flags on every read, never a column. */
export function deriveCriticalSkipped(ruleResults: readonly EvalRuleResult[]): string[] | undefined {
  if (!ruleResults.some((r) => r.critical !== undefined)) return undefined;
  const names = ruleResults.filter((r) => r.skipped && r.critical).map((r) => r.ruleName);
  return names.length > 0 ? names : undefined;
}

/**
 * sha256 over the rules that ran — name, definition version, kind, effective
 * criticality, weight, and for a rule the deployment supplied the hash of
 * its content — so two evaluations under the same ruleset hash the same,
 * and two under different rules do not.
 *
 * The content hash is appended only where a rule carries one (a deployed or
 * inline rule, a plugin): a ruleset of built-in rules hashes exactly as it
 * did. Without it the hash named a custom rule by its name alone, and a rule
 * replaced by one that checks nothing kept the fingerprint of the rule it
 * replaced.
 *
 * A rule the deployment set to report only (eval.advisoryRules) is marked,
 * and only then: the same rules with one of them taken out of the verdict
 * are a different ruleset, and a ruleset with none marked hashes as it did.
 */
export function rulesetHash(rules: readonly EvalRule[], resolve: (rule: EvalRule) => EffectiveCriticality, judge?: string): string {
  const rows = rules
    .map((r) => {
      const effective = resolve(r);
      return [r.name, r.version ?? 0, r.kind ?? '', effective.critical ? 1 : 0, r.weight, ...(r.contentHash !== undefined ? [r.contentHash] : []), ...(effective.advisory === true ? ['advisory'] : [])] as const;
    })
    .sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0));
  /*
   * A relevance judge changes what answers_the_ask decides (#649), so a
   * ruleset with one is a different ruleset. Appended only when present:
   * every hash computed without a judge stays exactly what it was.
   */
  const payload = judge === undefined ? rows : [...rows, ['judge', judge]];
  return createHash('sha256').update(JSON.stringify(payload)).digest('hex').slice(0, 16);
}

/** The part of a release's version that can change a verdict: a patch, by this project's versioning rule, changes none (VERSIONING.md). */
export const minorOf = (version: string): string => version.split('.').slice(0, 2).join('.');

/**
 * Whether two verdicts, or a verdict and what is in force, were reached
 * alike: by the same rules, read by the same settings and the same labels, in
 * the same minor version of Iris. A verdict reached so under what is in force
 * is CURRENT. evaluate_runs scores a trace again where its verdict is not, and
 * makes the checks a verdict was left without only where it is; compare_runs
 * compares two runs only where they were judged alike.
 */
export function judgedAlike(a: { readonly [K in keyof JudgedUnder]: string | null }, b: JudgedUnder): boolean {
  return a.rulesetHash === b.rulesetHash && a.configHash === b.configHash && a.engineVersion !== null && minorOf(a.engineVersion) === minorOf(b.engineVersion);
}

/** The composer settings that decide a verdict, as the configuration hash reads them. */
export interface ComposerSettings {
  defaultsGate: boolean;
  falsePassCost: number;
  onCriticalSkipped: string;
  requiredEvidence: readonly string[];
  prior: number;
  priorSource: string;
  priorMode: string;
}

/** What the composer does when a deployment sets nothing (compose.ts, DEFAULT_COMPOSE; risk.ts). Restated here so this module imports neither. */
const SHIPPED_COMPOSER: ComposerSettings = {
  defaultsGate: false,
  falsePassCost: 1,
  onCriticalSkipped: 'unknown',
  requiredEvidence: [],
  prior: 0.5,
  priorSource: 'default',
  priorMode: 'per-output',
};

/** The composer settings that differ from the shipped ones, keys in a fixed order; empty at the defaults. */
function composerMoved(c: ComposerSettings): Record<string, unknown> {
  const moved: Record<string, unknown> = {};
  if (c.defaultsGate !== SHIPPED_COMPOSER.defaultsGate) moved.defaultsGate = c.defaultsGate;
  if (c.falsePassCost !== SHIPPED_COMPOSER.falsePassCost) moved.falsePassCost = c.falsePassCost;
  if (c.onCriticalSkipped !== SHIPPED_COMPOSER.onCriticalSkipped) moved.onCriticalSkipped = c.onCriticalSkipped;
  if (c.requiredEvidence.length > 0) moved.requiredEvidence = [...c.requiredEvidence].sort();
  // The prior in force when it is not the shipped one: set in config. (0.14.0 through 0.21.0 also put one estimated from the deployment's labels here.)
  if (c.priorSource !== SHIPPED_COMPOSER.priorSource || c.prior !== SHIPPED_COMPOSER.prior) {
    moved.prior = c.prior;
    moved.priorSource = c.priorSource;
  }
  if (c.priorMode !== SHIPPED_COMPOSER.priorMode) moved.priorMode = c.priorMode;
  return moved;
}

/**
 * sha256 over the evaluation configuration that shapes a verdict.
 *
 * `composer` carries the settings that decide a verdict without touching a
 * rule: whether a shipped threshold gates, the loss ratio, what a critical
 * check that could not answer does, the evidence required, the prior. They
 * were not in the hash, so the same output could pass and fail under one
 * fingerprint, and compare_runs called two runs comparable when the only
 * difference between them was the setting that flipped their verdicts.
 * They are appended only where they differ from the shipped ones: a
 * deployment that set none of them hashes exactly as it did.
 *
 * `localLabels` carries the labels in force: each rule whose fires are
 * weighed by the deployment's own labels, with the counts that weigh them.
 * A fire weighed at 2 right of 20 and one weighed at 20 right of 20 are two
 * verdicts, so they are two configurations. Through 0.21.0 labels reached
 * the hash only through the prior estimated from them, which moved with
 * the labelled rule's fire rate and not with a label that left its
 * precision where it was: the hash changed as traffic arrived, and stood
 * still while what a fire was worth changed. Appended only when there are
 * any: a deployment with no labels in force hashes exactly as it did.
 */
export function configHash(config: {
  threshold: number;
  ruleThresholds?: Record<string, unknown>;
  criticalRules?: readonly string[];
  nonCriticalRules?: readonly string[];
  advisoryRules?: readonly string[];
  judge?: string;
  composer?: ComposerSettings;
  localLabels?: ReadonlyArray<{ rule: string; right: number; wrong: number }>;
  validateToolArguments?: boolean;
}): string {
  const moved = config.composer ? composerMoved(config.composer) : {};
  const stable = JSON.stringify({
    threshold: config.threshold,
    ruleThresholds: Object.fromEntries(Object.entries(config.ruleThresholds ?? {}).sort(([a], [b]) => (a < b ? -1 : 1))),
    criticalRules: [...(config.criticalRules ?? [])].sort(),
    nonCriticalRules: [...(config.nonCriticalRules ?? [])].sort(),
    // The rules set to report only, when there are any; absent keeps every hash computed without the key as it was.
    ...((config.advisoryRules?.length ?? 0) > 0 ? { advisoryRules: [...config.advisoryRules!].sort() } : {}),
    // The relevance judge in force, when there is one; absent keeps every judge-less hash as it was.
    ...(config.judge !== undefined ? { judge: config.judge } : {}),
    ...(Object.keys(moved).length > 0 ? { composer: moved } : {}),
    // The labels in force, in rule order, when there are any; absent keeps every hash computed without labels as it was.
    ...((config.localLabels?.length ?? 0) > 0
      ? { localLabels: config.localLabels!.map((l) => [l.rule, l.right, l.wrong] as const).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)) }
      : {}),
    // The argument check, when the deployment turned it off; absent keeps every other hash as it was.
    ...(config.validateToolArguments === false ? { validateToolArguments: false } : {}),
  });
  return createHash('sha256').update(stable).digest('hex').slice(0, 16);
}

export function buildProvenance(input: {
  irisVersion: string;
  rulesetHash: string;
  configHash: string;
  threshold: number;
  ruleThresholds?: Record<string, unknown>;
  toolsHash?: string;
  composer?: Provenance['composer'];
  evidence?: Provenance['evidence'];
  supersedes?: string;
  narrowed?: Provenance['narrowed'];
  judgedAt: string;
}): Provenance {
  return {
    irisVersion: input.irisVersion,
    rulesetHash: input.rulesetHash,
    configHash: input.configHash,
    thresholds: { default: input.threshold, ...(input.ruleThresholds ? { perRule: input.ruleThresholds } : {}) },
    ...(input.toolsHash !== undefined ? { toolsHash: input.toolsHash } : {}),
    ...(input.composer !== undefined ? { composer: input.composer } : {}),
    ...(input.evidence !== undefined ? { evidence: input.evidence } : {}),
    ...(input.supersedes !== undefined ? { supersedes: input.supersedes } : {}),
    ...(input.narrowed?.length ? { narrowed: input.narrowed } : {}),
    corpusVersion: publishedProvenance().corpusVersion,
    judgedAt: input.judgedAt,
  };
}
