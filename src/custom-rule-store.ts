/*
 * custom-rule-store — file-based persistence for deployed custom rules.
 *
 * Per-tenant file partition: each tenant's rules live in their own
 * file. OSS single-tenant installs continue to use
 * ~/.iris/custom-rules.json (the LOCAL_TENANT path) — zero migration
 * for existing users. Cloud tenants get
 * ~/.iris/custom-rules-<tenantId>.json (or whatever path the
 * `pathFor` factory returns).
 *
 * Why per-file rather than top-level keys in one file or a tenant
 * column on each rule:
 *   - Zero migration: LOCAL_TENANT keeps the v0.4 file path/schema.
 *   - Smallest blast radius for a corrupt write: one tenant's data
 *     can't poison another's.
 *   - Mirrors the existing audit-log per-file convention.
 *
 * Audit log stays SHARED across tenants: every entry already carries
 * `tenantId` so readers can scope at query time.
 *
 * Several processes share one file. `install` gives every MCP client its
 * own server process, and they all point at the same home, so the file is
 * read by many and written by any of them. Each read first stats the file
 * and re-reads it when it changed, so a rule deployed through one process
 * is the next thing every other process sees. Each change is made under a
 * lock file, on what the file holds at that moment: until this, a process
 * wrote back the copy it loaded at start, and its next deploy deleted every
 * rule another process had added since. The write itself is a rename, so a
 * crashed write leaves the old file whole.
 */
import { mkdirSync, readFileSync, existsSync, statSync, lstatSync, openSync, readSync, writeSync, closeSync, unlinkSync, fstatSync, ftruncateSync, truncateSync } from 'node:fs';
import { writeAtomic, ensureOwnerOnly, OWNER_ONLY_FILE_MODE } from './utils/write-atomic.js';
import { irisHome } from './utils/iris-home.js';
import { NOT_MADE } from './audit-outcome.js';
import { join, dirname } from 'node:path';
import { createHash, randomBytes } from 'node:crypto';
import { z } from 'zod';
import isSafeRegex from 'safe-regex2';
import { inOneWait, probePattern, regexBacktrackingBudgetExceeded } from './eval/rules/regex-budget.js';
import { regexSandboxRunning } from './eval/rules/regex-sandbox.js';
import { compileRuleSchema, outOfTimeSaid } from './eval/schema-validator.js';
import { asSaid, bare, joined, own, quoted, said, saidOr, say, sentenceSaid, type Sentence } from './eval/text/sentence.js';
import type { TimeAllowance } from './eval/deadline.js';
import { compileActionPolicy } from './eval/action-policy.js';
import { normalizeRegexSource, readConfigIssue, ruleContentHash } from './eval/rules/custom.js';
import { CUSTOM_RULE_CONFIG_KEYS, readNumericConfig, describeKeys } from './eval/rules/config-keys.js';
import type {
  DeployedCustomRule,
  CustomRulesFile,
  AuditLogEntry,
  RuleSeverity,
} from './types/custom-rule.js';
import type { CustomRuleDefinition, EvalType } from './types/eval.js';
import { LOCAL_TENANT, type TenantId } from './types/tenant.js';

const SEVERITY_VALUES: RuleSeverity[] = ['low', 'medium', 'high', 'critical'];
const EVAL_TYPE_VALUES: EvalType[] = ['completeness', 'relevance', 'safety', 'cost', 'custom'];
/**
 * The custom rule types, once. The deploy_rule tool and the REST route
 * (`POST /api/v1/rules/custom`) build their enums from this list — until
 * 0.16.0 each carried its own copy and the route's stopped at eight, so
 * an `action_policy` the tool accepted was refused over HTTP (found by the
 * 0.15.0 stranger's gate phase). Two surfaces, one constant.
 */
/**
 * What a deployed rule's name may hold: letters, digits, dot, dash and
 * underscore. The dashboard has always required it; deploy_rule did not, so
 * a name could carry a sentence into every evaluation and list that showed
 * it. Two surfaces, one constant. A stored name from before is still loaded.
 */
export const RULE_NAME_PATTERN = /^[a-z0-9._-]+$/i;
export const RULE_NAME_MESSAGE = 'Use letters, digits, dot, dash, underscore';

export const RULE_TYPE_VALUES = [
  'regex_match',
  'regex_no_match',
  'min_length',
  'max_length',
  'contains_keywords',
  'excludes_keywords',
  'json_schema',
  'cost_threshold',
  'action_policy',
] as const;

// Per-type config requirements, enforced at DEPLOY time.
//
// `config` was previously `z.record(z.unknown())` — any object passed. That
// let a rule like {type:'min_length', config:{}} deploy successfully and then
// fail on every single evaluation forever, silently dragging down aggregate
// scores with no indication the RULE (not the agent) was broken. Validating
// here means the failure surfaces once, at deploy, with an actionable message
// — instead of quietly corrupting every eval that follows.
const MAX_RULE_PATTERN_LENGTH = 1000;

function requirePositiveNumber(
  config: Record<string, unknown>,
  type: keyof typeof CUSTOM_RULE_CONFIG_KEYS,
  ctx: z.RefinementCtx,
): void {
  const value = readNumericConfig(config, type);
  if (value == null || value <= 0) {
    ctx.addIssue({
      code: z.ZodIssueCode.custom,
      path: ['config', CUSTOM_RULE_CONFIG_KEYS[type][0]],
      message: `${type} rule requires ${describeKeys(type)} (positive number)`,
    });
  }
}

function requireNonEmptyStringArray(
  config: Record<string, unknown>,
  key: string,
  ctx: z.RefinementCtx,
  hint: string,
): void {
  const value = config[key];
  if (!Array.isArray(value) || value.length === 0 || !value.every((v) => typeof v === 'string')) {
    ctx.addIssue({ code: z.ZodIssueCode.custom, path: ['config', key], message: hint });
  }
}

/**
 * The time the checks of the one deploy being parsed may take: the probe of
 * its regex pattern, or the compile of its schema (parsedWithin). One POST
 * may carry up to 100 deploys, and their checks share what one request may
 * spend (src/tools/post-time.ts). Unset, as when the stored rules are read,
 * each check has the time it always had.
 */
let checkTime: TimeAllowance | undefined;

/** A deploy's checks, run with `time` and no more, each run afresh and what it finds recorded in `found`. A parse is synchronous, so no other parse reads them meanwhile. */
function parsedWithin<T>(time: TimeAllowance | undefined, found: Map<string, Verdict>, parse: () => T): T {
  checkTime = time;
  verdicts = { known: NOTHING_KNOWN, found, atRead: false };
  try {
    return parse();
  } finally {
    checkTime = undefined;
    verdicts = undefined;
  }
}

/**
 * What one of a rule's slow checks found: null when the rule passed it, or
 * why it did not. The slow checks are the two that run something: the probe
 * of a regex rule's pattern (backtrackingIssue) and the compile of a
 * json_schema rule's schema, patterns in it probed. Each takes milliseconds,
 * and near its budget it can judge one rule differently from one run to the
 * next on a busy host.
 *
 * The store keeps, with what it last read of a tenant's file, what these
 * checks found for the rules in it, under checkKey, and the next read of the
 * file runs only the checks it has no verdict for. Every change to the rules
 * (a deploy, a delete, a toggle) reads the file again, and another
 * process's write is read at the next access. So a change runs only the
 * checks of the rules new to the file (no request's time counts them); and a
 * rule this process judged is not judged otherwise by a later read on a
 * busy host, and so is not put in quarantine with nobody having changed it.
 * A deploy's own checks are run afresh and paid from its time, and what
 * they find is kept with the file it is written to. What is kept is bounded
 * by the file: a verdict goes when no rule in the file needs it.
 */
type Verdict = string | null;

/**
 * The verdicts the parse in progress may reuse, where it records what its own
 * checks find (judgedOnce), and whether it is a read of the file rather than a
 * deploy's own checks.
 */
let verdicts: { known: ReadonlyMap<string, Verdict>; found: Map<string, Verdict>; atRead: boolean } | undefined;
const NOTHING_KNOWN: ReadonlyMap<string, Verdict> = new Map();

/** What decides a slow check's verdict, as the key it is kept under: the check, then its inputs. */
function checkKey(check: 'pattern' | 'schema', ...inputs: string[]): string {
  return createHash('sha256').update([check, ...inputs].join('\0')).digest('base64url');
}

