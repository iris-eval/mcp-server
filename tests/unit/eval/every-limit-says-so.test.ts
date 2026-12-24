/*
 * Every way a limit on the work leaves a rule unjudged, one row each: the
 * rule is `skipped: true` and `skipClass: "defeated"`, with
 * `budgetExceeded: true` and `stoppedBy` naming the limit (types/eval.ts,
 * StoppedBy), and its `skipReason` says the same in words. A gate that
 * fails closed on `skipped && budgetExceeded` fails closed on each, and a
 * critical rule left unjudged so makes the verdict what
 * `eval.onCriticalSkipped` says.
 *
 * The rows, by where the limit met the rule:
 * - a regex rule's match (rules/custom.ts, runSandboxed): stopped at its
 *   whole 100 ms (`pattern`) or held up there by the host (`host`); not run
 *   after a held-up match (`host`), with the breaker open (`breaker`), with
 *   the time spent, by schemas or patterns before it (`evaluation_time`,
 *   `request_time`), with the time spent where the matcher would have to
 *   start (`request_time`), or with the start waits spent on starts
 *   (`start_waits`); stopped in the ms that were left (`evaluation_time`);
 *   or a match that threw on the output in the sandbox (`sandbox_error`).
 * - a schema's pattern, in a `json_schema` rule's schema or a tool's
 *   `inputSchema` (schema-validator.ts): not probed after a held-up match
 *   (`host`), its own probe held up (`host`), not probed with the start
 *   waits spent (`start_waits`), its probe's match threw (`sandbox_error`),
 *   or not compiled with the time spent (`evaluation_time`, `request_time`).
 * - a schema's check of a value: not reached with the time spent
 *   (`evaluation_time`); stopped at the second one check may take
 *   (`schema_check`, schema-time.test.ts: it takes that second).
 * - `valid_tool_arguments` made critical, which checked some of the calls
 *   and not the rest: the engine's skip of its pass carries the limit that
 *   left a call unchecked (engine.ts, wholeOrNotAtAll), and no flag where a
 *   cap on what a call carries left it.
 *
 * The sandbox is stood in for where a row needs an outcome a quiet host
 * does not give: a stop, a throw, a match not started.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

type Outcome = { kind: 'timeout'; cpuMs: number } | { kind: 'error'; ranMs: number } | { kind: 'not_started' };

/** What the sandbox answers each match with, where a row sets it; otherwise the real sandbox runs it. */
const sandbox = vi.hoisted(() => ({ outcome: undefined as Outcome | undefined, asked: 0 }));

vi.mock('../../../src/eval/rules/regex-sandbox.js', async (importOriginal) => {
  const real = await importOriginal<typeof import('../../../src/eval/rules/regex-sandbox.js')>();
  return {
    ...real,
    sandboxedRegexTest: (...args: Parameters<typeof real.sandboxedRegexTest>): ReturnType<typeof real.sandboxedRegexTest> => {
      const waits = args[4];
      // With the waits spent, the sandbox starts nothing, as the real one does.
      if (sandbox.outcome === undefined || waits?.spent === true) return real.sandboxedRegexTest(...args);
      sandbox.asked += 1;
      // A match not started gives up the waits, as the real sandbox does (start-waits.ts, gaveUp).
      if (sandbox.outcome.kind === 'not_started') waits?.gaveUp();
      return sandbox.outcome;
    },
  };
});

import { EvalEngine } from '../../../src/eval/engine.js';
import { TimeAllowance } from '../../../src/eval/deadline.js';
import { createCustomRule } from '../../../src/eval/rules/custom.js';
import { validToolArguments } from '../../../src/eval/rules/completeness.js';
import { REGEX_MATCH_BUDGET_MS, shutdownRegexSandbox } from '../../../src/eval/rules/regex-sandbox.js';
import { compileRuleSchema, compileToolSchema, RUN_CHECKING_BUDGET_MS, resetSchemaCache, schemaTimeForEvaluation, schemaTimeForRequest } from '../../../src/eval/schema-validator.js';
import { AFTER_A_HELD_UP_MATCH, HOST_TOO_BUSY_TO_MATCH } from '../../../src/eval/start-waits.js';
import { STOPPED_BY, stoppedByItsPatterns, type EvalContext, type EvalRule, type EvalRuleResult, type StoppedBy } from '../../../src/types/eval.js';
import { FAIL_CLOSED, NOT_RUN_AFTER_A_HELD_STOP } from '../../helpers/stopped-matches.js';

