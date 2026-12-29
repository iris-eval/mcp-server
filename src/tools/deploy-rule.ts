/*
 * deploy_rule MCP tool — programmatically add a custom eval rule.
 *
 * Mirror of the dashboard's Make-This-A-Rule composer, but callable
 * from an agent. An agent that observes a failure pattern can deploy
 * a rule without a human in the loop.
 *
 * Writes to ~/.iris/custom-rules.json (single source of truth) and
 * appends to the audit log. Persisted rules auto-load on server boot
 * and run on every future evaluation that runs the rule's evalType,
 * whichever door asked for it (eval_type="all", the default, runs them all).
 */
import { z } from 'zod';
import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import type { CustomRuleStore, ReplacedEntry } from '../custom-rule-store.js';
import { DuplicateRuleNameError, RULE_NAME_MESSAGE, RULE_NAME_PATTERN, RULE_TYPE_VALUES } from '../custom-rule-store.js';
import type { EvalEngine } from '../eval/engine.js';
import { builtInNameRefusalSaid, isBuiltInRuleName } from '../eval/built-in-names.js';
import { createCustomRule } from '../eval/rules/custom.js';
import { nextTurn } from '../eval/deadline.js';
import { schemaTimeForEvaluation } from '../eval/schema-validator.js';
import type { CustomRuleDefinition, EvalType } from '../types/eval.js';
import { LOCAL_TENANT, type TenantId } from '../types/tenant.js';
import { strictInput, strictNested } from './strict-input.js';
import { describeTool, ERROR_ENVELOPE_SENTENCE } from './describe.js';
import { advertisedOutput } from './advertise.js';
import { guarded, respond } from './respond.js';
import { duplicateRuleError, irisError } from './errors.js';
import { carriesFence, FENCE_RECOVERY, fenceQuote, fenceRecord, newFence, untrustedField, untrustedHeader } from './untrusted.js';
import { bare, joined, quoted, say, type Quote, type Sentence } from '../eval/text/sentence.js';
import { schemaTimeOfPost } from './post-time.js';
import { ALL_TOOLS_ON, type ToolIsOn } from './tool-switch.js';

const EvalTypeSchema = z.enum(['completeness', 'relevance', 'safety', 'cost', 'custom']);

/** One rule retired by a `replace: true` deploy: what the store deleted in its change (ReplacedEntry). */
export type ReplacedRule = ReplacedEntry;

/**
 * Once the deploy is made, what it deleted leaves the live engine: each id no
 * enabled rule in the store holds now. A rule deleted from among the rules
 * goes; so does an entry the deploy's own read had just put in quarantine,
 * registered when it was last enforced. An entry in quarantine that shares
 * its id with an enforced rule of another name leaves that rule registered.
 */
export function unregisterReplaced(engine: EvalEngine, store: CustomRuleStore, tenantId: TenantId, replaced: readonly ReplacedRule[]): void {
  if (replaced.length === 0) return;
  const held = new Set(store.enabledRules(tenantId).map((r) => r.id));
  for (const old of replaced) if (!held.has(old.id)) engine.unregisterRule(old.id);
}

/** The `warning` both deploy surfaces attach when a replace retired rules. */
export function replacedRulesWarning(name: string, replaced: ReplacedRule[]): string {
  return replacedRulesSaid(name, replaced).toString();
}

/** That warning as the sentence it is: the rule's name is the caller's text, and a quote in it (eval/text/sentence.ts). */
export function replacedRulesSaid(name: string, replaced: ReplacedRule[]): Sentence {
  const id = (r: ReplacedRule): Quote => bare('rule_id', r.id);
  if (!replaced.some((r) => r.quarantined)) {
    return say`Replaced ${replaced.length} previously deployed rule(s) named ${quoted('rule_name', name)} (${joined(replaced.map((r) => say`${id(r)}`), ', ')}); they no longer fire. Their audit rows are preserved.`;
  }
  return say`Replaced ${replaced.length} rule(s) named ${quoted('rule_name', name)} (${joined(replaced.map((r) => (r.quarantined ? say`${id(r)}, in quarantine` : say`${id(r)}`)), '; ')}); none of them runs. Their audit rows are preserved.`;
}