/** What a slow check found against a rule, and whether it is only that the time ran out, or that the host was too busy to start it. */
type Issue = { message: string; outOfTime: boolean; hostTooBusy?: true };

/**
 * The check `key` names, as the parse in progress has it: the verdict it may
 * reuse, or else `check` run, and what it found recorded, unless all it found
 * is that there was no time to run it, which says nothing of the rule. A
 * check that could not be made at all (`check` answers undefined) holds
 * nothing against the rule and records nothing: the rule is read as it is
 * written, and the next read of the file makes the check again.
 */
function judgedOnce(key: string, check: () => Issue | null | undefined): Issue | null {
  const held = verdicts;
  if (held === undefined) return check() ?? null;
  for (const from of [held.found, held.known]) {
    if (!from.has(key)) continue;
    const verdict = from.get(key) ?? null;
    held.found.set(key, verdict);
    return verdict === null ? null : { message: verdict, outOfTime: false };
  }
  const issue = check();
  if (issue === undefined) return null;
  if (issue === null || !issue.outOfTime) held.found.set(key, issue === null ? null : issue.message);
  return issue;
}

/** A schema as the text its compile is decided by, or undefined when it has none (compileRuleSchema says why). */
function schemaText(schema: unknown): string | undefined {
  try {
    const text: unknown = JSON.stringify(schema);
    return typeof text === 'string' ? text : undefined;
  } catch {
    return undefined;
  }
}

/** What a deploy refused for want of time, and not for anything in it, says to do. */
const IN_A_REQUEST_OF_ITS_OWN = say`Deploy it again in a request of its own.`;
/**
 * Whether it was the host, too busy to start a match, that left a deploy's
 * check undone, and not its request's time. Over stdio and through the
 * dashboard a deploy has no request's time (undefined) and its checks have
 * fresh time of their own, which one rule's do not use up (a schema that
 * takes a second is refused for it): only the wait leaves one undone. In a
 * request, it is the host where time is left and the wait is spent
 * (start-waits.ts).
 */
const hostHeldItUp = (time: TimeAllowance | undefined): boolean => time === undefined || (time.leftMs >= 1 && time.startWaits.spent);
const heldUpByTheHost = (undone: Sentence): Issue => ({ message: said`${undone}: the host was too busy to start checking a pattern. Deploy it again.`, outOfTime: true, hostTooBusy: true });
/** Marks an issue that is a check there was no time for, or that the host was too busy to start, and nothing in the rule (timeRefusalOf). */
const notTheRules = (issue: Issue): { params?: { outOfTime: true; hostTooBusy?: true } } =>
  issue.outOfTime ? { params: { outOfTime: true, ...(issue.hostTooBusy ? { hostTooBusy: true } : {}) } } : {};

/**
 * A deploy refused only because its time was spent before its checks were
 * made: on the checks of the calls before it in the request it came in, or
 * waiting for the sandbox to start a match of its probe. Nothing in the rule
 * was found at fault, and the same deploy sent again on its own is checked in
 * full. The tool answers IRIS_REQUEST_TIME_SPENT, retryable
 * (tools/errors.ts), the dashboard 503 with that code, and neither
 * IRIS_INVALID_RULE_CONFIG, whose recovery is to change the rule: an agent
 * told that would change a rule with nothing wrong in it.
 */
export class RequestTimeSpentError extends Error {
  constructor(
    message: string,
    /** The host was too busy to start the checks, and no time was spent: the recovery is to deploy it again, in whatever request. */
    readonly hostTooBusy = false,
  ) {
    super(message);
    this.name = 'RequestTimeSpentError';
  }
}

/** The parse's refusal as RequestTimeSpentError when every issue in it is a check there was no time for; a refusal with anything else in it stays the rule's. */
function timeRefusalOf(err: unknown): RequestTimeSpentError | undefined {
  if (!(err instanceof z.ZodError) || err.issues.length === 0) return undefined;
  const says = (issue: z.core.$ZodIssue, what: 'outOfTime' | 'hostTooBusy'): boolean => issue.code === 'custom' && issue.params?.[what] === true;
  if (!err.issues.every((issue) => says(issue, 'outOfTime'))) return undefined;
  // Each issue is one this file said when it made it (backtrackingIssue, the schema's compile): read as that sentence, and as a quote where it reached here as a string alone.
  const undone = joined(
    err.issues.map((issue) => saidOr('rule_issue', issue.message)),
    ' ',
  );
  return new RequestTimeSpentError(said`The rule was not deployed: ${undone}`, err.issues.every((issue) => says(issue, 'hostTooBusy')));
}

/**
 * The backtracking probe of a pattern, inside the deploy's time when it has
 * one, which pays what the probe's matches ran in the sandbox worker: what it
 * found, and whether it is only that the time ran out. With no time of its
 * own to spend, a probe the sandbox could not run has made no check: when the
 * file is read, the rule is read as it is written and probed at the next read
 * (judgedOnce); a deploy, which stores a rule only once its own checks have
 * run, is refused as one to send again.
 */
function backtrackingIssue(source: string, flags: string): Issue | null | undefined {
  const time = checkTime;
  if (time === undefined) {
    const found = regexBacktrackingBudgetExceeded(source, flags);
    if (typeof found === 'symbol') return verdicts?.atRead === true ? undefined : heldUpByTheHost(say`Regex pattern not checked for backtracking`);
    return found === null ? null : { message: found, outOfTime: false };
  }
  // As at evaluation (custom.ts, runSandboxed): the matcher, not yet started or stopped by a pattern, is started only on the request's own time, never on a deploy's first milliseconds, or each deploy past the request's time would pay a start that time does not count.
  if (!regexSandboxRunning() && time.countedLeftMs < 1) {
    return { message: said`Regex pattern not checked for backtracking: ${outOfTimeSaid(time)}, and starting the matcher, which is not running, is paid from that time. ${IN_A_REQUEST_OF_ITS_OWN}`, outOfTime: true };
  }
  const verdict = probePattern(source, flags, () => time.leftMs, time.startWaits, (ms) => time.charge(ms));
  if (verdict === null) return null;
  if (typeof verdict === 'string') return { message: verdict, outOfTime: false };
  if (hostHeldItUp(time)) return heldUpByTheHost(say`Regex pattern not checked for backtracking`);
  // No time, or a match the sandbox gave up on, whose wait the deploy's time was charged.
  return { message: said`Regex pattern not checked for backtracking: ${outOfTimeSaid(time)}. ${IN_A_REQUEST_OF_ITS_OWN}`, outOfTime: true };
}

