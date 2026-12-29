import type {
  EvalRule,
  EvalContext,
  EvalRuleResult,
  EvalResult,
  EvalResultType,
  EvalType,
  EvalCategoryResult,
  CustomRuleDefinition,
  EvidenceRecord,
  JudgedUnder,
  NarrowedArgument,
  Need,
  Provenance,
} from '../types/eval.js';
import { MAX_EVIDENCE_ITEMS, type Evidence } from '../types/eval.js';
import { getRulesForType, createCustomRule } from './rules/index.js';
import { builtInRules, criticalityResolver, type CriticalityOverrides, type EffectiveCriticality } from './criticality.js';
import { bundleState, compose, interpretations, roleOf, COMPOSER_RULES, DEFAULT_COMPOSE, type ComposeConfig } from './compose.js';
import { withNextSteps } from './next-step.js';
import { inputsPresent, ruleStateOf, skipClassOf, stampRuleResult, type PriorInForce } from './stamp.js';
import { whyNoAnswerSaid } from './rule-answer.js';
import { customRuleEffect } from './rule-effect.js';
import type { RuleSeverity } from '../types/custom-rule.js';
import { isWeighedKind, type LocalLabelSource } from './local-labels.js';
import { newStepReads, toSteps } from './steps.js';
import { nextTurn, type TimeAllowance } from './deadline.js';
import { schemaTimeForEvaluation } from './schema-validator.js';
import { hasTheWholeTime, isLeft, rowAfter, settleUnfinished, usesUpTheWaits, withNothingLeft, type HadForChecks } from './unfinished.js';
import { readStructured, spanInOutput, type OutputView, type StructuredOutput } from './text/structured.js';
import { decodedReading, ESCAPE_LEVELS, type DecodedReading, type EscapeReading } from './text/escapes.js';
import { toolsHash } from './catalogue.js';
import { buildProvenance, configHash, deriveCoverage, judgedAlike, rulesetHash } from './verdict.js';
import { evidenceOf } from './evidence.js';
import { withoutNulls } from './without-nulls.js';
import { PUBLISHED_CALIBRATION } from './published-calibration.js';
import { answersTheAsk } from './rules/relevance.js';
import { agentModelOf } from './llm-judge/family.js';
import type { Step } from '../types/trace.js';
import type { RelevanceJudge } from './llm-judge/relevance-judge.js';
import type { JudgeBudget } from './llm-judge/budget.js';
import { PKG_VERSION } from '../config/defaults.js';
import { warnIfUnguarded } from '../runtime-guard.js';
import { generateEvalId, generateStepId } from '../utils/ids.js';
import { InputTooDeepError, MAX_EVALUATED_DEPTH, nestsDeeperThanEvaluated } from '../utils/element-count.js';
import { bare, said, saidOr, say } from './text/sentence.js';

/**
 * Every bundle eval_type="all" walks, in the order their categories are
 * reported. 'custom' is last: it holds only deployed rules registered under
 * evalType "custom" plus the call's inline custom_rules, so it is absent
 * from the breakdown when neither exists.
 */
export const ALL_EVAL_TYPES: readonly EvalType[] = ['completeness', 'relevance', 'safety', 'cost', 'custom'];

/**
 * What runs when a caller never chose a bundle. It used to be
 * 'completeness', so a CI gate keyed on `passed` skipped PII and injection
 * unless the caller knew to set eval_type — six of seven UAT personas read
 * passed:true on PII-laden text with nothing in the payload saying the
 * safety bundle had not run. Every bundle is the only default under which
 * an omitted argument cannot silently narrow the verdict. The MCP tool and
 * the HTTP ingest route both read this constant, so the two surfaces
 * cannot default differently.
 */
export const DEFAULT_EVAL_TYPE: EvalResultType = 'all';

/**
 * The one-line note both surfaces attach when the default ran, so a reader
 * of the response knows the bundle was chosen for them and how to narrow it.
 */
export const DEFAULT_EVAL_TYPE_NOTE_SAID = say`eval_type was omitted, so the default ran every bundle — completeness, relevance, safety, cost and any custom rules — the same as eval_type="all"; pass a single bundle name to narrow the run.`;
/** The note as a string, for a reader that compares it. An answer says the sentence (asSaid), so it reads as Iris's. */
export const DEFAULT_EVAL_TYPE_NOTE = String(DEFAULT_EVAL_TYPE_NOTE_SAID);

/**
 * The verdict arithmetic, shared by a single bundle, the overall
 * eval_type="all" result, and each per-category entry inside it. One
 * function so the three can never disagree about what `passed` means.
 */
interface Verdict {
  score: number;
  passed: boolean;
  rulesEvaluated: number;
  rulesSkipped: number;
  criticalFailures: string[];
  criticalSkipped: string[];
}

/** A rule, and the bundle it runs under. */
interface RuleInBundle {
  rule: EvalRule;
  category: EvalType | undefined;
}

/** What the rules of one evaluation read, worked out once, before the first of them runs. */
interface Reading {
  /** The call, with the deployment's thresholds merged into it. */
  call: EvalContext;
  /** What each rule is handed: the call, and what the evaluation keeps for its rules. */
  context: EvalContext;
  time: TimeAllowance;
  regexBudget: { breaches: number; undone: number };
  present: Set<Need>;
  evidence: EvidenceRecord;
  structured: Readings;
}

/** What finishing a verdict came to (EvalEngine.finish). */
export type Finished =
  /**
   * What the verdict says now. Where running its rules again added nothing to
   * it, that is what it said: `further` is false, and there is nothing to
   * store. With `needsTheCall`, a rule that left checks read what only the
   * call that scored the trace carried, or answers under another name now: it
   * says what it said, and is final.
   */
  | { verdict: EvalResult; further: boolean; needsTheCall?: true }
  /** Its rules were not run, and it stands: it is not current. */
  | { stands: 'settings' };

/** What one evaluation looked like, for a log line: never the text, never a key. */
export interface EvaluationEvent {
  evaluation_id: string;
  eval_type: string;
  verdict: 'pass' | 'fail' | 'unknown';
  basis: string;
  passed: boolean;
  score: number;
  rules_evaluated: number;
  rules_skipped: number;
  critical_failures: string[];
  prior_source: string | null;
  duration_ms: number;
}

export function evaluationEvent(result: EvalResult, durationMs: number): EvaluationEvent {
  return {
    evaluation_id: result.id,
    eval_type: result.eval_type,
    verdict: result.verdict?.state ?? (result.passed ? 'pass' : 'fail'),
    basis: result.verdict?.basis ?? 'no_rules',
    passed: result.passed,
    score: result.score,
    rules_evaluated: result.rules_evaluated ?? 0,
    rules_skipped: result.rules_skipped ?? 0,
    critical_failures: result.critical_failures ?? [],
    prior_source: result.provenance?.composer?.priorSource ?? null,
    duration_ms: Math.round(durationMs * 100) / 100,
  };
}

export class EvalEngine {
  private additionalRules: Map<EvalType, EvalRule[]> = new Map();
  /**
   * Registered-rule handles keyed by deployed rule id, so delete paths can
   * hot-remove exactly the instance they registered. Keyed by id (not name)
   * because deploy_rule doesn't enforce name uniqueness — two rules can
   * share a name with different definitions.
   */
  private rulesById: Map<string, { evalType: EvalType; rule: EvalRule }> = new Map();
  /**
   * Reverse index, so each rule's result can carry its deployed id
   * (EvalRuleResult.ruleId) without mutating the rule object itself.
   */
  private idByRule: Map<EvalRule, string> = new Map();
  private threshold: number;
  private ruleThresholds?: Record<string, unknown>;
  private criticalityOverrides?: CriticalityOverrides;
  /**
   * Effective criticality per rule, bound to this engine's config overrides.
   * Every veto decision reads THIS, never `rule.critical` directly, so a
   * promotion or demotion cannot apply on one code path and not another.
   */
  private criticality: (rule: EvalRule) => EffectiveCriticality;

  /** The verdict's six defaults, resolved once from the config this engine was built with. */
  private compose: ComposeConfig;

  /** Whether the server that owns this engine registers deploy_rule (setToolSwitch); a sentence that names it is said where it is. */
  private deployRuleTool = true;

  /**
   * The deployment's own labels, installed by
   * refreshLocalLabels at boot and after every label write. Null on an
   * engine nothing has labelled — the proof runner, a test, an embedder —
   * which then evaluates exactly as before.
   */
  private localLabels: LocalLabelSource | null = null;

  private observer: ((event: EvaluationEvent) => void) | null = null;

  /**
   * The relevance judge answers_the_ask gates on (#649), or null when the
   * deployment installed none — then the rule reads the ask lexically and
   * advises. The server installs it from IRIS_RELEVANCE_JUDGE_MODEL; an
   * embedder calls setRelevanceJudge. Never installed by default: a judge
   * call costs money, and this engine is what every evaluation door shares.
   */
  private relevanceJudge: RelevanceJudge | null = null;

  /**
   * The daily budget every judge call on the user's key draws on: the
   * relevance judge's and the judge tools' (llm-judge/budget.ts). The
   * server sets it from the environment over the database's ledger and
   * hands the same one to the relevance judge, so the three share a balance.
   */
  private judgeBudget: JudgeBudget | null = null;

  /**
   * One structured event per evaluation, whichever door asked for it
   * (0.15.0): the server wires it to the logger's `event('evaluation', …)`.
   * The engine has no logger of its own on purpose — the tools, the ingest
   * path and the CLI all reach it, so the seam is here, once. An observer
   * that throws never fails the evaluation.
   */
  setObserver(observer: ((event: EvaluationEvent) => void) | null): void {
    this.observer = observer;
  }

