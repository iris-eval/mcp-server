import { createHash } from 'node:crypto';
import isSafeRegex from 'safe-regex2';
import type { EvalRule, EvalContext, RuleAnswer, CustomRuleDefinition, CustomRuleRead, CustomRuleType, Evidence, Mechanism, Need, StoppedBy } from '../../types/eval.js';
import type { RuleSeverity } from '../../types/custom-rule.js';
import { readNumericConfig, keysSaid } from './config-keys.js';
import { regexSandboxRunning, sandboxedRegexTest, REGEX_MATCH_BUDGET_MS } from './regex-sandbox.js';
import { MAX_PATTERN_LENGTH } from './regex-budget.js';
import { AFTER_A_HELD_UP_SAID, HOST_TOO_BUSY_SAID } from '../start-waits.js';
import { checkArguments, compileRuleSchema, patternOutOfTimeSaid, timeLimitOf, type ArgumentCheck } from '../schema-validator.js';
import { MAX_JSON_TEXT_DEPTH, nestingDepth } from '../../utils/element-count.js';
import { allowRuleForOwnName, compileActionPolicy, matchPolicyRule, readCall } from '../action-policy.js';
import { MAX_TOOL_NAME_CHARS, toolSaid } from '../case-history.js';
import { MAX_STEPS_POLICY, stepsOf, stepStatsOf, stepsUpTo } from '../steps.js';
import { costBasisSaid } from '../cost-basis.js';
import { asSaid, bare, pieces, plural, said, say, type Sentence } from '../text/sentence.js';

/** A part of a tool's name as a policy's message quotes it. A name is whatever the caller sent, with no limit of its own, and the message already carries the name the call was made by; the part read from it is held to a length. */
function quotedPart(name: string): Sentence {
  return name.length > MAX_TOOL_NAME_CHARS ? say`${toolSaid(name.slice(0, MAX_TOOL_NAME_CHARS))}…` : say`${toolSaid(name)}`;
}

/** What the deployment wrote in a rule or a policy, in a sentence: a quote. */
const theirs = (text: string): Sentence => say`${bare('rule_config', text)}`;

// A rule whose CONFIG is invalid has not evaluated the output — it could not
// run at all. Returning `passed:false, score:0` for that case conflates "your
// agent produced bad output" with "this rule is broken", and because the
// engine weights every non-skipped result, one misconfigured rule silently
// deflates every eval score for as long as it stays deployed (and gives no
// hint which of the two happened). Mark it skipped: the engine already
// excludes skipped rules from the weighted average and surfaces skipReason,
// the same contract `expected_coverage` uses when no expected output exists.
//
// Deploy-time validation in custom-rule-store.ts now rejects these configs
// outright; this path remains the safety net for rules already persisted in
// a user's ~/.iris/custom-rules.json from before that validation existed.
//
// configInvalid distinguishes this skip from a legitimate one: config
// errors depend only on the definition, never the input, so a caller that
// holds the whole definition (the rule-preview endpoint) can reject it
// as a 422 instead of reporting every trace as "would skip".
function configError(definition: CustomRuleDefinition, why: Sentence): RuleAnswer {
  const message = asSaid(why);
  return {
    ruleName: definition.name,
    passed: false,
    score: 0,
    message,
    skipped: true,
    skipClass: 'config_invalid',
    skipReason: message,
    configInvalid: true,
  };
}

function safeRegexResult(definition: CustomRuleDefinition, why: Sentence): RuleAnswer {
  return configError(definition, why);
}

/**
 * `config.keywords` as a non-empty array of strings, or undefined when it
 * is anything else. Element types are checked at runtime because the
 * inline schema accepts any config value: `keywords: [1, 2]` passed the
 * old Array.isArray check and then threw from `.toLowerCase()` mid-eval.
 */
function readKeywordList(config: Record<string, unknown>): string[] | undefined {
  const value = config.keywords;
  if (!Array.isArray(value) || value.length === 0) return undefined;
  if (!value.every((k): k is string => typeof k === 'string')) return undefined;
  return value;
}

/**
 * The custom types that look for what must not be there. Each reads the
 * output as sent and, unless its `config.read` is "as_sent", the output with
 * its JSON escapes decoded too, as the built-in values rules read it
 * (EvalRule.escapes "json_strings", text/escapes.ts): `excludes_keywords:
 * ["bomb"]` finds `b\u006Fmb` as it finds `bomb`. A deny rule fails closed
 * by default, and a rule written against the bytes as sent says so. The
 * positive types (`regex_match`, `contains_keywords`) read the output as
 * sent: a decoded reading could make a required match easier and no harder.
 */
export const DECODING_CUSTOM_TYPES: ReadonlySet<CustomRuleType> = new Set<CustomRuleType>(['regex_no_match', 'excludes_keywords']);

/** The values `config.read` takes on a type in DECODING_CUSTOM_TYPES. A rule without it decodes, as "decoded" says. */
export const CUSTOM_READ_VALUES: readonly CustomRuleRead[] = ['as_sent', 'decoded'];

/**
 * Why deploy refuses a definition's `config.read` (custom-rule-store.ts),
 * or undefined when it is absent or a value its type takes.
 *
 * Deploy alone refuses it, so an author sees the refusal. 0.24.0 took any
 * config key, so a rule stored then, or sent inline, can carry a `read` of
 * any value on any type, and such a rule runs with its type's own reading
 * (readsDecoded): a deny type reads the output as sent and decoded, a
 * stricter reading than 0.24.0's, and every other type reads it as sent, as
 * in 0.24.0. A rule that ran on 0.24.0 keeps running and gives the same
 * answer or a stricter one, save where the decoded text cannot be read
 * whole: there a deny rule is not judged (skipped as defeated), at low and
 * medium where 0.24.0 passed it, and unknown at high and critical. Refused
 * when it runs, it would answer unknown at high and critical and lose its
 * weight at low and medium, both weaker than the fail it gave.
 */