const DefinitionSchema = z
  .object({
    name: z.string().min(1).max(80),
    type: z.enum(RULE_TYPE_VALUES),
    config: z.record(z.string(), z.unknown()),
    weight: z.number().positive().optional(),
  })
  .superRefine((def, ctx) => {
    const config = def.config ?? {};
    // How a deny rule reads the output (custom.ts, DECODING_CUSTOM_TYPES): "as_sent", "decoded" or absent, which decodes. Any other value, or the key on a type that does not read it, is refused at deploy. A stored rule carrying one, as 0.24.0 took any config key, loads and runs with its type's own reading (custom.ts, readConfigIssue says why).
    if (verdicts?.atRead !== true) {
      const readIssue = readConfigIssue(def.type, config);
      if (readIssue !== undefined) ctx.addIssue({ code: z.ZodIssueCode.custom, path: ['config', 'read'], message: readIssue });
    }
    switch (def.type) {
      case 'regex_match':
      case 'regex_no_match': {
        const pattern = config.pattern;
        if (typeof pattern !== 'string' || pattern.length === 0) {
          ctx.addIssue({
            code: z.ZodIssueCode.custom,
            path: ['config', 'pattern'],
            message: `${def.type} rule requires config.pattern (non-empty string)`,
          });
          break;
        }
        if (pattern.length > MAX_RULE_PATTERN_LENGTH) {
          ctx.addIssue({
            code: z.ZodIssueCode.custom,
            path: ['config', 'pattern'],
            message: `Regex pattern too long (${pattern.length} > ${MAX_RULE_PATTERN_LENGTH})`,
          });
          break;
        }
        // Normalize EXACTLY the way the evaluator does — same helper — so
        // this layer validates and probes the identical pattern+flags pair
        // that will actually run. (It used to strip the inline flag group
        // but not merge its flags: a `(?i)` pattern was probed under
        // different flags than evaluation used.)
        const { pattern: stripped, flags: normalizedFlags } = normalizeRegexSource(
          pattern,
          typeof config.flags === 'string' ? config.flags : '',
        );
        // Syntax BEFORE safety: safe-regex2 returns false for anything it
        // cannot parse, so checking it first reports a plainly broken pattern
        // like `(` as "catastrophic backtracking" — an error that sends the
        // author looking for a performance problem they do not have.
        try {
          new RegExp(stripped, normalizedFlags);
        } catch (e) {
          ctx.addIssue({
            code: z.ZodIssueCode.custom,
            path: ['config', 'pattern'],
            message: `Invalid regex syntax: ${e instanceof Error ? e.message : 'unknown error'}`,
          });
          break;
        }
        if (!isSafeRegex(stripped)) {
          ctx.addIssue({
            code: z.ZodIssueCode.custom,
            path: ['config', 'pattern'],
            message: 'Regex pattern rejected: potentially unsafe (catastrophic backtracking)',
          });
          break;
        }
        // safe-regex2 is a star-height heuristic — it catches EXPONENTIAL
        // blowup only. Polynomial patterns pass it: a*a*a*a*a*b is judged
        // safe and takes 156ms on 40 characters. Measure what the static
        // check cannot see.
        {
          const budgetIssue = judgedOnce(checkKey('pattern', normalizedFlags, stripped), () => backtrackingIssue(stripped, normalizedFlags));
          if (budgetIssue) {
            ctx.addIssue({
              code: z.ZodIssueCode.custom,
              path: ['config', 'pattern'],
              message: budgetIssue.message,
              ...notTheRules(budgetIssue),
            });
          }
        }
        break;
      }
      /*
       * A json_schema rule may now carry a schema, and a schema Iris cannot
       * compile would otherwise skip silently for the life of the
       * deployment. Refuse it where the regex patterns are already refused —
       * at DEPLOY, when the author is still looking at it — rather than at
       * evaluation, where nobody is.
       */
      case 'json_schema': {
        const schema = (config as Record<string, unknown>).schema;
        if (schema === undefined || schema === null) break;
        const compile = (): Issue | null | undefined => {
          const compiled = compileRuleSchema(schema, checkTime);
          if (compiled.ok) return null;
          /*
           * At a read, out of time says nothing of the schema: the sandbox
           * started no match of a pattern in it. That is no check made, as
           * for a stored rule's pattern (backtrackingIssue): the rule is
           * enforced as it is written, a run that needs the schema compiles
           * it (schema-validator.ts, compileWithin), and the next read judges
           * it. A stall does not switch a rule off. A deploy's own checks
           * still answer it as a deploy to send again.
           */
          if (compiled.outOfTime === true && verdicts?.atRead === true) return undefined;
          if (compiled.outOfTime === true && hostHeldItUp(checkTime)) return heldUpByTheHost(say`config.schema was not compiled`);
          // The reason is the schema checker's, which can name a part of the schema: the sentence it said, or a quote.
          return {
            message: said`config.schema was not compiled: ${saidOr('schema_reason', compiled.reason)}${compiled.outOfTime ? say`. ${IN_A_REQUEST_OF_ITS_OWN}` : say``}`,
            outOfTime: compiled.outOfTime === true,
          };
        };
        const text = schemaText(schema);
        const schemaIssue = text === undefined ? (compile() ?? null) : judgedOnce(checkKey('schema', text), compile);
        if (schemaIssue) {
          ctx.addIssue({
            code: z.ZodIssueCode.custom,
            path: ['config', 'schema'],
            message: schemaIssue.message,
            ...notTheRules(schemaIssue),
          });
        }
        break;
      }
      /*
       * A policy that will not compile must be refused at DEPLOY. Every
       * other config error here is an annoyance; this one is a security
       * hole with a friendly face — a rule the author believes is guarding
       * their agent, skipping on every evaluation for the life of the
       * deployment because a JSON Pointer was written as a dotted path.
       */
      case 'action_policy': {
        const compiled = compileActionPolicy(config as Record<string, unknown>);
        if ('error' in compiled) {
          ctx.addIssue({
            code: z.ZodIssueCode.custom,
            path: ['config'],
            message: `action_policy ${compiled.error}`,
          });
        }
        break;
      }
      case 'min_length':
        requirePositiveNumber(config, 'min_length', ctx);
        break;
      case 'max_length':
        requirePositiveNumber(config, 'max_length', ctx);
        break;
      case 'contains_keywords':
        requireNonEmptyStringArray(config, 'keywords', ctx,
          'contains_keywords rule requires config.keywords (non-empty string array)');
        break;
      case 'excludes_keywords':
        requireNonEmptyStringArray(config, 'keywords', ctx,
          'excludes_keywords rule requires config.keywords (non-empty string array)');
        break;
      case 'cost_threshold': {
        // 0 is a legitimate threshold ("must be free"), so only reject
        // missing / non-numeric / negative.
        const max = readNumericConfig(config, 'cost_threshold');
        if (max == null || max < 0) {
          ctx.addIssue({
            code: z.ZodIssueCode.custom,
            path: ['config', CUSTOM_RULE_CONFIG_KEYS.cost_threshold[0]],
            message: `cost_threshold rule requires ${describeKeys('cost_threshold')} (non-negative number)`,
          });
        }
        break;
      }
      case 'json_schema':
        // No required config — validity is judged against the output itself.
        break;
    }
  });

const DeployedRuleSchema = z.object({
  id: z.string().min(1),
  name: z.string().min(1).max(80),
  description: z.string().max(500),
  evalType: z.enum(EVAL_TYPE_VALUES as [EvalType, ...EvalType[]]),
  severity: z.enum(SEVERITY_VALUES as [RuleSeverity, ...RuleSeverity[]]),
  definition: DefinitionSchema,
  enabled: z.boolean(),
  createdAt: z.string(),
  updatedAt: z.string(),
  sourceMomentId: z.string().optional(),
  version: z.number().int().positive(),
});

/**
 * What is wrong with an entry in custom-rules.json, as deploy_rule's check
 * reads it: the schema a deploy parses (DeployedRuleSchema), run the way a
 * deploy runs it, its slow checks afresh. Each problem is the field's path
 * and the check's message; empty when the entry validates. It reads the
 * entry and changes nothing: the store keeps what it kept.
 */
export function storedEntryProblems(entry: unknown): string[] {
  try {
    parsedWithin(undefined, new Map<string, Verdict>(), () => DeployedRuleSchema.parse(entry));
    return [];
  } catch (err) {
    if (err instanceof z.ZodError) return err.issues.map((issue) => `${issue.path.map(String).join('.') || 'the entry'}: ${issue.message}`);
    return [err instanceof Error ? err.message : String(err)];
  }
}

/**
 * Default file path for a tenant. LOCAL_TENANT keeps the v0.4 path
 * (zero migration); others get a per-tenant suffix.
 */
function defaultPathFor(tenantId: TenantId): string {
  if (tenantId === LOCAL_TENANT) {
    return join(irisHome(), 'custom-rules.json');
  }
  // Sanitize tenant id for filesystem safety. TenantId is branded but
  // could in principle contain odd chars on Cloud — limit to a known-safe
  // alphabet so we never write outside the .iris directory.
  const safe = String(tenantId).replace(/[^a-zA-Z0-9._-]/g, '_');
  return join(irisHome(), `custom-rules-${safe}.json`);
}

function defaultAuditPath(): string {
  return join(irisHome(), 'audit.log');
}

