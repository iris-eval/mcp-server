import { z } from 'zod';
import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import type { IStorageAdapter } from '../types/query.js';
import { LOCAL_TENANT } from '../types/tenant.js';
import { CostCapError, evaluateWithLLMJudge, judgeCallBeforeSpend, UnreadTextError } from '../eval/llm-judge/evaluator.js';
import { judgeEvalResult } from '../eval/llm-judge/persisted.js';
import type { EvalEngine } from '../eval/engine.js';
import { verdictSchema } from '../eval/response-schema.js';
import { findPricing, MODEL_PRICING, supportedModelsSummary } from '../eval/llm-judge/pricing.js';
import { takesTemperature, type LLMProvider } from '../eval/llm-judge/client.js';
import { DEFAULT_JUDGE_DEADLINE_MS, MAX_TIMER_MS } from '../eval/llm-judge/deadline.js';
import type { TemplateName } from '../eval/llm-judge/templates/index.js';
import { generateEvalId } from '../utils/ids.js';
import { JUDGE_COST_CAP_VAR, JUDGE_DEFAULT_COST_CAP_USD, JUDGE_KEY_VARS, judgeRecovery } from '../judge-enablement.js';
import { DailyBudgetError, asRecord, asWarning, judgeBudgetFor, judgeCostCeiling } from './operator-ceilings.js';
import { strictInput } from './strict-input.js';
import { getTraceOrThrow, insertLinkedEvalResult } from './trace-link.js';
import { besideNote } from '../eval/of-record.js';
import { evidenceOf } from '../eval/evidence.js';
import { agentModelOf, sameFamily, sameFamilyWarning } from '../eval/llm-judge/family.js';
import { describeTool, ERROR_ENVELOPE_SENTENCE } from './describe.js';
import { advertisedOutput } from './advertise.js';
import { irisError, type IrisWarningCode } from './errors.js';
import { evaluationLinks, guarded, respond } from './respond.js';
import { fenceEvaluation, newFence, untrustedField, untrustedHeader } from './untrusted.js';
import { bare, own, quoted, said, say } from '../eval/text/sentence.js';
import { CAPABILITIES_RESOURCE_URI } from '../resources/uris.js';

const inputSchema = {
  output: z.string().min(1).describe('The agent output text to evaluate'),
  template: z
    .enum(['accuracy', 'helpfulness', 'safety', 'correctness', 'faithfulness', 'task_completed', 'relevance'])
    .describe(
      'The question the judge answers; correctness needs expected, relevance needs input, faithfulness and task_completed read source_material',
    ),
  model: z
    .string()
    .describe(
      `Model ID. Supported: ${supportedModelsSummary()}; an unknown id is refused with the full priced list. Required — cost varies a hundredfold across models`,
    ),
  provider: z.enum(['anthropic', 'openai']).optional().describe('Auto-detected from model when omitted'),
  input: z.string().optional().describe('User question / prompt that produced the output (required for relevance; improves helpfulness and safety)'),
  expected: z.string().optional().describe('Reference answer (required for correctness template)'),
  source_material: z.string().optional().describe('Provided RAG sources (required for faithfulness template)'),
  trace_id: z.string().optional().describe('A stored trace (from log_trace / get_traces) to keep this evaluation beside (reference_trace_id); an unknown id is refused with nothing spent'),
  agent_model: z
    .string()
    .min(1)
    .optional()
    .describe('The model that produced the output, for the same-family warning, when no linked trace records it'),
  max_cost_usd: z
    .number()
    .positive()
    .optional()
    .describe(`Cost cap in USD for this call, at most the operator's ${JUDGE_COST_CAP_VAR} (default ${JUDGE_DEFAULT_COST_CAP_USD}). The worst case (two attempts, full max_output_tokens) is computed before the call and refused if it exceeds the cap`),
  max_output_tokens: z.number().int().positive().max(4096).optional().describe('Judge output token cap; default 512'),
  temperature: z
    .number()
    .min(0)
    .max(2)
    .optional()
    .describe('Sampling temperature, default 0, sent only to a model that takes one: Claude 4.7 and later and OpenAI\'s reasoning models are sent none and judge at their own default, with IRIS_ARGUMENT_NOT_SENT when one was set'),
  timeout_ms: z.number().int().positive().max(MAX_TIMER_MS).optional().describe(`The call's deadline in ms, which every request to the provider, its reply and the wait after a rate limit share; default ${DEFAULT_JUDGE_DEADLINE_MS}, at most ${MAX_TIMER_MS}`),
};