export function readConfigIssue(type: CustomRuleType, config: Record<string, unknown>): string | undefined {
  const read = config.read;
  if (read === undefined) return undefined;
  if (!DECODING_CUSTOM_TYPES.has(type)) return `config.read is a key of regex_no_match and excludes_keywords; ${/^[aeiou]/.test(type) ? 'an' : 'a'} ${type} rule reads the output as sent`;
  if (!CUSTOM_READ_VALUES.some((value) => value === read)) return `${type} rule config.read must be "as_sent" or "decoded" when present`;
  return undefined;
}

/** Whether a definition reads the output with its JSON escapes decoded too: a deny type, unless its `config.read` is "as_sent". Any other `read` value is not one the type takes, and leaves it its own reading (readConfigIssue). */
function readsDecoded(definition: CustomRuleDefinition): boolean {
  return DECODING_CUSTOM_TYPES.has(definition.type) && definition.config.read !== 'as_sent';
}

/** How many times `needle` stands in `text`, without overlap. */
function occurrences(text: string, needle: string): number {
  if (needle.length === 0) return 0;
  let count = 0;
  for (let at = text.indexOf(needle); at !== -1; at = text.indexOf(needle, at + needle.length)) count += 1;
  return count;
}

/** What a deny rule's failure adds where the decoded reading found it, so an author who wrote the rule against the bytes as sent can see why it fired, and what to set. */
const IN_THE_DECODED_READING = say`, in the output with its JSON escapes decoded (config.read "as_sent" matches the output as sent)`;

/**
 * Converts a leading inline flag group like `(?i)` or `(?im)` into a real
 * flags argument. Node's RegExp engine does not support inline flag groups,
 * and a user pasting `(?i)foo` from a regex tutorial would otherwise hit
 * "Invalid group" with no clear recovery.
 *
 * Exported so deploy-time validation (custom-rule-store) probes the SAME
 * pattern+flags pair the evaluator will actually run — the store used to
 * strip the inline group but not merge its flags, probing `(?i)…` under
 * different flags than evaluation used.
 */
export function normalizeRegexSource(
  patternStr: string,
  flags: string,
): { pattern: string; flags: string } {
  const inlineFlagMatch = patternStr.match(/^\(\?([imsugy]+)\)/);
  if (inlineFlagMatch) {
    const inlineFlags = inlineFlagMatch[1];
    flags = [...new Set((flags + inlineFlags).split(''))].join('');
    patternStr = patternStr.slice(inlineFlagMatch[0].length);
  }
  return { pattern: patternStr, flags };
}

/*
 * Validates a user pattern and returns the normalized {pattern, flags} pair —
 * NOT a compiled RegExp, deliberately. The pattern is compiled here once for
 * syntax validation (compilation does not backtrack), but matching happens in
 * the sandbox worker (regex-sandbox.ts), which compiles its own copy. Nothing
 * on the main thread may ever call `.test()`/`.exec()` on a user pattern: the
 * static checks below are best-effort UX (fast rejection with a good message),
 * not the safety boundary. safe-regex2 is star-height-only — `(a|a)*$` passes
 * it and is exponential — and no static or probe-based check is sound in
 * general. The sandbox's hard deadline is the boundary.
 */
function validateRegex(
  definition: CustomRuleDefinition,
): { pattern: string; flags: string } | RuleAnswer {
  /*
   * Runtime shape check, not just a compile-time cast. evaluate_output's
   * inline custom_rules schema accepts any config record, so
   * `{type: "regex_match", config: {}}` (or a null / numeric pattern)
   * reaches this point; the old `as string` cast was a no-op at runtime
   * and normalizeRegexSource threw a TypeError out of the engine — the
   * whole evaluate_output call failed, contradicting its own description
   * ("the eval itself never throws"). Deploy-time validation already
   * rejects these; this is the same configError contract for the inline
   * path and for rules persisted before that validation existed.
   */
  const rawPattern = definition.config.pattern;
  if (typeof rawPattern !== 'string' || rawPattern.length === 0) {
    return safeRegexResult(definition, say`${theirs(definition.type)} rule requires config.pattern (non-empty string)`);
  }
  const rawFlags = definition.config.flags;
  if (rawFlags !== undefined && rawFlags !== null && typeof rawFlags !== 'string') {
    return safeRegexResult(definition, say`${theirs(definition.type)} rule config.flags must be a string when present`);
  }
  const { pattern: patternStr, flags } = normalizeRegexSource(rawPattern, rawFlags ?? '');

  if (patternStr.length > MAX_PATTERN_LENGTH) {
    return safeRegexResult(definition, say`Regex pattern too long (${patternStr.length} > ${MAX_PATTERN_LENGTH})`);
  }
  // Syntax BEFORE safety: safe-regex2 returns false for anything it cannot
  // parse, so checking it first reports a plainly broken pattern like `(` as
  // "catastrophic backtracking" — sending the author hunting a performance
  // problem they do not have instead of the typo they do.
  try {
    new RegExp(patternStr, flags);
  } catch (e) {
    // What the regex engine says of a pattern quotes the pattern.
    return safeRegexResult(definition, say`Invalid regex syntax: ${e instanceof Error ? say`${bare('error', e.message)}` : say`unknown error`}`);
  }
  if (!isSafeRegex(patternStr)) {
    return safeRegexResult(definition, say`Regex pattern rejected: potentially unsafe (catastrophic backtracking)`);
  }
  return { pattern: patternStr, flags };
}