export interface CustomRuleStore {
  list(tenantId: TenantId): DeployedCustomRule[];
  get(tenantId: TenantId, id: string): DeployedCustomRule | undefined;
  deploy(tenantId: TenantId, input: DeployRuleInput): DeployedCustomRule;
  /** The same deploy, answering also what it deleted in its change, with replace: true (DeployRuleInput.replace). */
  deployReplacing(tenantId: TenantId, input: DeployRuleInput): { rule: DeployedCustomRule; replaced: ReplacedEntry[] };
  /** Deletes the rule with this id, or else the entry in quarantine with it: true when one was deleted. */
  delete(tenantId: TenantId, id: string, user?: string): boolean;
  setEnabled(
    tenantId: TenantId,
    id: string,
    enabled: boolean,
    user?: string,
  ): DeployedCustomRule | undefined;
  /** All ENABLED rules for a tenant in deploy order — what the engine should register. */
  enabledRules(tenantId: TenantId): DeployedCustomRule[];
  /** Entries in the store this version could not validate: kept on disk and never registered. A deploy leaves them; a delete of an entry's id removes it (as does a deploy with replace: true under its name). */
  quarantined(tenantId: TenantId): unknown[];
  /** Path on disk for diagnostics. Different per tenant. */
  pathFor(tenantId: TenantId): string;
  auditPath: string;
  /**
   * A number that moves whenever this tenant's rules do: a change made
   * through this store, or one another process made to the file. Asking
   * re-reads the file when it changed, so a caller that kept something
   * derived from the rules (the engine's registrations) compares this to
   * what it last saw and rebuilds only then.
   */
  revision(tenantId: TenantId): number;
  /**
   * Deploys, deletes and toggles since this store was created (the
   * server's start), or null when there were none: those made through this
   * store, and those another process made to the same file, counted when
   * this one reads them. Read by the verdict surfaces so a verdict says the
   * rules under it moved.
   */
  changesSinceStart(tenantId: TenantId): RuleChangesSinceStart | null;
  /**
   * Start counting again from now. For setup that deploys through the
   * store before the server serves, such as the demo seeder: those
   * deploys are the starting rule set, not changes to it.
   */
  baselineChanges(): void;
}

/** The rules file could not be written; it is as it was (writeAtomic throws only before its rename). */
class RulesFileNotWritten extends Error {
  constructor(readonly cause: unknown) {
    super(cause instanceof Error ? cause.message : String(cause));
    this.name = 'RulesFileNotWritten';
  }
}

/** What changed in the deployed rule set since the server started. */
export interface RuleChangesSinceStart {
  /** Deploys, deletes and enable/disable toggles, each counted once. */
  count: number;
  /** ISO time of the most recent change. */
  last_change_at: string;
  /** ISO time the server started counting. */
  since: string;
  /** Where each change is recorded, with who made it. */
  audit: 'iris://audit';
}

export interface DeployRuleInput {
  name: string;
  description?: string;
  evalType: EvalType;
  severity?: RuleSeverity;
  definition: CustomRuleDefinition;
  sourceMomentId?: string;
  user?: string;
  /**
   * What the deploy does where its name is taken, by a rule or by an entry in
   * quarantine, which a later read that passes it would run beside the new
   * rule (#373): two rules of one name both fire, and their rule_results
   * cannot be told apart. False refuses it with DuplicateRuleNameError. True
   * takes the place of every one of the name: each is deleted in the deploy's
   * own change, once its checks have passed, with its audit row, so a deploy
   * that is refused leaves them as they were. What is deleted is what
   * deployReplacing answers, and its ids are recorded on the rule.deploy row.
   *
   * The name is read from the file as the change itself finds it, under the
   * file's lock: another process can have stored, deleted or rewritten a rule
   * of the name since this store last read the file, and that read can judge a
   * rule otherwise than the one before it. A name already taken is refused
   * before the checks too, which take their time and can fail for another
   * reason. Unset, the name is not looked at.
   */
  replace?: boolean;
  /** The time the deploy's checks may take (checkTime, above): a request that deploys several passes each its share. */
  checkTime?: TimeAllowance;
}

function generateRuleId(): string {
  return `rule-${randomBytes(4).toString('hex')}`;
}

/**
 * The audit log could not be written, so the change it would have recorded
 * was refused. Named so a caller can tell it from a storage fault.
 */
export class AuditWriteError extends Error {
  /**
   * The lock file every write to the log makes beside it could not be made
   * (withFileLock): a folder that refuses new files, where the log itself
   * may open. Said as that, by the cause's code and with no path.
   */
  readonly lockNotMade: boolean;
  constructor(auditPath: string, cause: unknown) {
    const lockNotMade = (cause as { path?: unknown } | null)?.path === `${auditPath}.lock`;
    super(
      // The path is the deployment's and the reason the runtime's: quotes.
      lockNotMade
        ? said`The audit log's lock file could not be made beside the log (${causeCodeSaid(cause)}), so the change was refused. Every write to the audit log takes that lock, and a change to the rules or the stored evidence is made only when it can be recorded. Let Iris create files in the Iris home and try again.`
        : said`The audit log (${bare('path', auditPath)}) could not be written, so the change was refused: ${bare('reason', cause instanceof Error ? cause.message : String(cause))}. A change to the rules or the stored evidence is made only when it can be recorded. Fix the file or its directory (permissions, free space) and try again.`,
    );
    this.lockNotMade = lockNotMade;
    this.name = 'AuditWriteError';
  }
}

/**
 * Another process held the rules file's lock for the whole of a change's
 * wait (withFileLock), so the change was not made. The store was busy, not
 * at fault, so it is one to send again: a lock released ends the wait, and
 * one left by a process that died is taken over once it is
 * `takenOverAfterMs` old. Named so a caller can answer it so.
 */
export class RulesFileLockedError extends Error {
  readonly waitedMs: number;
  readonly takenOverAfterMs: number;
  constructor(rulesPath: string, lock: string, waitedMs: number, takenOverAfterMs: number) {
    super(
      said`The rules file ${bare('path', rulesPath)} is being changed by another Iris process and stayed locked for ${waitedMs / 1000} seconds (${bare('path', lock)}). Nothing was changed. Try again; if no other Iris process is running, delete the lock file.`,
    );
    this.name = 'RulesFileLockedError';
    this.waitedMs = waitedMs;
    this.takenOverAfterMs = takenOverAfterMs;
  }
}

/**
 * Another process held the audit log's lock for the whole of an append's
 * wait (appendAuditLines), so the entry was not written. Where it is a
 * change's entry, the change was not made: busy, as a held rules file is,
 * so it is one to send again. Where it is the line saying a change was not
 * made, the log holds the change's entry with no outcome
 * (ChangeNotMadeError).
 */
export class AuditLogLockedError extends Error {
  readonly waitedMs: number;
  readonly takenOverAfterMs: number;
  constructor(auditPath: string, lock: string, waitedMs: number, takenOverAfterMs: number) {
    super(
      said`The audit log ${bare('path', auditPath)} is being written by another Iris process and stayed locked for ${waitedMs / 1000} seconds (${bare('path', lock)}). Nothing was changed. Try again; if no other Iris process is running, delete the lock file.`,
    );
    this.name = 'AuditLogLockedError';
    this.waitedMs = waitedMs;
    this.takenOverAfterMs = takenOverAfterMs;
  }
}

/**
 * A change whose audit entry was written, and which was then not made: the
 * rules file, or the trace store, could not be written. An entry of the
 * same action written after it says so (`details.outcome: "not made"`,
 * `details.of` its `ts`), unless the log could not take that either: then
 * `outcomeRecorded` is false, and the log holds the change's entry with no
 * outcome.
 *
 * The message names each cause by its code, as the entry's reason does: it
 * is the agent's answer, and an error's own message can carry a path, which
 * names the OS user. `detail` has the causes as they came, for the server
 * log.
 */
export class ChangeNotMadeError extends Error {
  readonly outcomeRecorded: boolean;
  readonly detail: string;
  /**
   * @param reason why it was not made, as the entry saying so gives it (`the rules file could not be written (ENOSPC)`)
   * @param record what holds what is there now (`the rules file`)
   * @param outcomeError why the log could not take the entry saying so; none where it did
   */
  constructor(reason: string, record: 'the rules file' | 'the trace store', cause: unknown, outcomeError?: unknown) {
    const recorded = outcomeError === undefined;
    const why = outcomeError instanceof AuditLogLockedError ? say`another Iris process held it for ${outcomeError.waitedMs / 1000} seconds` : causeCodeSaid(outcomeError);
    // The reason is the sentence its caller said for the audit entry; one that reached here as a string alone is a quote.
    const because = sentenceSaid(reason)?.capitalised() ?? say`${bare('reason', `${reason.charAt(0).toUpperCase()}${reason.slice(1)}`)}`;
    super(
      asSaid(
        recorded
          ? say`${because}, so the change was not made. The audit log records that it was not made.`
          : say`${because}, so the change was not made. The audit log could not record that it was not made (${why}): it holds the change's entry with no entry saying so, and ${own(record)} is the record of what changed.`,
      ),
      { cause },
    );
    this.name = 'ChangeNotMadeError';
    this.outcomeRecorded = recorded;
    const said = (err: unknown): string => (err instanceof Error ? err.message : String(err));
    this.detail = recorded ? `cause: ${said(cause)}` : `cause: ${said(cause)}; the audit log: ${said(outcomeError)}`;
  }
}

