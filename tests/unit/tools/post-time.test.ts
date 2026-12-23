/*
 * The calls of one POST find one another by the requestInfo the SDK hands
 * each of them, and draw on one allowance; a call that came another way is
 * a request of its own. Over stdio no batch is read at all.
 */
import { describe, expect, it } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ReadBuffer } from '@modelcontextprotocol/sdk/shared/stdio.js';
import { createCustomRuleStore, RequestTimeSpentError } from '../../../src/custom-rule-store.js';
import { toIrisError } from '../../../src/tools/errors.js';
import { __setSandboxStartDelayForTests, regexSandboxRunning, sandboxedRegexTest, shutdownRegexSandbox } from '../../../src/eval/rules/regex-sandbox.js';
import { LOCAL_TENANT } from '../../../src/types/tenant.js';
import { judgeRequestOfPost, schemaTimeOfPost } from '../../../src/tools/post-time.js';
import { newJudgeRequest } from '../../../src/eval/llm-judge/budget.js';
import { createRelevanceJudge } from '../../../src/eval/llm-judge/relevance-judge.js';
import { CostCapError } from '../../../src/eval/llm-judge/evaluator.js';
import { RUN_CHECKING_BUDGET_MS, schemaTimeForEvaluation, schemaTimeForRequest, UNCOUNTED_PER_EVALUATION_MS } from '../../../src/eval/schema-validator.js';
import { NEVER_STARTED_MS, STARTS_LATE_MS } from '../../helpers/start-delays.js';

/** Spends `ms` of `time` on a clock that does not move between readings. */
function spend(time: ReturnType<typeof schemaTimeForRequest>, ms: number): void {
  const now = performance.now;
  let reads = 0;
  performance.now = () => (reads++ === 0 ? 0 : ms);
  try {
    time.spend(() => undefined);
  } finally {
    performance.now = now;
  }
}

describe('the time of one POST', () => {
  it('is one allowance for every call that came in it, and none for a call that came another way', () => {
    const post = { headers: {}, url: new URL('http://127.0.0.1/mcp') };
    const time = schemaTimeOfPost({ requestInfo: post });
    expect(time).toBeDefined();
    expect(schemaTimeOfPost({ requestInfo: post, requestId: 2 })).toBe(time);
    expect(schemaTimeOfPost({ requestInfo: { ...post } })).not.toBe(time);
    for (const extra of [undefined, null, {}, { requestInfo: undefined }, { requestInfo: 'post' }]) expect(schemaTimeOfPost(extra)).toBeUndefined();
    expect(time!.leftMs).toBe(RUN_CHECKING_BUDGET_MS);
  });

  it('is drawn on by each evaluation in it, and by each request a call in it makes of its own', () => {
    const post = schemaTimeOfPost({ requestInfo: {} })!;
    const run = schemaTimeForRequest(post);
    spend(schemaTimeForEvaluation(run), UNCOUNTED_PER_EVALUATION_MS + 500);
    expect(run.leftMs).toBe(RUN_CHECKING_BUDGET_MS - 500);
    expect(post.leftMs).toBe(RUN_CHECKING_BUDGET_MS - 500);
    // A second call in the same POST has what the first left, not two seconds of its own.
    spend(schemaTimeForEvaluation(post), UNCOUNTED_PER_EVALUATION_MS + 1_500);
    expect(post.leftMs).toBe(0);
    expect(schemaTimeForRequest(post).leftMs).toBe(0);
    // Each evaluation still has its own first UNCOUNTED_PER_EVALUATION_MS.
    expect(schemaTimeForEvaluation(schemaTimeForRequest(post)).leftMs).toBe(UNCOUNTED_PER_EVALUATION_MS);
  });
});