const EVALUATION = 'the time one evaluation may spend on schemas and patterns was spent';
const EVALUATION_SCHEMAS = 'the time one evaluation may spend on schemas was spent';
const REQUEST = 'the time one request may spend on schemas and patterns, shared by everything it checks, was spent';

/** A schema with one pattern, which a probe on a quiet host passes in milliseconds. */
const SCHEMA = { type: 'object', required: ['name'], properties: { name: { type: 'string', pattern: '^[a-z]+$' } } };
const TOOLS = [{ name: 'find', inputSchema: SCHEMA }];
const CALLS = [{ tool_name: 'find', input: { name: 'ada' }, output: 'ok' }];

/** Where a row's limit is met: the request's time and the evaluation's, as the engine draws them, and what the sandbox answers. */
interface Setting {
  request: TimeAllowance;
  evaluation: TimeAllowance;
  outcome?: Outcome;
  breaches?: number;
}

/** A fresh request and one evaluation of it, changed by `set`. */
function setting(set: (s: Setting) => void = () => {}): Setting {
  const request = schemaTimeForRequest();
  const s: Setting = { request, evaluation: schemaTimeForEvaluation(request) };
  set(s);
  return s;
}

/** The request's time spent, and the evaluation's own first milliseconds with it. */
const requestSpent = (s: Setting): void => {
  s.request.charge(RUN_CHECKING_BUDGET_MS);
  s.evaluation.charge(RUN_CHECKING_BUDGET_MS);
};
/** One evaluation's time spent, on its own. */
const evaluationSpent = (s: Setting): void => {
  s.evaluation = schemaTimeForEvaluation();
  s.evaluation.charge(RUN_CHECKING_BUDGET_MS);
};

type RuleKind = 'regex' | 'json_schema' | 'valid_tool_arguments';

interface Row {
  path: string;
  kind: RuleKind;
  stoppedBy: StoppedBy;
  reason: string | RegExp;
  set: (s: Setting) => void;
  /** Through the engine, the request's time is what a row can set, and not one evaluation's. */
  engine: boolean;
}

const regex = (path: string, stoppedBy: StoppedBy, reason: string | RegExp, set: (s: Setting) => void, engine = true): Row => ({ path, kind: 'regex', stoppedBy, reason, set, engine });
/** A row of a schema's rule; `why` is given what the reason calls the schema: a tool's inputSchema, or the rule's own. */
const inSchema = (kind: 'json_schema' | 'valid_tool_arguments', path: string, stoppedBy: StoppedBy, why: (schema: string) => string, set: (s: Setting) => void, engine = true): Row => ({
  path,
  kind,
  stoppedBy,
  reason: kind === 'json_schema' ? `the output could not be checked: ${why("the rule's schema")}` : `no call could be checked: find (${why('the inputSchema')})`,
  set,
  engine,
});

const notProbed = (schema: string): string => `a pattern in ${schema} was not probed`;