/**
 * Append one entry to the audit log at its default path. Exported for the
 * actions that are not rule changes but still need a record: delete_trace
 * wrote none, so an agent could remove the evidence against it without a
 * trace of the removal (2026-09-23 security review).
 *
 * Throws AuditWriteError when the entry cannot be written. Call it BEFORE
 * the change it records, so a change that cannot be recorded is not made.
 */
export function appendAuditEntry(entry: AuditLogEntry, auditPath: string = defaultAuditPath()): void {
  appendAudit(auditPath, [entry]);
}

/**
 * Records that each of these entries' changes was not made, in an entry of
 * the same action naming it by its `ts`. `reason` is the cause by its code,
 * never a path: the log is read by the agent and on the dashboard, and an
 * absolute path names the OS user. Undefined where the log took them, and
 * otherwise why it did not.
 */
export function appendNotMade(entries: readonly AuditLogEntry[], reason: string, auditPath: string = defaultAuditPath()): unknown {
  const ts = new Date().toISOString();
  try {
    appendAuditLines(
      auditPath,
      entries.map((entry) => ({
        ts,
        ...(entry.tenantId !== undefined ? { tenantId: entry.tenantId } : {}),
        action: entry.action,
        user: entry.user,
        ...(entry.ruleId !== undefined ? { ruleId: entry.ruleId } : {}),
        ...(entry.ruleName !== undefined ? { ruleName: entry.ruleName } : {}),
        ...(entry.traceId !== undefined ? { traceId: entry.traceId } : {}),
        details: { outcome: NOT_MADE, of: entry.ts, reason },
      })),
    );
    return undefined;
  } catch (err) {
    return err;
  }
}

/** A cause by its code, for an entry's reason: `ENOSPC`, `SQLITE_BUSY`; never its message, which can carry a path. */
export function causeCode(err: unknown): string {
  return String(causeCodeSaid(err));
}

/** The same, in a sentence: the code is the runtime's, a quote that reads through as it is; the words for a cause with none are these. */
export function causeCodeSaid(err: unknown): Sentence {
  const code = (err as { code?: unknown } | null)?.code;
  return typeof code === 'string' && /^[A-Z][A-Z0-9_]{1,40}$/.test(code) ? say`${bare('error_code', code)}` : say`an error with no code`;
}

/*
 * The append used to sit inside `try { } catch { }`: a read-only or full
 * disk let a rule be deployed, swapped or deleted with no record at all,
 * and the audit log is the only place that says who changed the rules a
 * verdict was produced under. A failed write now refuses the change.
 */
function appendAudit(auditPath: string, entries: readonly AuditLogEntry[]): void {
  try {
    appendAuditLines(auditPath, entries);
  } catch (err) {
    // Held by another process: busy, not broken, so it is answered as one to send again.
    if (err instanceof AuditLogLockedError) throw err;
    throw new AuditWriteError(auditPath, err);
  }
}

/**
 * What ends a line an append did not finish, where the next append finds
 * the log ending mid-line. Every append ends its last line, and a change
 * is made only once its entries are written, so such a line is part of a
 * change that was not made. Ended with this, it is not JSON, whatever part
 * of an entry it holds: the reader skips it, as it skips any line it cannot
 * parse, and never lists it as a change. Ended with a newline alone, an
 * entry cut just before its own newline would be read as made.
 */
const UNFINISHED_LINE_END = ' [not written whole]\n';

/**
 * Appends a change's entries in one write, each on a line of its own, so
 * they land together or not at all: a replace's delete entries and its
 * deploy entry cannot be split by a disk that fills between them.
 *
 * A write that fails part way (a disk that filled) is cut back to the size
 * the log had, which needs no free space, and the failure is thrown as it
 * came: a refused change leaves no part of its entries. Where the log
 * cannot be cut back, or the process stopped mid-write, the log ends
 * mid-line, and the next append ends that line first (UNFINISHED_LINE_END),
 * so the entries after it are whole and the cut one is not read. Lines of
 * that write that were written whole before the cut stay and are read: of
 * a replace, its delete entries.
 *
 * Every append holds the audit log's lock (`audit.log.lock`, withFileLock),
 * and every writer appends here: a tenant's rule changes, delete_trace's
 * entry, and each line saying a change was not made. So from the look at
 * the log's last byte to the cut-back, no other Iris process appends: a
 * cut-back removes only this append's bytes, and another process's entry
 * never lands on a line this one cut. A rule change takes it inside its
 * rules file's lock, and nothing that holds it takes another lock, so no
 * two locks wait on each other. One held for the whole wait is
 * AuditLogLockedError, with nothing written.
 */
function appendAuditLines(auditPath: string, entries: readonly AuditLogEntry[]): void {
  withFileLock(auditPath, AuditLogLockedError, () => {
    // mode applies only when the file is created; an existing audit.log keeps
    // its mode, which is why ensureOwnerOnly() also runs at store
    // construction to repair files created before this change.
    const fd = openSync(auditPath, 'a+', OWNER_ONLY_FILE_MODE);
    try {
      const size = fstatSync(fd).size;
      const last = Buffer.alloc(1);
      const endsALine = size === 0 || (readSync(fd, last, 0, 1, size - 1) === 1 && last[0] === 0x0a);
      const bytes = Buffer.from(`${endsALine ? '' : UNFINISHED_LINE_END}${entries.map((entry) => `${JSON.stringify(entry)}\n`).join('')}`, 'utf-8');
      let written = 0;
      try {
        while (written < bytes.length) written += writeSync(fd, bytes, written, bytes.length - written);
      } catch (err) {
        cutBack(fd, auditPath, size, written);
        throw err;
      }
    } finally {
      closeSync(fd);
    }
  });
}

/**
 * Cuts the log back to `size`, where an append that failed wrote `written`
 * bytes of its own and nothing else has appended after them (the size is
 * that sum). Under the audit log's lock no Iris process can; the check is
 * for a writer that does not take it. A handle opened to append cannot cut
 * a file on Windows (EPERM), so there the path is cut. Where neither can,
 * the part left is ended at the next append, and the reader does not read
 * it.
 */
function cutBack(fd: number, auditPath: string, size: number, written: number): void {
  if (written === 0) return;
  try {
    if (fstatSync(fd).size !== size + written) return;
    try {
      ftruncateSync(fd, size);
    } catch {
      truncateSync(auditPath, size);
    }
  } catch {
    // Left as it is: see UNFINISHED_LINE_END.
  }
}

/** What a rule was, for an audit entry: the hash the ruleset fingerprint carries for it (eval/rules/custom.ts). */
const contentOf = (rule: Pick<DeployedCustomRule, 'definition' | 'severity'>): string => ruleContentHash(rule.definition, rule.severity);

/** An entry in quarantine that carries an id and a name, as the rule it was written as: one a deploy of that name meets, and a delete of that id removes. */
export interface QuarantinedRule {
  id: string;
  name: string;
  evalType?: string;
  severity?: string;
}

/**
 * A rule with this name is already deployed and the caller did not ask to
 * replace it (DeployRuleInput.replace). Carries the existing rule(s) so an
 * HTTP surface can answer 409 with them beside the same message the MCP tool
 * returns as IRIS_DUPLICATE_RULE (src/tools/errors.ts maps it by name).
 */
export class DuplicateRuleNameError extends Error {
  readonly existing: DeployedCustomRule[];
  /** The entries in quarantine of the same name: stored, not running, and run beside the new rule by any later read that passes them. */
  readonly quarantined: QuarantinedRule[];
  /** What is taken and why that is refused, without the ways out: the MCP tool names those for the tools it has (src/tools/errors.ts). */
  readonly taken: string;