describe('the relevance judge calls of one POST', () => {
  const evaluate = async () => ({ passed: true, score: 0.9, passThreshold: 0.6, rationale: 'r', dimensions: {}, model: 'claude-haiku-4-5', provider: 'anthropic' as const, template: 'relevance' as const, inputTokens: 900, outputTokens: 60, costUsd: 0.0012, latencyMs: 1 });
  const q = { input: 'What is the refund window?', output: 'Thirty days from delivery.' };

  it('are one request for every call in it, and none for a call that came another way', () => {
    const post = {};
    const request = judgeRequestOfPost({ requestInfo: post });
    expect(request).toEqual({ calls: 0, withheld: 0 });
    expect(judgeRequestOfPost({ requestInfo: post })).toBe(request);
    expect(judgeRequestOfPost({ requestInfo: {} })).not.toBe(request);
    for (const extra of [undefined, {}, { requestInfo: 'post' }]) expect(judgeRequestOfPost(extra)).toBeUndefined();
  });

  it('count against the cap of one request, and a call past it reads as it does in one request', async () => {
    const judge = createRelevanceJudge({ model: 'claude-haiku-4-5', apiKey: 'k', maxCallsPerRequest: 2, evaluate });
    const post = judgeRequestOfPost({ requestInfo: {} })!;
    // evaluate_output passes the POST's own; evaluate_runs a request of its own that is part of it.
    const run = newJudgeRequest(post);
    expect((await judge.judge(q, { request: post })).withheld).toBeUndefined();
    expect((await judge.judge(q, { request: run })).withheld).toBeUndefined();
    expect(await judge.judge(q, { request: run })).toMatchObject({
      withheld: 'request_cap',
      costUsd: 0,
      inputTokens: 0,
      error: 'this request already made 2 relevance judge calls, the most one request may make (IRIS_RELEVANCE_JUDGE_MAX_CALLS_PER_REQUEST=2), so this evaluation was not sent to the judge',
    });
    expect((await judge.judge(q, { request: post })).withheld).toBe('request_cap');
    // The run counts its own, for its summary; the POST counts every call in it.
    expect(run).toMatchObject({ calls: 1, withheld: 1 });
    expect(post).toMatchObject({ calls: 2, withheld: 2 });
  });

  it('do not count a call refused before it was made', async () => {
    const refusing = async (): Promise<never> => {
      throw new CostCapError(1, 0.5);
    };
    const judge = createRelevanceJudge({ model: 'claude-haiku-4-5', apiKey: 'k', maxCallsPerRequest: 2, evaluate: refusing });
    const post = judgeRequestOfPost({ requestInfo: {} })!;
    const run = newJudgeRequest(post);
    expect((await judge.judge(q, { request: run })).error).toContain('did not answer');
    expect(run.calls).toBe(0);
    expect(post.calls).toBe(0);
  });
});