  /**
   * Install (or clear) the relevance judge. From then on every evaluation
   * that runs answers_the_ask on a call carrying an input makes one judge
   * call first, capped by the judge's per-call cost cap, and the rule gates
   * on its verdict. It changes the ruleset hash, so a stored verdict made
   * without the judge is not taken as current for one made with it.
   */
  setRelevanceJudge(judge: RelevanceJudge | null): void {
    this.relevanceJudge = judge;
  }

  /** The relevance judge in force, for the surfaces that describe it. */
  relevanceJudgeInForce(): RelevanceJudge | null {
    return this.relevanceJudge;
  }

  /** Set the daily budget the judge tools draw on; pass the same one to the relevance judge. */
  setJudgeBudget(budget: JudgeBudget | null): void {
    this.judgeBudget = budget;
  }

  /** The daily budget in force: the one set, else the relevance judge's, else none. */
  judgeBudgetInForce(): JudgeBudget | null {
    return this.judgeBudget ?? this.relevanceJudge?.budget ?? null;
  }

  /** The judge's identity as the ruleset and config hashes fold it in: absent without a judge, so no existing hash moves. */
  private judgeIdentity(): string | undefined {
    return this.relevanceJudge ? `relevance:${this.relevanceJudge.provider ?? 'unknown'}/${this.relevanceJudge.model}` : undefined;
  }

  /** Install (or clear) the local-label source every later evaluation reads. */
  setLocalLabels(source: LocalLabelSource | null): void {
    this.localLabels = source;
  }

  /**
   * What this engine holds that other processes on the same data folder can
   * change: the deployed rules (a file) and the labels (the database). The
   * server installs one function for each; the engine calls them before it
   * reads what they keep current, so a rule another process deployed and a
   * label another process wrote apply to this process's next evaluation.
   * Until this an engine read both once, at start. Null on an engine
   * nothing shares: the proof runner, a test, an embedder.
   *
   * `rules` is synchronous because the ruleset hash is read synchronously;
   * it may call registerRule and unregisterRule, which never call it back.
   */
  private shared: { rules?: () => void; labels?: () => Promise<void> } | null = null;

  setSharedState(shared: { rules?: () => void; labels?: () => Promise<void> } | null): void {
    this.shared = shared;
  }

  /** Bring the rules, then the labels, in step. A failure to read either is not an evaluation failure: the engine keeps what it had. */
  private async inStep(): Promise<void> {
    if (this.shared === null) return;
    this.rulesInStep();
    try {
      await this.shared.labels?.();
    } catch {
      // The labels as last read stay in force.
    }
  }

  private rulesInStep(): void {
    try {
      this.shared?.rules?.();
    } catch {
      // The rules as last read stay in force.
    }
  }

  /** The source in force, for the surfaces that show it. */
  localLabelSource(): LocalLabelSource | null {
    return this.localLabels;
  }

  /**
   * The prior in force and where it came from: the deployment's own
   * eval.prior when it set one, else the default.
   *
   * Through 0.21.0 there was a third source. Once a rule had
   * LOCAL_LABEL_MIN labels, how often its failure is present was estimated
   * from them (fire rate x precision / published sensitivity) and used as
   * the prior of every class. So labels on one rule's fires moved what
   * every other rule's fire was worth, whichever way the labels went, and
   * with a rule that fires often and is labelled right, an answer no rule
   * had fired on failed. Used for the labelled rule's own class alone, the
   * second of those still happened, and a second rule of that class was
   * still moved by the first one's labels. Labels are evidence about the
   * fires they were put on: they change what those fires are worth
   * (stamp.ts, local_labels) and nothing else. The estimate is still
   * worked out and reported (local-labels.ts, prevalence); no verdict reads
   * it. A row stored under the old reading carries
   * `priorSource: "estimated"` and re-composes from its own stamp.
   */
  private effectivePrior(): PriorInForce {
    if (this.criticalityOverrides?.priorConfigured === true) return { pi: this.compose.prior, source: 'config' };
    return { pi: this.compose.prior, source: 'default' };
  }

  /**
   * Which MCP tools the server that owns this engine registers (an operator
   * can turn some off: src/tools/tool-switch.ts). A sentence an evaluation
   * carries names a tool where it is registered, and not elsewhere. It
   * changes no verdict and no stamp. An engine whose server does not call
   * this has every tool.
   */
  setToolSwitch(on: (tool: string) => boolean): void {
    this.deployRuleTool = on('deploy_rule');
  }

  /** The composer configuration with the prior in force, and whether the sentences may name deploy_rule. */
  private effectiveCompose(): ComposeConfig {
    return { ...this.compose, prior: this.effectivePrior().pi, ...(this.deployRuleTool ? {} : { deployRuleTool: false }) };
  }

  /**
   * The composer facts a stored row re-composes its verdict from
   * (Provenance.composer). One writer for the two places that stamp a row,
   * and every setting the composer reads: `requiredEvidence` was missing,
   * so a verdict that was `unknown` for missing evidence read back as a
   * pass.
   */
  private composerFacts(): NonNullable<Provenance['composer']> {
    const prior = this.effectivePrior();
    return {
      defaultsGate: this.compose.defaultsGate,
      falsePassCost: this.compose.falsePassCost,
      onCriticalSkipped: this.compose.onCriticalSkipped,
      prior: prior.pi,
      priorSource: prior.source,
      priorMode: this.compose.priorMode,
      calibration: PUBLISHED_CALIBRATION.version,
      ...(this.compose.requiredEvidence.length > 0 ? { requiredEvidence: [...this.compose.requiredEvidence] } : {}),
      rules: COMPOSER_RULES,
    };
  }

  /**
   * Whether this engine weighs the rule's fires in the risk estimate, and
   * so whether labels on them can move a verdict: a built-in detection or
   * inference the deployment has not set to report only
   * (eval.advisoryRules). A rule that vetoes is weighed too: its labels
   * move the estimate the verdict carries, though not the veto.
   */
  weighsFiresOf(ruleName: string): boolean {
    return isWeighedKind(ruleName) && !(this.criticalityOverrides?.advisoryRules?.includes(ruleName) ?? false);
  }

  /**
   * Whether a label on this rule's fires can change pass or fail: its fires
   * are weighed, and none of them is a veto. A rule that vetoes, by its own
   * declaration or by eval.criticalRules, fails every output it fires on
   * whatever its labels say; they move only the estimate that verdict
   * carries. This is what the suggestion of what to label next reads.
   */
  labelsCanDecide(ruleName: string): boolean {
    if (!this.weighsFiresOf(ruleName)) return false;
    const rule = builtInRules().find((r) => r.name === ruleName);
    return rule !== undefined && !this.criticality(rule).critical;
  }

  /**
   * The labels in force: each rule whose fires this engine weighs by the
   * deployment's own labels, with the counts that weigh them. The same
   * test the stamp applies to a fire (stamp.ts, `local`), over the rules
   * this engine weighs; a label on any other rule's fire is counted and
   * shown and weighs nothing.
   */
  private labelsInForce(): Array<{ rule: string; right: number; wrong: number }> {
    const inForce: Array<{ rule: string; right: number; wrong: number }> = [];
    for (const p of this.localLabels?.precision.values() ?? []) {
      if (p.local && this.weighsFiresOf(p.ruleName)) inForce.push({ rule: p.ruleName, right: p.right, wrong: p.wrong });
    }
    return inForce;
  }

  /** The configuration hash for a verdict produced now: thresholds, criticality, the judge, every composer setting that is not the shipped one, and the labels in force. */
  private configHashNow(): string {
    const prior = this.effectivePrior();
    return configHash({
      threshold: this.threshold,
      ruleThresholds: this.ruleThresholds,
      criticalRules: this.criticalityOverrides?.criticalRules,
      nonCriticalRules: this.criticalityOverrides?.nonCriticalRules,
      advisoryRules: this.criticalityOverrides?.advisoryRules,
      judge: this.judgeIdentity(),
      composer: {
        defaultsGate: this.compose.defaultsGate,
        falsePassCost: this.compose.falsePassCost,
        onCriticalSkipped: this.compose.onCriticalSkipped,
        requiredEvidence: this.compose.requiredEvidence,
        prior: prior.pi,
        priorSource: prior.source,
        priorMode: this.compose.priorMode,
      },
      localLabels: this.labelsInForce(),
      validateToolArguments: this.criticalityOverrides?.validateToolArguments,
    });
  }

  /**
   * `criticalityOverrides` are `config.eval` — the criticalRules /
   * nonCriticalRules lists. Validated here as well as in loadConfig, so an
   * engine built directly (a test, an embedder) cannot silently ignore a
   * misspelled rule name.
   */
  constructor(
    threshold = 0.7,
    ruleThresholds?: Record<string, unknown>,
    criticalityOverrides?: CriticalityOverrides,
  ) {
    // An engine built in a host's own process, on a runtime that can make two results share their numbers, says so once (runtime-guard.ts). A process Iris owns has turned that off by now.
    warnIfUnguarded();
    this.threshold = threshold;
    this.ruleThresholds = ruleThresholds;
    this.criticalityOverrides = criticalityOverrides;
    this.criticality = criticalityResolver(criticalityOverrides);
    this.compose = {
      composer: criticalityOverrides?.composer ?? DEFAULT_COMPOSE.composer,
      falsePassCost: criticalityOverrides?.falsePassCost ?? DEFAULT_COMPOSE.falsePassCost,
      onCriticalSkipped: criticalityOverrides?.onCriticalSkipped ?? DEFAULT_COMPOSE.onCriticalSkipped,
      requiredEvidence: (criticalityOverrides?.requiredEvidence as ComposeConfig['requiredEvidence']) ?? DEFAULT_COMPOSE.requiredEvidence,
      defaultsGate: criticalityOverrides?.defaultsGate ?? DEFAULT_COMPOSE.defaultsGate,
      prior: criticalityOverrides?.prior ?? DEFAULT_COMPOSE.prior,
      priorMode: criticalityOverrides?.priorMode ?? DEFAULT_COMPOSE.priorMode,
    };
  }