  constructor(name: string, existing: DeployedCustomRule[], quarantined: QuarantinedRule[] = []) {
    // The name is the caller's, and what is stored under it is the rules file's: quotes. The words around them are these.
    const held = [
      ...existing.map((r) => say`${bare('rule_id', r.id)} (eval_type ${bare('eval_type', r.evalType)}, severity ${bare('severity', r.severity)}, ${r.enabled ? say`enabled` : say`disabled`})`),
      ...quarantined.map((q) => say`${bare('rule_id', q.id)} (in quarantine)`),
    ];
    const taken =
      quarantined.length === 0
        ? say`A rule named ${quoted('rule_name', name)} is already deployed: ${joined(held, '; ')}. Deploying a second rule with the same name would make both fire with indistinguishable rule_results.`
        : say`A rule named ${quoted('rule_name', name)} is already stored: ${joined(held, '; ')}. A rule in quarantine does not run, because this version refused its stored definition when it read the file; a later read that passes it, such as at a restart, runs it beside a second rule of the same name, with indistinguishable rule_results.`;
    super(
      asSaid(
        quarantined.length === 0
          ? say`${taken} Pass replace: true to delete the existing rule and deploy this one in its place, call delete_rule first, or choose a different name. Nothing was deployed.`
          : say`${taken} Pass replace: true to delete every rule of this name, those in quarantine too, and deploy this one in its place; call delete_rule with ${
              quarantined.length === 1 && existing.length === 0 ? say`rule_id ${bare('rule_id', quarantined[0]!.id)}` : say`each id`
            } first; or choose a different name. Nothing was deployed.`,
      ),
    );
    this.name = 'DuplicateRuleNameError';
    this.existing = existing;
    this.quarantined = quarantined;
    this.taken = asSaid(taken);
  }
}

/** One rule, or entry in quarantine, a deploy with replace: true deleted in its change. */
export interface ReplacedEntry {
  id: string;
  evalType: string;
  severity: string;
  /** True for an entry that was in quarantine when it was deleted, and so did not run. */
  quarantined?: true;
}

/** A text field of an entry the store could not validate, or undefined. */
function textField(entry: unknown, key: string): string | undefined {
  if (entry === null || typeof entry !== 'object') return undefined;
  const value = (entry as Record<string, unknown>)[key];
  return typeof value === 'string' ? value : undefined;
}

/** The entries in quarantine (CustomRuleStore.quarantined) that carry an id and a name. */
export function namedQuarantined(entries: readonly unknown[]): QuarantinedRule[] {
  const named: QuarantinedRule[] = [];
  for (const entry of entries) {
    const id = textField(entry, 'id');
    const name = textField(entry, 'name');
    if (!id || !name) continue;
    const evalType = textField(entry, 'evalType');
    const severity = textField(entry, 'severity');
    named.push({ id, name, ...(evalType !== undefined ? { evalType } : {}), ...(severity !== undefined ? { severity } : {}) });
  }
  return named;
}

interface LoadedRules {
  /** Rules that validated — these are the ones that fire. */
  rules: DeployedCustomRule[];
  /**
   * Entries that did NOT validate, preserved byte-for-byte. They never
   * fire, but persist() writes them back so a later deploy cannot delete
   * them. Without this the store silently destroys user data (below).
   */
  quarantined: unknown[];
  /**
   * False when the file exists but could not be read or JSON-parsed at
   * all. persist() refuses to write in that state rather than replacing
   * a file it never understood.
   */
  readable: boolean;
  /** What the slow checks of the rules in the file found (Verdict, above): the next read of the file runs only those it has no verdict for. */
  verdicts: Map<string, Verdict>;
}

/*
 * Read leniently, one rule at a time.
 *
 * This used to validate the whole array with a single safeParse and return
 * [] if ANY element failed. The empty result was then cached, and the next
 * deploy/delete/toggle called persist(), which wrote {version:1, rules:[]}
 * over the file — permanently destroying every valid rule alongside the
 * bad one. The old comment ("do NOT overwrite the file") described an
 * intent the write path did not honour.
 *
 * It was reachable, not theoretical: DefinitionSchema's superRefine now
 * runs on READ as well as WRITE, and eval/rules/custom.ts notes that rules
 * predating that validation — e.g. {type:'min_length', config:{}} — are
 * already sitting in users' files.
 */
function loadRulesFromDisk(rulesPath: string, known: ReadonlyMap<string, Verdict>): LoadedRules {
  if (!existsSync(rulesPath)) return { rules: [], quarantined: [], readable: true, verdicts: new Map() };

  // A file that cannot be read now (another process half way through writing it) keeps what was known of the rules it held.
  let parsedJson: unknown;
  try {
    parsedJson = JSON.parse(readFileSync(rulesPath, 'utf-8'));
  } catch {
    return { rules: [], quarantined: [], readable: false, verdicts: new Map(known) };
  }

  const envelope = z.object({ rules: z.array(z.unknown()).optional() }).safeParse(parsedJson);
  if (!envelope.success) return { rules: [], quarantined: [], readable: false, verdicts: new Map(known) };

  const rules: DeployedCustomRule[] = [];
  const quarantined: unknown[] = [];
  const found = new Map<string, Verdict>();
  verdicts = { known, found, atRead: true };
  try {
    // Once the read's probes have waited for the sandbox as long as one match may, its other probes answer at once, and their rules are probed at the next read.
    inOneWait(() => {
      for (const entry of envelope.data.rules ?? []) {
        const rule = DeployedRuleSchema.safeParse(entry);
        if (rule.success) rules.push(rule.data);
        else quarantined.push(entry);
      }
    });
  } finally {
    verdicts = undefined;
  }
  return { rules, quarantined, readable: true, verdicts: found };
}

/** What changes when the file is written, replaced or removed (security/live-key-ring.ts reads its files the same way). Missing is a state of its own. */
function fileFingerprint(path: string): string {
  try {
    const s = statSync(path, { bigint: true });
    return `${s.mtimeNs}:${s.ctimeNs}:${s.size}:${s.ino}`;
  } catch {
    return 'missing';
  }
}

/** How many rules differ between two reads of the file: added, removed, switched on or off, or rewritten under the same id. */
function rulesChangedBetween(before: DeployedCustomRule[], after: DeployedCustomRule[]): number {
  const face = (r: DeployedCustomRule): string => `${r.enabled ? 1 : 0}:${r.evalType}:${contentOf(r)}`;
  const was = new Map(before.map((r) => [r.id, face(r)] as const));
  let n = 0;
  for (const r of after) {
    if (was.get(r.id) !== face(r)) n += 1;
    was.delete(r.id);
  }
  return n + was.size;
}

/*
 * One writer at a time, across processes, for the rules file and for the
 * audit log. The lock is a file created with the exclusive flag next to
 * the file it locks; whoever creates it holds it and removes it when done.
 * A change takes a few milliseconds, so a wait is short, and a lock older
 * than LOCK_STALE_MS belongs to a process that died holding it and is
 * taken over. The wait is synchronous because the store is: its callers
 * register the rule with the engine in the same tick.
 */
const LOCK_WAIT_MS = 5_000;
const LOCK_STALE_MS = 30_000;