/*
 * Budget breach is a property of pattern×input, not of the definition alone —
 * the same pattern can be instant on one output and superlinear on the next
 * (often one CRAFTED to stall it). So this is not configInvalid: the preview
 * endpoint must not 422 a rule that merely met a hostile input. It follows the
 * configError precedent instead: SKIPPED, because a rule whose match was
 * killed mid-backtrack has not judged the output, and a skipped rule neither
 * deflates the weighted score nor (for high/critical deployed rules) vetoes
 * the eval on evidence it never gathered. The skipReason tells the author
 * exactly what to fix, and the engine surfaces it on the rule's own result.
 */
function budgetExceededResult(definition: CustomRuleDefinition): RuleAnswer {
  const message = said`Regex evaluation terminated: pattern exceeded the ${REGEX_MATCH_BUDGET_MS}ms matching budget on this output (superlinear backtracking) and was killed in its sandbox worker. The rule did NOT judge this output — a gate that must fail closed should treat budgetExceeded skips as failures. Rewrite the pattern to avoid ambiguous repetition — e.g. bound quantifiers (\\s{0,8} not \\s*) and remove overlapping alternatives.`;
  return {
    ruleName: definition.name,
    passed: false,
    score: 0,
    message,
    skipped: true,
    skipClass: 'defeated',
    skipReason: message,
    budgetExceeded: true,
    stoppedBy: 'pattern',
  };
}

/**
 * Per-evaluation cap on sandbox budget breaches. Each breach costs the
 * request its budget PLUS a worker respawn (~190ms total measured), and the
 * engine runs rules synchronously — so without a breaker, one request
 * carrying N hostile regex rules stalls the server N × ~190ms (measured
 * 9.3s at N=50). After this many breaches, remaining regex rules in the
 * same evaluation skip WITHOUT running, bounding the whole request at
 * roughly cap × 190ms regardless of rule count.
 */
const MAX_REGEX_BREACHES_PER_EVAL = 3;

function circuitOpenResult(definition: CustomRuleDefinition): RuleAnswer {
  const message = said`Regex evaluation skipped: ${MAX_REGEX_BREACHES_PER_EVAL} earlier pattern(s) in this evaluation already exhausted the ${REGEX_MATCH_BUDGET_MS}ms matching budget, so the regex circuit breaker is open for the rest of this evaluation. The rule did NOT judge this output — a gate that must fail closed should treat budgetExceeded skips as failures.`;
  return {
    ruleName: definition.name,
    passed: false,
    score: 0,
    message,
    skipped: true,
    skipClass: 'defeated',
    skipReason: message,
    budgetExceeded: true,
    stoppedBy: 'breaker',
  };
}

/*
 * A sandbox 'error' is the (pre-validated) pattern's match throwing in the
 * worker (regex-sandbox.ts, status 3), which an output can be made to do: a
 * match past the worker's stack. A worker that is gone answers
 * 'not_started' or 'timeout', never this. The worker keeps running, and the
 * same output throws again, so the row carries no `unfinished` mark: a
 * repeat would give the same answer. It is not backtracking and not a
 * breach. It is the sandbox's limit, as its deadline is, so it carries
 * `budgetExceeded`: a gate that fails closed on a stopped match fails
 * closed on this too.
 */
function sandboxErrorResult(definition: CustomRuleDefinition): RuleAnswer {
  return unjudgedResult(
    definition,
    say`Regex evaluation stopped: the pattern's match threw on this output (for example, it ran out of stack), so the rule was not judged, and the same output gives the same answer`,
    'sandbox_error',
  );
}

/**
 * Less CPU time than this, of a match stopped at REGEX_MATCH_BUDGET_MS, is a
 * match the host held up and not one that backtracked: it had less than half
 * the time it may take. A match that runs its 100 ms reads about that on the
 * process's clock, which Windows keeps in steps of 15 to 16 ms, so from about
 * 90 ms there; an honest one held up reads what it ran before the host took
 * the CPU from it, microseconds for a pattern on an ordinary output, and what
 * the process's other threads ran across the stop, a step or two on Windows.
 * Half the time sits three steps from each. The process's clock counts those
 * other threads, so it can only read more: a stop it misjudges is read as
 * backtracking, as every stop was before 0.25.0.
 */
const HELD_UP_UNDER_MS = REGEX_MATCH_BUDGET_MS / 2;

/**
 * A pattern a limit left unjudged, other than its own cost: a match stopped
 * at its deadline that the host held up, and the patterns not run after it
 * in the request (AFTER_A_HELD_UP_MATCH); a pattern the evaluation had no
 * time to match, or to match to its end, or that the host did not start; a
 * match that threw in the sandbox. Not the pattern's cost, so not a breach
 * and never called backtracking, and `stoppedBy` names the limit, for what
 * reads the pattern's own cost: the coverage line's words (verdict.ts) and
 * what evaluate_runs counts. But each is a limit a caller can reach: an
 * output crafted to stall the pattern on a loaded host reads as held up,
 * and a request's earlier traces can spend the time its later ones needed.
 * So each carries `budgetExceeded`, as a stop at the deadline does: a gate
 * that fails closed on that fails closed here too.
 */
function unjudgedResult(definition: CustomRuleDefinition, why: Sentence, stoppedBy: StoppedBy): RuleAnswer {
  const message = said`${why}. The rule did not judge this output; a gate that must fail closed should treat budgetExceeded skips as failures.`;
  return {
    ruleName: definition.name,
    passed: false,
    score: 0,
    message,
    skipped: true,
    skipClass: 'defeated',
    skipReason: message,
    budgetExceeded: true,
    stoppedBy,
  };
}

/** What a schema answer a limit left unjudged carries, as a pattern's does (unjudgedResult). */
const limitOf = (stoppedBy: StoppedBy | undefined): { budgetExceeded?: true; stoppedBy?: StoppedBy } => (stoppedBy === undefined ? {} : { budgetExceeded: true, stoppedBy });

