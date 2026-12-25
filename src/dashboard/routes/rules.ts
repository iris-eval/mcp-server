import { Router } from 'express';
import { z } from 'zod';
import type { IStorageAdapter } from '../../types/query.js';
import type { CustomRuleStore } from '../../custom-rule-store.js';
import { DuplicateRuleNameError, RequestTimeSpentError, RULE_NAME_MESSAGE, RULE_NAME_PATTERN, RULE_TYPE_VALUES } from '../../custom-rule-store.js';
import type { EvalEngine } from '../../eval/engine.js';
import { createCustomRule } from '../../eval/rules/custom.js';
import { builtInRuleRoster, type BuiltInRuleMeta } from '../../eval/criticality.js';
import { builtInNameNotEnabled, builtInNameRefusal, isBuiltInRuleName } from '../../eval/built-in-names.js';
import { requireTenant } from '../../middleware/tenant.js';
import type { TenantId } from '../../types/tenant.js';
import type { RulePreviewResult } from '../../types/custom-rule.js';
import { stoppedByItsPatterns, type CustomRuleDefinition, type EvalContext, type EvalRuleResult, type SkipClass, type StoppedBy } from '../../types/eval.js';
import { skipClassOf } from '../../eval/stamp.js';
import { nextTurn } from '../../eval/deadline.js';
import { schemaTimeForEvaluation, schemaTimeForRequest } from '../../eval/schema-validator.js';
import { replacedRulesWarning, unregisterReplaced } from '../../tools/deploy-rule.js';
import { strictBody } from '../validation.js';
import { costContextOf } from '../../eval/cost-basis.js';
import { withoutNulls } from '../../eval/without-nulls.js';
import { validationErrorBody } from '../../utils/validation-errors.js';
import { nestsDeeperThanEvaluated } from '../../utils/element-count.js';
import { StoredValueTooDeepError } from '../../storage/stored-depth.js';
import type { Span } from '../../types/trace.js';

const SeveritySchema = z.enum(['low', 'medium', 'high', 'critical']);
const EvalTypeSchema = z.enum(['completeness', 'relevance', 'safety', 'cost', 'custom']);
// One list for every surface that deploys a rule: the route's
// own copy used to stop at eight and refused the action_policy the tool accepted.
const RuleTypeSchema = z.enum(RULE_TYPE_VALUES);

/*
 * Strict at every level the dashboard owns. `config` stays a free-form
 * record on purpose (each rule type reads its own keys and the store
 * validates them per type); everything around it has a fixed key set, so
 * a misspelled `wieght` is rejected instead of silently dropped (#376).
 *
 * `definition.name` is optional: the server always overwrites it with the
 * top-level rule name (#377 item 3), so requiring a value that is then
 * discarded only invited confusion.
 */
const DefinitionSchema = strictBody({
  name: z
    .string()
    .min(1)
    .max(80)
    .optional()
    .describe('Optional — always replaced by the top-level rule name on deploy'),
  type: RuleTypeSchema,
  config: z.record(z.string(), z.unknown()),
  weight: z.number().positive().optional(),
});

const DeploySchema = strictBody({
  name: z.string().min(1).max(80).regex(RULE_NAME_PATTERN, RULE_NAME_MESSAGE),
  description: z.string().max(500).optional(),
  evalType: EvalTypeSchema,
  severity: SeveritySchema.optional(),
  definition: DefinitionSchema,
  sourceMomentId: z.string().optional(),
  /**
   * Same contract as deploy_rule's `replace`: a name that is already
   * deployed is refused (409) unless this is true, in which case the
   * existing same-named rule(s) are deleted, once this one has passed its
   * checks, and this one takes their place.
   */
  replace: z.boolean().default(false),
});

/*
 * Bounded well under the 1mb body limit. The sample is evaluated exactly
 * once, on the main thread, inside the same regex sandbox every other
 * evaluation uses — the cap keeps one request's worst case small.
 */
const MAX_SAMPLE_OUTPUT_CHARS = 100_000;

const PreviewSchema = strictBody({
  definition: DefinitionSchema,
  evalType: EvalTypeSchema.default('custom'),
  /** Window in days; default 7. Hard cap at 30 to keep memory bounded. */
  windowDays: z.coerce.number().int().min(1).max(30).default(7),
  /** Trace cap; default 1000. */
  maxTraces: z.coerce.number().int().min(1).max(5000).default(1000),
  /**
   * Dry-run text. When present the rule is ALSO evaluated against this
   * exact output and the verdict is returned under `sample` — the
   * "validation against sample output" deploy_rule's description has
   * promised since v0.4. The endpoint used to accept the key and ignore it
   * (#373 item 2): a caller got back the historical replay only, with no
   * hint that their sample was never looked at.
   */
  sampleOutput: z.string().max(MAX_SAMPLE_OUTPUT_CHARS).optional(),
});