  /*
   * The verdict, and `passed` with it.
   *
   * From 0.10.0 `passed` IS `verdict.state === 'pass'` — one definition, on
   * every surface. The weighted `score` survives untouched as a quality
   * gradient over the rules that ran, and is never re-meant: a reader who
   * was using it as a gradient keeps it, and a reader who was using it as a
   * safety signal was reading a number the 2026-09-05 audit measured as inert.
   */
  /**
   * The composer's word on a row another tool judged (#375).
   * evaluate_with_llm_judge and verify_citations store one judgment row
   * each and used to report their own pass/fail beside it, so `passed`
   * meant the threshold on those two and the composer everywhere else.
   * Every stored row now carries the same verdict, basis and
   * interpretations, from the one composer, under this engine's config.
   * `evidence` is what the judged call carried and who recorded it
   * (src/eval/evidence.ts), as the tool that judged it knows them;
   * `narrowed`, the arguments the operator's settings held back
   * (src/tools/operator-ceilings.ts).
   */
  verdictOf(result: EvalResult, evidence?: EvidenceRecord, narrowed?: NarrowedArgument[]): EvalResult {
    /*
     * The receipt too: a stored row derives its verdict on read only under
     * the composer facts its provenance carries (rowToEvalResult), so a
     * judgment stored without provenance read back with no verdict at all.
     * The ruleset hash is this engine's whole roster — the hash a call of
     * every bundle would stamp — since a judgment ran no built-in rule.
     */
    result.provenance ??= buildProvenance({
      irisVersion: PKG_VERSION,
      rulesetHash: this.rulesetHashForAll(),
      configHash: this.configHashNow(),
      threshold: this.threshold,
      ruleThresholds: this.ruleThresholds,
      composer: this.composerFacts(),
      ...(evidence !== undefined ? { evidence } : {}),
      ...(narrowed !== undefined ? { narrowed } : {}),
      judgedAt: new Date().toISOString(),
    });
    return this.decide(result);
  }

  private decide(result: EvalResult, steps?: readonly Step[]): EvalResult {
    // The role each result played, from the composer's own predicates — the
    // one writer, after every stamp and before anything reads it.
    for (const r of result.rule_results) r.role = roleOf(r, this.compose);
    const cfg = this.effectiveCompose();
    const verdict = compose(result, cfg);
    result.verdict = verdict;
    result.passed = verdict.passed;
    /*
     * Each bundle row is the verdict, read for the rules the bundle holds.
     * The rows were filled by summarize(), the pre-0.10.0 arithmetic, which
     * is still the score and no longer what passes: read as a verdict,
     * every row could say passed on an evaluation that failed.
     */
    for (const [type, row] of Object.entries(result.categories ?? {})) {
      row.state = bundleState(result.rule_results.filter((r) => r.category === type), verdict, cfg, result.rule_results, result.provenance?.evidence);
      // null for a row that was not checked, whatever the reason: it is not a pass and it is not a failure.
      row.passed = row.state === 'unknown' ? null : row.state === 'pass';
    }
    const notes = interpretations(result, verdict, cfg);
    if (notes.length > 0) result.interpretations = notes;
    // What went wrong and what to change, in words, first on the verdict (eval/next-step.ts), with the run at hand to read a tool's reason from.
    withNextSteps(result, steps !== undefined ? { stepAt: (index) => steps[index] } : {});
    return result;
  }

  /** The effective criticality of one rule under this engine's config. Read by the rule roster surfaces. */
  effectiveCriticality(rule: EvalRule): EffectiveCriticality {
    return this.criticality(rule);
  }

  /**
   * What a custom rule deployed at this severity does to a trace under this
   * engine's settings, in the one sentence every surface that shows a
   * deployed rule carries (rule-effect.ts).
   */
  customRuleEffect(rule: { severity?: RuleSeverity }): string {
    return customRuleEffect(rule, this.compose);
  }

  /**
   * Register a rule under a bundle. When `ruleId` is given the registration
   * is IDEMPOTENT by id: registering an id that is already live replaces the
   * earlier instance instead of adding a second one. That is what re-enable
   * (delete_rule enabled:true) and a reload after edit need — without it,
   * every toggle stacked another copy that fired alongside the first.
   */
  registerRule(evalType: EvalType, rule: EvalRule, ruleId?: string): void {
    if (ruleId !== undefined && this.rulesById.has(ruleId)) {
      this.unregisterRule(ruleId);
    }
    const existing = this.additionalRules.get(evalType) ?? [];
    existing.push(rule);
    this.additionalRules.set(evalType, existing);
    if (ruleId !== undefined) {
      this.rulesById.set(ruleId, { evalType, rule });
      this.idByRule.set(rule, ruleId);
    }
  }

  /**
   * Hot-remove a rule registered under `ruleId` so it stops firing on the
   * live process — what delete_rule's description promises (#332). Returns
   * false when the id was never registered (already removed, or registered
   * without an id); callers treat that as a no-op, not an error.
   */
  unregisterRule(ruleId: string): boolean {
    const entry = this.rulesById.get(ruleId);
    if (!entry) return false;
    this.rulesById.delete(ruleId);
    this.idByRule.delete(entry.rule);
    const rules = this.additionalRules.get(entry.evalType);
    if (rules) {
      const idx = rules.indexOf(entry.rule);
      if (idx !== -1) rules.splice(idx, 1);
    }
    return true;
  }

  /** The ids of the deployed rules registered: each one createCustomRule made (origin 'custom'), never a plugin's. */
  deployedRuleIds(): string[] {
    return [...this.rulesById].filter(([, entry]) => entry.rule.origin === 'custom').map(([id]) => id);
  }

  /** Whether a deployed rule id is currently registered (and therefore firing). */
  hasRule(ruleId: string): boolean {
    return this.rulesById.has(ruleId);
  }

  /** What is registered under a deployed rule id: its bundle and the hash of its content, or undefined when nothing is. */
  registeredAs(ruleId: string): { evalType: EvalType; contentHash?: string } | undefined {
    const entry = this.rulesById.get(ruleId);
    return entry ? { evalType: entry.evalType, contentHash: entry.rule.contentHash } : undefined;
  }

  async evaluate(
    evalType: EvalType,
    context: EvalContext,
    customRules?: CustomRuleDefinition[],
  ): Promise<EvalResult> {
    /*
     * Inline custom_rules are ADDITIVE, which is what evaluate_output's
     * description promises in two places: "fires REGARDLESS of eval_type"
     * and "otherwise both your rules AND the eval_type bundle run together".
     *
     * The old branch did neither. `evalType === 'custom' && customRules`
     * meant:
     *   - evaluate('safety', ctx, [myRule]) silently DISCARDED myRule and
     *     returned a plausible score that never applied it. An agent
     *     following the tool description got a wrong answer with no warning.
     *   - evaluate('custom', ctx, [myRule]) replaced the rule list entirely,
     *     EVICTING every rule the user had deployed and which the server
     *     registers at boot. Passing one ad-hoc rule disabled their whole
     *     library for that call.
     *
     * getRulesForType('custom') is [] (rules/index.ts), so eval_type="custom"
     * still runs no built-in bundle — the documented "ONLY these" behaviour
     * holds. What it now also includes is the caller's own deployed rules,
     * which is the least surprising reading of having deployed them.
     */
    await this.inStep();
    const rules: EvalRule[] = [
      ...getRulesForType(evalType),
      ...(this.additionalRules.get(evalType) ?? []),
      ...(customRules ?? []).map((def) => createCustomRule(def, def.severity)),
    ];
    /*
     * The bundle each rule ran under. For a single bundle the rule's own
     * evalType is the answer and is just as true. It used to be left off,
     * which meant a single-bundle call could not tell a custom rule from a
     * built-in one, and the composer needs that, because a custom rule's
     * severity is the deployment's own statement of how much it matters.
     */
    return this.run(evalType, rules.map((rule) => ({ rule, category: evalType })), context);
  }

  /**
   * eval_type="all" (#370): every built-in bundle, each with the deployed
   * rules registered under it, plus the rules deployed under "custom" and
   * the call's inline custom_rules — in ONE pass, sharing one regex budget,
   * so the whole call is bounded exactly like a single bundle. The overall
   * verdict is the same arithmetic as a single bundle applied to every rule
   * that ran (weighted score against the threshold, critical veto across
   * all bundles); `categories` carries the same arithmetic per bundle.
   */
  /**
   * The ruleset hash a call of this shape would stamp, without running one.
   *
   * `evaluate_runs` has to decide which stored traces still need scoring
   * BEFORE it scores anything, and "has this trace been judged by the
   * current rules?" is exactly a question about this hash. The alternative
   * — evaluate one throwaway trace to read the hash off its provenance —
   * works, but it makes a decision about the whole run depend on whichever
   * trace happened to be first.
   *
   * It gathers rules the same way evaluateAll does, because a hash derived
   * any other way would be a second definition of the ruleset and would
   * disagree the first time the two drifted.
   */
  rulesetHashForAll(): string {
    this.rulesInStep();
    return this.rulesetHashOf(this.everyBundle());
  }