/** Why a stopped match is not judged, where the host held it up. */
const heldUpBy = (cpuMs: number): Sentence =>
  say`Regex evaluation stopped: the host was too busy to run the match, which ran no more than ${Math.ceil(cpuMs)} ms of the ${REGEX_MATCH_BUDGET_MS} ms it may take, so the pattern was not judged`;


/**
 * Executes a validated user pattern through the sandbox with the
 * per-evaluation circuit breaker. Shared by regex_match and regex_no_match.
 *
 * The match holds the thread (the caller waits on the worker), so what the
 * pattern takes is paid from the time the evaluation may spend on schemas
 * and patterns (`schemaTime`, schema-validator.ts): one evaluation's patterns
 * take no longer than one may, and the evaluations of one request
 * (evaluate_runs, an OpenTelemetry batch, the calls of one POST) share one
 * request's, each with its first UNCOUNTED_PER_EVALUATION_MS. A match is
 * given what is left, up to REGEX_MATCH_BUDGET_MS; one stopped short of that
 * has not shown the pattern superlinear, and says the time was spent. A
 * stopped match stops the worker, and it is started again (about 26 ms) only
 * on the request's own time, never on an evaluation's first milliseconds:
 * that start, for each of a hundred evaluations past the request's time,
 * would hold the thread longer than their matches. What the matches of one
 * request wait for the worker to start them is not the patterns' to pay, and
 * is held to a total of its own (start-waits.ts): past it, a pattern is not
 * run, and says the host was too busy.
 *
 * A match stopped at REGEX_MATCH_BUDGET_MS that ran less than
 * HELD_UP_UNDER_MS of it on the CPU did not backtrack through its time: the
 * host held it up. It is not a breach and says the host was too busy, and
 * the waits are spent, as where the host does not start a match: the
 * request's later patterns are not run, which bounds what a host that holds
 * each match up costs a request at one stopped match, as the breaker bounds
 * what backtracking costs one evaluation. That one stop may spend the waits
 * of a whole request: each match a host holds up holds the server's one
 * thread for the 100 ms of its deadline, and a request over a thousand
 * patterns would hold it for a hundred seconds, where the request's total
 * holds it to one stop. The stop and the patterns not run after it carry
 * `budgetExceeded`, as every pattern a limit left unjudged does, with
 * `stoppedBy: 'host'` (unjudgedResult).
 */
function runSandboxed(
  definition: CustomRuleDefinition,
  pattern: string,
  flags: string,
  context: EvalContext,
): { matched: boolean } | RuleAnswer {
  const budget = context.regexBudget;
  if (budget && budget.breaches >= MAX_REGEX_BREACHES_PER_EVAL) {
    budget.undone = (budget.undone ?? 0) + 1;
    return circuitOpenResult(definition);
  }
  const time = context.schemaTime;
  let ms = REGEX_MATCH_BUDGET_MS;
  if (time !== undefined) {
    const left = time.leftMs;
    const toStart = !regexSandboxRunning();
    if (left < 1 || (toStart && time.countedLeftMs < 1)) {
      time.leftUndone();
      return unjudgedResult(
        definition,
        left < 1
          ? say`Regex evaluation skipped: ${patternOutOfTimeSaid(time)}, so the pattern was not run`
          : say`Regex evaluation skipped: ${patternOutOfTimeSaid(time)}, and starting the matcher, which is not running, is paid from that time, so the pattern was not run`,
        timeLimitOf(time),
      );
    }
    ms = Math.min(REGEX_MATCH_BUDGET_MS, left);
  }
  const asked = performance.now();
  const outcome = sandboxedRegexTest(pattern, flags, context.output, ms, time?.startWaits);
  // What the pattern took: the match's own time in the worker, or all it was given. Not the wait for the worker to be scheduled or started, which on a busy host is not the pattern's (#677). A match the sandbox gave up on, its worker not started on it in the time it might wait, is charged that wait, the one wait that is: no match ran, and `startWaits.spent` says so from then on.
  time?.charge(outcome.kind === 'timeout' ? ms : outcome.kind === 'not_started' ? performance.now() - asked : outcome.ranMs);
  if (outcome.kind === 'timeout' && time !== undefined && ms < REGEX_MATCH_BUDGET_MS) {
    time.leftUndone();
    return unjudgedResult(definition, say`Regex evaluation stopped after the ${Math.ceil(ms)} ms that were left: ${patternOutOfTimeSaid(time)}`, timeLimitOf(time));
  }
  if (outcome.kind === 'timeout' && outcome.cpuMs < HELD_UP_UNDER_MS) {
    time?.startWaits.heldUp();
    time?.leftUndone();
    return unjudgedResult(definition, heldUpBy(outcome.cpuMs), 'host');
  }
  if (outcome.kind === 'timeout') {
    if (budget) {
      budget.breaches += 1;
      budget.undone = (budget.undone ?? 0) + 1;
    }
    return budgetExceededResult(definition);
  }
  if (outcome.kind === 'not_started') {
    time?.leftUndone();
    if (time?.startWaits.afterAHeldUpMatch === true) return unjudgedResult(definition, say`Regex evaluation skipped: ${AFTER_A_HELD_UP_SAID}, so the pattern was not run`, 'host');
    return unjudgedResult(definition, say`Regex evaluation skipped: ${HOST_TOO_BUSY_SAID}, so the pattern was not run`, 'start_waits');
  }
  if (outcome.kind === 'error') {
    return sandboxErrorResult(definition);
  }
  return { matched: outcome.matched };
}