/** The models the pricing table knows, so an unknown one can be refused with the valid list. */
export function supportedModels(): string[] {
  return MODEL_PRICING.map((m) => m.model);
}

export function inferProvider(model: string): LLMProvider {
  const pricing = findPricing(model);
  if (!pricing) {
    // The model's name is the caller's argument: a quote.
    throw irisError('IRIS_JUDGE_UNKNOWN_MODEL', say`Unknown model ${quoted('judge_model', model)}: its provider and price are not known, so the cost cap cannot be enforced.`, {
      field: 'model',
      valid: supportedModels(),
      recovery: [say`Pass one of the supported models (see valid).`, say`Pass provider explicitly only for a model in the list whose id is ambiguous.`],
    });
  }
  return pricing.provider;
}

/**
 * A temperature set for a model that takes none (client.ts, takesTemperature)
 * is not sent: the call is still made, at the model's own default, and the
 * response says so rather than spending a refused request.
 */
export function temperatureNotSent(model: string): { code: IrisWarningCode; message: string; field: string } {
  // The model's name is the caller's argument: a quote in the sentence (text/sentence.ts).
  return { code: 'IRIS_ARGUMENT_NOT_SENT', field: 'temperature', message: said`${bare('judge_model', model)} takes no temperature but its default, so the one set was not sent: the model judged at its own default.` };
}

/**
 * The key for the provider, from this process's environment. Missing is
 * IRIS_JUDGE_NOT_ENABLED with the enable steps as recovery — the fact
 * users get wrong is that a shell export does not reach the process an
 * MCP client spawns, and the steps say so.
 */
export function resolveApiKey(provider: LLMProvider, toolName: 'evaluate_with_llm_judge' | 'verify_citations' = 'evaluate_with_llm_judge'): string {
  const variable = JUDGE_KEY_VARS[provider];
  const key = process.env[variable];
  if (!key) {
    // The tool's name is one of the two this function's type writes, the variable is read from the table of each provider's key variable, and the steps are written in judge-enablement.ts. The provider came through the call or the price table: a quote.
    throw irisError('IRIS_JUDGE_NOT_ENABLED', say`${own(toolName)} needs ${own(variable)} in the environment of the process that runs Iris; no key for ${bare('provider', provider)} reached this process. Nothing was spent.`, {
      field: variable,
      recovery: judgeRecovery(provider).map((step) => say`${own(step)}`),
      see: CAPABILITIES_RESOURCE_URI,
    });
  }
  return key;
}

export const judgeOutputSchema = z.looseObject({
  untrusted: untrustedField,
  id: z.string().describe('the evaluation id; read it back at iris://evaluations/{id}'),
  reference_trace_id: z.string().optional().describe('the trace this judgment is kept beside, when one was named; it is not that trace\'s verdict'),
  score: z.number().describe('0..1 from the judge'),
  passed: z.boolean().describe('the verdict: the score against the template\'s threshold, which is pass_threshold below. Not the model\'s own boolean — that is self_reported_pass'),
  verdict: verdictSchema.optional().describe('composer verdict, as evaluate_output prints'),
  pass_threshold: z.number().describe('the threshold the score was read against, so you can check the arithmetic'),
  self_reported_pass: z.boolean().optional().describe('what the model said about passing, when it said anything. Recorded, never obeyed'),
  disagreement: z.boolean().optional().describe('true when the model\'s own boolean disagrees with the threshold verdict — its rubric and its judgement have come apart on this output'),
  rationale: z.string().describe('the judge\'s reasoning, in its words'),
  dimensions: z.record(z.string(), z.unknown()).describe('per-dimension sub-scores for the template'),
  model: z.string().describe('the model that judged'),
  provider: z.enum(['anthropic', 'openai']).describe('the provider called'),
  template: z.string().describe('the template used'),
  input_tokens: z.number().describe('tokens sent, across both attempts when a retry ran'),
  output_tokens: z.number().describe('tokens received, across both attempts when a retry ran'),
  cost_usd: z.number().nullable().describe('the exact spend from the pricing table'),
  latency_ms: z.number().describe('wall time of the provider call(s)'),
  raw_response_id: z.string().optional().describe('the provider\'s response id, for your own audit'),
  redacted: z.record(z.string(), z.number()).optional().describe('per no_pii label, the values replaced before the call; absent when none was'),
  warnings: z
    .array(z.looseObject({ code: z.string(), message: z.string() }))
    .optional()
    .describe('IRIS_JUDGE_SAME_FAMILY: the judge shares a model family with the agent; warned, never refused. IRIS_ARGUMENT_NARROWED: max_cost_usd asked for more than the operator\'s cap, and the cap applied. IRIS_ARGUMENT_NOT_SENT: temperature was set for a model that takes none, so none was sent'),
});

