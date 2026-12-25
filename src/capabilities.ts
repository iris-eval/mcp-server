/*
 * What THIS server can do — one object, served two ways.
 *
 * `iris://capabilities` (MCP) and `GET /api/v1/capabilities` (HTTP) both
 * render from buildCapabilities, so an agent on either transport reads the
 * same facts: the version, the rule roster with what each rule needs and
 * its published accuracy, the custom-rule count, the judge state with the
 * steps that enable it, the citation verifier's fetch posture, the
 * dashboard's address, the limits a caller will hit, the tools,
 * resources and prompts that are registered, and the long form of every
 * tool (`toolGuide`) that the capped tool descriptions point to. Provider
 * name only, never a key — this object is served on a dashboard others
 * may see.
 */
import type { IrisConfig } from './types/config.js';
import type { EvalEngine } from './eval/engine.js';
import type { CustomRuleStore } from './custom-rule-store.js';
import { builtInRuleRoster, type BuiltInRuleMeta } from './eval/criticality.js';
import { QUESTIONS, type EvaluationQuestion } from './eval/questions.js';
import { publishedAccuracyFor, publishedProvenance, ppvAt, type PublishedRuleAccuracy } from './eval/accuracy.js';
import { REGEX_MATCH_BUDGET_MS } from './eval/rules/regex-sandbox.js';
import { JUDGE_ENABLE_STEPS, judgeState, type JudgeProvider } from './judge-enablement.js';
import { relevanceJudgeState, type RelevanceJudgeState } from './eval/llm-judge/relevance-judge.js';
import type { BudgetToday } from './eval/llm-judge/budget.js';
import { LOCAL_TENANT } from './types/tenant.js';
import { citationTotalCostCapUsd } from './tools/operator-ceilings.js';
import { registeredToolNames } from './tools/index.js';
import { toolGuide, type ServedToolGuide } from './tools/guide.js';
import { toolSwitchOf } from './tools/tool-switch.js';
import { RESOURCE_URIS } from './resources/uris.js';
import { EVALUATE_MY_AGENT_PROMPT } from './instructions.js';
import { webhookSettings, type WebhookSettings } from './notify/config.js';
import { runtimeReport, type RuntimeReport } from './runtime-guard.js';

/** The most inline custom rules one evaluate_output call may carry. */
export const MAX_INLINE_CUSTOM_RULES = 10;
/** The most citations one verify_citations call may verify. */
export const MAX_CITATIONS_PER_CALL = 50;

export interface RuleProof extends PublishedRuleAccuracy {
  /** Positive predictive value at four prevalences: what a fire is worth when the failure is rare. */
  ppvAt: Record<string, number | null>;
  corpusVersion: string;
  release: string;
  labelling: 'same-model' | 'human-verified' | 'outside';
}

export interface Capabilities {
  version: string;
  transport: 'stdio' | 'http';
  questions: readonly EvaluationQuestion[];
  rules: Array<BuiltInRuleMeta & { proof: RuleProof | null }>;
  customRules: { count: number; enabled: number; quarantined: unknown[] };
  judge: {
    enabled: boolean;
    provider: JudgeProvider | null;
    providers: JudgeProvider[];
    costCapUsd: number;
    howToEnable: readonly string[];
    /** The relevance judge answers_the_ask gates on (#649): installed only when IRIS_RELEVANCE_JUDGE_MODEL names a model. */
    relevance: RelevanceJudgeState;
    /** Today's spend against IRIS_LLM_JUDGE_DAILY_BUDGET_USD, which every judge call draws on: the relevance judge's and the judge tools'. */
    dailyBudget: BudgetToday | null;
  };
  /** totalCostCapUsd: the most one verify_citations call may spend (IRIS_CITATION_MAX_COST_USD_TOTAL); an argument can lower it, never raise it. */
  citations: { fetchAllowed: boolean; domainsRestricted: boolean; totalCostCapUsd: number };
  dashboard: { enabled: boolean; url: string | null; mode: 'real' | 'demo' };
  limits: {
    customRulesPerCall: number;
    regexBudgetMs: number;
    httpRateLimitPerMin: number;
    citationsPerCall: number;
  };
  /** What the sweep deletes and how often; 0 days disables it. A data-loss surprise unless said here. And whether the file is rewritten after a sweep that deleted rows, up to what size in MB (#758). */
  retention: { days: number; sweepIntervalHours: number; rewriteAfterSweep: boolean; rewriteMaxMB: number };
  /** The outbound webhook: the events and the receiver's host, never the URL's token or the secret; null when none. */
  notify: { webhook: WebhookSettings | null };
  /** The Node and V8 this server runs on, and what stands between it and the engine defect that can make two results share their numbers (runtime-guard.ts). */
  runtime: RuntimeReport;
  /** The tools this server registers: every tool Iris ships, less the ones an operator turned off. */
  tools: readonly string[];
  /** The tools an operator turned off on this server (tools.disabled, IRIS_DISABLED_TOOLS), each with the settings that did it; empty when none. */
  disabledTools: ReadonlyArray<{ name: string; setBy: readonly string[] }>;
  /** Per registered tool: behaviour, when not to use it, errors, parameters and output fields — the detail tools/list does not carry. */
  toolGuide: Record<string, ServedToolGuide>;
  resources: readonly string[];
  prompts: readonly string[];
}