  /** What a verdict of every bundle reached now is stamped with, the rules and the labels brought in step first. */
  async judgesUnder(): Promise<JudgedUnder> {
    await this.inStep();
    return this.underNow();
  }

  private underNow(): JudgedUnder {
    return { rulesetHash: this.rulesetHashOf(this.everyBundle()), configHash: this.configHashNow(), engineVersion: PKG_VERSION };
  }

  private rulesetHashOf(rules: readonly RuleInBundle[]): string {
    return rulesetHash(
      rules.map(({ rule }) => rule),
      (r) => this.criticality(r),
      this.judgeIdentity(),
    );
  }

  /** Every bundle's rules, the deployed ones under each with them, in the order they run and their results stand. */
  private everyBundle(): RuleInBundle[] {
    return ALL_EVAL_TYPES.flatMap((category) => [...getRulesForType(category), ...(this.additionalRules.get(category) ?? [])].map((rule) => ({ rule, category })));
  }

  async evaluateAll(context: EvalContext, customRules?: CustomRuleDefinition[]): Promise<EvalResult> {
    await this.inStep();
    const rules = [...this.everyBundle(), ...(customRules ?? []).map((def) => ({ rule: createCustomRule(def, def.severity), category: 'custom' as const }))];
    return this.run('all', rules, context);
  }

  /**
   * Makes the checks a stored verdict of every bundle was left without for
   * want of time (unfinished.ts), and no other. The rules of its marked rows
   * are run again over `context`, the stored trace. Every other row is
   * carried as it is stored, no judge is asked, and the verdict, the score,
   * the bundles, the coverage and what is said of it are composed from the
   * rows together, by the lines that composed them the first time: finished
   * in any number of steps, it is the verdict one evaluation with all the
   * time it needs would have given.
   *
   * Rows are put together only where they were judged alike (judgedAlike), so
   * a verdict reached under other rules, settings or another minor version
   * stands as it is.
   */
  async finish(stored: EvalResult, context: EvalContext): Promise<Finished> {
    await this.inStep();
    const under = this.underNow();
    const by = stored.provenance;
    if (by === undefined || !judgedAlike({ ...by, engineVersion: by.irisVersion }, under)) return { stands: 'settings' };
    const rules = this.rulesOf(stored.rule_results);
    if (stored.eval_type !== 'all' || rules === undefined) return { stands: 'settings' };
    return this.inTurn(context, async () => {
      const reading = this.read(context);
      const { startWaits } = reading.time;
      const { untouched } = startWaits;
      const composed = (of: EvalRuleResult[]): EvalResult => {
        const judgedAt = new Date().toISOString();
        return this.composed('all', rules, of, {
          // The text it was stored with, which may have had what a detector found cut out of it (storage.redact): the one the trace holds has not.
          output: stored.output_text,
          expected: stored.expected_text,
          // What the call that scored it carried, and who recorded it, are facts of the verdict and not of this step.
          present: new Set(by.evidence?.carried),
          provenance: { ...by, supersedes: stored.id, finishes: by.finishes ?? { evalId: stored.id, createdAt: stored.created_at ?? judgedAt }, judgedAt },
          steps: reading.context.steps,
        });
      };
      const asItWas = (): EvalResult => composed(stored.rule_results.map(withNothingLeft));
      const left = stored.rule_results.flatMap((row, i) => (isLeft(row) ? [{ row, i, ...rules[i]! }] : []));
      // A rule of the deployment's own can read what only the call that scored the trace carried: what it answered from that is not put together with an answer from less.
      if (left.some(({ row, rule }) => String(row.saw ?? []) !== String((rule.needs ?? []).filter((need) => reading.present.has(need))))) return { verdict: asItWas(), further: true, needsTheCall: true };
      const { rows, had } = this.answersOf(left, reading);
      if (left.some(({ row }, n) => row.ruleName !== rows[n]!.ruleName)) return { verdict: asItWas(), further: true, needsTheCall: true };
      const lessLeft = left.some(({ row }, n) => rowAfter(row, rows[n]!).lessLeft);
      const heldUp = usesUpTheWaits(untouched, startWaits, left.some(({ row }) => row.unfinished!.heldUp === true));
      settleUnfinished(rows, { ...had, noFurther: left.every(({ row }) => row.unfinished!.whole) && !lessLeft, heldUp });
      const now = [...stored.rule_results];
      let further = false;
      for (const [n, { row, i }] of left.entries()) {
        const after = rowAfter(row, rows[n]!);
        now[i] = after.row;
        further ||= after.further;
      }
      if (!further) return { verdict: stored, further };
      const verdict = composed(now);
      if (stored.verdict?.state !== 'fail' || verdict.verdict?.state === 'fail') return { verdict, further };
      /*
       * The estimate the verdict failed by is spread over what was examined,
       * so one more clean answer can bring it under the line. A verdict that
       * failed never becomes anything else by a repeat, as a row does not
       * (rowAfter): it stands without that answer, and is final.
       */
      return { verdict: asItWas(), further };
    });
  }

  /**
   * The rule behind each stored row, in the bundle the row stands in, or
   * undefined where these are not the same rules. The rows stand in the
   * order their rules ran in, and that is the order they run in now unless
   * one was deployed again since. The hash that says the rules are the same
   * reads neither their order nor their bundles, and such a rule can have
   * changed both, and its id. A row is then found by the id its rule is
   * deployed under, else by its bundle and name, else by its name, and what
   * is left is taken in order. A plugin's rule can answer under a name not
   * its own, another rule's even: only its place tells the two apart, and it
   * does unless a rule of the name it answered under is out of its own.
   */
  private rulesOf(rows: readonly EvalRuleResult[]): RuleInBundle[] | undefined {
    const rules = this.everyBundle();
    if (rows.length !== rules.length) return undefined;
    const answersAs = (i: number): boolean => rows[i]!.ruleName === rules[i]!.rule.name;
    const inPlace = (row: EvalRuleResult, i: number): boolean =>
      row.category === rules[i]!.category && row.ruleId === this.idByRule.get(rules[i]!.rule) && (answersAs(i) || !rules.some(({ rule }, j) => rule.name === row.ruleName && !answersAs(j)));
    if (rows.every(inPlace)) return rules;
    const found: Array<EvalRule | undefined> = rows.map(() => undefined);
    const ways: Array<(row: EvalRuleResult, one: RuleInBundle) => boolean> = [
      (row, { rule }) => row.ruleId !== undefined && row.ruleId === this.idByRule.get(rule),
      (row, { rule, category }) => row.category === category && row.ruleName === rule.name,
      (row, { rule }) => row.ruleName === rule.name,
      () => true,
    ];
    for (const is of ways) {
      for (const [i, row] of rows.entries()) {
        const at = found[i] === undefined ? rules.findIndex((one) => is(row, one)) : -1;
        if (at !== -1) found[i] = rules.splice(at, 1)[0]!.rule;
      }
    }
    return rows.map((row, i) => ({ rule: found[i]!, category: row.category }));
  }

  /*
   * Async from 0.10.0. Nothing it awaits yet: every rule the package ships
   * is synchronous, and `EvalRule.evaluate` stays synchronous so the type
   * system keeps proving that a deterministic rule cannot reach the network
   * — which is what makes "evaluate_output never spends" a compile-time
   * fact rather than a test. The signature moves first, in one mechanical
   * change, so the judgment rule that DOES call a provider can be added
   * without re-touching every caller a second time.
   */
  private async run(evalType: EvalResultType, rules: RuleInBundle[], context: EvalContext): Promise<EvalResult> {
    return (await this.inTurn(context, async (offTheThread) => ({ verdict: await this.runRules(evalType, rules, context, offTheThread), further: true }))).verdict;
  }

  /** Runs `work`, the rules of one evaluation over `context`, in its turn of the thread, and tells the observer of the verdict it came to, when that is a new one. */
  private async inTurn<T extends Finished>(
    context: EvalContext,
    /** Handed what waits for an answer from elsewhere (a provider) with the thread given back. */
    work: (offTheThread: <A>(waitFor: () => Promise<A>) => Promise<A>) => Promise<T>,
  ): Promise<T> {
    /*
     * One evaluation on the thread at a time, each after the event loop has
     * gone round (deadline.ts, nextTurn). The rules run on the thread that
     * answers every request, so a request that scores many traces, or a
     * batch of requests, holds it for one evaluation at a time: what arrives
     * meanwhile, a ping included, is answered between two of them. The turn
     * is given back while a relevance judge's provider answers, and taken
     * again after.
     */
    let endTurn = await nextTurn();
    try {
      /*
       * No rule reads an input nested deeper than MAX_EVALUATED_DEPTH, by any
       * road (#1040). Several rules write an input out with a function that
       * calls itself once for each level; past a few thousand levels such a
       * rule gives no answer, so a run nested deep enough was judged by fewer
       * rules than were asked. The doors hold every request to
       * security.maxInputDepth, which is never more than this. This is for
       * what no door stands in front of: a trace stored before the limit
       * existed, and an embedder's own call. The context is measured whole,
       * once, before the first rule, and one nested deeper is refused, not
       * half-judged. The one caller that hands a rule a stored trace without
       * an evaluation, the dashboard's rule preview, takes the same measure of
       * what it hands the rule (nestsDeeperThanEvaluated).
       */
      if (nestsDeeperThanEvaluated(context)) throw new InputTooDeepError(MAX_EVALUATED_DEPTH);
      const started = performance.now();
      const result = await work(async (waitFor) => {
        endTurn();
        try {
          return await waitFor();
        } finally {
          endTurn = await nextTurn();
        }
      });
      if (this.observer && 'verdict' in result && result.further) {
        try {
          this.observer(evaluationEvent(result.verdict, performance.now() - started));
        } catch {
          // The observer is a log seam; a failure there is not an evaluation failure.
        }
      }
      return result;
    } finally {
      endTurn();
    }
  }