const ROWS: Row[] = [
  regex('a match stopped at its whole 100 ms', 'pattern', /^Regex evaluation terminated: pattern exceeded the 100ms matching budget on this output \(superlinear backtracking\)/, (s) => {
    s.outcome = { kind: 'timeout', cpuMs: REGEX_MATCH_BUDGET_MS };
  }),
  regex(
    'a match the host held up at its 100 ms',
    'host',
    `Regex evaluation stopped: the host was too busy to run the match, which ran no more than 0 ms of the ${REGEX_MATCH_BUDGET_MS} ms it may take, so the pattern was not judged. ${FAIL_CLOSED}`,
    (s) => {
      s.outcome = { kind: 'timeout', cpuMs: 0 };
    },
  ),
  regex('a pattern not run after a held-up match', 'host', NOT_RUN_AFTER_A_HELD_STOP, (s) => s.request.startWaits.heldUp()),
  regex('a pattern not run with the breaker open', 'breaker', /^Regex evaluation skipped: 3 earlier pattern\(s\) in this evaluation already exhausted the 100ms matching budget/, (s) => {
    s.breaches = 3;
  }, false),
  regex('a pattern not run with the evaluation\'s time spent', 'evaluation_time', `Regex evaluation skipped: ${EVALUATION}, so the pattern was not run. ${FAIL_CLOSED}`, evaluationSpent, false),
  regex('a pattern not run with the request\'s time spent', 'request_time', `Regex evaluation skipped: ${REQUEST}, so the pattern was not run. ${FAIL_CLOSED}`, requestSpent, false),
  regex(
    'a pattern not run where the matcher, not yet started, would start on the request\'s spent time',
    'request_time',
    `Regex evaluation skipped: ${REQUEST}, and starting the matcher, which is not running, is paid from that time, so the pattern was not run. ${FAIL_CLOSED}`,
    (s) => s.request.charge(RUN_CHECKING_BUDGET_MS),
  ),
  regex('a match stopped in the ms that were left', 'evaluation_time', `Regex evaluation stopped after the 40 ms that were left: ${EVALUATION}. ${FAIL_CLOSED}`, (s) => {
    s.evaluation = new TimeAllowance(40);
    s.outcome = { kind: 'timeout', cpuMs: 0 };
  }, false),
  regex('a match the host did not start in the waits', 'start_waits', `Regex evaluation skipped: ${HOST_TOO_BUSY_TO_MATCH}, so the pattern was not run. ${FAIL_CLOSED}`, (s) => {
    s.outcome = { kind: 'not_started' };
  }),
  regex(
    'a match that threw on the output in the sandbox',
    'sandbox_error',
    `Regex evaluation stopped: the pattern's match threw on this output (for example, it ran out of stack), so the rule was not judged, and the same output gives the same answer. ${FAIL_CLOSED}`,
    (s) => {
      s.outcome = { kind: 'error', ranMs: 0 };
    },
  ),
  ...(['json_schema', 'valid_tool_arguments'] as const).flatMap((kind) => [
    inSchema(kind, 'a schema not probed after a held-up match', 'host', (schema) => `${notProbed(schema)}: ${AFTER_A_HELD_UP_MATCH}`, (s) => s.request.startWaits.heldUp()),
    inSchema(kind, 'a schema whose probe the host held up', 'host', (schema) => `${notProbed(schema)}: the host was too busy to run its probe, which was stopped at its deadline`, (s) => {
      s.outcome = { kind: 'timeout', cpuMs: 0 };
    }),
    inSchema(kind, 'a schema not probed with the start waits spent', 'start_waits', (schema) => `${notProbed(schema)}: ${HOST_TOO_BUSY_TO_MATCH}`, (s) => s.request.startWaits.gaveUp()),
    inSchema(kind, 'a schema whose probe threw in the sandbox', 'sandbox_error', (schema) => `${notProbed(schema)}: its probe's match threw in the sandbox`, (s) => {
      s.outcome = { kind: 'error', ranMs: 0 };
    }),
    inSchema(kind, 'a schema not compiled with the evaluation\'s time spent', 'evaluation_time', () => EVALUATION_SCHEMAS, evaluationSpent, false),
    inSchema(kind, 'a schema not compiled with the request\'s time spent', 'request_time', () => REQUEST, (s) => s.request.charge(RUN_CHECKING_BUDGET_MS)),
    inSchema(kind, 'a value not checked with the evaluation\'s time spent, its schema compiled', 'evaluation_time', () => EVALUATION_SCHEMAS, (s) => {
      compileToolSchema(SCHEMA);
      evaluationSpent(s);
    }, false),
  ]),
];

/** The rule a row is met by, critical where it can be. */
function ruleOf(kind: RuleKind): EvalRule {
  if (kind === 'regex') return createCustomRule({ name: 'shape', type: 'regex_match', config: { pattern: '^[a-z]+$' } }, 'critical');
  if (kind === 'json_schema') return createCustomRule({ name: 'shape', type: 'json_schema', config: { schema: SCHEMA } }, 'critical');
  return validToolArguments;
}

const contextOf = (kind: RuleKind): Pick<EvalContext, 'output' | 'tools' | 'toolCalls'> =>
  kind === 'regex' ? { output: 'ada' } : kind === 'json_schema' ? { output: '{"name":"ada"}' } : { output: 'done', tools: TOOLS, toolCalls: CALLS };

beforeEach(() => {
  resetSchemaCache();
  shutdownRegexSandbox();
  sandbox.outcome = undefined;
  sandbox.asked = 0;
});

afterEach(() => {
  sandbox.outcome = undefined;
  shutdownRegexSandbox();
});