export interface CapabilitiesContext {
  config: IrisConfig;
  evalEngine?: EvalEngine;
  customRuleStore?: CustomRuleStore;
  mode?: 'real' | 'demo';
}

export function ruleProof(name: string): RuleProof | null {
  const acc = publishedAccuracyFor(name);
  if (!acc) return null;
  // This rule's own provenance: a family labelled outside Iris does not carry the corpus's labelling tag.
  const prov = publishedProvenance(name);
  return {
    ...acc,
    ppvAt: ppvAt(name),
    corpusVersion: prov.corpusVersion,
    release: prov.release,
    labelling: prov.labelling,
  };
}

export function buildCapabilities(ctx: CapabilitiesContext): Capabilities {
  const { config } = ctx;
  const roster = builtInRuleRoster(ctx.evalEngine ? (rule) => ctx.evalEngine!.effectiveCriticality(rule) : undefined);
  const custom = ctx.customRuleStore?.list(LOCAL_TENANT) ?? [];
  const judge = judgeState();
  // The tools this config leaves registered, and the ones it turned off (src/tools/tool-switch.ts).
  const toolSwitch = toolSwitchOf(config);
  const dashboardHost = config.dashboard.host === '0.0.0.0' || config.dashboard.host === '::' ? 'localhost' : config.dashboard.host;
  return {
    version: config.server.version,
    transport: config.transport.type,
    questions: QUESTIONS,
    rules: roster.map((r) => ({ ...r, proof: ruleProof(r.name) })),
    customRules: { count: custom.length, enabled: custom.filter((r) => r.enabled).length, quarantined: [] },
    judge: {
      enabled: judge.enabled,
      provider: judge.provider,
      providers: judge.providers,
      costCapUsd: judge.costCapUsd,
      howToEnable: JUDGE_ENABLE_STEPS,
      relevance: relevanceJudgeState(ctx.evalEngine?.relevanceJudgeInForce() ?? null),
      dailyBudget: ctx.evalEngine?.judgeBudgetInForce()?.today(LOCAL_TENANT) ?? null,
    },
    citations: {
      fetchAllowed: process.env.IRIS_CITATION_ALLOW_FETCH === '1',
      domainsRestricted: Boolean(process.env.IRIS_CITATION_DOMAINS && process.env.IRIS_CITATION_DOMAINS.trim().length > 0),
      // The most one call may spend; max_cost_usd_total can lower it, never raise it.
      totalCostCapUsd: citationTotalCostCapUsd(),
    },
    dashboard: {
      enabled: config.dashboard.enabled,
      url: config.dashboard.enabled ? `http://${dashboardHost}:${config.dashboard.port}` : null,
      mode: ctx.mode ?? 'real',
    },
    limits: {
      customRulesPerCall: MAX_INLINE_CUSTOM_RULES,
      regexBudgetMs: REGEX_MATCH_BUDGET_MS,
      httpRateLimitPerMin: config.security.rateLimit.mcp,
      citationsPerCall: MAX_CITATIONS_PER_CALL,
    },
    retention: {
      days: config.retention.days,
      sweepIntervalHours: config.retention.sweepIntervalHours,
      rewriteAfterSweep: config.retention.rewriteAfterSweep,
      rewriteMaxMB: config.retention.rewriteMaxMB,
    },
    notify: { webhook: webhookSettings(config.notify?.webhook) },
    runtime: runtimeReport(),
    tools: registeredToolNames(toolSwitch.on),
    disabledTools: toolSwitch.disabled.map((d) => ({ name: d.name, setBy: [...d.setBy] })),
    toolGuide: toolGuide(toolSwitch.on) as Record<string, ServedToolGuide>,
    resources: RESOURCE_URIS,
    prompts: [EVALUATE_MY_AGENT_PROMPT],
  };
}
