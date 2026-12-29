/*
 * delete_rule MCP tool — remove a deployed custom rule, or disable /
 * re-enable one without removing it.
 *
 * Destructive counterpart to deploy_rule. Removes the rule from
 * ~/.iris/custom-rules.json AND unregisters it from the live eval
 * engine, so it stops firing on the very next evaluate_output call —
 * no restart needed. Appends a `rule.delete` entry to the audit log.
 *
 * With `enabled` present the call is a TOGGLE instead: the rule stays in
 * the store with its history and provenance, is unregistered from (or
 * re-registered with) the live engine, and a `rule.toggle` audit row is
 * written. The descriptions used to point at "the dashboard's toggle
 * affordance" for this — which did not exist on any surface; the store
 * had setEnabled() and nothing called it. This is the MCP path to it.
 *
 * Past eval_results that referenced this rule stay intact — the
 * history is preserved even after the rule is removed. The audit
 * log row is the permanent record that the rule ever existed.
 */
import { z } from 'zod';
import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import type { CustomRuleStore } from '../custom-rule-store.js';
import type { EvalEngine } from '../eval/engine.js';
import { createCustomRule } from '../eval/rules/custom.js';
import { builtInNameNotEnabledSaid, isBuiltInRuleName } from '../eval/built-in-names.js';
import { say } from '../eval/text/sentence.js';
import { LOCAL_TENANT } from '../types/tenant.js';
import { irisError } from './errors.js';
import { strictInput } from './strict-input.js';
import { describeTool, ERROR_ENVELOPE_SENTENCE } from './describe.js';
import { ALL_TOOLS_ON, type ToolIsOn } from './tool-switch.js';
import { advertisedOutput } from './advertise.js';
import { guarded, respond } from './respond.js';
import { fenceRecord, newFence, untrustedField, untrustedHeader } from './untrusted.js';

const inputSchemaFor = (on: ToolIsOn) => ({
  rule_id: z
    .string()
    .regex(/^rule-[a-z0-9]+$/)
    .describe(
      on('deploy_rule')
        ? 'Rule id to delete or toggle (format: rule-<hex>); obtained from list_rules or deploy_rule response'
        : 'Rule id to delete or toggle (format: rule-<hex>); obtained from list_rules',
    ),
  enabled: z
    .boolean()
    .optional()
    .describe('When present the rule is kept: false disables it (stops firing), true re-enables it. Omit to delete'),
});

export const deleteRuleOutputSchema = z.looseObject({
  untrusted: untrustedField,
  deleted: z.boolean().describe('true when a rule was removed; always false on a toggle'),
  rule_id: z.string().describe('the id that was asked for'),
  toggled: z.boolean().optional().describe('toggle only: true when the rule exists (also when it was already in the requested state)'),
  enabled: z.boolean().optional().describe('toggle only: the rule\'s state after the call'),
  rule: z.looseObject({}).optional().describe('toggle only: the rule as stored'),
});

export function registerDeleteRuleTool(
  server: McpServer,
  customRuleStore: CustomRuleStore,
  evalEngine: EvalEngine,
  on: ToolIsOn = ALL_TOOLS_ON,
): void {
  // Where deploy_rule is turned off (tool-switch.ts), no text here points at it.
  const canDeploy = on('deploy_rule');
  server.registerTool(
    'delete_rule',
    {
      title: 'Delete or Disable Custom Rule',
      description: describeTool({
        summary:
          'Remove a deployed custom rule — or, with enabled, disable or re-enable it without removing it — effective on the next evaluation.',
        does:
          'Without enabled: deletes the rule, or the entry in quarantine with that id (list_rules shows both), and writes an audit entry; deleted is false when neither has that id. With enabled: false stops it firing and keeps it stored, true re-enables it. Past evaluations are untouched.',
        whenNot: canDeploy
          ? 'On built-in rules (they are not in the store). To replace a rule (deploy_rule with replace: true).'
          : 'On built-in rules (they are not in the store). To replace a rule: the dashboard API.',
        returns: deleteRuleOutputSchema,
        errors:
          "IRIS_STORAGE_ERROR. A malformed rule_id is refused. IRIS_INVALID_ARGUMENT for turning on a paused rule under a built-in rule's name. " + ERROR_ENVELOPE_SENTENCE,
        siblings: {
          deploy_rule: 'add or replace a rule',
          list_rules: 'find the id',
          evaluate_output: 'where the rule fires',
        },
        on,
      }),
      inputSchema: strictInput(inputSchemaFor(on)),
      outputSchema: advertisedOutput(deleteRuleOutputSchema),
      annotations: {
        readOnlyHint: false,
        destructiveHint: true,
        idempotentHint: false,
        openWorldHint: false,
      },
    },
    guarded(async (args) => {
      // OSS: MCP tools operate under LOCAL_TENANT. See list-rules.ts for context.
      if (args.enabled !== undefined) {
        // A paused rule stored under the name of a rule Iris ships (by an earlier version) stays paused: turning it on is how such a name would come back in (eval/built-in-names.ts).
        const stored = args.enabled ? customRuleStore.get(LOCAL_TENANT, args.rule_id) : undefined;
        if (stored && !stored.enabled && isBuiltInRuleName(stored.name)) {
          throw irisError('IRIS_INVALID_ARGUMENT', builtInNameNotEnabledSaid(stored), {
            field: 'enabled',
            recovery: [
              canDeploy
                ? say`Deploy the rule again under a name of its own (deploy_rule), then delete this one (delete_rule without enabled).`
                : say`Deploy the rule again under a name of its own from the dashboard, then delete this one (delete_rule without enabled).`,
            ],
            retryable: false,
          });
        }
        const rule = customRuleStore.setEnabled(LOCAL_TENANT, args.rule_id, args.enabled, 'mcp');
        if (!rule) {
          return respond(deleteRuleOutputSchema, { deleted: false, toggled: false, rule_id: args.rule_id });
        }
        // Mirror the store in the live engine, so the toggle is immediate
        // (registerRule is idempotent by id — re-enabling an already-live
        // rule does not stack a second copy).
        if (rule.enabled) {
          evalEngine.registerRule(rule.evalType, createCustomRule(rule.definition, rule.severity), rule.id);
        } else {
          evalEngine.unregisterRule(rule.id);
        }
        // The rule as stored: its name, description and definition were written by whoever deployed it (untrusted.ts).
        const fence = newFence();
        const asStored = fenceRecord(fence, rule);
        return respond(deleteRuleOutputSchema, { ...untrustedHeader(fence), deleted: false, toggled: true, rule_id: args.rule_id, enabled: rule.enabled, rule: asStored });
      }

      const deleted = customRuleStore.delete(LOCAL_TENANT, args.rule_id, 'mcp');
      if (deleted) {
        // Hot-remove from the live engine so the rule stops firing on the
        // very next evaluate_output call — the "stops firing immediately on
        // the live process" this description promises (#332). No-op when the
        // rule was never registered in this process.
        evalEngine.unregisterRule(args.rule_id);
      }
      return respond(deleteRuleOutputSchema, { deleted, rule_id: args.rule_id });
    }),
  );
}