describe('every rule a limit left unjudged says so, and names the limit', () => {
  it('holds a row for each limit', () => {
    expect([...new Set(ROWS.map((row) => row.stoppedBy))].sort()).toEqual(STOPPED_BY.filter((limit) => limit !== 'schema_check').sort());
  });

  it.each(ROWS.map((row) => [`${row.kind}: ${row.path}`, row] as const))('%s', (_, row) => {
    const s = setting(row.set);
    sandbox.outcome = s.outcome;
    const regexBudget = { breaches: s.breaches ?? 0, undone: 0 };
    const answer = ruleOf(row.kind).evaluate({ ...contextOf(row.kind), schemaTime: s.evaluation, regexBudget } as EvalContext);
    expect(answer).toMatchObject({ passed: false, score: 0, skipped: true, skipClass: 'defeated', budgetExceeded: true, stoppedBy: row.stoppedBy });
    if (typeof row.reason === 'string') expect(answer.skipReason).toBe(row.reason);
    else expect(answer.skipReason).toMatch(row.reason);
    // A schema's rule is no fault of its definition.
    if (row.kind === 'valid_tool_arguments') expect(answer).toMatchObject({ configInvalid: false });
    // Where a row stood the sandbox in, it was asked.
    if (s.outcome !== undefined) expect(sandbox.asked).toBeGreaterThan(0);
  });
});

describe('a critical rule a limit left unjudged, through the engine', () => {
  const verdictOf = async (row: Row, onCriticalSkipped: 'unknown' | 'fail' | 'pass' | undefined) => {
    const s = setting(row.set);
    sandbox.outcome = s.outcome;
    const engine = new EvalEngine(0.7, undefined, {
      ...(onCriticalSkipped === undefined ? {} : { onCriticalSkipped }),
      ...(row.kind === 'valid_tool_arguments' ? { criticalRules: ['valid_tool_arguments'] } : {}),
    });
    engine.registerRule('custom', ruleOf(row.kind), 'rule-limited');
    engine.registerRule('custom', createCustomRule({ name: 'cheap_check', type: 'min_length', config: { min_length: 1 } }), 'rule-cheap');
    const result = await engine.evaluate('custom', { ...contextOf(row.kind), requestSchemaTime: s.request } as EvalContext);
    const name = row.kind === 'valid_tool_arguments' ? 'valid_tool_arguments' : 'shape';
    const limited = result.rule_results.find((r: EvalRuleResult) => r.ruleName === name);
    expect(limited).toMatchObject({ skipped: true, skipClass: 'defeated', budgetExceeded: true, stoppedBy: row.stoppedBy });
    expect(result.critical_skipped).toEqual([name]);
    expect(result.critical_failures).toBeUndefined();
    return { result, name };
  };

  const throughTheEngine = ROWS.filter((row) => row.engine).map((row) => [`${row.kind}: ${row.path}`, row] as const);

  it.each(throughTheEngine)('%s: with eval.onCriticalSkipped unset or "unknown", the verdict is unknown', async (_, row) => {
    for (const setting of [undefined, 'unknown'] as const) {
      const { result, name } = await verdictOf(row, setting);
      expect(result.verdict).toMatchObject({ state: 'unknown', basis: 'critical_unknown' });
      expect(result.verdict?.by).toContain(name);
      expect(result.passed).toBe(false);
    }
  });

  it.each(throughTheEngine)('%s: with eval.onCriticalSkipped "fail", it fails', async (_, row) => {
    const { result, name } = await verdictOf(row, 'fail');
    expect(result.verdict).toMatchObject({ state: 'fail' });
    expect(result.verdict?.by).toContain(name);
    expect(result.passed).toBe(false);
  });

  it.each(throughTheEngine)('%s: with eval.onCriticalSkipped "pass", it passes on the other rules, as the deployment chose', async (_, row) => {
    const { result } = await verdictOf(row, 'pass');
    expect(result.verdict?.state).toBe('pass');
    expect(result.passed).toBe(true);
  });
});