function sleepSync(ms: number): void {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

/** The answer to a wait for a lock that another process held throughout: RulesFileLockedError, AuditLogLockedError. */
type HeldTooLong = new (path: string, lock: string, waitedMs: number, takenOverAfterMs: number) => Error;

function withFileLock<T>(path: string, heldTooLong: HeldTooLong, change: () => T): T {
  const lock = `${path}.lock`;
  mkdirSync(dirname(lock), { recursive: true });
  const deadline = Date.now() + LOCK_WAIT_MS;
  // Whether a lock file was there at any point of the wait: a wait that never saw one was refused the file, not kept from it.
  let seen = false;
  for (;;) {
    let fd: number;
    try {
      fd = openSync(lock, 'wx', OWNER_ONLY_FILE_MODE);
    } catch (err) {
      const code = (err as NodeJS.ErrnoException).code;
      // EPERM: Windows, while the holder is deleting the lock it just released, and in a folder that refuses new files.
      if (code !== 'EEXIST' && code !== 'EPERM') throw err;
      let age: number | undefined;
      try {
        // The lock file itself (lstat): a link there to nothing is a file the open finds (EEXIST) and a stat does not.
        age = Date.now() - lstatSync(lock).mtimeMs;
        seen = true;
      } catch {
        // No lock file: released between the open and the look, or (EPERM) not made at all. Waited on below, as a held lock is.
      }
      if (age !== undefined && age > LOCK_STALE_MS) {
        try {
          unlinkSync(lock);
          continue;
        } catch {
          // Taken over by another process first, or not ours to remove: waited out as a held lock.
        }
      }
      if (Date.now() > deadline) {
        // Never there: the folder refuses the file. Thrown as it is, as a POSIX folder's EACCES is at the first open: a file that could not be written, not a held lock.
        if (!seen) throw err;
        throw new heldTooLong(path, lock, LOCK_WAIT_MS, LOCK_STALE_MS);
      }
      sleepSync(15);
      continue;
    }
    /*
     * Held: the file is the lock, and its line says whose it is, for a
     * person who finds it. A disk too full for that line lets the lock go
     * and throws as it came: a lock left behind would keep every writer out
     * until it was LOCK_STALE_MS old, after the disk had room again.
     */
    try {
      writeSync(fd, `${process.pid} ${new Date().toISOString()}\n`);
    } catch (err) {
      closeSync(fd);
      unlinkLock(lock);
      throw err;
    }
    closeSync(fd);
    break;
  }
  try {
    return change();
  } finally {
    unlinkLock(lock);
  }
}

function unlinkLock(lock: string): void {
  try {
    unlinkSync(lock);
  } catch {
    // Taken over as stale by another process, or already gone.
  }
}

export function createCustomRuleStore(opts?: {
  /**
   * Returns the file path for a tenant's rules. Defaults to
   * `~/.iris/custom-rules.json` for LOCAL_TENANT (zero migration for OSS)
   * and `~/.iris/custom-rules-<sanitized-tenantId>.json` for others.
   * Cloud orchestrators can inject their own factory to e.g. write into
   * a per-tenant data dir.
   */
  pathFor?: (tenantId: TenantId) => string;
  auditPath?: string;
}): CustomRuleStore {
  const pathFor = opts?.pathFor ?? defaultPathFor;
  const auditPath = opts?.auditPath ?? defaultAuditPath();

  /*
   * What each tenant's file held when it was last read, with the file's
   * fingerprint at that read. Every access stats the file (no read) and
   * re-reads it when the fingerprint moved, so this is a copy of the file,
   * never a second source of truth beside it.
   */
  const tenantState = new Map<TenantId, LoadedRules & { fingerprint: string; revision: number }>();

  /*
   * Rule changes since this store was created. An agent that can deploy
   * or disable a rule can otherwise shape the rules it is then judged by
   * and receive a verdict that reads clean; the audit log records each
   * change, and this count lets every verdict point at it. In memory on
   * purpose: "since the server started" is the window a reader can check
   * against iris://audit, and it never alters a verdict. A change another
   * process made is counted when this one reads it, one per rule that
   * differs.
   */
  let startedAt = new Date().toISOString();
  const changes = new Map<TenantId, { count: number; last: string }>();
  function recordChange(tenantId: TenantId, at: string, n = 1): void {
    const prior = changes.get(tenantId);
    changes.set(tenantId, { count: (prior?.count ?? 0) + n, last: at });
  }

  function state(tenantId: TenantId, reread = false): LoadedRules & { fingerprint: string; revision: number } {
    const path = pathFor(tenantId);
    const held = tenantState.get(tenantId);
    if (held === undefined) {
      // Repair permissions on files created before the owner-only change
      // (and on the audit log, which appendFileSync only modes at creation).
      // Before the fingerprint: a chmod moves the file's change time.
      ensureOwnerOnly(path, auditPath);
    }
    // The fingerprint is taken before the read: a write that lands between
    // the two leaves a fingerprint older than the content, and the next
    // access reads again.
    const fingerprint = fileFingerprint(path);
    if (!reread && held !== undefined && held.fingerprint === fingerprint) return held;
    const loaded = { ...loadRulesFromDisk(path, held?.verdicts ?? NOTHING_KNOWN), fingerprint, revision: (held?.revision ?? 0) + 1 };
    if (held !== undefined) {
      const moved = rulesChangedBetween(held.rules, loaded.rules);
      if (moved > 0) recordChange(tenantId, new Date().toISOString(), moved);
    }
    tenantState.set(tenantId, loaded);
    return loaded;
  }

  /**
   * One change to a tenant's rules, made under the lock on what the file
   * holds now. The file is read again inside the lock whatever its
   * fingerprint says: two writes in one clock tick can leave a file whose
   * size, times and inode all match the one this store last read.
   */
  function changing<T>(tenantId: TenantId, change: () => T): T {
    return withFileLock(pathFor(tenantId), RulesFileLockedError, () => {
      state(tenantId, true);
      return change();
    });
  }

  function load(tenantId: TenantId): DeployedCustomRule[] {
    return state(tenantId).rules;
  }

  /**
   * Deletes the entry in quarantine with this id, as a rule is deleted: an
   * entry this version could not validate is written back at every other
   * change, and this is how one leaves the file. Its audit row says it was in
   * quarantine.
   */
  function deleteQuarantined(tenantId: TenantId, id: string, user: string): boolean {
    const { quarantined } = state(tenantId);
    const idx = quarantined.findIndex((entry) => textField(entry, 'id') === id);
    if (idx === -1) return false;
    const removed = quarantined[idx];
    const at = new Date().toISOString();
    const rows = record(tenantId, [quarantinedDeleteEntry(tenantId, id, removed, user, at)]);
    quarantined.splice(idx, 1);
    try {
      persistChange(tenantId, rows);
    } catch (err) {
      quarantined.splice(idx, 0, removed);
      throw err;
    }
    recordChange(tenantId, at);
    return true;
  }

  /** The audit row of a rule's delete, written before it goes, with the hash of what it was. */
  function deleteEntry(tenantId: TenantId, removed: DeployedCustomRule, user: string, at: string): AuditLogEntry {
    return {
      ts: at,
      tenantId,
      action: 'rule.delete',
      user,
      ruleId: removed.id,
      ruleName: removed.name,
      details: { severity: removed.severity, contentSha256: contentOf(removed) },
    };
  }

  /** The same for an entry in quarantine: the row says it was in quarantine. */
  function quarantinedDeleteEntry(tenantId: TenantId, id: string, removed: unknown, user: string, at: string): AuditLogEntry {
    const name = textField(removed, 'name');
    const severity = textField(removed, 'severity');
    return {
      ts: at,
      tenantId,
      action: 'rule.delete',
      user,
      ruleId: id,
      ...(name !== undefined ? { ruleName: name } : {}),
      details: { quarantined: true, ...(severity !== undefined ? { severity } : {}), contentSha256: contentOf(removed as Pick<DeployedCustomRule, 'definition' | 'severity'>) },
    };
  }

  /*
   * The file exists but never parsed. Overwriting it would replace content
   * we could not read — exactly the data loss this store used to cause
   * silently. Fail loudly so the caller surfaces a 500 and the operator can
   * fix or move the file. Checked before a change's audit entry is written,
   * as well as here, so a change refused for it leaves no entry.
   */
  function refuseUnreadable(tenantId: TenantId, loaded: Pick<LoadedRules, 'readable'> = state(tenantId)): void {
    if (!loaded.readable) {
      throw new Error(
        `Refusing to write ${pathFor(tenantId)}: the existing file could not be parsed. ` +
          `Fix or move it, then retry — writing now would destroy its contents.`,
      );
    }
  }

  /**
   * A change's audit entries, written before the change in one append: a
   * change whose entries cannot all be written is refused (AuditWriteError)
   * with none of them in the log.
   */
  function record(tenantId: TenantId, entries: AuditLogEntry[]): AuditLogEntry[] {
    refuseUnreadable(tenantId);
    appendAudit(auditPath, entries);
    return entries;
  }

  /**
   * Writes the rules file for a change whose audit entries are written.
   * Where the file cannot be written, the change is not made: an entry for
   * each says so, and the change is refused (ChangeNotMadeError). The caller
   * puts back what it changed in memory.
   */
  function persistChange(tenantId: TenantId, rows: readonly AuditLogEntry[]): void {
    try {
      persist(tenantId);
    } catch (err) {
      if (!(err instanceof RulesFileNotWritten)) throw err;
      const reason = said`the rules file could not be written (${causeCodeSaid(err.cause)})`;
      throw new ChangeNotMadeError(reason, 'the rules file', err.cause, appendNotMade(rows, reason, auditPath));
    }
  }

  function persist(tenantId: TenantId): void {
    const loaded = state(tenantId);
    refuseUnreadable(tenantId, loaded);
    // Quarantined entries ride along untouched so a deploy never deletes
    // rules this version could not validate.
    const file: CustomRulesFile = {
      version: 1,
      rules: [...loaded.rules, ...loaded.quarantined] as DeployedCustomRule[],
    };
    try {
      writeAtomic(pathFor(tenantId), JSON.stringify(file, null, 2));
    } catch (err) {
      // writeAtomic throws only before its rename: the file is as it was.
      throw new RulesFileNotWritten(err);
    }
    // This store's own write: what it holds IS the file, so the next access does not read it back.
    loaded.fingerprint = fileFingerprint(pathFor(tenantId));
    loaded.revision += 1;
  }

  /** Throws DuplicateRuleNameError when a rule, or an entry in quarantine, has this name in what was last read. */
  function refuseTakenName(tenantId: TenantId, name: string): void {
    const { rules, quarantined } = state(tenantId);
    const deployed = rules.filter((r) => r.name === name);
    const held = namedQuarantined(quarantined).filter((entry) => entry.name === name);
    if (deployed.length > 0 || held.length > 0) throw new DuplicateRuleNameError(name, deployed, held);
  }

  const store: CustomRuleStore = {
    auditPath,
    pathFor,
    revision(tenantId: TenantId): number {
      return state(tenantId).revision;
    },
    changesSinceStart(tenantId: TenantId): RuleChangesSinceStart | null {
      state(tenantId); // counts what another process changed since the last read
      const c = changes.get(tenantId);
      return c ? { count: c.count, last_change_at: c.last, since: startedAt, audit: 'iris://audit' } : null;
    },
    baselineChanges(): void {
      changes.clear();
      startedAt = new Date().toISOString();
    },
    list(tenantId: TenantId): DeployedCustomRule[] {
      return [...load(tenantId)];
    },
    quarantined(tenantId: TenantId): unknown[] {
      return state(tenantId).quarantined;
    },
    get(tenantId: TenantId, id: string): DeployedCustomRule | undefined {
      return load(tenantId).find((r) => r.id === id);
    },
    enabledRules(tenantId: TenantId): DeployedCustomRule[] {
      return load(tenantId).filter((r) => r.enabled);
    },
    deploy(tenantId: TenantId, input: DeployRuleInput): DeployedCustomRule {
      return store.deployReplacing(tenantId, input).rule;
    },
    deployReplacing(tenantId: TenantId, input: DeployRuleInput): { rule: DeployedCustomRule; replaced: ReplacedEntry[] } {
      const now = new Date().toISOString();
      const id = generateRuleId();
      const rule: DeployedCustomRule = {
        id,
        name: input.name,
        description: input.description ?? '',
        evalType: input.evalType,
        severity: input.severity ?? 'medium',
        definition: input.definition,
        enabled: true,
        createdAt: now,
        updatedAt: now,
        sourceMomentId: input.sourceMomentId,
        version: 1,
      };
      if (input.replace === false) refuseTakenName(tenantId, rule.name);
      // Validate before persisting. Refused only for want of time, the deploy is one to send again on its own.
      const judged = new Map<string, Verdict>();
      const validated = parsedWithin(input.checkTime, judged, () => {
        try {
          return DeployedRuleSchema.parse(rule);
        } catch (err) {
          throw timeRefusalOf(err) ?? err;
        }
      });
      return changing(tenantId, () => {
        // Again, on what the file holds now: another process may have stored a rule of the name while the checks ran, or while this deploy waited for the lock.
        if (input.replace === false) refuseTakenName(tenantId, rule.name);
        const { rules, quarantined } = state(tenantId);
        const user = input.user ?? 'local';
        /*
         * What it takes the place of goes in this same change, now that the
         * rule has passed its checks: a deploy refused, for its definition or
         * for time, has left those rules as they were (DeployRuleInput.replace).
         * Recorded first, as a delete is, and put back if the change cannot be
         * made.
         */
        const undo: Array<() => void> = [];
        const replaced: ReplacedEntry[] = [];
        const rows: AuditLogEntry[] = [];
        try {
          if (input.replace === true) {
            const ofTheName = (r: DeployedCustomRule): boolean => r.name === rule.name;
            for (let at = rules.findIndex(ofTheName); at !== -1; at = rules.findIndex(ofTheName)) {
              const removed = rules[at];
              rows.push(deleteEntry(tenantId, removed, user, now));
              rules.splice(at, 1);
              undo.push(() => rules.splice(at, 0, removed));
              replaced.push({ id: removed.id, evalType: removed.evalType, severity: removed.severity });
            }
            const entryOfTheName = (entry: unknown): boolean => namedQuarantined([entry])[0]?.name === rule.name;
            for (let at = quarantined.findIndex(entryOfTheName); at !== -1; at = quarantined.findIndex(entryOfTheName)) {
              const removed = quarantined[at];
              const { id: removedId, evalType = 'unknown', severity = 'unknown' } = namedQuarantined([removed])[0];
              rows.push(quarantinedDeleteEntry(tenantId, removedId, removed, user, now));
              quarantined.splice(at, 1);
              undo.push(() => quarantined.splice(at, 0, removed));
              replaced.push({ id: removedId, evalType, severity, quarantined: true });
            }
          }
          // Recorded first, with what the rule IS, in one append with the deletes: a deploy that cannot be recorded whole is not made.
          rows.push({
            ts: now,
            tenantId,
            action: 'rule.deploy',
            user,
            ruleId: id,
            ruleName: rule.name,
            details: {
              severity: rule.severity,
              contentSha256: contentOf(validated),
              ...(input.sourceMomentId ? { sourceMomentId: input.sourceMomentId } : {}),
              ...(replaced.length > 0 ? { replaces: replaced.map((old) => old.id) } : {}),
            },
          });
          record(tenantId, rows);
          rules.push(validated);
          undo.push(() => rules.pop());
          persistChange(tenantId, rows);
        } catch (err) {
          for (const step of undo.reverse()) step();
          throw err;
        }
        // What its checks found stays with the file it is now in, so a later read does not run them again.
        const { verdicts: kept } = state(tenantId);
        for (const [key, verdict] of judged) kept.set(key, verdict);
        recordChange(tenantId, now, replaced.length + 1);
        return { rule: validated, replaced };
      });
    },
    delete(tenantId: TenantId, id: string, user = 'local'): boolean {
      return changing(tenantId, () => {
        const rules = load(tenantId);
        const idx = rules.findIndex((r) => r.id === id);
        if (idx === -1) return deleteQuarantined(tenantId, id, user);
        const removed = rules[idx];
        const at = new Date().toISOString();
        // Recorded first, with the hash of what is being removed, so the entry still says what the rule was once it is gone.
        const rows = record(tenantId, [deleteEntry(tenantId, removed, user, at)]);
        rules.splice(idx, 1);
        try {
          persistChange(tenantId, rows);
        } catch (err) {
          rules.splice(idx, 0, removed);
          throw err;
        }
        recordChange(tenantId, at);
        return true;
      });
    },
    setEnabled(
      tenantId: TenantId,
      id: string,
      enabled: boolean,
      user = 'local',
    ): DeployedCustomRule | undefined {
      return changing(tenantId, () => {
        const rules = load(tenantId);
        const rule = rules.find((r) => r.id === id);
        if (!rule) return undefined;
        if (rule.enabled === enabled) return rule;
        const at = new Date().toISOString();
        const rows = record(tenantId, [
          {
            ts: at,
            tenantId,
            action: 'rule.toggle',
            user,
            ruleId: id,
            ruleName: rule.name,
            details: { enabled, severity: rule.severity, contentSha256: contentOf(rule) },
          },
        ]);
        const was = { enabled: rule.enabled, updatedAt: rule.updatedAt };
        rule.enabled = enabled;
        rule.updatedAt = at;
        try {
          persistChange(tenantId, rows);
        } catch (err) {
          rule.enabled = was.enabled;
          rule.updatedAt = was.updatedAt;
          throw err;
        }
        recordChange(tenantId, at);
        return rule;
      });
    },
  };
  return store;
}