/*
 * Strict one level down, like evaluate_output's custom_rules entries
 * (#376): a misspelled `wieght` used to be dropped silently. `config`
 * stays free-form (its keys depend on `type` and are validated by the
 * store at deploy time). `name` is optional: the server always overwrites
 * it with the top-level rule name (#377), so requiring a value that is
 * then discarded only invited a mismatch.
 */
const CustomRuleDefinitionSchema = strictNested(
  {
    name: z
      .string()
      .min(1)
      .max(80)
      .optional()
      .describe('Ignored: the server overwrites it with the top-level `name`'),
    type: z.enum(RULE_TYPE_VALUES).describe('Check type — decides which config keys are required'),
    config: z
      .record(z.string(), z.unknown())
      .describe('Keys by type (regex_match/regex_no_match: pattern; min_length: min_length; max_length: max_length; contains/excludes_keywords: keywords; cost_threshold: max_cost; json_schema: schema, optional; action_policy: allow and/or deny). regex_no_match and excludes_keywords also take read, optional'),
    weight: z.number().positive().optional().describe('Weight in the weighted score (default 1; must be > 0)'),
  },
  'definition',
);

/*
 * Built per server: where delete_rule is turned off (tool-switch.ts),
 * replace: true is refused, since it deletes a rule, and the descriptions
 * say so instead of offering it.
 */
const inputSchemaFor = (on: ToolIsOn) => ({
  // 80 mirrors the persisted store's cap (custom-rule-store.ts). The tool
  // used to allow 120, so a 100-char name passed the tool schema and then
  // surfaced the store's ZodError as a raw 500 (#332). One limit, enforced
  // at the boundary, fails cleanly as a 400.
  name: z
    .string()
    .min(1)
    .max(80)
    .regex(RULE_NAME_PATTERN, RULE_NAME_MESSAGE)
    .describe(
      on('delete_rule')
        ? 'Rule name, 1-80 letters, digits, dots, dashes and underscores (used in eval results). Must be unique among deployed rules unless replace=true, and may not be the name of a rule Iris ships'
        : 'Rule name, 1-80 letters, digits, dots, dashes and underscores (used in eval results). Must be unique among deployed rules, and may not be the name of a rule Iris ships',
    ),
  description: z
    .string()
    .max(500)
    .optional()
    .describe('What this rule checks for and why it matters'),
  eval_type: EvalTypeSchema.optional().describe(
    'The bundle this rule fires in (and on eval_type="all"); pass one of eval_type / evalType',
  ),
  evalType: EvalTypeSchema.optional().describe(
    'camelCase alias of eval_type, accepted for compatibility — prefer eval_type (snake_case is canonical across the tools)',
  ),
  severity: z
    .enum(['low', 'medium', 'high', 'critical'])
    .default('medium')
    .describe('What a FAILURE of this rule means. low/medium: informational — contributes to the weighted score only (plus dashboard sort + audit alerts). high/critical: hard-fail — a failing evaluation of this rule forces the overall passed=false regardless of the weighted score'),
  definition: CustomRuleDefinitionSchema.describe('The check: type, config and optional weight; an unknown key is rejected'),
  source_moment_id: z
    .string()
    .optional()
    .describe('Optional id of the Decision Moment this rule came from; pass one of source_moment_id / sourceMomentId'),
  sourceMomentId: z
    .string()
    .optional()
    .describe('camelCase alias of source_moment_id, accepted for compatibility — prefer source_moment_id'),
  replace: z
    .boolean()
    .default(false)
    .describe(
      on('delete_rule')
        ? 'true replaces a deployed rule of the same name, or one stored in quarantine (fresh id, audit kept); false (default) refuses'
        : 'false (default) refuses a name taken by a deployed rule or one stored in quarantine. true is refused on this server: it deletes those rules, and the operator turned that off over MCP',
    ),
});

/*
 * Exactly one spelling of each aliased argument. Both spellings present
 * (even with equal values) is refused rather than reconciled — a caller
 * sending both has a bug somewhere, and silently picking one hides it.
 */