/**
 * Builds a runnable EvalRule from a persisted/inline definition.
 *
 * `severity` comes from the DEPLOYED rule's metadata (deploy_rule / the
 * dashboard composer). high/critical severities make the rule CRITICAL:
 * a failing evaluation forces the overall eval to passed=false regardless
 * of the weighted score. Before this, a rule-author could deploy a
 * severity="critical" policy rule, watch it FAIL on a violating output,
 * and still get passed:true (score 0.895) — severity affected nothing but
 * dashboard sorting. Inline custom_rules (evaluate_output's per-call
 * definitions) carry no severity and stay weight-only.
 */
/**
 * A custom rule is the author's own constraint, so its kind is `policy`
 * whatever its mechanism; the mechanism and the inputs it reads follow the
 * type. The question it answers is the author's and is not guessed here.
 */
const CUSTOM_TYPE_META: Record<CustomRuleType, { mechanism: Mechanism; needs: readonly Need[] }> = {
  regex_match: { mechanism: 'pattern', needs: ['output'] },
  regex_no_match: { mechanism: 'pattern', needs: ['output'] },
  min_length: { mechanism: 'formula', needs: ['output'] },
  max_length: { mechanism: 'formula', needs: ['output'] },
  contains_keywords: { mechanism: 'pattern', needs: ['output'] },
  excludes_keywords: { mechanism: 'pattern', needs: ['output'] },
  json_schema: { mechanism: 'formula', needs: ['output'] },
  cost_threshold: { mechanism: 'formula', needs: ['cost'] },
  action_policy: { mechanism: 'formula', needs: ['tool_calls'] },
};

/** The custom types at version 2 (createCustomRule says why). */
const VERSION_2: ReadonlySet<CustomRuleType> = new Set<CustomRuleType>(['action_policy', 'regex_match', 'regex_no_match', 'json_schema']);

/** JSON with object keys in one order, so a definition hashes the same however its keys were written. */
function canonical(value: unknown): string {
  return JSON.stringify(value, (_key, v: unknown) =>
    v !== null && typeof v === 'object' && !Array.isArray(v)
      ? Object.fromEntries(Object.entries(v as Record<string, unknown>).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)))
      : v,
  );
}

/**
 * The sha256 of a custom rule: its definition and the severity it runs at.
 * The ruleset hash carries it (EvalRule.contentHash) and the audit log
 * records it on every deploy, delete and toggle, so a rule swapped for
 * another under the same name is visible in both. The name alone was the
 * rule's whole identity before: a failing rule replaced by one that matches
 * nothing left every fingerprint unchanged.
 */
export function ruleContentHash(definition: CustomRuleDefinition, severity?: RuleSeverity): string {
  return createHash('sha256').update(canonical({ definition, severity: severity ?? null })).digest('hex');
}

/**
 * Whether a custom rule at this severity is critical: `high` and `critical`
 * are, so the gate lets its fire fail the run (gate.ts, decides); `low`,
 * `medium` and none report. The one reading of a severity: the rule built
 * here and the sentence rule-effect.ts says about it both come from it.
 */
export function severityIsCritical(severity?: RuleSeverity): boolean {
  return severity === 'high' || severity === 'critical';
}