describe('a deploy with the time it is given', () => {
  it('is refused, nothing stored, when that time is spent, as one to send again, and sent again on its own it is deployed', () => {
    const dir = mkdtempSync(join(tmpdir(), 'iris-post-time-'));
    try {
      const where = { pathFor: () => join(dir, 'custom-rules.json'), auditPath: join(dir, 'audit.log') };
      const store = createCustomRuleStore(where);
      const rule = (name: string) => ({ name, evalType: 'custom' as const, definition: { name, type: 'regex_match' as const, config: { pattern: `^${name}$` } } });
      store.deploy(LOCAL_TENANT, rule('kept'));
      const spent = schemaTimeForRequest();
      spend(spent, RUN_CHECKING_BUDGET_MS);
      let refused: unknown;
      try {
        store.deploy(LOCAL_TENANT, { ...rule('late'), checkTime: spent });
      } catch (err) {
        refused = err;
      }
      expect(refused).toBeInstanceOf(RequestTimeSpentError);
      expect((refused as Error).message).toBe(
        'The rule was not deployed: Regex pattern not checked for backtracking: the time one request may spend on schemas and patterns, shared by everything it checks, was spent. Deploy it again in a request of its own.',
      );
      // What the tool answers: a code that says nothing is wrong with the rule, and that the same deploy can succeed.
      const { envelope } = toIrisError(refused);
      expect(envelope).toMatchObject({ code: 'IRIS_REQUEST_TIME_SPENT', retryable: true });
      expect(envelope.field).toBeUndefined();
      expect(envelope.recovery.join(' ')).toContain('Send this deploy again in a request of its own');
      expect(envelope.recovery.join(' ')).not.toMatch(/fix/i);
      expect(store.list(LOCAL_TENANT).map((r) => r.name)).toEqual(['kept']);
      // On its own, the same rule is checked in full and deployed.
      store.deploy(LOCAL_TENANT, rule('late'));
      expect(store.list(LOCAL_TENANT).map((r) => r.name)).toEqual(['kept', 'late']);
      // Read again from the file, the rules deployed are checked in full and kept.
      const reread = createCustomRuleStore(where);
      expect(reread.enabledRules(LOCAL_TENANT).map((r) => r.name)).toEqual(['kept', 'late']);
      expect(reread.quarantined(LOCAL_TENANT)).toEqual([]);
    } finally {
      rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
    }
  });

  it('refused for want of time and for something in the rule as well, it is the rule\'s to fix', () => {
    const dir = mkdtempSync(join(tmpdir(), 'iris-post-time-'));
    try {
      const store = createCustomRuleStore({ pathFor: () => join(dir, 'custom-rules.json'), auditPath: join(dir, 'audit.log') });
      const spent = schemaTimeForRequest();
      spend(spent, RUN_CHECKING_BUDGET_MS);
      const shape = { type: 'object', properties: { [`q${Date.now()}`]: { type: 'string', pattern: '^x*y$' } } };
      let refused: unknown;
      try {
        store.deploy(LOCAL_TENANT, { name: 'shape', evalType: 'custom', definition: { name: 'shape', type: 'json_schema', config: { schema: shape }, weight: -1 }, checkTime: spent });
      } catch (err) {
        refused = err;
      }
      expect(refused).not.toBeInstanceOf(RequestTimeSpentError);
      const { envelope } = toIrisError(refused);
      expect(envelope).toMatchObject({ code: 'IRIS_INVALID_RULE_CONFIG', retryable: false });
      // Both are named: the weight to fix, and the schema there was no time to compile.
      expect(envelope.message).toContain('weight');
      expect(envelope.message).toContain('config.schema was not compiled');
      expect(store.list(LOCAL_TENANT)).toEqual([]);
    } finally {
      rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
    }
  });

  it('pays a pattern\'s probe what its matches ran in the worker, however long this thread\'s clock says they took', () => {
    const dir = mkdtempSync(join(tmpdir(), 'iris-post-time-'));
    const now = performance.now;
    try {
      const store = createCustomRuleStore({ pathFor: () => join(dir, 'custom-rules.json'), auditPath: join(dir, 'audit.log') });
      const time = schemaTimeForRequest();
      spend(time, RUN_CHECKING_BUDGET_MS - 500);
      // A clock that moves 50 ms at every reading on this thread: by it, the twenty quick probes of an honest pattern take a second. The worker's own clock is not this one.
      let clock = 0;
      performance.now = () => (clock += 50);
      store.deploy(LOCAL_TENANT, { name: 'honest', evalType: 'custom', definition: { name: 'honest', type: 'regex_match', config: { pattern: '^honest$' } }, checkTime: time });
      performance.now = now;
      expect(store.list(LOCAL_TENANT).map((r) => r.name)).toEqual(['honest']);
      expect(500 - time.leftMs).toBeGreaterThan(0);
      expect(500 - time.leftMs).toBeLessThan(10);
    } finally {
      performance.now = now;
      rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
    }
  });
});

/** Twenty stars before a letter that never comes: the probe's second payload, sixteen a's, has billions of ways to fail, so its match is stopped at the second a probe match is given. */
const slowPattern = (n: number): string => `^${'a*'.repeat(20)}b${n}$`;

