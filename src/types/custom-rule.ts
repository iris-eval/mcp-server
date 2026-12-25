/*
 * Deployed Custom Rule — persisted to ~/.iris/custom-rules.json.
 *
 * Distinct from `CustomRuleDefinition` (which is the per-evaluate-call
 * shape). A DeployedCustomRule wraps a definition with metadata: id,
 * provenance (source moment), version, enabled toggle, timestamps. Loaded
 * at startup and registered with the eval engine so it runs on every
 * evaluation that runs its eval_type, whichever door asked for it.
 *
 * The composer in MomentDetailPage prefills a rule from the moment it was
 * opened on; the rule's `sourceMomentId` keeps that for audit + later
 * analysis.
 */
import type { CustomRuleDefinition, EvalType, SkipClass, StoppedBy } from './eval.js';

export type RuleSeverity = 'low' | 'medium' | 'high' | 'critical';

export interface DeployedCustomRule {
  /** Stable id (e.g., "rule-<8-char-hex>"). Generated server-side on deploy. */
  id: string;
  /** User-readable name. Becomes the rule name in eval results. */
  name: string;
  /** Human-readable description (what the rule checks for, why it matters). */
  description: string;
  /** Eval category this rule belongs to. Determines when it fires. */
  evalType: EvalType;
  /** Severity used to sort rules in the dashboard + audit alerts. */
  severity: RuleSeverity;
  /** The check definition (regex pattern, length threshold, etc.). */
  definition: CustomRuleDefinition;
  /** Whether this rule is currently active. Disabled rules don't fire but are kept for audit. */
  enabled: boolean;
  /** ISO timestamp of deploy. */
  createdAt: string;
  /** ISO timestamp of most recent edit. */
  updatedAt: string;
  /** Optional moment ID the rule was extracted from (where the composer was opened). */
  sourceMomentId?: string;
  /** Version counter — incremented on edit. Starts at 1. */
  version: number;
}

export interface CustomRulesFile {
  /** File schema version — bump when shape changes. */
  version: 1;
  rules: DeployedCustomRule[];
}

export interface AuditLogEntry {
  ts: string;
  /**
   * Which tenant the action belongs to. Every install has one: 'local'.
   *
   * Optional for backward compatibility: entries written before v0.4.0
   * don't have this field. Readers MUST treat missing `tenantId` as
   * 'local' so old audit logs remain queryable on upgrade.
   */
  tenantId?: string;
  /** Action taken: a rule deployed, deleted, toggled or updated, or a trace deleted (2026-09-23). */
  action: 'rule.deploy' | 'rule.delete' | 'rule.toggle' | 'rule.update' | 'trace.delete';
  /** Who initiated. v0.4 is single-user local — always "local". v0.5+ adds users. */
  user: string;
  /** The rule a rule.* entry is about; absent on trace.delete. */
  ruleId?: string;
  /** The trace a trace.delete entry is about. */
  traceId?: string;
  ruleName?: string;
  /** Optional detail: source moment id, prior version, etc. */
  details?: Record<string, unknown>;
  /**
   * Set by the reader where the change was not made: the rules file or the
   * trace store could not be written after the entry was. `ts` is when that
   * was recorded, and `reason` the cause by its code. The log holds it as a
   * second entry of the same action, with `details.outcome: "not made"` and
   * `details.of` this entry's `ts`.
   */
  notMade?: { ts: string; reason: string };
}

export interface RulePreviewResult {
  /** Number of historical traces evaluated. */
  tracesEvaluated: number;
  /** Traces the window holds. Above tracesEvaluated when the replay stopped at maxTraces, newest first. */
  tracesInWindow: number;
  /** How many traces would have FAILED this proposed rule. */
  wouldFail: number;
  /** How many would have PASSED. */
  wouldPass: number;
  /**
   * How many the deployed rule would not judge either: a trace with no
   * output, or nothing else the rule reads, or one its pattern ran out of
   * its matching time on.
   */
  wouldSkip: number;
  /**
   * wouldSkip by why: `pattern` (its `stoppedBy`, types/eval.ts) where the
   * pattern ran out of its own time on that output, a pattern to rewrite;
   * otherwise the skip's `skipClass`. Adds up to wouldSkip.
   */
  wouldSkipBy: Partial<Record<StoppedBy | SkipClass, number>>;
  /**
   * How many the preview could not judge, where the deployed rule may: a
   * limit that is not the pattern's own cost on that trace left it
   * unchecked, such as a host too busy to run the match, the time for the
   * request's checks spent, or the replay's breaker, which is shared where
   * an evaluation's is its own. Not counted as passing, failing or skipping.
   */
  notJudged: number;
  /** notJudged by the limit that left each trace unchecked, keyed as `stoppedBy` is on a rule's result. Adds up to notJudged. */
  notJudgedBy: Partial<Record<StoppedBy, number>>;
  /** First 5 example traces that would fail (with brief output preview). */
  examples: Array<{
    traceId: string;
    agentName: string;
    timestamp: string;
    outputPreview: string;
  }>;
  /** Time window covered. */
  windowSinceIso: string;
}