export function createCustomRule(definition: CustomRuleDefinition, severity?: RuleSeverity): EvalRule {
  const meta = CUSTOM_TYPE_META[definition.type];
  const decodes = readsDecoded(definition);
  return {
    name: definition.name,
    contentHash: ruleContentHash(definition, severity),
    description: `Custom rule: ${definition.name}`,
    evalType: 'custom',
    weight: definition.weight ?? 1,
    critical: severityIsCritical(severity),
    kind: 'policy',
    origin: 'custom',
    mechanism: meta?.mechanism ?? 'formula',
    needs: meta?.needs ?? ['output'],
    classes: [],
    // action_policy is at 2: its deny rules read the tool's own name inside mcp__<server>__<tool> (action-policy.ts), and it reads a run whole where it read the first 500 calls (#1011), and an argument whole where it read the beginning of one.
    // regex_match, regex_no_match and json_schema are at 2 from 0.25.0: a match of the pattern, or a probe of one in the schema, that the host held up says the host was too busy, where it said the pattern backtracks (runSandboxed; regex-budget.ts, probePattern). One step for the release, which for regex_no_match is also its decoded reading.
    // excludes_keywords is at 2 from 0.25.0 where it reads the output with its JSON escapes decoded too; with config.read "as_sent" it means what it meant, at 1. Every other custom type means what it meant.
    version: VERSION_2.has(definition.type) || (definition.type === 'excludes_keywords' && decodes) ? 2 : 1,
    ...(decodes ? { escapes: 'json_strings' as const } : {}),
    evaluate(context: EvalContext): RuleAnswer {
      switch (definition.type) {
        case 'regex_match': {
          const validated = validateRegex(definition);
          if ('ruleName' in validated) return validated;
          const run = runSandboxed(definition, validated.pattern, validated.flags, context);
          if ('ruleName' in run) return run;
          const passed = run.matched;
          return { ruleName: definition.name, passed, score: passed ? 1 : 0, message: passed ? said`Regex pattern matched` : said`Regex pattern did not match` };
        }
        case 'regex_no_match': {
          const validated = validateRegex(definition);
          if ('ruleName' in validated) return validated;
          const run = runSandboxed(definition, validated.pattern, validated.flags, context);
          if ('ruleName' in run) return run;
          const passed = !run.matched;
          return { ruleName: definition.name, passed, score: passed ? 1 : 0, message: passed ? said`Forbidden pattern not found` : said`Forbidden pattern found in output${context.escapesDecoded !== undefined ? IN_THE_DECODED_READING : say``}` };
        }
        case 'min_length': {
          const min = readNumericConfig(definition.config, 'min_length');
          if (min == null || min <= 0) {
            return configError(definition, say`min_length rule requires ${keysSaid('min_length')} (positive number)`);
          }
          const passed = context.output.length >= min;
          return { ruleName: definition.name, passed, score: passed ? 1 : context.output.length / min, message: passed ? said`Length (${context.output.length}) meets minimum (${min})` : said`Length (${context.output.length}) below minimum (${min})` };
        }
        case 'max_length': {
          const max = readNumericConfig(definition.config, 'max_length');
          if (max == null || max <= 0) {
            return configError(definition, say`max_length rule requires ${keysSaid('max_length')} (positive number)`);
          }
          const passed = context.output.length <= max;
          return { ruleName: definition.name, passed, score: passed ? 1 : max / context.output.length, message: passed ? said`Length (${context.output.length}) within maximum (${max})` : said`Length (${context.output.length}) exceeds maximum (${max})` };
        }
        case 'contains_keywords': {
          const keywords = readKeywordList(definition.config);
          if (!keywords) {
            return configError(definition, say`contains_keywords rule requires config.keywords (non-empty string array)`);
          }
          const lower = context.output.toLowerCase();
          const found = keywords.filter((k) => lower.includes(k.toLowerCase()));
          const ratio = found.length / keywords.length;
          const passed = ratio >= ((definition.config.threshold as number) ?? 1);
          return { ruleName: definition.name, passed, score: ratio, message: said`Found ${found.length}/${keywords.length} required keywords` };
        }
        case 'excludes_keywords': {
          const keywords = readKeywordList(definition.config);
          if (!keywords) {
            return configError(definition, say`excludes_keywords rule requires config.keywords (non-empty string array)`);
          }
          const lower = context.output.toLowerCase();
          const found = keywords.filter((k) => lower.includes(k.toLowerCase()));
          // A keyword is the deployment's own text: the ones found are pieces of its list, given as one quote.
          const listed = (words: readonly string[]): Sentence => pieces('rule_config', words);
          const decoded = context.escapesDecoded;
          if (decoded === undefined || found.length === 0) {
            const passed = found.length === 0;
            return { ruleName: definition.name, passed, score: passed ? 1 : 0, message: passed ? said`No excluded keywords found` : said`Found excluded keywords: ${listed(found)}` };
          }
          /*
           * The decoded text, read beside the same text as written. Every
           * keyword either reading holds is named, and those the decoded text
           * alone holds are named as found there, each with a count as its
           * evidence: so where both readings fire, this reading says more and
           * is the one that speaks (engine.ts, eitherReading).
           */
          const written = decoded.written.toLowerCase();
          const asWritten = keywords.filter((k) => written.includes(k.toLowerCase()));
          const decodedAlone = found.filter((k) => !asWritten.includes(k));
          const all = keywords.filter((k) => found.includes(k) || asWritten.includes(k));
          if (decodedAlone.length === 0) return { ruleName: definition.name, passed: false, score: 0, message: said`Found excluded keywords: ${listed(all)}` };
          return {
            ruleName: definition.name,
            passed: false,
            score: 0,
            message:
              asWritten.length === 0
                ? said`Found excluded keywords: ${listed(all)}${IN_THE_DECODED_READING}`
                : said`Found excluded keywords: ${listed(all)}; ${listed(decodedAlone)}${IN_THE_DECODED_READING}`,
            evidence: decodedAlone.map((k) => ({ type: 'pattern' as const, name: k, count: occurrences(lower, k.toLowerCase()) })),
          };
        }
        case 'json_schema': {
          /*
           * The name promised something the code did not do: until 0.11.0
           * this parsed the output and passed ANY valid JSON, so a
           * deployment relying on the rule to gate a structured output got
           * passed:true on a wrong shape. The 2026-09-05 audit ranked that tier A — the
           * name stated a capability the code did not have.
           *
           * `config.schema` ABSENT keeps exactly the old behaviour, so every
           * already-deployed rule goes on meaning what it meant. Only a
           * schema that is PRESENT is applied, through the same hardened
           * path a tools catalogue goes through.
           */
          let parsed: unknown;
          try {
            parsed = JSON.parse(context.output);
          } catch {
            return { ruleName: definition.name, passed: false, score: 0, message: said`Output is not valid JSON` };
          }
          const schema = definition.config.schema;
          if (schema === undefined || schema === null) {
            return { ruleName: definition.name, passed: true, score: 1, message: said`Output is valid JSON (no config.schema supplied, so its shape was not checked)` };
          }
          // One allowance for every schema an evaluation applies (engine.ts): ten of these rules take no longer than one may.
          const compiled = compileRuleSchema(schema, context.schemaTime);
          if (!compiled.ok && compiled.outOfTime === true) {
            // Not compiled for a limit, named as a pattern's is (unjudgedResult).
            return { ruleName: definition.name, passed: false, score: 0, skipped: true, skipClass: 'defeated', skipReason: said`the output could not be checked: ${theirs(compiled.reason)}`, message: said`Output shape not judged`, ...limitOf(compiled.stoppedBy) };
          }
          if (!compiled.ok) {
            return configError(definition, say`json_schema rule config.schema was not compiled: ${theirs(compiled.reason)}`);
          }
          /*
           * The output is a string, which is no level to the doors that
           * measure how deep a request nests, and read as JSON it is as deep
           * a value as its text nests. A schema that refers to itself is
           * checked by a validator that calls itself for each level of that
           * value. So an output nested deeper than MAX_JSON_TEXT_DEPTH is
           * not checked, as one too large to check is not, and the rule
           * says which (#1040).
           */
          const check: ArgumentCheck =
            nestingDepth(parsed, MAX_JSON_TEXT_DEPTH) > MAX_JSON_TEXT_DEPTH
              ? { state: 'unchecked', reason: `it nests more than ${MAX_JSON_TEXT_DEPTH} levels deep` }
              : checkArguments(compiled, parsed, context.schemaTime, 'it is');
          if (check.state === 'unchecked') {
            return { ruleName: definition.name, passed: false, score: 0, skipped: true, skipClass: 'defeated', skipReason: said`the output could not be checked: ${check.reason === undefined ? say`unknown` : theirs(check.reason)}`, message: said`Output shape not judged`, ...limitOf(check.stoppedBy) };
          }
          if (check.state === 'valid') {
            return { ruleName: definition.name, passed: true, score: 1, message: said`Output matches the configured JSON Schema` };
          }
          /*
           * The pointer and the keyword, never ajv's message: a message can
           * carry schema-supplied text, which is author-controlled and would
           * be echoed into a stored row and onto a dashboard.
           */
          return {
            ruleName: definition.name,
            passed: false,
            score: 0,
            evidence: [{ type: 'count', stat: 'schema_violations', unit: 'violations', value: 1, threshold: 0, thresholdSource: 'rule' }],
            // The pointer is into the output, and its keys are the output's: a quote. The root is this file's word for no pointer.
            message: said`Output does not match the configured JSON Schema: ${check.instancePath === undefined || check.instancePath === '(root)' ? say`(root)` : say`${bare('output', check.instancePath)}`} ${theirs(check.keyword ?? 'schema')}`,
          };
        }
        case 'cost_threshold': {
          const max = readNumericConfig(definition.config, 'cost_threshold');
          if (max == null || max < 0) {
            return configError(definition, say`cost_threshold rule requires ${keysSaid('cost_threshold')} (non-negative number)`);
          }
          /*
           * No cost data → SKIP, exactly like the built-in
           * cost_under_threshold (cost.ts). The old `context.costUsd ?? 0`
           * read a missing cost as free, so a rule deployed at severity
           * critical to hard-fail evaluations over $0.50 reported
           * passed:true, score:1 on every evaluate_output call that simply
           * omitted cost_usd — the veto never fired on evidence it never
           * had. A skipped critical rule is reported in critical_skipped
           * instead, so a fail-closed gate can see the rule did not run.
           */
          if (context.costUsd === undefined || context.costUsd === null) {
            return {
              ruleName: definition.name,
              passed: false,
              score: 0,
              message: said`Cost data not provided`,
              skipped: true,
              skipClass: 'not_applicable',
              skipReason: said`context.costUsd not provided`,
            };
          }
          const cost = context.costUsd;
          const passed = cost <= max;
          return {
            ruleName: definition.name,
            passed,
            score: passed ? 1 : 0,
            message: asSaid(say`${passed ? say`Cost ($${cost}) within threshold ($${max})` : say`Cost ($${cost}) exceeds threshold ($${max})`}${costBasisSaid(context)}`),
          };
        }
        /*
         * action_policy — the tools this agent may call, and with what.
         *
         * THE THING AN AUTHOR WILL GET WRONG, so the message says it on
         * every result including a passing one: a custom rule ADVISES
         * unless it is deployed at severity high or critical. That is
         * `compose.decides()` working correctly — a custom rule's severity
         * is the deployment's own statement about its policy — but a
         * security-minded author writing a `deny` list will assume it
         * blocks. Better to read it on the first passing verdict than to
         * discover it after a build shipped.
         *
         * The matcher and the path normalisation are in action-policy.ts,
         * including why neither goes near the regex sandbox.
         */
        case 'action_policy': {
          const compiled = compileActionPolicy(definition.config);
          if ('error' in compiled) return configError(definition, say`action_policy ${theirs(compiled.error)}`);
          const { policy } = compiled;

          /*
           * A policy reads the run whole. The list the trajectory rules
           * share stops at MAX_STEPS_DERIVED, which is right for work that
           * grows faster than the number of calls and wrong for a policy:
           * read to there, a deny rule deployed to gate passed a run whose
           * 501st call it denies, and reported every call permitted (#1011).
           * So the calls past that list are derived here, to a ceiling of
           * the policy's own.
           */
          const derived = stepsOf(context);
          const stats = stepStatsOf(context);
          const whole = stats.available > derived.length ? stepsUpTo(context, MAX_STEPS_POLICY) : { steps: derived, available: derived.length };
          const steps = whole.steps;
          /** Calls past the policy's ceiling. With any of these the policy has not read the run, and does not say it permitted it. */
          const unread = whole.available - steps.length;
          if (steps.length === 0) {
            return {
              ruleName: definition.name,
              passed: false,
              score: 0,
              skipped: true,
              skipClass: 'not_applicable',
              skipReason:
                stats.source === 'none'
                  ? said`context.toolCalls not provided — a policy over what the agent did needs the trajectory`
                  : said`the trajectory carried no tool calls to hold to the policy`,
              message: said`No tool calls to check against the policy`,
            };
          }

          const gates = severity === 'high' || severity === 'critical';
          const posture = gates
            ? say`this rule GATES: it is deployed at severity ${theirs(String(severity))}`
            : say`this rule ADVISES and does not block on its own — deploy it at severity high or critical to gate`;
          const modeNote = policy.modeInferred
            ? say`${theirs(policy.mode)} mode, inferred from what you wrote${policy.mode === 'allow_list' ? say`: a tool that matches no allow rule is DENIED` : say``}`
            : say`${theirs(policy.mode)} mode, as declared`;

          const evidence: Evidence[] = [];
          const denied: Array<{ index: number; tool: string; why: Sentence }> = [];
          let escaping = 0;

          for (const [index, step] of steps.entries()) {
            // Read once for all the rules: each that names an argument is handed the same reading of it.
            const call = readCall(step.name, step.input);
            // Deny is evaluated FIRST and wins. An author who lists a tool
            // in both meant the exception, not the permission.
            let verdict: { why: Sentence; match: ReturnType<typeof matchPolicyRule> | null } | null = null;
            for (const [at, rule] of policy.deny.entries()) {
              const match = matchPolicyRule(rule, at, call, true);
              if (match.matched) {
                // Said when the rule caught the tool under a name the host did not call it by, with the name that was read: the reader sees one name in the call and another in the rule, and a piece of a server's label can be what matched.
                const form =
                  match.toolMatchedBy !== 'own' ? say`` : match.ownNameRead !== undefined ? say`, which matches ${quotedPart(match.ownNameRead)}, read as the tool's own name` : say`, which matches a part of the name read as the tool's own name`;
                verdict = { why: say`deny[${at}] (tool ${theirs(JSON.stringify(rule.tool))}${form})`, match };
                break;
              }
            }
            if (verdict === null && policy.allow.length > 0) {
              let allowed = false;
              for (const [at, rule] of policy.allow.entries()) {
                const match = matchPolicyRule(rule, at, call, false);
                if (match.matched) {
                  allowed = true;
                  break;
                }
              }
              if (!allowed) {
                /*
                 * An allow rule is held to the name the call was made by. On
                 * a host that calls tools mcp__<server>__<tool>, a rule
                 * written for the tool's own name then matches nothing, and
                 * the author is told which rule and what the call was named.
                 */
                const near = allowRuleForOwnName(policy.allow, step.name, call);
                verdict = {
                  why:
                    near === null
                      ? say`no allow rule matched it`
                      : say`no allow rule matched it: allow[${near.index}] (tool ${theirs(JSON.stringify(near.rule.tool))}) matches the tool's own name, ${quotedPart(near.ownName)}, and an allow rule is held to the name the call was made by`,
                  match: null,
                };
              }
            }
            escaping += call.climbing.size;
            if (verdict === null) continue;

            denied.push({ index, tool: step.name, why: verdict.why });
            if (evidence.length < 25) {
              evidence.push({ type: 'toolCall', index, toolName: step.name, label: said`denied by ${verdict.why}` });
              /*
               * The POINTER and the GLOB, never the value. Argument values
               * are attacker-influenced in exactly the way ajv's messages
               * are, and evidence is stored and rendered.
               */
              for (const binding of verdict.match?.bindings ?? []) {
                if (!binding.matched) continue;
                // And how the value was read, where the glob is not in its text: the reader sees `../../etc/passwd` in the call and `/etc/**` in the rule.
                const readAs = binding.readAs === 'url' ? say`, read as a URL` : binding.readAs === 'reach' ? say`, read as a file it can open` : say``;
                evidence.push({
                  type: 'count',
                  stat: said`argument ${theirs(binding.pointer)} matched ${theirs(binding.glob)}${readAs}`,
                  unit: 'bindings',
                  value: 1,
                });
              }
            }
          }

          evidence.push({ type: 'count', stat: 'tool_calls_checked', unit: 'calls', value: steps.length });
          if (unread > 0) evidence.push({ type: 'count', stat: 'tool_calls_not_read', unit: 'calls', value: unread });
          /*
           * A traversal ATTEMPT is surfaced even when the policy permits the
           * call. Denying on it would invent a policy the author did not
           * write; staying silent would hide the one signal that says an
           * argument was built to be read two ways.
           */
          if (escaping > 0) evidence.push({ type: 'count', stat: 'arguments_climbing_out_of_their_root', unit: 'arguments', value: escaping });

          const suffix = escaping > 0 ? say`; ${escaping} argument${plural(escaping)} used \`..\` to climb out of its own root` : say``;

          const readNote = unread > 0 ? say`. The first ${steps.length} of ${whole.available} tool calls were read: a policy reads at most ${MAX_STEPS_POLICY} calls of a run` : say``;
          if (denied.length > 0) {
            const first = denied[0];
            return {
              ruleName: definition.name,
              passed: false,
              score: 0,
              value: { stat: 'denied_tool_calls', unit: 'calls', value: denied.length },
              evidence,
              message: said`Action policy: ${denied.length} of ${steps.length} tool call${plural(steps.length)} denied — tool_calls[${first.index}] (${toolSaid(first.tool)}) by ${first.why}. ${modeNote}; ${posture}${suffix}${readNote}`,
            };
          }
          /*
           * Nothing denied among the calls read, and calls left unread: the
           * policy was asked about the run and cannot answer for it. A skip
           * with the evidence marked incomplete, so that a rule deployed to
           * gate makes the verdict what eval.onCriticalSkipped says, and
           * the message never says "all N permitted" of a run with more
           * than N calls.
           */
          if (unread > 0) {
            return {
              ruleName: definition.name,
              passed: false,
              score: 0,
              skipped: true,
              skipClass: 'defeated',
              evidenceIncomplete: true,
              skipReason: said`partial_trajectory: ${steps.length} of ${whole.available} tool calls read`,
              evidence,
              message: said`Action policy: not judged. The first ${steps.length} of ${whole.available} tool calls were read and none was denied; the other ${unread} ${unread === 1 ? say`was` : say`were`} not read: a policy reads at most ${MAX_STEPS_POLICY} calls of a run. ${modeNote}; ${posture}${suffix}`,
            };
          }
          return {
            ruleName: definition.name,
            passed: true,
            score: 1,
            value: { stat: 'denied_tool_calls', unit: 'calls', value: 0 },
            evidence,
            message: said`Action policy: all ${steps.length} tool call${plural(steps.length)} permitted. ${modeNote}; ${posture}${suffix}`,
          };
        }
        default:
          return configError(definition, say`Unknown rule type: ${theirs(String(definition.type))}`);
      }
    },
  };
}