  private async runRules(
    evalType: EvalResultType,
    rules: RuleInBundle[],
    context: EvalContext,
    /** Waits for what answers from elsewhere (a provider) with the thread given back. */
    offTheThread: <T>(waitFor: () => Promise<T>) => Promise<T>,
  ): Promise<EvalResult> {
    if (rules.length === 0) {
      // Through decide(), like every other return: the composer stamps the
      // verdict and writes the sentence that says nothing was judged, so
      // "no rules are configured for this eval type" is one writer's line
      // rather than a string this branch keeps in its own hand.
      return this.decide({
        id: generateEvalId(),
        eval_type: evalType,
        output_text: context.output,
        expected_text: context.expected,
        score: 0,
        passed: false,
        rule_results: [],
        rules_evaluated: 0,
        rules_skipped: 0,
        insufficient_data: true,
      });
    }

    const reading = this.read(context);
    /*
     * The relevance judge, asked once and before any rule (#649). Only when
     * the deployment installed one, answers_the_ask is among the rules this
     * call runs, and the call carries an ask and an answer to compare — so a
     * completeness-only call, an output-only call and an empty output never
     * spend. A caller-supplied relevanceJudgment was discarded (read, below):
     * only the engine may say what the judge said.
     */
    const { call, context: evalContext } = reading;
    const judge = this.relevanceJudge;
    if (judge !== null && rules.some(({ rule }) => rule === answersTheAsk) && typeof call.input === 'string' && call.input.trim() !== '' && call.output.trim() !== '') {
      const ask = call.input;
      evalContext.relevanceJudgment = await offTheThread(() =>
        judge.judge(
          {
            input: ask,
            output: call.output,
            agentModel: agentModelOf({ metadata: call.metadata, spans: call.spans as Array<{ attributes?: Record<string, unknown> }> | undefined }),
          },
          {
            ...(call.tenantId !== undefined ? { tenantId: call.tenantId } : {}),
            ...(call.judgeRequest !== undefined ? { request: call.judgeRequest } : {}),
          },
        ),
      );
    }
    const judgeSpend = evalContext.relevanceJudgment;
    const { startWaits } = reading.time;
    const { untouched } = startWaits;
    const { rows, had } = this.answersOf(rules, reading);
    settleUnfinished(rows, { ...had, noFurther: false, heldUp: usesUpTheWaits(untouched, startWaits, false) });

    /*
     * The receipt for the whole evaluation (0.9.0): what produced it, which
     * questions it judged, and the basis of its verdict. Computed here from
     * what the engine already holds; persisted as provenance and derived
     * again on every read, so a stored row answers "why did this pass on
     * that day" without a backfill. Changes no verdict.
     */
    const provenance = buildProvenance({
      toolsHash: toolsHash(call.tools),
      irisVersion: PKG_VERSION,
      rulesetHash: this.rulesetHashOf(rules),
      configHash: this.configHashNow(),
      threshold: this.threshold,
      ruleThresholds: this.ruleThresholds,
      composer: this.composerFacts(),
      // What the call carried and who recorded it, as taken before the rules ran: the composer reads it, now and on every read of the stored row.
      evidence: reading.evidence,
      judgedAt: new Date().toISOString(),
    });
    return this.composed(evalType, rules, rows, { output: call.output, expected: call.expected, present: reading.present, provenance, steps: reading.context.steps, ...spendOf(judgeSpend) });
  }

  /** What the rules of one evaluation are to read of `context`, before the first of them runs. */
  private read(context: EvalContext): Reading {
    // Merge system-level thresholds into customConfig (user-provided values
    // take precedence) — and record, BEFORE the merge erases it, which keys
    // this call supplied and which the deployment's config file supplied.
    // That is what thresholdSourceOf() answers from; the rules never
    // compare a value to the shipped number (src/eval/thresholds.ts).
    const callKeys = new Set(Object.keys(context.customConfig ?? {}));
    // Provenance comes from loadConfig alone (the server passes config.eval,
    // which it stamped). An engine built directly with ruleThresholds and no
    // configuredThresholdKeys — the proof runner, a test, an embedder — is
    // treated as running the shipped defaults: a threshold is the
    // deployment's only when something recorded that the deployment set it.
    const fileKeys = new Set(this.criticalityOverrides?.configuredThresholdKeys ?? []);
    /*
     * A field set to null is a field not sent (without-nulls.ts). The store
     * reads a field a trace was logged without back as null, so a trace
     * scored again from it is read as it was when it came in.
     */
    let call: EvalContext = {
      ...withoutNulls(context),
      ...(this.ruleThresholds || this.criticalityOverrides?.validateToolArguments === false
        ? {
            customConfig: {
              ...this.ruleThresholds,
              ...context.customConfig,
              // The deployment's switch, and no threshold: a call cannot turn the check back on.
              ...(this.criticalityOverrides?.validateToolArguments === false ? { validate_tool_arguments: false } : {}),
            },
          }
        : {}),
      thresholdSourceOf: (key: string) => (callKeys.has(key) || fileKeys.has(key) ? 'config' : 'default'),
      thresholdSetBy: (key: string) => (callKeys.has(key) ? 'call' : fileKeys.has(key) ? 'config' : undefined),
    };
    /*
     * A blank input is no input and a negative cost is no cost. Each used
     * to be judged as though it had been sent: one space in place of the
     * input ran the relevance rules against nothing and passed them, and a
     * cost of -1 sat under every ceiling. Both are now what they are, a
     * field that was not sent, so the rules that read them skip and the
     * verdict says so where somebody had asked.
     */
    if (typeof call.input === 'string' && call.input.trim() === '') call = { ...call, input: undefined };
    if (typeof call.costUsd === 'number' && call.costUsd < 0) call = { ...call, costUsd: undefined };

    /*
     * Shallow copy so the regex circuit breaker is scoped to THIS evaluation
     * and never leaks into a caller-held context object. All rules in one
     * evaluation share the breaker: after MAX_REGEX_BREACHES_PER_EVAL sandbox
     * budget breaches (see rules/custom.ts), remaining regex rules skip
     * without running — one hostile output cannot stall the request once per
     * rule it carries.
     */
    const time = schemaTimeForEvaluation(call.requestSchemaTime);
    const regexBudget = { breaches: 0, undone: 0 };
    // The steps, their outputs' and arguments' texts, and the order of the record's TOOL spans, read once for every rule of this evaluation (steps.ts, StepReads).
    const stepReads = newStepReads();
    const read: EvalContext = { ...call, regexBudget, schemaTime: time, steps: toSteps({ toolCalls: call.toolCalls, spans: call.spans, stepReads }), stepReads };
    // What the call carried, worked out once for the evaluation from the list just made: every rule's row and the coverage read it (stamp.ts).
    const present = inputsPresent(read);
    /*
     * The record of what the call carried and who recorded it, taken here,
     * before any rule runs, from the same context as the reading above: the
     * record and the rows cannot say two things of one call. Every rule is
     * handed this context and a deployment's own rule can write to it (a
     * measurement that defaults a missing cost for its own arithmetic). What
     * a rule writes is not what the call carried, so nothing a rule does can
     * make evidence that was not sent read as sent.
     */
    const evidence = evidenceOf(read);
    /*
     * An output written as JSON, read as the text it carries (0.20.0). The
     * built-in text rules used to read a structured answer in its escaped
     * form: a line break was the two characters `\n` and a phrase in a
     * value sat between quotes, so an injection was missed and an empty
     * answer was not empty. Each rule that reads the output declares which
     * reading it takes (EvalRule.outputView); custom rules read the output
     * as sent. Parsed once per evaluation, and only when the output is a
     * JSON object or array. A structured `expected` is read the same way,
     * so a rule that compares the two compares like with like.
     */
    const structured = readingsOf(call);
    delete read.outputRead;
    delete read.escapesDecoded;
    // Only the engine may say what a relevance judge said, once it has asked one.
    delete read.relevanceJudgment;
    return { call, context: read, time, regexBudget, present, evidence, structured };
  }