export function registerEvaluateWithLLMJudgeTool(
  server: McpServer,
  storage: IStorageAdapter,
  engine: EvalEngine,
): void {
  const judgeBudget = judgeBudgetFor(engine, storage);
  server.registerTool(
    'evaluate_with_llm_judge',
    {
      title: 'Evaluate With LLM Judge',
      description: describeTool({
        summary:
          'Score an output with an LLM judge on your own key: a 0..1 score, a rationale, the spend.',
        does:
          `Calls Anthropic or OpenAI with ${JUDGE_KEY_VARS.anthropic} or ${JUDGE_KEY_VARS.openai}; Iris never proxies. correctness needs expected, relevance input, faithfulness source_material. Worst-case cost must fit max_cost_usd first.`,
        whenNot:
          'For length, keyword, PII or cost checks (evaluate_output, free).',
        returns: judgeOutputSchema,
        errors:
          'IRIS_INVALID_ARGUMENT; IRIS_JUDGE_NOT_ENABLED; IRIS_JUDGE_UNKNOWN_MODEL; IRIS_UNKNOWN_TRACE; IRIS_BUDGET_EXCEEDED; IRIS_PROVIDER_ERROR. ' + ERROR_ENVELOPE_SENTENCE,
        siblings: {
          evaluate_output: 'the free deterministic path',
          verify_citations: 'citation grounding',
        },
      }),
      inputSchema: strictInput(inputSchema),
      outputSchema: advertisedOutput(judgeOutputSchema),
      annotations: {
        readOnlyHint: false,      // Writes eval_result; also spends money (external API cost)
        destructiveHint: false,   // Creates data; doesn't overwrite or delete
        idempotentHint: false,    // Temperature > 0 may vary; even at T=0 provider non-determinism is possible; cost also varies per call
        openWorldHint: true,      // Calls external APIs (Anthropic / OpenAI) — touches the world beyond local process
      },
    },
    guarded(async (args) => {
      // Refused before the key, the trace or the provider is touched: a relevance judgment with no request has nothing to compare.
      if (args.template === 'relevance' && (args.input === undefined || args.input.trim() === '')) {
        throw irisError('IRIS_INVALID_ARGUMENT', say`The relevance template judges an output against the request that produced it, and no input was given. Nothing was spent.`, {
          field: 'input',
          recovery: [say`Pass the request (the user question or prompt) as input.`],
          retryable: false,
        });
      }
      const provider = (args.provider as LLMProvider | undefined) ?? inferProvider(args.model);
      const apiKey = resolveApiKey(provider);
      // The operator's cap is a ceiling: max_cost_usd may lower it for this call, never raise it (operator-ceilings.ts).
      const cost = judgeCostCeiling(args.max_cost_usd);
      const maxCostUsd = cost.value;

      // An unknown trace_id is refused BEFORE the provider call — the old
      // path spent the judge's money and then failed the INSERT with a raw
      // "FOREIGN KEY constraint failed" (#376).
      let agentModel: string | null = args.agent_model ?? null;
      if (args.trace_id) {
        const trace = await getTraceOrThrow(storage, LOCAL_TENANT, args.trace_id);
        agentModel ??= agentModelOf(trace);
      }
      /*
       * A judge from the agent's own family: the score still
       * stands, but a reader is told it is a same-family opinion. Warned,
       * never refused — the caller may have no other key.
       */
      const warnings: Array<{ code: string; message: string; field?: string }> = [
        ...(cost.warning ? [asWarning(cost.warning)] : []),
        ...(agentModel !== null && sameFamily(args.model, agentModel) ? [sameFamilyWarning(args.model, agentModel)] : []),
        ...(args.temperature !== undefined && !takesTemperature(provider, args.model) ? [temperatureNotSent(args.model)] : []),
      ];

      const params = {
        output: args.output,
        template: args.template as TemplateName,
        model: args.model,
        provider,
        apiKey,
        input: args.input,
        expected: args.expected,
        sourceMaterial: args.source_material,
        maxCostUsdPerEval: maxCostUsd,
        maxOutputTokens: args.max_output_tokens,
        temperature: args.temperature,
        timeoutMs: args.timeout_ms,
      };
      /*
       * The daily budget every judge call on this key draws on: the call's
       * worst case, priced as the per-call cap prices it, must fit in what is
       * left today, or nothing is spent. A call over the per-call cap is not
       * reserved: the evaluator refuses it before any spend.
       */
      const before = judgeCallBeforeSpend(params);
      // A text the redaction could not read whole is refused here, ahead of the day's budget, so it answers IRIS_INVALID_ARGUMENT on any day. Nothing is spent.
      if (before.unread.length > 0) throw new UnreadTextError(before.unread);
      const worst = before.worstCaseUsd;
      const hold = worst !== null && worst <= maxCostUsd ? judgeBudget().gate(LOCAL_TENANT)(worst) : null;
      if (hold !== null && !hold.ok) throw new DailyBudgetError(hold.reason);
      let result;
      try {
        result = await evaluateWithLLMJudge(params);
      } catch (err) {
        // Refused before the call (over the cap; or a text the redaction could not read whole, refused above and checked again by the evaluator), nothing was spent; any other failure may have been billed, so its worst case stays counted.
        if (hold?.ok) {
          if (err instanceof CostCapError || err instanceof UnreadTextError) hold.release();
          else hold.settle(null);
        }
        throw err;
      }
      if (hold?.ok) hold.settle(result.costUsd);

      // Persist to eval_results so the dashboard can surface it.
      // eval_type='custom' — LLM judge scores span all 4 heuristic
      // categories (accuracy, helpfulness, safety, faithfulness); 'custom'
      // is the honest bucket. rule_results[0] captures per-dimension
      // breakdown + provider metadata for audit.
      const evalId = generateEvalId();
      // The composer's verdict on the judgment, stored with it.
      const row = engine.verdictOf(
        judgeEvalResult({
          id: evalId,
          output: args.output,
          expected: args.expected,
          template: result.template,
          provider: result.provider,
          model: result.model,
          score: result.score,
          passed: result.passed,
          rationale: result.rationale,
          selfReportedPass: result.selfReportedPass,
          costUsd: result.costUsd,
          inputTokens: result.inputTokens,
          outputTokens: result.outputTokens,
        }),
        // The text the caller passed, through the agent's own tool.
        evidenceOf({ output: args.output, input: args.input, expected: args.expected, recordedBy: 'agent' }),
        cost.warning ? [asRecord(cost.warning)] : undefined,
      );
      /*
       * A judgment answers the judge's question about the text the caller
       * passed. Named beside a trace, it is listed with the trace's
       * evaluations and is never the trace's verdict (eval/of-record.ts): a
       * lenient template must not be able to turn a failed trace into a
       * passed one.
       */
      if (args.trace_id) {
        row.reference_trace_id = args.trace_id;
        if (row.provenance) row.provenance = { ...row.provenance, beside: ['judge'] };
      }
      await insertLinkedEvalResult(storage, LOCAL_TENANT, row);
      const interpretations = [...(args.trace_id ? [besideNote(args.trace_id, ['judge'])] : []), ...(row.interpretations ?? [])];

      // What a judge wrote after reading the caller's text, and what the text and its sources said, are inside the fence on the live answer as on a later read (untrusted.ts).
      const fence = newFence();
      const answer = fenceEvaluation(fence, {
        id: evalId,
        ...(args.trace_id ? { reference_trace_id: args.trace_id } : {}),
        score: result.score,
        passed: row.passed,
        ...(row.verdict ? { verdict: row.verdict } : {}),
        ...(interpretations.length ? { interpretations } : {}),
        pass_threshold: result.passThreshold,
        ...(result.selfReportedPass !== undefined ? { self_reported_pass: result.selfReportedPass } : {}),
        ...(result.disagreement ? { disagreement: true } : {}),
        rationale: result.rationale,
        dimensions: result.dimensions,
        model: result.model,
        provider: result.provider,
        template: result.template,
        input_tokens: result.inputTokens,
        output_tokens: result.outputTokens,
        cost_usd: result.costUsd,
        latency_ms: result.latencyMs,
        raw_response_id: result.rawResponseId,
        ...(result.redacted ? { redacted: result.redacted } : {}),
        ...(warnings.length > 0 ? { warnings } : {}),
      });
      return respond(judgeOutputSchema, { ...untrustedHeader(fence), ...answer }, evaluationLinks(evalId, args.trace_id));
    }),
  );
}