const ToggleSchema = strictBody({
  enabled: z.boolean(),
});

interface RoutesOptions {
  customRuleStore: CustomRuleStore;
  evalEngine: EvalEngine;
}

export type { BuiltInRuleMeta };

/**
 * The roster as the dashboard asks for it. Passing the engine is what makes
 * `critical` the value this server will actually apply; omitting it returns
 * the rules' own declarations, reported as source 'default'.
 */
export function listBuiltInRules(engine?: EvalEngine): BuiltInRuleMeta[] {
  return builtInRuleRoster(engine ? (rule) => engine.effectiveCriticality(rule) : undefined);
}

export function registerRuleRoutes(
  router: Router,
  storage: IStorageAdapter,
  opts: RoutesOptions,
): void {
  /*
   * Every /rules/custom route resolves the tenant via requireTenant(req)
   * and threads it through to the store. In OSS the tenant middleware
   * always sets LOCAL_TENANT, so all rules continue to live at
   * ~/.iris/custom-rules.json (the v0.4 path — zero migration). In Cloud,
   * each tenant's rules will live in their own file (per-tenant partition)
   * and writes will only ever touch the resolved tenant's data.
   */

  /*
   * The engine's own rule roster. The dashboard used to carry a hand-
   * copied name → category map and classify "safety" by name substrings
   * (pii / injection / blocklist / stub), which is how a
   * no_hallucination_markers failure — a safety rule since v0.5.0 — drilled
   * through to the wrong filter on two charts. Serving the roster from
   * `rulesByType` means a rule added to a bundle is categorised correctly
   * on the dashboard without a second edit. Not tenant-scoped: built-ins
   * are process-global.
   */
  router.get('/rules/builtin', (_req, res) => {
    res.json({ rules: listBuiltInRules(opts.evalEngine) });
  });

  router.get('/rules/custom', (req, res) => {
    const tenantId = requireTenant(req);
    // Each row says what the rule does to a trace, in the words deploy_rule and list_rules use (rule-effect.ts).
    const rules = opts.customRuleStore.list(tenantId).map((r) => ({ ...r, effect: opts.evalEngine.customRuleEffect(r) }));
    // Quarantined entries ride along: they are on disk, never registered,
    // and a gating one is named on every verdict as coverage.dormant.
    res.json({ rules, quarantined: opts.customRuleStore.quarantined(tenantId) });
  });

  router.post('/rules/custom', async (req, res) => {
    try {
      const tenantId = requireTenant(req);
      const input = DeploySchema.parse(req.body);
      // 409 as for a name already deployed: the body is valid, and the name is taken by a rule Iris ships (eval/built-in-names.ts).
      if (isBuiltInRuleName(input.name)) {
        res.status(409).json({ error: `${builtInNameRefusal([input.name])} Nothing was deployed.` });
        return;
      }

      // Server overrides the inner definition's `name` so it always matches the
      // user-facing rule name. Avoids confusion when the rule name and the
      // inner definition's check name diverge.
      const definition: CustomRuleDefinition = {
        ...input.definition,
        name: input.name,
      };

      /*
       * Same-name redeploy — the store's own check, as deploy_rule's is
       * (DeployRuleInput.replace), so the dashboard cannot accept a
       * duplicate the tool refuses (two rules with one name both fire
       * with indistinguishable rule_results). Throws before anything is written when the name is taken and
       * `replace` is false; with `replace: true` the store deletes the
       * earlier rule(s) in the deploy's own change, once the new rule has
       * passed its checks (audit rows kept), and they leave the engine after.
       */
      const { rule, replaced } = opts.customRuleStore.deployReplacing(tenantId, {
        replace: input.replace,
        name: input.name,
        description: input.description,
        evalType: input.evalType,
        severity: input.severity,
        definition,
        sourceMomentId: input.sourceMomentId,
      });

      // Register the new rule with the live engine so it fires on subsequent
      // evaluate_output calls without requiring a server restart. Registered
      // under its rule id so the delete paths can hot-remove it. The engine
      // is process-global in v0.4 — Cloud multi-tenant engine wiring is a
      // v0.5 architectural item. Severity rides along: high/critical makes
      // the rule hard-failing (same as the MCP deploy path and boot loading).
      unregisterReplaced(opts.evalEngine, opts.customRuleStore, tenantId, replaced);
      opts.evalEngine.registerRule(rule.evalType, createCustomRule(rule.definition, rule.severity), rule.id);

      res.status(201).json({
        rule,
        ...(replaced.length > 0 ? { replaced, warning: replacedRulesWarning(input.name, replaced) } : {}),
        effect: opts.evalEngine.customRuleEffect(rule),
      });
    } catch (err) {
      if (err instanceof z.ZodError) {
        res.status(400).json(validationErrorBody('Invalid rule definition', err.issues));
        return;
      }
      if (err instanceof DuplicateRuleNameError) {
        // 409, not 400: the body was valid — the name is taken.
        res.status(409).json({
          error: err.message,
          existing: err.existing.map((r) => ({ id: r.id, evalType: r.evalType, severity: r.severity, enabled: r.enabled })),
          ...(err.quarantined.length > 0 ? { quarantined: err.quarantined.map((q) => ({ id: q.id })) } : {}),
        });
        return;
      }
      if (err instanceof RequestTimeSpentError) {
        // 503, not 400: the time for the rule's checks was spent before they were made, waiting on a host too busy to start checking a pattern of its schema. Nothing in the rule is at fault, and sent again it is checked in full.
        res.status(503).json({ error: err.message, code: 'IRIS_REQUEST_TIME_SPENT', retryable: true });
        return;
      }
      throw err;
    }
  });

  /*
   * Enable / disable without deleting. delete_rule's and list_rules' tool
   * descriptions have pointed users at "the dashboard's toggle affordance"
   * since v0.4; until now nothing — no route, no UI call, no MCP tool —
   * invoked the store's setEnabled, so the advertised affordance did not
   * exist. The engine is kept in lockstep the same way delete is: a
   * disabled rule stops firing on the very next evaluate_output call, and a
   * re-enabled one fires again, no restart in either direction.
   */
  router.patch('/rules/custom/:id', (req, res) => {
    try {
      const tenantId = requireTenant(req);
      const { enabled } = ToggleSchema.parse(req.body);
      const existing = opts.customRuleStore.get(tenantId, req.params.id);
      if (!existing) {
        res.status(404).json({ error: 'Rule not found' });
        return;
      }
      if (existing.enabled === enabled) {
        // Idempotent: the engine already matches the store; touching it
        // would double-register or no-op-unregister.
        res.json({ rule: existing });
        return;
      }
      // 409 as for a deploy under such a name: a paused rule stored under the name of a rule Iris ships stays paused (eval/built-in-names.ts).
      if (enabled && isBuiltInRuleName(existing.name)) {
        res.status(409).json({ error: builtInNameNotEnabled(existing) });
        return;
      }
      const rule = opts.customRuleStore.setEnabled(tenantId, req.params.id, enabled);
      if (!rule) {
        res.status(404).json({ error: 'Rule not found' });
        return;
      }
      if (enabled) {
        opts.evalEngine.registerRule(rule.evalType, createCustomRule(rule.definition, rule.severity), rule.id);
      } else {
        opts.evalEngine.unregisterRule(rule.id);
      }
      res.json({ rule });
    } catch (err) {
      if (err instanceof z.ZodError) {
        res.status(400).json(validationErrorBody('Invalid toggle request', err.issues));
        return;
      }
      throw err;
    }
  });

  router.delete('/rules/custom/:id', (req, res) => {
    const tenantId = requireTenant(req);
    const removed = opts.customRuleStore.delete(tenantId, req.params.id);
    if (!removed) {
      res.status(404).json({ error: 'Rule not found' });
      return;
    }
    // Hot-remove from the live engine too, so the deleted rule stops firing
    // on the very next evaluate_output call — no restart needed. No-op when
    // the rule was never registered in this process (e.g. deployed under a
    // different tenant, or the id predates id-tracked registration).
    opts.evalEngine.unregisterRule(req.params.id);
    res.status(204).end();
  });

  router.post('/rules/custom/preview', async (req, res) => {
    try {
      const tenantId = requireTenant(req);
      const input = PreviewSchema.parse(req.body);
      // The name a rule is previewed under is the name it would be deployed under, and is refused here as it would be there.
      if (input.definition.name !== undefined && isBuiltInRuleName(input.definition.name)) {
        res.status(409).json({ error: builtInNameRefusal([input.definition.name]) });
        return;
      }
      const result = await previewRule(tenantId, input, storage);
      res.json(result);
    } catch (err) {
      if (err instanceof z.ZodError) {
        res.status(400).json(validationErrorBody('Invalid preview request', err.issues));
        return;
      }
      const status = (err as { status?: number }).status;
      if (status === 422) {
        res.status(422).json({ error: 'Rule definition rejected', message: (err as Error).message });
        return;
      }
      throw err;
    }
  });
}