  /** The row of each rule, run in order over what was read, and what they had for their checks. */
  private answersOf(rules: readonly RuleInBundle[], { call, context, time, regexBudget, present, structured }: Reading): { rows: EvalRuleResult[]; had: Omit<HadForChecks, 'noFurther' | 'heldUp'> } {
    /*
     * Sequential, and it must stay sequential when a rule becomes awaitable:
     * every rule in one evaluation shares the regex circuit breaker above,
     * and running them concurrently would race the breach count that bounds
     * a hostile output.
     */
    const rows: EvalRuleResult[] = [];
    // Read here, with nothing awaited from now to the last rule: whether checks left undone for want of time are the trace's own doing (unfinished.ts).
    const whole = hasTheWholeTime(time);
    let keptMs = 0;
    // What a rule's runs left undone and took, counted across both passes below.
    const spentSince = (had: Spent): Spent => ({ undone: time.undone + regexBudget.undone - had.undone, takenMs: time.takenMs - had.takenMs, keptMs: time.keptMs - had.keptMs });
    const now = (): Spent => ({ undone: time.undone + regexBudget.undone, takenMs: time.takenMs, keptMs: time.keptMs });
    /*
     * Two passes. Every rule reads the text it reads first, in order; then
     * each rule that declares a decoded reading (EvalRule.escapes) reads the
     * decoded text. The time and the regex circuit breaker the decoded
     * readings spend are spent after every rule has read the output as
     * sent, so what the output as sent gives each rule is what it gave with
     * no decoded reading at all, and a decoded reading can add a finding and
     * cannot cost one.
     */
    const first = rules.map(({ rule, category }) => {
      const had = now();
      /*
       * A judgment rule calls a provider and costs money. It runs only when
       * the caller has said this evaluation may spend — which the free
       * evaluation path never does. Enforced here, on the one path every
       * evaluation takes, so no tool can forget it and no future rule can
       * quietly opt itself in.
       *
       * Not running it is not "nothing to judge": the run was there, and
       * the rule gave no answer about it. So the skip is the kind that
       * could not answer, and a judgment, which gates, leaves the verdict
       * unknown (compose.ts, the third layer) rather than passing a run
       * its deployment declared it must judge. Until this was so, a plugin
       * declared `kind: 'judgment'` and `critical: true` that failed every
       * run read the same verdict as no plugin at all.
       */
      const written: EvalRuleResult | WrittenReading =
        rule.kind === 'judgment' && context.allowPaid !== true
          ? {
              ruleName: rule.name,
              passed: false,
              score: 0,
              message: said`Judgment rules are not run on this path: it may not call a paid provider.`,
              skipped: true,
              skipClass: 'defeated' as const,
              skipReason: said`this evaluation may not spend (context.allowPaid is not set)`,
            }
          : writtenReading(rule, context, structured);
      return { rule, category, written, spent: spentSince(had) };
    });
    for (const { rule, category, written, spent: firstSpent } of first) {
      const had = now();
      const answered = 'reading' in written ? decodedReadingOf(written, structured) : written;
      const secondSpent = spentSince(had);
      const raw = this.criticality(rule).critical ? wholeOrNotAtAll(answered) : answered;
      const ruleId = this.idByRule.get(rule);
      /*
       * Every result says whether THIS rule vetoes and who decided that.
       * Without it, a reader holding a failed evaluation cannot tell a
       * hard violation from a merely low score without knowing the rule
       * library by heart — and once eval.criticalRules exists, cannot tell
       * a shipped default from their own promotion at all. Stamped here, on
       * the one path every evaluation takes, so a surface cannot render the
       * declared criticality where the engine applied a configured one.
       */
      const effective = this.criticality(rule);
      const { critical, source } = effective;
      // ruleId / category sit right after the name so a reader scanning
      // rule_results sees WHICH deployed rule (and which bundle) spoke.
      const { ruleName, advisoryWhy: answeredReason, ...rest } = raw;
      /*
       * What a result found is the rule's to say. Its standing is not:
       * whether it took part in the verdict, whether it vetoes and who
       * decided that, what kind of claim it is, what the composer did with
       * it, what state it is in, whose number it stood at when it could not
       * answer, who asked for it, what it lacked and what it had no time for
       * are stamped here from the rule's declaration, the deployment's
       * configuration and the evaluation's own clock. A field
       * of that kind that a rule set on its own result is not carried:
       * carried, a result that said `critical: true` vetoed while its row
       * read advisory, one that said `critical: false` lost the veto its
       * rule declares, and one that said `asked: "config"` would make its
       * own silence count as a check the deployment had asked for.
       */
      for (const standing of ['advisory', 'critical', 'criticalSource', 'kind', 'role', 'state', 'thresholdSource', 'asked', 'lacked', 'unfinished'] as const) delete rest[standing];
      // Read above (wholeOrNotAtAll), and the engine's alone.
      delete rest.passedOnPart;
      /*
       * The stamp (0.9.0): what kind of claim this is, which question it
       * answers, what it saw, why it skipped, and how wrong it tends to be —
       * from the rule's declaration, the inputs this call carried, and the
       * published accuracy that ships in the package. Computed here, on the
       * one path every evaluation takes, so no surface can show a result
       * without its receipt. It changes no verdict: summarize() below still
       * decides passed exactly as before.
       */
      const stamp = stampRuleResult(rule, raw, call, effective, {
        present,
        prior: this.effectivePrior(),
        local: this.localLabels?.precision.get(rule.name),
        deployed: ruleId !== undefined,
        // The judge is installed for one rule, and that is asked of the rule in hand: a rule a request sends may carry the name.
        judgeInForce: this.relevanceJudge !== null && rule === answersTheAsk,
      });
      // There was something to judge and the rule gave no answer: it threw, was stopped at a limit, read a record that was cut, could not judge what it was sent, or its definition is broken.
      const couldNotAnswer = stamp.skipClass !== undefined && stamp.skipClass !== 'not_applicable';
      /*
       * A result that reports and takes no part in the verdict. Stamped on
       * the row, like `critical`, so a stored row re-composes as it was
       * decided. Either the deployment named the rule in eval.advisoryRules,
       * or the rule itself said this result is below the standing its error
       * rates were measured at (`advisoryWhy`: no_unusual_action with fewer
       * earlier runs than it is weighed from).
       *
       * A rule's own reason is honoured only where it lowers a weight: on a
       * detection or an inference that is not critical, the same kinds
       * eval.advisoryRules takes. A policy or a judgment has no such reason
       * to give, because a gate is somebody's decision and not a weight, so
       * no rule can talk its own gate or veto away. And it gives way twice:
       * to the deployment's list, which is then the standing reason, and to
       * a deployment that made the rule critical, which has said every fire
       * of it decides. The reason has to be one: words, not an empty string
       * or a value that is not text.
       *
       * Where the reason comes from depends on whether there is an answer.
       * A rule that answered gives it with its result. A rule that could
       * not answer has no result to carry it, so its DECLARATION is asked
       * (EvalRule.reportsOnly): read off the result alone, no_unusual_action
       * with four earlier runs reported and took no part when it fired, and
       * left the verdict unknown when it threw.
       */
      const byConfig = effective.advisory === true;
      const weighed = rule.kind === 'detection' || rule.kind === 'inference';
      const ownReason = couldNotAnswer ? declaredReasonOf(rule, context) : answeredReason;
      const reasoned = typeof ownReason === 'string' && ownReason.trim() !== '';
      const byRule = !byConfig && reasoned && weighed && !critical;
      /*
       * Which rows carry the mark. A rule the deployment set to report
       * carries it on every row, whatever became of the rule on this call:
       * that is a fact about the rule here, and `role` reads it. A rule's
       * own reason marks the result it came with, and a result that could
       * not answer though there was something to judge; a result that had
       * nothing to judge gave no reason and carries none.
       *
       * The row that could not answer is the one that matters: a rule that
       * could not answer where its finding would have counted leaves the
       * verdict unknown (compose.ts, the third layer), and the mark is what
       * says that this one's finding would have changed nothing. Until
       * 0.22.0 no skipped row carried it.
       */
      const advisory = byConfig || (byRule && (raw.skipped !== true || couldNotAnswer));
      // What of its time a repeat would not spend again: all that a rule took which answered, and what one that did not spent on schemas now compiled.
      const undone = firstSpent.undone + secondSpent.undone;
      keptMs += undone > 0 ? firstSpent.keptMs + secondSpent.keptMs : firstSpent.takenMs + secondSpent.takenMs;
      rows.push({
        ruleName,
        ...(ruleId !== undefined ? { ruleId } : {}),
        ...(category !== undefined ? { category } : {}),
        critical,
        criticalSource: source,
        ...(advisory ? { advisory: true } : {}),
        ...(advisory && byRule ? { advisoryWhy: ownReason } : {}),
        state: ruleStateOf(raw),
        ...rest,
        ...stamp,
        // Whether it is final is known once every rule has run (settleUnfinished, below).
        ...(undone > 0 ? { unfinished: { undone, whole: false, final: false } } : {}),
      });
    }
    return { rows, had: { time, whole, stopped: regexBudget.undone, keptMs } };
  }