const inputSchemaWithAliases = (on: ToolIsOn) => strictInput(inputSchemaFor(on)).superRefine((args, ctx) => {
  if (args.eval_type === undefined && args.evalType === undefined) {
    ctx.addIssue({ code: 'custom', path: ['eval_type'], message: 'eval_type is required (evalType is the accepted camelCase alias)' });
  } else if (args.eval_type !== undefined && args.evalType !== undefined) {
    ctx.addIssue({ code: 'custom', path: ['evalType'], message: 'pass either eval_type or evalType, not both' });
  }
  if (args.source_moment_id !== undefined && args.sourceMomentId !== undefined) {
    ctx.addIssue({ code: 'custom', path: ['sourceMomentId'], message: 'pass either source_moment_id or sourceMomentId, not both' });
  }
});

export const deployRuleOutputSchema = z.looseObject({
  untrusted: untrustedField,
  rule: z.looseObject({ id: z.string(), name: z.string() }).describe('the rule as persisted: id (rule-<hex>, keep it for delete_rule), name, description, evalType, severity, definition, enabled, createdAt, updatedAt, version, sourceMomentId'),
  replaced: z.array(z.looseObject({ id: z.string() })).optional().describe('with replace: true, the earlier rule(s) of the same name that were retired'),
  warning: z.string().optional().describe('with replace: true, one sentence naming what was retired'),
  effect: z.string().describe("what the rule does to a trace, in one sentence, from its severity and the settings this server runs with: whether it fails traces, or is reported and fails none"),
});