/** Verdict of the proposed rule against the caller's own sample text. */
export interface SamplePreview {
  passed: boolean;
  score: number;
  message: string;
  skipped: boolean;
  skipReason?: string;
  /** Present when the preview could not judge the sample, with the limit that left it unchecked (notJudgedHere). */
  notJudged?: true;
  notJudgedBy?: StoppedBy;
}

/**
 * A rule the preview could not judge on an output, where the deployed rule
 * may: a limit that is not the cost of its own pattern on that output left
 * it unchecked, as evaluate_runs tells such verdicts apart
 * (stoppedByItsPatterns). A result carries budgetExceeded only on a skip.
 */
const notJudgedHere = (r: EvalRuleResult): boolean => r.budgetExceeded === true && !stoppedByItsPatterns(r);

/**
 * Why the deployed rule would not judge a trace either, for a result that
 * skipped and is not counted as not judged: `pattern` where its pattern ran
 * out of its own time there (each other limit is not judged), else the kind
 * of skip the result carries (skipClassOf, which answers for every skip).
 */
const skipKey = (r: EvalRuleResult): 'pattern' | SkipClass => (r.budgetExceeded === true ? 'pattern' : skipClassOf(r)!);

async function previewRule(
  tenantId: TenantId,
  input: z.infer<typeof PreviewSchema>,
  storage: IStorageAdapter,
): Promise<RulePreviewResult & { sample?: SamplePreview }> {
  const since = new Date(Date.now() - input.windowDays * 24 * 60 * 60 * 1000).toISOString();
  const traceResult = await storage.queryTraces(tenantId, {
    filter: { since },
    limit: input.maxTraces,
    sort_by: 'timestamp',
    sort_order: 'desc',
  });

  // definition.name is optional on the wire (the deploy path overwrites it
  // anyway); the evaluator wants a name for its result rows.
  const rule = createCustomRule({ ...input.definition, name: input.definition.name ?? 'preview' });

  /*
   * ONE allowance for schemas, too: a json_schema rule over up to maxTraces
   * stored outputs spends what one evaluation may in all, and not that much
   * for each output (schema-validator.ts, schemaTimeForRequest). So the
   * waits for a busy host are one request's (start-waits.ts), the probe's
   * below among them. The rule runs on each output in a turn of the thread
   * of its own, as an evaluation does (deadline.ts, nextTurn), so the server
   * answers between them.
   */
  const schemaTime = schemaTimeForRequest();
  const inATurn = async (context: EvalContext): Promise<EvalRuleResult> => {
    const endTurn = await nextTurn();
    try {
      return rule.evaluate({ ...context, schemaTime: schemaTimeForEvaluation(schemaTime) });
    } finally {
      endTurn();
    }
  };

  // Sanity-probe the rule against an empty input. A broken DEFINITION —
  // invalid regex, pattern too long, ReDoS rejection, missing required
  // config — comes back marked configInvalid (custom.ts routes every
  // compile/config failure through configError, which also sets skipped,
  // so probing passed/message here would never fire). Config errors depend
  // only on the definition, never the trace, so one probe hit means every
  // trace would "skip" identically. Surface as a 422 so the UI can show
  // the error instead of a misleading "N traces would skip."
  const probe = await inATurn({ output: '' });
  if (probe.configInvalid) {
    const err = new Error(probe.message) as Error & { status?: number };
    err.status = 422;
    throw err;
  }

  /*
   * The sample first, with a breaker of its own: it is the one output the
   * author is actually asking about, and it must not inherit a breaker the
   * replay may already have opened, nor find the time for schemas spent.
   */
  let sample: SamplePreview | undefined;
  if (input.sampleOutput !== undefined) {
    const r = await inATurn({ output: input.sampleOutput, regexBudget: { breaches: 0 } });
    sample = {
      passed: r.passed,
      score: r.score,
      message: r.message,
      skipped: r.skipped === true,
      ...(r.skipReason !== undefined ? { skipReason: r.skipReason } : {}),
      ...(notJudgedHere(r) ? { notJudged: true as const, notJudgedBy: r.stoppedBy } : {}),
    };
  }

  let wouldPass = 0;
  let wouldFail = 0;
  let wouldSkip = 0;
  let notJudged = 0;
  const wouldSkipBy: Partial<Record<StoppedBy | SkipClass, number>> = {};
  const notJudgedBy: Partial<Record<StoppedBy, number>> = {};
  const add = <K extends string>(by: Partial<Record<K, number>>, key: K, n = 1): void => {
    if (n > 0) by[key] = (by[key] ?? 0) + n;
  };
  const examples: RulePreviewResult['examples'] = [];

  /*
   * ONE regex budget for the whole preview, not one per trace. This loop
   * runs a caller-supplied pattern against up to maxTraces (cap 5000)
   * seedable outputs on the main thread — with no shared breaker, a
   * sandbox-defeating pattern×output pair cost ~142ms per trace, ~12
   * minutes of server freeze at the cap, from one self-serve request
   * (the deploy probe guesses payloads and cannot catch every such
   * pattern). Sharing the breaker means at most 3 traces pay the budget,
   * and the rule is not run on the rest. Those count as not judged: an
   * evaluation of one of them has a breaker of its own. The 3 count as
   * skips the deployed rule makes, by its pattern, which is the answer the
   * rule author needs from a preview.
   */
  const regexBudget = { breaches: 0 };
  const readsCalls = (rule.needs ?? []).includes('tool_calls');

  /*
   * A trace that holds a value nested too deep for the store to read back
   * is left out of the page and named in held_back (storage/stored-depth.ts):
   * it is counted as one the rule would not judge, as one nested deeper than
   * an evaluation reads is below.
   */
  const heldBack = traceResult.held_back?.length ?? 0;
  wouldSkip += heldBack;
  add(wouldSkipBy, 'defeated', heldBack);

  for (const trace of traceResult.traces) {
    // The store reads an output a trace was logged without back as null (without-nulls.ts).
    if (trace.output === undefined || trace.output === null) {
      wouldSkip++;
      add(wouldSkipBy, 'not_applicable');
      continue;
    }
    // A trace that arrived over OTLP stores its calls as TOOL spans and no tool_calls, and a page of traces does not carry spans: one indexed read for such a trace, and only for a rule that reads the calls.
    let spans: Span[] | undefined;
    try {
      spans = readsCalls && (trace.tool_calls === undefined || trace.tool_calls.length === 0) ? (trace.spans ?? (await storage.getSpansByTraceId(tenantId, trace.trace_id))) : trace.spans;
    } catch (err) {
      // Its spans nested too deep to read back: not judged, as above.
      if (!(err instanceof StoredValueTooDeepError)) throw err;
      wouldSkip++;
      add(wouldSkipBy, 'defeated');
      continue;
    }
    // Read as the engine reads a call: a field the trace was logged without, which the store gives back as null, is not sent.
    const context = withoutNulls({
      output: trace.output,
      input: trace.input,
      /*
       * What the agent did. An action_policy reads nothing else, and
       * previewed without it every stored trace skipped as "No tool calls
       * to check against the policy": the one rule type whose author most
       * needs to see which stored runs it would stop could not be shown one.
       */
      toolCalls: trace.tool_calls,
      spans,
      tools: trace.tools,
      ...costContextOf(trace),
      tokenUsage: trace.token_usage,
      regexBudget,
    });
    /*
     * The rule is called here without an evaluation, so the measure the
     * engine takes before its first rule is taken here, of what the rule is
     * handed (#1040): a trace whose output, input, calls, spans or catalogue
     * nest deeper than an evaluation reads is counted as one the rule would
     * not judge, and is not handed to it. A stored trace's metadata is not
     * handed to the rule, so it is not measured: a trace nested that deep
     * only there is previewed as the rule would judge it, though an
     * evaluation of it is refused.
     */
    if (nestsDeeperThanEvaluated(context)) {
      wouldSkip++;
      add(wouldSkipBy, 'defeated');
      continue;
    }
    const result = await inATurn(context);
    // The replay's one line of its own: its breaker is shared (above), so a trace it was not run on is not judged.
    if (notJudgedHere(result) || result.stoppedBy === 'breaker') {
      notJudged++;
      add(notJudgedBy, result.stoppedBy!);
    } else if (result.skipped) {
      wouldSkip++;
      add(wouldSkipBy, skipKey(result));
    } else if (result.passed) {
      wouldPass++;
    } else {
      wouldFail++;
      if (examples.length < 5) {
        examples.push({
          traceId: trace.trace_id,
          agentName: trace.agent_name,
          timestamp: trace.timestamp,
          outputPreview: trace.output.slice(0, 200),
        });
      }
    }
  }

  return {
    tracesEvaluated: traceResult.traces.length + heldBack,
    tracesInWindow: traceResult.total,
    wouldFail,
    wouldPass,
    wouldSkip,
    wouldSkipBy,
    notJudged,
    notJudgedBy,
    examples,
    windowSinceIso: since,
    ...(sample ? { sample } : {}),
  };
}