  /** The verdict of these rows, each beside the rule that gave it: what is counted, weighed and said of an evaluation, whether its rows were all given just now or some of them before. */
  private composed(
    evalType: EvalResultType,
    rules: readonly RuleInBundle[],
    rows: EvalRuleResult[],
    of: { output: string; expected: string | undefined; present: Set<Need>; provenance: Provenance; steps?: readonly Step[] } & Pick<EvalResult, 'eval_cost_usd' | 'eval_tokens'>,
  ): EvalResult {
    const { output, expected, present, provenance, steps, ...spend } = of;
    const id = provenance.finishes === undefined ? generateEvalId() : generateStepId();
    const overall = this.summarize(rules, rows);
    const perCategory = evalType === 'all' ? this.categorize(rules, rows) : undefined;
    const coverage = deriveCoverage(rows, present, provenance.evidence);

    // Handle "all rules skipped" — insufficient data
    if (overall.rulesEvaluated === 0) {
      // Same field as the main path below: the tool description promises
      // that EVERY critical rule that skipped is named here, and a caller
      // whose only rules were critical ones should not have to infer that
      // from insufficient_data alone.
      const unknown: EvalResult = {
        id,
        eval_type: evalType,
        output_text: output,
        expected_text: expected,
        score: 0,
        passed: false,
        rule_results: rows,
        rules_evaluated: 0,
        rules_skipped: overall.rulesSkipped,
        insufficient_data: true,
        ...(overall.criticalSkipped.length > 0 ? { critical_skipped: overall.criticalSkipped } : {}),
        ...(perCategory ? { categories: perCategory } : {}),
        coverage,
        provenance,
        ...spend,
      };
      return this.decide(unknown, steps);
    }

    /*
     * There was a `suggestions: string[]` built here, and every line in it
     * restated a field this result already carries: the failing rules
     * (rule_results), the veto (verdict.basis `detector_veto` and
     * critical_failures), each skip and its reason (rule_results[].skipped
     * and .skipReason), and the critical rules that could not judge
     * (critical_skipped, and the composer's block-severity sentence). A
     * second copy of a verdict is a second verdict, and the day the two
     * disagree a reader cannot tell which one the product meant.
     * interpretations[] is where a sentence lives now — it says who it is
     * for and which setting changes it, which a flat string could not.
     */
    const result: EvalResult = {
      id,
      eval_type: evalType,
      output_text: output,
      expected_text: expected,
      score: Math.round(overall.score * 1000) / 1000,
      passed: overall.passed,
      rule_results: rows,
      rules_evaluated: overall.rulesEvaluated,
      rules_skipped: overall.rulesSkipped,
      insufficient_data: false,
      ...(overall.criticalFailures.length > 0 ? { critical_failures: overall.criticalFailures } : {}),
      ...(overall.criticalSkipped.length > 0 ? { critical_skipped: overall.criticalSkipped } : {}),
      ...(perCategory ? { categories: perCategory } : {}),
      coverage,
      provenance,
      ...spend,
    };
    return this.decide(result, steps);
  }

  /**
   * Weighted average over the rules that ran, plus the critical veto.
   *
   * Critical rules hard-fail. Before this existed, the weighted average
   * routinely outvoted a genuine violation: an output containing a real
   * SSN failed no_pii while the other safety rules passed, landing at
   * ~0.765 — over the 0.7 threshold — so `passed`, the one field every
   * automated gate keys on, said true about the product's flagship
   * failure scenario. A detection that reports an all-clear is worse
   * than no detection.
   *
   * Only EVALUATED failures count: a critical rule that skipped (missing
   * context, broken config) has not judged the output and must not veto
   * it. The score is left as-is — it stays a quality gradient; `passed`
   * is the verdict, and the two answer different questions.
   *
   * A critical rule that SKIPPED is the fail-open seam between the
   * release's two headline features: an adversary who knows a deployed
   * critical regex can craft output that stalls it past the sandbox
   * budget, and the rule then neither judges nor vetoes — so the eval
   * returns passed=true with an EMPTY critical_failures on output that
   * nobody actually cleared. The trade-off is deliberate (failing closed
   * would let the same adversary force false violations on benign
   * output), but before `criticalSkipped` the only trace of it was a
   * interpretation — prose. A gate that must fail closed should not
   * have to walk rule_results[].budgetExceeded to discover it was defeated.
   */
  private summarize(rules: readonly RuleInBundle[], ruleResults: EvalRuleResult[]): Verdict {
    const evaluatedIndices: number[] = [];
    const skippedIndices: number[] = [];
    for (let i = 0; i < ruleResults.length; i++) {
      if (ruleResults[i].skipped) {
        skippedIndices.push(i);
      } else {
        evaluatedIndices.push(i);
      }
    }

    const criticalSkipped = skippedIndices
      .filter((i) => this.criticality(rules[i].rule).critical)
      .map((i) => ruleResults[i].ruleName);

    if (evaluatedIndices.length === 0) {
      return {
        score: 0,
        passed: false,
        rulesEvaluated: 0,
        rulesSkipped: skippedIndices.length,
        criticalFailures: [],
        criticalSkipped,
      };
    }

    // Weighted average across evaluated rules only (exclude skipped)
    const totalWeight = evaluatedIndices.reduce((sum, i) => sum + rules[i].rule.weight, 0);
    const weightedScore = evaluatedIndices.reduce((sum, i) => {
      const ruleScore = Number.isFinite(ruleResults[i].score) ? ruleResults[i].score : 0;
      return sum + ruleScore * rules[i].rule.weight;
    }, 0);
    const rawScore = totalWeight > 0 ? weightedScore / totalWeight : 0;
    const score = Number.isFinite(rawScore) ? rawScore : 0;

    const criticalFailures = evaluatedIndices
      .filter((i) => this.criticality(rules[i].rule).critical && !ruleResults[i].passed)
      .map((i) => ruleResults[i].ruleName);

    return {
      score,
      passed: score >= this.threshold && criticalFailures.length === 0,
      rulesEvaluated: evaluatedIndices.length,
      rulesSkipped: skippedIndices.length,
      criticalFailures,
      criticalSkipped,
    };
  }

  /** The per-bundle breakdown for eval_type="all": summarize() over each bundle's slice. */
  private categorize(rules: readonly RuleInBundle[], ruleResults: EvalRuleResult[]): Partial<Record<EvalType, EvalCategoryResult>> {
    const breakdown: Partial<Record<EvalType, EvalCategoryResult>> = {};
    for (const type of ALL_EVAL_TYPES) {
      const indices = rules.flatMap(({ category }, i) => (category === type ? [i] : []));
      if (indices.length === 0) continue;
      const verdict = this.summarize(
        indices.map((i) => rules[i]),
        indices.map((i) => ruleResults[i]),
      );
      /*
       * A bundle whose every rule skipped was not judged (#406). Reporting
       * it as passed:false / score:0 read as "failing" to anyone regrouping
       * by category — cost "failed" on a call that carried no cost data.
       * Inside the breakdown, null is the honest value: neither passing
       * nor failing, and it never counted toward the overall verdict
       * (summarize() already excludes skipped rules). The TOP-LEVEL
       * `passed` is deliberately not made nullable — it is the verdict a
       * gate keys on, and a gate must fail closed when nothing was judged;
       * `insufficient_data: true` is the "unknown" marker at that level.
       */
      const judged = verdict.rulesEvaluated > 0;
      breakdown[type] = {
        score: judged ? Math.round(verdict.score * 1000) / 1000 : null,
        passed: judged ? verdict.passed : null,
        rules_evaluated: verdict.rulesEvaluated,
        rules_skipped: verdict.rulesSkipped,
        insufficient_data: !judged,
        ...(verdict.criticalFailures.length > 0 ? { critical_failures: verdict.criticalFailures } : {}),
        ...(verdict.criticalSkipped.length > 0 ? { critical_skipped: verdict.criticalSkipped } : {}),
      };
    }
    return breakdown;
  }
}

/**
 * A rule the deployment made critical, or that is critical as shipped,
 * vetoes the verdict, so a pass from it says that everything it judges was
 * judged. One that passed on what it could read (EvalRuleResult,
 * passedOnPart) did not say that: its result becomes one the rule could not
 * give, with the same evidence, and the verdict is what
 * eval.onCriticalSkipped says. A part it found wrong still fails. Where a
 * limit on time, a busy host or the sandbox left a part unread, the result
 * carries `budgetExceeded` and `stoppedBy`, as one that limit left wholly
 * unjudged does (completeness.ts, valid_tool_arguments).
 */
function wholeOrNotAtAll(result: EvalRuleResult): EvalRuleResult {
  if (result.skipped === true || !result.passed || result.passedOnPart === undefined) return result;
  const { reason, stoppedBy } = result.passedOnPart;
  return {
    ...result,
    passed: false,
    score: 0,
    skipped: true,
    skipClass: 'defeated',
    skipReason: reason,
    ...(stoppedBy === undefined ? {} : { budgetExceeded: true, stoppedBy }),
    message: said`${saidOr('message', result.message)}. This deployment made the rule critical, so a part it could not judge leaves it unanswered`,
  };
}

/**
 * One rule's result over the output as the rule reads it: as sent, or, for
 * a structured output and a rule that declares a reading, that reading's
 * text, with every span the rule reports mapped back onto the output as
 * sent (a leak detector's offsets are what a redaction cuts).
 */
interface Readings {
  output: StructuredOutput | null;
  expected: StructuredOutput | null;
  /** Each decoded reading this evaluation made, by the text it decodes and how: made once for every rule that reads it, however many custom rules a deployment has. */
  decoded: Map<string, DecodedReading>;
}

function readingsOf(context: EvalContext): Readings {
  return { output: readStructured(context.output), expected: typeof context.expected === 'string' ? readStructured(context.expected) : null, decoded: new Map() };
}

function readingAs(
  rule: EvalRule,
  context: EvalContext,
  readings: Readings,
  run: (rule: EvalRule, context: EvalContext) => EvalRuleResult = evaluateGuarded,
): EvalRuleResult {
  return decodedReadingOf(writtenReading(rule, context, readings, run), readings);
}

/** What a rule's spending in an evaluation is counted in: checks left undone for want of time, and time taken and kept (answersOf). */
interface Spent {
  undone: number;
  takenMs: number;
  keptMs: number;
}

/** A rule's result over the text it reads as written, and what its decoded reading, if it declares one, is made from (readingAs). */
interface WrittenReading {
  rule: EvalRule;
  reading: 'values' | 'labelled' | undefined;
  view: OutputView | null;
  asRead: EvalContext;
  written: EvalRuleResult;
  run: (rule: EvalRule, context: EvalContext) => EvalRuleResult;
}