export function registerDeployRuleTool(
  server: McpServer,
  customRuleStore: CustomRuleStore,
  evalEngine: EvalEngine,
  on: ToolIsOn = ALL_TOOLS_ON,
): void {
  // replace: true deletes a rule, which is delete_rule's to do: where delete_rule is turned off, so is replace.
  const canReplace = on('delete_rule');
  server.registerTool(
    'deploy_rule',
    {
      title: 'Deploy Custom Rule',
      description: describeTool({
        summary:
          'Deploy a custom rule that runs on every future evaluation of its bundle — persisted, active immediately, audited.',
        does:
          'Stores the rule and loads it into the engine. eval_type says WHEN it fires (that bundle, and eval_type="all"); severity says what a failure does: low and medium lower the score, high and critical fail the verdict. definition.type picks the check, definition.config its keys. ' +
          (canReplace ? 'A taken name is refused; replace: true deletes the old rule.' : 'A taken name is refused; this server refuses replace: true.'),
        whenNot: canReplace
          ? 'For a one-off check (custom_rules on evaluate_output). To pause a rule (delete_rule with enabled: false).'
          : 'For a one-off check (custom_rules on evaluate_output). To pause a rule: the dashboard; to replace one: the dashboard API.',
        returns: deployRuleOutputSchema,
        errors:
          `IRIS_DUPLICATE_RULE; IRIS_INVALID_ARGUMENT for a built-in rule's name${canReplace ? '' : ' or for replace: true'}; IRIS_INVALID_RULE_CONFIG, naming the field; IRIS_STORAGE_ERROR. ` + ERROR_ENVELOPE_SENTENCE,
        siblings: {
          list_rules: 'see what is deployed',
          delete_rule: 'remove or disable',
          evaluate_output: 'where it fires',
        },
        on,
      }),
      inputSchema: inputSchemaWithAliases(on),
      outputSchema: advertisedOutput(deployRuleOutputSchema),
      annotations: {
        readOnlyHint: false,
        // replace: true deletes the rule it replaces, so the tool may destroy: the specification's "may perform destructive updates".
        destructiveHint: true,
        idempotentHint: false,
        openWorldHint: false,
      },
    },
    guarded(async (args, extra) => {
      /*
       * A deploy compiles its rule's schema or probes its pattern before it
       * stores the rule, and one POST may carry up to 100 deploys: each takes
       * the thread in a turn of its own, as an evaluation does (deadline.ts,
       * nextTurn), and the checks of one POST share its time (post-time.ts).
       */
      const post = schemaTimeOfPost(extra);
      const endTurn = await nextTurn();
      try {
        if (carriesFence(args)) {
          throw irisError('IRIS_INVALID_ARGUMENT', say`The rule carries an <untrusted_…> tag, which marks stored text on a read and is not part of it. Nothing was deployed.`, {
            recovery: [FENCE_RECOVERY],
            retryable: false,
          });
        }
        // A custom rule may not take the name of a rule Iris ships (eval/built-in-names.ts): the two would carry one name in every result.
        if (isBuiltInRuleName(args.name)) {
          throw irisError('IRIS_INVALID_ARGUMENT', say`${builtInNameRefusalSaid([args.name])} Nothing was deployed.`, {
            field: 'name',
            recovery: [say`Deploy the rule under a name of its own: list_rules lists the rules Iris ships under built_in.`],
            retryable: false,
          });
        }
        const evalType = (args.eval_type ?? args.evalType) as EvalType;
        const sourceMomentId = args.source_moment_id ?? args.sourceMomentId;

        // One name governs removing a rule: on a server without delete_rule, replace: true is refused before anything is read or written.
        if (args.replace && !canReplace) {
          throw irisError(
            'IRIS_INVALID_ARGUMENT',
            say`replace: true deletes every rule of the same name, those stored in quarantine too, once this one has passed its checks, and the operator of this server turned off removing rules over MCP. Nothing was deployed.`,
            {
              field: 'replace',
              recovery: [
                say`Ask the person who runs this server to replace it through the dashboard API.`,
                say`Or deploy this rule under a name that is not taken, without replace.`,
              ],
              retryable: false,
            },
          );
        }

        // Server overrides the inner definition's `name` so it always matches
        // the user-facing rule name — same normalization the dashboard's
        // deploy route applies. Also keeps the tool's 80-char cap authoritative
        // (an unchecked definition.name used to reach the store and surface its
        // ZodError as a raw 500).
        const definition: CustomRuleDefinition = {
          ...(args.definition as Omit<CustomRuleDefinition, 'name'> & { name?: string }),
          name: args.name,
        };

        // Same-name redeploy (#373), as the dashboard's deploy route does it
        // (DeployRuleInput.replace). The store throws, nothing deployed, when
        // the name is taken and replace is false; that becomes
        // IRIS_DUPLICATE_RULE, with the ways out this server has. With replace, it deletes what this rule
        // replaces in the deploy's own change, once the rule has passed its checks.
        // OSS: MCP tools operate under LOCAL_TENANT. See list-rules.ts for context.
        let deployed: ReturnType<CustomRuleStore['deployReplacing']>;
        try {
          deployed = customRuleStore.deployReplacing(LOCAL_TENANT, {
            replace: args.replace,
            name: args.name,
            description: args.description,
            evalType,
            severity: args.severity,
            definition,
            sourceMomentId,
            user: 'mcp',
            ...(post ? { checkTime: schemaTimeForEvaluation(post) } : {}),
          });
        } catch (err) {
          if (err instanceof DuplicateRuleNameError) throw duplicateRuleError(err.message, err.taken, on);
          throw err;
        }
        const { rule, replaced } = deployed;

        // Register with the live engine so the rule fires on the very next
        // evaluate_output call — the "activates immediately for the running
        // process" this description promises. Previously only the dashboard's
        // deploy route did this; MCP deploys silently waited for a restart.
        // Registered under its rule id so delete_rule can hot-remove it.
        // Severity rides along: high/critical makes the rule hard-failing.
        unregisterReplaced(evalEngine, customRuleStore, LOCAL_TENANT, replaced);
        evalEngine.registerRule(rule.evalType, createCustomRule(rule.definition, rule.severity), rule.id);

        // The rule comes back as list_rules gives it: its description and its definition are the caller's text, inside the fence (untrusted.ts).
        const fence = newFence();
        const stored = fenceRecord(fence, rule);
        const retired = replaced.map((r) => fenceRecord(fence, r));
        const warning = replacedRulesSaid(args.name, replaced).render((q) => fenceQuote(fence, q));
        return respond(deployRuleOutputSchema, {
          ...untrustedHeader(fence),
          rule: stored,
          ...(replaced.length > 0 ? { replaced: retired, warning } : {}),
          // What the rule just deployed does to a trace (rule-effect.ts): a rule stored at `medium` reports, and this says so where it was deployed.
          effect: evalEngine.customRuleEffect(rule),
        });
      } finally {
        endTurn();
      }
    }),
  );
}