describe('valid_tool_arguments made critical, which checked some calls and not the rest', () => {
  /** A tool whose schema has no pattern, so its call is checked whatever the sandbox does. */
  const PLAIN = { name: 'plain', inputSchema: { type: 'object' } };
  const plain = { tool_name: 'plain', input: {}, output: 'ok' };
  const judge = async (critical: boolean, toolCalls: unknown[]) => {
    const engine = new EvalEngine(0.7, undefined, critical ? { criticalRules: ['valid_tool_arguments'] } : {});
    const result = await engine.evaluate('completeness', { output: 'The search is done.', tools: [PLAIN, ...TOOLS], toolCalls } as never);
    return { result, row: result.rule_results.find((r: EvalRuleResult) => r.ruleName === 'valid_tool_arguments') };
  };

  it('a call a busy host left unchecked: the skip carries budgetExceeded and names the host', async () => {
    // The probe of find's pattern is held up, so find's schema is not compiled, and its call is not checked.
    sandbox.outcome = { kind: 'timeout', cpuMs: 0 };
    const { result, row } = await judge(true, [plain, ...CALLS]);
    expect(row).toMatchObject({ passed: false, skipped: true, skipClass: 'defeated', budgetExceeded: true, stoppedBy: 'host', critical: true });
    expect(row?.skipReason).toMatch(/^1 of 2 calls checked: find \(a pattern in the inputSchema was not probed: the host was too busy to run its probe/);
    expect(result.critical_skipped).toEqual(['valid_tool_arguments']);
    expect(row).not.toHaveProperty('passedOnPart');
  });

  it('not critical, the same run passes on the call it checked, and carries no flag', async () => {
    sandbox.outcome = { kind: 'timeout', cpuMs: 0 };
    const { row } = await judge(false, [plain, ...CALLS]);
    expect(row).toMatchObject({ passed: true });
    expect(row?.skipped).not.toBe(true);
    expect(row).not.toHaveProperty('budgetExceeded');
    expect(row).not.toHaveProperty('stoppedBy');
  });

  it('a call too large to check: the skip says so, and carries no budgetExceeded, as a cap on what a call carries is no limit on the work', async () => {
    const large = { tool_name: 'find', input: { name: 'a'.repeat(70_000) }, output: 'ok' };
    const { row } = await judge(true, [plain, large]);
    expect(row).toMatchObject({ passed: false, skipped: true, skipClass: 'defeated' });
    expect(row?.skipReason).toBe(`1 of 2 calls checked: find (the call arguments are ${JSON.stringify(large.input).length} characters as JSON; the limit for checking is 65536)`);
    expect(row).not.toHaveProperty('budgetExceeded');
    expect(row).not.toHaveProperty('stoppedBy');
  });
});

describe('what reads the cost of the evaluation\'s own patterns', () => {
  it('reads it on a stop at the 100 ms and with the breaker open, and on a row stored before the limit was named, and on no other limit', () => {
    const own: Record<StoppedBy, boolean> = { pattern: true, breaker: true, host: false, start_waits: false, request_time: false, evaluation_time: false, schema_check: false, sandbox_error: false };
    for (const limit of STOPPED_BY) expect(stoppedByItsPatterns({ budgetExceeded: true, stoppedBy: limit }), limit).toBe(own[limit]);
    expect(stoppedByItsPatterns({ budgetExceeded: true })).toBe(true);
    expect(stoppedByItsPatterns({})).toBe(false);
  });
});

describe('a schema answer a limit left, as the rule that needed it reads it', () => {
  it('names the limit on the schema rejection, and keeps nothing', () => {
    const s = setting((x) => x.request.startWaits.heldUp());
    expect(compileRuleSchema(SCHEMA, s.evaluation)).toMatchObject({ ok: false, outOfTime: true, stoppedBy: 'host' });
    expect(compileRuleSchema(SCHEMA, schemaTimeForEvaluation(schemaTimeForRequest()))).toMatchObject({ ok: true });
  });

  it('a held-up probe spends the request\'s waits as a held-up match does: the patterns after it say a match before them was held up', () => {
    const s = setting((x) => {
      x.outcome = { kind: 'timeout', cpuMs: 0 };
    });
    sandbox.outcome = s.outcome;
    expect(compileRuleSchema(SCHEMA, s.evaluation)).toMatchObject({ stoppedBy: 'host' });
    expect(s.request.startWaits.afterAHeldUpMatch).toBe(true);
    sandbox.outcome = undefined;
    const after = ruleOf('regex').evaluate({ output: 'ada', schemaTime: s.evaluation, regexBudget: { breaches: 0, undone: 0 } } as EvalContext);
    expect(after).toMatchObject({ budgetExceeded: true, stoppedBy: 'host', skipReason: NOT_RUN_AFTER_A_HELD_STOP });
  });
});