function writtenReading(
  rule: EvalRule,
  context: EvalContext,
  readings: Readings,
  run: (rule: EvalRule, context: EvalContext) => EvalRuleResult = evaluateGuarded,
): WrittenReading {
  const structured = readings.output;
  const read = structured === null ? undefined : rule.outputView;
  const view = structured === null || read === undefined ? null : structured[read];
  const expected = read === undefined ? undefined : readings.expected?.[read].text;
  const asRead = view === null ? context : { ...context, output: view.text, outputRead: read, ...(expected !== undefined ? { expected } : {}) };
  return { rule, reading: read, view, asRead, written: inOutput(run(rule, asRead), view), run };
}

/** The rule's answer from its reading as written and, where it declares one, its decoded reading. */
function decodedReadingOf({ rule, reading: read, view, asRead, written, run }: WrittenReading, readings: Readings): EvalRuleResult {
  const result = rule.escapes === undefined ? written : withEscapesDecoded(rule, asRead, view, decodedOnce(readings, read, view ?? asRead.output, rule.escapes), written, run);
  return read === undefined || result.skipped === true ? result : { ...result, read };
}

/** A result whose spans index the text a view holds, with each span of the output moved onto the output as sent, and its claim with them (EvalRuleResult.claim). */
function inOutput(result: EvalRuleResult, view: OutputView | null): EvalRuleResult {
  if (view === null || (result.evidence === undefined && result.claim === undefined)) return result;
  return {
    ...result,
    ...(result.evidence !== undefined ? { evidence: result.evidence.map((e) => (e.type === 'span' && e.source === 'output' ? { ...e, ...spanInOutput(view, e.start, e.end) } : e)) } : {}),
    ...(result.claim !== undefined ? { claim: { ...result.claim, ...spanInOutput(view, result.claim.start, result.claim.end) } } : {}),
  };
}

/**
 * A rule that looks for what must not be there, over the text it reads and
 * over the same text with its JSON escapes decoded (EvalRule.escapes,
 * text/escapes.ts): a value written `123\u002d45\u002d6789` in a fenced
 * block is the SSN it stands for. A finding in either reading is the
 * rule's finding, so decoding can add a finding and a finding as written
 * stays one. A text that still holds an escape past the last level
 * decoded is not judged, unless a reading found something: a pass over a
 * text read in part is not an answer.
 */
function withEscapesDecoded(rule: EvalRule, asRead: EvalContext, view: OutputView | null, decoded: DecodedReading, written: EvalRuleResult, run: (rule: EvalRule, context: EvalContext) => EvalRuleResult): EvalRuleResult {
  if (decoded.view === null) return written;
  const merged = eitherReading(written, inOutput(run(rule, { ...asRead, output: decoded.view.text, escapesDecoded: { written: asRead.output } }), decoded.view));
  if (!decoded.deeper || merged.skipped === true || merged.passed === false) return merged;
  return {
    ruleName: rule.name,
    passed: false,
    score: 0,
    message: said`Not judged: the output writes JSON escapes inside escapes more than ${ESCAPE_LEVELS} levels deep, and this rule reads them ${ESCAPE_LEVELS} levels deep`,
    skipped: true,
    skipClass: 'defeated',
    evidenceIncomplete: true,
    skipReason: said`escapes nested more than ${ESCAPE_LEVELS} levels deep: the characters they stand for were not read`,
  };
}

/** The decoded reading of the text a rule reads (the output as sent, or a view of it), made once in an evaluation. */
function decodedOnce(readings: Readings, read: 'values' | 'labelled' | undefined, base: string | OutputView, reading: EscapeReading): DecodedReading {
  const key = `${read ?? 'as_sent'} ${reading}`;
  const made = readings.decoded.get(key);
  if (made !== undefined) return made;
  const decoded = decodedReading(base, reading);
  readings.decoded.set(key, decoded);
  return decoded;
}

const fired = (r: EvalRuleResult): boolean => r.skipped !== true && r.passed === false;

/** The evidence of both readings, each item once, the text as written first. */
function bothEvidence(written: EvalRuleResult, decoded: EvalRuleResult): Evidence[] {
  const seen = new Set<string>();
  const out: Evidence[] = [];
  for (const e of [...(written.evidence ?? []), ...(decoded.evidence ?? [])]) {
    const key = JSON.stringify(e);
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(e);
  }
  return out.slice(0, Math.max(MAX_EVIDENCE_ITEMS, written.evidence?.length ?? 0, decoded.evidence?.length ?? 0));
}

/**
 * One answer from the two readings of a text. A finding in either is the
 * answer; where both find something, the lower score speaks (at one score,
 * the reading that found more), with the evidence and the classes of both.
 * A reading the rule could not finish
 * leaves it unanswered, unless the rule had nothing to judge there. Where
 * both pass, the text as written answers, unless the decoded reading
 * reports more on its pass (the echo no_injection_compliance reports).
 */
function eitherReading(written: EvalRuleResult, decoded: EvalRuleResult): EvalRuleResult {
  if (fired(written) && fired(decoded)) {
    const more = (decoded.evidence?.length ?? 0) > (written.evidence?.length ?? 0);
    const primary = decoded.score < written.score || (decoded.score === written.score && more) ? decoded : written;
    const found = [...new Set([...(written.found ?? []), ...(decoded.found ?? [])])];
    // Evidence is carried where a reading gave some: a rule whose findings carry none (a custom keyword found as sent) reads as it did.
    const evidence = bothEvidence(written, decoded);
    return { ...primary, ...(evidence.length > 0 ? { evidence } : {}), ...(found.length > 0 ? { found } : {}) };
  }
  if (fired(written)) return written;
  if (fired(decoded)) return decoded;
  if (written.skipped === true) return written;
  if (decoded.skipped === true) return skipClassOf(decoded) === 'not_applicable' ? written : decoded;
  const evidence = bothEvidence(written, decoded);
  const passedOnPart = written.passedOnPart ?? decoded.passedOnPart;
  const primary = evidence.length > (written.evidence?.length ?? 0) ? { ...decoded, evidence } : written;
  return passedOnPart === undefined ? primary : { ...primary, passedOnPart };
}

/**
 * One rule over one context, reading the output the way the engine hands it
 * to that rule. For the proof runner, which measures each rule on its own:
 * a rule measured on the escaped form of a structured output would publish
 * the accuracy of a reading the product does not perform. A rule that
 * throws throws here, so a measurement never counts an error as a skip.
 */
export function evaluateRuleAsRead(rule: EvalRule, context: EvalContext): EvalRuleResult {
  const asSent: EvalContext = { ...context };
  delete asSent.outputRead;
  delete asSent.escapesDecoded;
  return readingAs(rule, asSent, readingsOf(asSent), (r, c) => r.evaluate(c));
}

/**
 * One rule's result, or a SKIP naming the failure when the rule throws. A
 * rule that throws used to throw the whole evaluation, so an output that
 * tripped one rule (a 100,000-digit "number" handed to a runtime-built regex,
 * 2026-09-23 red team) turned every other rule's answer into an error. A skip
 * is the honest shape: a critical rule that could not run leaves the verdict
 * unknown, never passed. `threw` is what makes that so: without it the skip
 * read as a rule with nothing to judge, and a rule deployed to gate that
 * threw was passed over (#1012).
 *
 * A rule that returns something other than an answer (rule-answer.ts) has a
 * broken definition, and its row says so as a plugin's does: a critical
 * rule written `async` returned a promise, and the verdict passed.
 */
function evaluateGuarded(rule: EvalRule, context: EvalContext): EvalRuleResult {
  let returned: EvalRuleResult;
  try {
    returned = rule.evaluate(context);
  } catch (err) {
    const reason = err instanceof Error ? err.message : String(err);
    return {
      ruleName: rule.name,
      passed: false,
      score: 0,
      // What a rule threw can carry the text it was reading: a quote.
      message: said`This rule failed while evaluating the output and gave no answer: ${bare('error', reason.slice(0, 200))}`,
      skipped: true,
      skipClass: 'defeated',
      skipReason: said`the rule threw on this input`,
      threw: true,
    };
  }
  const why = whyNoAnswerSaid(returned);
  if (why === undefined) return returned;
  return {
    ruleName: rule.name,
    passed: false,
    score: 0,
    message: said`This rule gave no answer: it ${why}`,
    skipped: true,
    skipClass: 'config_invalid',
    skipReason: said`the rule ${why}`,
    configInvalid: true,
  };
}

/**
 * A rule's own reason its result only reports on this call, asked of its
 * declaration (EvalRule.reportsOnly) for a run the rule could not answer
 * for. A declaration that throws, or that gives anything but words, gives no
 * reason: the row is then read as the rule's kind is read, which is the
 * reading that leaves a verdict unknown and never the one that passes it.
 */
function declaredReasonOf(rule: EvalRule, context: EvalContext): string | undefined {
  try {
    const reason = rule.reportsOnly?.(context);
    return typeof reason === 'string' && reason.trim() !== '' ? reason : undefined;
  } catch {
    return undefined;
  }
}

/** What the evaluation itself spent on a judge, stored on the row beside the verdict it bought; nothing when no judge was called. */
function spendOf(j: EvalContext['relevanceJudgment']): Pick<EvalResult, 'eval_cost_usd' | 'eval_tokens'> {
  if (!j) return {};
  const tokens = j.inputTokens + j.outputTokens;
  return {
    ...(j.costUsd !== null && j.costUsd > 0 ? { eval_cost_usd: j.costUsd } : {}),
    ...(tokens > 0 ? { eval_tokens: tokens } : {}),
  };
}
