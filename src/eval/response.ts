/*
 * One serializer for the evaluation response.
 *
 * Three surfaces used to hand-build the same JSON — the evaluate_output
 * tool, the HTTP ingest route and (its own shape) the judge tool — and each
 * had to remember every optional field on its own; `critical_skipped` was
 * missing from one for a release, and `trace_id` was set on the result and
 * echoed by none. This is the one place the response is assembled; the
 * response schema (src/eval/response-schema.ts) describes what it emits and
 * the drift-lock validates it against the real handlers.
 */
import type { EvalResult } from '../types/eval.js';
import { ruleStateOf } from './stamp.js';
import { besideNote, type BesideReason } from './of-record.js';
import { verdictForResponse } from './next-step.js';
import type { DormantRule } from './dormant.js';
import type { RuleChangesSinceStart } from '../custom-rule-store.js';

export interface EvaluationResponseOptions {
  /** The trace the evaluation is a verdict on, echoed so a caller can join the two without a second read. Ignored for an evaluation made beside a trace. */
  traceId?: string;
  /** Present only when `eval_type` was omitted and the default ran. */
  note?: string;
  /** Quarantined gating rules on this server, carried as coverage.dormant (a gate reads the verdict, never list_rules). */
  dormant?: DormantRule[];
  /**
   * Deployed-rule changes since the server started, when there were any.
   * Set only where a verdict is being produced now (the tools and the
   * ingest routes), never on a stored evaluation read back later.
   */
  rulesChanged?: RuleChangesSinceStart | null;
}

/** The response body for an evaluation — what the tool returns as text and, later, as structured content. */
/**
 * The EvalResult fields the response deliberately does NOT carry — the
 * documented private set of invariant 13 ("nothing the composer computes is
 * dropped on the way out"). Each is either the caller's own text echoed
 * back or storage metadata:
 *   output_text / expected_text — the text the caller sent (the resource
 *     iris://evaluations/{id} carries it for a later reader);
 *   created_at — the storage timestamp;
 *   eval_cost_usd / eval_tokens — the judge's own spend, reported by the
 *     judge tool's envelope, not by the deterministic evaluation.
 * Every other field the engine sets appears in the response when it has a
 * value; tests/unit/eval/nothing-dropped.test.ts holds the two sets equal.
 */
export const PRIVATE_RESULT_KEYS = ['output_text', 'expected_text', 'created_at', 'eval_cost_usd', 'eval_tokens'] as const;

export function toEvaluationResponse(result: EvalResult, options: EvaluationResponseOptions = {}): Record<string, unknown> {
  // One or the other, never both: `trace_id` says "the verdict of that trace", and an evaluation made beside a trace is not one.
  const beside = result.reference_trace_id;
  const traceId = beside ? undefined : (options.traceId ?? result.trace_id);
  /*
   * The sentence that says so rides with the composer's own, built here from
   * what the row stores, so the live response and every later read carry it.
   */
  const interpretations = [
    ...(beside ? [besideNote(beside, (result.provenance?.beside ?? []) as BesideReason[])] : []),
    ...(result.interpretations ?? []),
  ];
  return {
    /*
     * The verdict first (0.26.0), and on a failed one its words first in it
     * (eval/next-step.ts): what went wrong and what to change lead what a
     * reader of the response meets, a person or an agent. The trace it is
     * the verdict of, or the one it was made beside, is known here, and its
     * words name it (eval/next-step.ts, verdictForResponse).
     */
    ...(result.verdict ? { verdict: verdictForResponse(result, { traceId, besideTraceId: beside }) } : {}),
    id: result.id,
    ...(traceId ? { trace_id: traceId } : {}),
    ...(beside ? { reference_trace_id: beside } : {}),
    // Echo which bundle actually ran. Without this, a caller who omitted
    // eval_type could not tell a "safety pass" from a completeness eval
    // that never ran a single safety rule.
    eval_type: result.eval_type,
    score: result.score,
    passed: result.passed,
    ...(result.critical_failures?.length ? { critical_failures: result.critical_failures } : {}),
    // The other half of the veto contract: every critical rule that SKIPPED
    // is named so a fail-closed gate can treat the evaluation as unknown.
    ...(result.critical_skipped?.length ? { critical_skipped: result.critical_skipped } : {}),
    // A row stored before rule results carried `state` gets it here, from its own two flags.
    rule_results: result.rule_results.map((r) => (r.state === undefined ? { ...r, state: ruleStateOf(r) } : r)),
    rules_evaluated: result.rules_evaluated,
    rules_skipped: result.rules_skipped,
    insufficient_data: result.insufficient_data,
    ...(result.coverage ? { coverage: options.dormant?.length ? { ...result.coverage, dormant: options.dormant } : result.coverage } : {}),
    ...(result.erased_at ? { erased_at: result.erased_at } : {}),
    ...(result.provenance ? { provenance: result.provenance } : {}),
    ...(result.run_id ? { run_id: result.run_id } : {}),
    /*
     * THE SENTENCES WERE BEING DROPPED HERE. compose.interpretations() has
     * built them since 0.10.0 — its docblock calls the one for a rule that
     * fired without deciding mandatory — and the engine attached them, and
     * this serializer never emitted them, the schema had no field, no read
     * path carried them. Every reader saw cost_under_threshold: failed
     * beside passed: true and nothing else. Invariant 13: nothing the
     * composer computes is dropped on the way out.
     */
    ...(interpretations.length ? { interpretations } : {}),
    // Per-bundle breakdown — eval_type="all" only.
    ...(result.categories ? { categories: result.categories } : {}),
    ...(options.note ? { note: options.note } : {}),
    /*
     * A verdict produced under rules that changed while this server ran
     * says so. Deploying, deleting or disabling a rule is an ordinary
     * action for an agent, and without this the verdict that follows
     * reads exactly like one under the rules the operator set. It never
     * changes passed, score or the verdict; it names the count and the
     * audit resource that records each change and who made it.
     */
    ...(options.rulesChanged ? { rules_changed: options.rulesChanged } : {}),
  };
}