describe('a deploy\'s pattern probe, paid by what its matches run in the worker', () => {
  const rule = (name: string, pattern: string) => ({ name, evalType: 'custom' as const, definition: { name, type: 'regex_match' as const, config: { pattern } } });
  const refusalOf = (work: () => unknown): unknown => {
    try {
      work();
    } catch (err) {
      return err;
    }
    return undefined;
  };

  it('on a busy host, an honest pattern pays its matches and not the wait for the worker to start them', () => {
    const dir = mkdtempSync(join(tmpdir(), 'iris-post-time-'));
    __setSandboxStartDelayForTests(30);
    try {
      const store = createCustomRuleStore({ pathFor: () => join(dir, 'custom-rules.json'), auditPath: join(dir, 'audit.log') });
      const time = schemaTimeForRequest();
      const started = performance.now();
      store.deploy(LOCAL_TENANT, { ...rule('busy', '^busy$'), checkTime: time });
      // Twenty matches, each waiting 30 ms for the worker to start it.
      expect(performance.now() - started).toBeGreaterThanOrEqual(20 * 30);
      expect(RUN_CHECKING_BUDGET_MS - time.leftMs).toBeGreaterThan(0);
      expect(RUN_CHECKING_BUDGET_MS - time.leftMs).toBeLessThan(10);
      expect(store.list(LOCAL_TENANT).map((r) => r.name)).toEqual(['busy']);
    } finally {
      __setSandboxStartDelayForTests(0);
      rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
    }
  }, 30_000);

  it('a slow pattern pays all its stopped match was given and is refused for the pattern; two spend a request\'s time, and the deploy after them is refused for time', () => {
    const dir = mkdtempSync(join(tmpdir(), 'iris-post-time-'));
    try {
      const store = createCustomRuleStore({ pathFor: () => join(dir, 'custom-rules.json'), auditPath: join(dir, 'audit.log') });
      const time = schemaTimeForRequest();
      const first = refusalOf(() => store.deploy(LOCAL_TENANT, { ...rule('slow1', slowPattern(1)), checkTime: time }));
      expect(first).not.toBeInstanceOf(RequestTimeSpentError);
      expect(toIrisError(first).envelope.code).toBe('IRIS_INVALID_RULE_CONFIG');
      expect((first as Error).message).toContain('superlinear backtracking');
      // The second a probe match is given, and the quick match before it.
      expect(RUN_CHECKING_BUDGET_MS - time.leftMs).toBeGreaterThanOrEqual(1_000);
      expect(RUN_CHECKING_BUDGET_MS - time.leftMs).toBeLessThan(1_050);
      const second = refusalOf(() => store.deploy(LOCAL_TENANT, { ...rule('slow2', slowPattern(2)), checkTime: time }));
      expect((second as Error).message).toContain('superlinear backtracking');
      expect(time.leftMs).toBeLessThan(1);
      const honest = refusalOf(() => store.deploy(LOCAL_TENANT, { ...rule('honest', '^honest$'), checkTime: time }));
      expect(honest).toBeInstanceOf(RequestTimeSpentError);
      expect(store.list(LOCAL_TENANT)).toEqual([]);
    } finally {
      rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
    }
  }, 30_000);

  it('past the request\'s time, a deploy is probed on its own first milliseconds while the matcher runs, and does not start one a pattern stopped', () => {
    const dir = mkdtempSync(join(tmpdir(), 'iris-post-time-'));
    try {
      const store = createCustomRuleStore({ pathFor: () => join(dir, 'custom-rules.json'), auditPath: join(dir, 'audit.log') });
      const post = schemaTimeForRequest();
      spend(post, RUN_CHECKING_BUDGET_MS);
      // The matcher running: an honest deploy is probed in full on its first milliseconds, as deploy_rule gives each deploy of a POST (schemaTimeForEvaluation).
      expect(sandboxedRegexTest('^x$', '', 'x', 100).kind).toBe('match');
      expect(regexSandboxRunning()).toBe(true);
      store.deploy(LOCAL_TENANT, { ...rule('alive', '^alive$'), checkTime: schemaTimeForEvaluation(post) });
      // Stopped, as a pattern stopped by its deadline leaves it: the next deploy is refused for time, and the matcher is not started.
      shutdownRegexSandbox();
      const refused = refusalOf(() => store.deploy(LOCAL_TENANT, { ...rule('stopped', '^stopped$'), checkTime: schemaTimeForEvaluation(post) }));
      expect(refused).toBeInstanceOf(RequestTimeSpentError);
      expect((refused as Error).message).toBe(
        'The rule was not deployed: Regex pattern not checked for backtracking: the time one request may spend on schemas and patterns, shared by everything it checks, was spent, and starting the matcher again, stopped by a pattern before this one, is paid from that time. Deploy it again in a request of its own.',
      );
      expect(regexSandboxRunning()).toBe(false);
      expect(store.list(LOCAL_TENANT).map((r) => r.name)).toEqual(['alive']);
    } finally {
      rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
    }
  }, 30_000);

  it('a probe match the sandbox could not run pays its wait, and the probe stops there', () => {
    const dir = mkdtempSync(join(tmpdir(), 'iris-post-time-'));
    try {
      const store = createCustomRuleStore({ pathFor: () => join(dir, 'custom-rules.json'), auditPath: join(dir, 'audit.log') });
      expect(sandboxedRegexTest('^x$', '', 'x', 100).kind).toBe('match');
      // The worker not starting the match in five seconds: the sandbox gives up on it, the deploy's time is charged the wait, and the probe stops there.
      __setSandboxStartDelayForTests(NEVER_STARTED_MS);
      const time = schemaTimeForRequest();
      const started = performance.now();
      const refused = refusalOf(() => store.deploy(LOCAL_TENANT, { ...rule('stalled', '^stalled$'), checkTime: time }));
      expect(refused).toBeInstanceOf(RequestTimeSpentError);
      expect(time.leftMs).toBeLessThan(1);
      expect(performance.now() - started).toBeLessThan(10_000);
      expect(store.list(LOCAL_TENANT)).toEqual([]);
    } finally {
      __setSandboxStartDelayForTests(0);
      rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
    }
  }, 30_000);

  it('on a host that starts each match seconds late, the deploys of one POST wait five seconds between them, and each is refused as one to send again', () => {
    const dir = mkdtempSync(join(tmpdir(), 'iris-post-time-'));
    try {
      const store = createCustomRuleStore({ pathFor: () => join(dir, 'custom-rules.json'), auditPath: join(dir, 'audit.log') });
      expect(sandboxedRegexTest('^x$', '', 'x', 100).kind).toBe('match');
      // Each match starts, just short of the five seconds one may wait: a probe's twenty would wait a minute and a half.
      __setSandboxStartDelayForTests(STARTS_LATE_MS);
      const post = schemaTimeForRequest();
      const started = performance.now();
      const refused = ['late', 'later'].map((name) => refusalOf(() => store.deploy(LOCAL_TENANT, { ...rule(name, `^${name}$`), checkTime: schemaTimeForEvaluation(post) })));
      expect(performance.now() - started).toBeLessThan(8_000);
      for (const refusal of refused) {
        expect(refusal).toBeInstanceOf(RequestTimeSpentError);
        // The request has time left: what it has none of is the wait for the host.
        expect((refusal as Error).message).toBe('The rule was not deployed: Regex pattern not checked for backtracking: the host was too busy to start checking a pattern. Deploy it again.');
      }
      expect(post.leftMs).toBeGreaterThan(1_000);
      expect(store.list(LOCAL_TENANT)).toEqual([]);
    } finally {
      __setSandboxStartDelayForTests(0);
      rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
    }
  }, 30_000);

  it('given less than a sure answer needs, a slow pattern is refused for time and pays all it was given', () => {
    const dir = mkdtempSync(join(tmpdir(), 'iris-post-time-'));
    try {
      const store = createCustomRuleStore({ pathFor: () => join(dir, 'custom-rules.json'), auditPath: join(dir, 'audit.log') });
      const time = schemaTimeForRequest();
      spend(time, RUN_CHECKING_BUDGET_MS - 300);
      const refused = refusalOf(() => store.deploy(LOCAL_TENANT, { ...rule('slow3', slowPattern(3)), checkTime: time }));
      expect(refused).toBeInstanceOf(RequestTimeSpentError);
      expect(time.leftMs).toBeLessThan(1);
      expect(store.list(LOCAL_TENANT)).toEqual([]);
    } finally {
      rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
    }
  }, 30_000);
});

describe('a batch over stdio', () => {
  it('is not read: the stdio transport reads one message a line, and a batch is no message', () => {
    const buffer = new ReadBuffer();
    buffer.append(Buffer.from(`${JSON.stringify([{ jsonrpc: '2.0', id: 1, method: 'ping' }, { jsonrpc: '2.0', id: 2, method: 'ping' }])}\n`));
    expect(() => buffer.readMessage()).toThrow();
    buffer.append(Buffer.from(`${JSON.stringify({ jsonrpc: '2.0', id: 3, method: 'ping' })}\n`));
    expect(buffer.readMessage()).toMatchObject({ id: 3, method: 'ping' });
  });
});
