/*
 * One POST /mcp that carries a JSON-RPC batch: up to 100 calls, which the
 * rate limiter counts as one request. The SDK takes a batch under the newest
 * protocol version too. The calls of one POST share the time one request may
 * spend on schemas and patterns, each takes the thread in a turn, and an
 * honest batch is checked in full. They share one request's relevance judge
 * calls too.
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import { clearStops, heldUp, heldUpReason, NOT_RUN_AFTER_A_HELD_STOP, recordingStops, stops } from '../helpers/stopped-matches.js';

/** The pattern of every match the sandbox was asked for: a probe asks for up to twenty of its own. */
const matched = vi.hoisted((): string[] => []);
/** How long each of the next matches waits for the worker to start it, in ms, as on a host too busy to schedule it; those after them do not wait. */
const startsLateBy = vi.hoisted((): number[] => []);
vi.mock('../../src/eval/rules/regex-sandbox.js', async (original) => {
  const sandbox = recordingStops(await original());
  return {
    ...sandbox,
    sandboxedRegexTest: (...args: Parameters<typeof sandbox.sandboxedRegexTest>) => {
      matched.push(args[0]);
      sandbox.__setSandboxStartDelayForTests(startsLateBy.shift() ?? 0);
      return sandbox.sandboxedRegexTest(...args);
    },
  };
});

import type { Server } from 'node:http';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { LATEST_PROTOCOL_VERSION } from '@modelcontextprotocol/sdk/types.js';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { z } from 'zod';
import { SqliteAdapter } from '../../src/storage/sqlite-adapter.js';
import { createIrisServer } from '../../src/server.js';
import { createCustomRuleStore } from '../../src/custom-rule-store.js';
import { createHttpTransport } from '../../src/transport/http.js';
import { JSON_RPC_RATE_LIMITED } from '../../src/middleware/rate-limit.js';
import { LOCAL_TENANT } from '../../src/types/tenant.js';
import { defaultConfig } from '../../src/config/defaults.js';
import type { IrisConfig } from '../../src/types/config.js';
import { CALL_CHECKING_BUDGET_MS, RUN_CHECKING_BUDGET_MS, UNCOUNTED_PER_EVALUATION_MS } from '../../src/eval/schema-validator.js';
import { DEFAULT_MAX_CALLS_PER_REQUEST } from '../../src/eval/llm-judge/budget.js';
import { REGEX_MATCH_BUDGET_MS } from '../../src/eval/rules/regex-sandbox.js';

const logger = { debug: () => {}, info: () => {}, warn: () => {}, error: () => {} };
const config: IrisConfig = { ...defaultConfig, transport: { ...defaultConfig.transport, type: 'http', host: '127.0.0.1', port: 0 } };
/** Every call of a batch counts against security.rateLimit.mcp (20 a minute by default): these tests send batches of a hundred, as a server whose operator raised the limit takes them. */
const raised: IrisConfig = { ...config, security: { ...config.security, rateLimit: { ...config.security.rateLimit, mcp: 10_000 } } };

/** The most calls the SDK takes in one batch. */
const BATCH = 100;
/** Three repeats of one character before one that never comes: on a long text it runs for minutes. */
const LOOKUP = { name: 'lookup', inputSchema: { type: 'object', properties: { q: { type: 'string', pattern: '^x*x*x*y$' } } } };
const SLOW = { q: 'x'.repeat(2_500) };
/**
 * Twenty stars before a letter that never comes: no match of the probe ends in
 * the time any machine gives it, so the probe stops each at its deadline, and
 * what is refused for the pattern and what for want of time is decided by the
 * time the request has, and not by how fast the machine matches.
 */
const slowPattern = (n: number): string => `^${'a*'.repeat(20)}b${n}$`;
/** What one more call adds once the time is spent: its own UNCOUNTED_PER_EVALUATION_MS, stopping its check (16 ms on Windows), the rest of its work, and room for a slow runner. */
const PER_CALL_MS = 5 * UNCOUNTED_PER_EVALUATION_MS;
/** A hosted runner is descheduled for some hundreds of milliseconds now and then. */
const SLACK_MS = 1_500;
/**
 * How many of a request's turns a ping from this test may wait for. Its client
 * shares the thread with the server it asks, and on one logical processor the
 * longest waits below were 1.7 to 2.1 s against turns of 1 s.
 */
const TURNS_A_PING_WAITS = 2;
const REQUEST_REASON = 'the time one request may spend on schemas and patterns, shared by everything it checks, was spent';

/** The relevance judge's settings, and the provider faked at `fetch` as tests/integration/relevance-judge-limits.test.ts fakes it: no model is called and the key is a dummy. */
const JUDGE_ENV = ['IRIS_RELEVANCE_JUDGE_MODEL', 'IRIS_ANTHROPIC_API_KEY', 'IRIS_RELEVANCE_JUDGE_MAX_CALLS_PER_REQUEST'] as const;
async function withJudge<T>(cap: number | undefined, work: (judged: () => number) => Promise<T>): Promise<T> {
  const saved = JUDGE_ENV.map((k) => [k, process.env[k]] as const);
  process.env.IRIS_RELEVANCE_JUDGE_MODEL = 'claude-haiku-4-5';
  process.env.IRIS_ANTHROPIC_API_KEY = 'sk-ant-dummy-key-for-tests-0123456789';
  if (cap === undefined) delete process.env.IRIS_RELEVANCE_JUDGE_MAX_CALLS_PER_REQUEST;
  else process.env.IRIS_RELEVANCE_JUDGE_MAX_CALLS_PER_REQUEST = String(cap);
  const realFetch = globalThis.fetch;
  let judged = 0;
  vi.stubGlobal('fetch', async (input: string | URL | Request, init?: RequestInit) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
    if (!url.startsWith('https://api.anthropic.com/')) return realFetch(input, init);
    judged += 1;
    return new Response(
      JSON.stringify({ id: `msg_${judged}`, content: [{ type: 'text', text: '{"score":0.9,"rationale":"on the ask","dimensions":{"addresses_request":0.9}}' }], stop_reason: 'end_turn', usage: { input_tokens: 900, output_tokens: 60 } }),
      { status: 200, headers: { 'content-type': 'application/json' } },
    );
  });
  try {
    return await work(() => judged);
  } finally {
    vi.unstubAllGlobals();
    for (const [k, v] of saved) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  }
}
const ASK = {
  input: 'Summarize the latest quarterly report for the board meeting',
  output: 'Revenue grew 12% on the quarter, margins held at 31%, and the board is asked to approve the hiring plan.',
};
const pastTheCap = (cap: number): string =>
  `this request already made ${cap} relevance judge calls, the most one request may make (IRIS_RELEVANCE_JUDGE_MAX_CALLS_PER_REQUEST=${cap}), so this evaluation was not sent to the judge`;
type Judge = { withheld?: string; error?: string; score?: number };

type Answer = { id: number; result?: { content: Array<{ text: string }>; isError?: boolean } };
type Row = { ruleName: string; passed: boolean; skipped?: boolean; skipReason?: string; message?: string; evidence?: Array<{ stat?: string; value?: number }> };

describe('a JSON-RPC batch in one POST /mcp', () => {
  const cleanup: Array<() => Promise<void> | void> = [];
  afterEach(async () => {
    for (const fn of cleanup.splice(0).reverse()) await fn();
    clearStops();
  });

  /** An MCP server over HTTP with a session open: `batch` posts its calls in one request and answers them in order of id; `send` posts them and returns the response as it came. */
  async function boot(withConfig: IrisConfig = raised): Promise<{
    batch: (calls: Array<{ name: string; arguments: unknown }>) => Promise<Answer[]>;
    send: (calls: Array<{ name: string; arguments: unknown }>) => Promise<Response>;
    health: () => Promise<unknown>;
    rules: ReturnType<typeof createCustomRuleStore>;
  }> {
    const config = withConfig;
    const dir = mkdtempSync(join(tmpdir(), 'iris-one-post-'));
    const storage = new SqliteAdapter(':memory:');
    await storage.initialize();
    const rules = createCustomRuleStore({ pathFor: () => join(dir, 'custom-rules.json'), auditPath: join(dir, 'audit.log') });
    const { newMcpServer } = createIrisServer(config, storage, rules, { warn: () => {} });
    const http = await createHttpTransport(newMcpServer, config, logger);
    const server: Server = http.httpServer;
    cleanup.push(async () => {
      await http.closeSessions();
      await new Promise<void>((resolve) => {
        server.closeAllConnections?.();
        server.close(() => resolve());
      });
      await storage.close();
      rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
    });
    const base = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
    const post = (payload: unknown, headers: Record<string, string> = {}): Promise<Response> =>
      fetch(`${base}/mcp`, { method: 'POST', headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream', ...headers }, body: JSON.stringify(payload) });
    const opened = await post({ jsonrpc: '2.0', id: 0, method: 'initialize', params: { protocolVersion: LATEST_PROTOCOL_VERSION, capabilities: {}, clientInfo: { name: 'one-post', version: '1' } } });
    expect(await opened.text()).toContain(`"protocolVersion":"${LATEST_PROTOCOL_VERSION}"`);
    const session = { 'mcp-session-id': opened.headers.get('mcp-session-id') ?? '', 'mcp-protocol-version': LATEST_PROTOCOL_VERSION };
    expect((await post({ jsonrpc: '2.0', method: 'notifications/initialized' }, session)).status).toBe(202);
    const send = (calls: Array<{ name: string; arguments: unknown }>): Promise<Response> => post(calls.map((params, n) => ({ jsonrpc: '2.0', id: n + 1, method: 'tools/call', params })), session);
    return {
      rules,
      send,
      batch: async (calls) => {
        const res = await send(calls);
        expect(res.status).toBe(200);
        const answers = [...(await res.text()).matchAll(/^data: (.*)$/gm)].map((m) => JSON.parse(m[1]!) as Answer);
        return answers.sort((a, b) => a.id - b.id);
      },
      health: async () => (await fetch(`${base}/health`)).text(),
    };
  }

  /** Runs `work` and asks `answer` again and again meanwhile, each time after a 25 ms timer: how long the work took, and the longest a question waited past its timer. */
  async function whileAsking<T>(work: () => Promise<T>, answer: () => Promise<unknown>): Promise<{ result: T; tookMs: number; longestWaitMs: number }> {
    const started = performance.now();
    let done = false;
    const running = work().finally(() => {
      done = true;
    });
    let longestWaitMs = 0;
    while (!done) {
      const asked = performance.now();
      await sleep(25);
      await answer();
      longestWaitMs = Math.max(longestWaitMs, performance.now() - asked - 25);
    }
    return { result: await running, tookMs: performance.now() - started, longestWaitMs };
  }

  const text = (answer: Answer): string => answer.result?.content[0]?.text ?? JSON.stringify(answer);
  const vta = (answer: Answer): Row | undefined => (JSON.parse(text(answer)) as { rule_results?: Row[] }).rule_results?.find((r) => r.ruleName === 'valid_tool_arguments');
  const evaluateOutput = (toolCalls: unknown[]) => ({
    name: 'evaluate_output',
    arguments: { output: 'The record says the launch is on Tuesday.', input: 'Find the record for the launch.', eval_type: 'completeness', tools: [LOOKUP], tool_calls: toolCalls },
  });

  it('a hundred evaluations whose calls are slow to check share one request\'s time, and the server answers meanwhile', async () => {
    const { batch, health } = await boot();
    const { result: answers, tookMs, longestWaitMs } = await whileAsking(() => batch(Array.from({ length: BATCH }, () => evaluateOutput([{ tool_name: 'lookup', input: SLOW, output: 'ok' }]))), health);

    // The calls share the request's time: past it, each adds what stopping its check and answering it take.
    expect(tookMs).toBeLessThan(RUN_CHECKING_BUDGET_MS + BATCH * PER_CALL_MS + SLACK_MS);
    // The longest the thread was held is one check.
    expect(longestWaitMs).toBeLessThan(TURNS_A_PING_WAITS * CALL_CHECKING_BUDGET_MS + SLACK_MS);
    expect(answers).toHaveLength(BATCH);
    const rows = answers.map(vta);
    // None was passed for want of a check: each says it checked none, and why.
    expect(rows.every((row) => row?.skipped === true && String(row.skipReason).startsWith('no call could be checked'))).toBe(true);
    expect(rows.filter((row) => String(row?.skipReason).includes(REQUEST_REASON)).length).toBeGreaterThanOrEqual(BATCH - 5);
  }, 30_000);

  it('an honest batch is checked in full', async () => {
    const { batch } = await boot();
    // Ten calls in each, and in every tenth evaluation the last call is wrong.
    const answers = await batch(Array.from({ length: BATCH }, (_, n) => evaluateOutput(Array.from({ length: 10 }, (_, c) => ({ tool_name: 'lookup', input: { q: c === 9 && n % 10 === 9 ? 'xz' : 'xxy' }, output: 'ok' })))));
    const rows = answers.map(vta);
    expect(rows.every((row) => row !== undefined && row.skipped !== true)).toBe(true);
    expect(rows.reduce((sum, row) => sum + (row?.evidence?.find((e) => e.stat === 'calls_checked')?.value ?? 0), 0)).toBe(BATCH * 10);
    expect(rows.map((row) => row?.passed)).toEqual(Array.from({ length: BATCH }, (_, n) => n % 10 !== 9));
    for (const row of rows.filter((r) => !r?.passed)) expect(row?.message).toContain('lookup (/q pattern)');
  }, 30_000);

  /** Patterns of the caller's own in each call. Slow: a run of x's against one that runs about 80 ms on it, new to the engine for each call and rule. Honest: every tenth output fails all ten. */
  const RULES = 10;
  const patternCall = (n: number, slow: boolean) => ({
    name: 'evaluate_output',
    arguments: {
      output: slow ? 'x'.repeat(430) : n % 10 === 9 ? 'The launch is on Friday.' : 'The launch is on Tuesday.',
      eval_type: 'custom',
      custom_rules: Array.from({ length: RULES }, (_, r) => ({ name: `shape_${r}`, type: 'regex_match', config: { pattern: slow ? `^x*x*x*y{${n * RULES + r + 1}}$` : `\\b(Tuesday|Monday|review ${r})\\b` } })),
    },
  });
  const shapes = (answer: Answer): Array<Row & { budgetExceeded?: boolean; stoppedBy?: string }> => ((JSON.parse(text(answer)) as { rule_results?: Row[] }).rule_results ?? []).filter((r) => r.ruleName.startsWith('shape_'));

  it('a hundred calls whose own patterns are slow to match share one request\'s time, and the server answers meanwhile', async () => {
    const { batch, health } = await boot();
    const { result: answers, tookMs, longestWaitMs } = await whileAsking(() => batch(Array.from({ length: BATCH }, (_, n) => patternCall(n, true))), health);

    // The matches share the request's time. Bounded as the evaluations above are: the request's time, one evaluation's matches, and
    // what each later call adds. Alone it takes about 2.4 s; in the whole suite on a busy machine, 4.8 s was seen.
    expect(tookMs).toBeLessThan(RUN_CHECKING_BUDGET_MS + RULES * REGEX_MATCH_BUDGET_MS + BATCH * PER_CALL_MS + SLACK_MS);
    // The longest the thread was held is one evaluation's matches.
    expect(longestWaitMs).toBeLessThan(TURNS_A_PING_WAITS * RULES * REGEX_MATCH_BUDGET_MS + SLACK_MS);
    const rows = answers.flatMap(shapes);
    expect(rows).toHaveLength(BATCH * RULES);
    // Skipped for the request's time or for the host, and not stopped for the patterns' own cost (stoppedBy other than 'pattern' or 'breaker').
    const forTime = rows.filter((r) => r.skipped === true && r.stoppedBy !== 'pattern' && r.stoppedBy !== 'breaker');
    /*
     * Each says the request's time was spent: not run, or stopped in what was
     * left. Or, where a pattern ran past its whole 100 ms on a slow runner and
     * the host gave it less than half of them, that stop says the host held
     * it up, naming what it read, and the request's patterns after it say
     * they were not run (stopped-matches.ts). Each of those carries
     * budgetExceeded, with stoppedBy 'host'; the others, stoppedBy
     * 'request_time'.
     *
     * One such stop leaves every later pattern of the request not run: on a
     * loaded runner, 989 of the 1,000 here. That is the bound: each match a
     * host holds up holds the server's one thread for its whole 100 ms, so
     * a request whose thousand patterns were each held up would hold the
     * thread for a hundred seconds, and the request's total holds it to one
     * stop. What was not run is left unfinished and judged by evaluate_runs
     * on a later call; a gate that fails closed on budgetExceeded fails
     * closed on each.
     */
    const held = stops.filter(heldUp);
    const heldReasons = new Set(held.map(heldUpReason));
    const notForTime = forTime.filter((r) => heldReasons.has(r.skipReason!) || (held.length > 0 && r.skipReason === NOT_RUN_AFTER_A_HELD_STOP));
    for (const r of notForTime) expect(r).toMatchObject({ budgetExceeded: true, stoppedBy: 'host' });
    for (const r of forTime.filter((x) => !notForTime.includes(x))) expect(r).toMatchObject({ budgetExceeded: true, stoppedBy: 'request_time' });
    for (const r of forTime.filter((x) => !notForTime.includes(x))) expect(r.skipReason).toMatch(new RegExp(`^Regex evaluation (skipped|stopped after the \\d+ ms that were left): ${REQUEST_REASON}`));
    expect(forTime.filter((r) => heldReasons.has(r.skipReason!))).toHaveLength(held.length);
    expect(forTime.length).toBeGreaterThan((BATCH * RULES) / 2);
    // The rest were matched (none has a y), or ran past the full budget on a slow runner.
    for (const r of rows.filter((x) => x.skipped !== true)) expect(r).toMatchObject({ passed: false, message: 'Regex pattern did not match' });
  }, 30_000);

  it('a hundred calls with honest patterns of their own are matched in full', async () => {
    const { batch } = await boot();
    const answers = await batch(Array.from({ length: BATCH }, (_, n) => patternCall(n, false)));
    const rows = answers.map(shapes);
    expect(rows.flat()).toHaveLength(BATCH * RULES);
    expect(rows.flat().every((r) => r.skipped !== true)).toBe(true);
    expect(rows.map((rs) => rs.map((r) => r.passed))).toEqual(Array.from({ length: BATCH }, (_, n) => Array.from({ length: RULES }, () => n % 10 !== 9)));
  }, 30_000);

  it('log_trace scoring what it stores, and evaluate_runs, share it with the other calls of their POST', async () => {
    const { batch } = await boot();
    const RUNS = 5;
    const PER_RUN = 6;
    const LOGGED = 10;
    const slowTrace = (extra: Record<string, unknown>) => ({
      name: 'log_trace',
      arguments: { agent_name: 'runner', input: 'Find the record for the launch.', output: 'The record says the launch is on Tuesday.', tools: [LOOKUP], tool_calls: [{ tool_name: 'lookup', input: SLOW, output: 'ok' }], ...extra },
    });
    // Stored, not scored: the runs to re-score.
    const stored = await batch(Array.from({ length: RUNS * PER_RUN }, (_, n) => slowTrace({ run: `run-${n % RUNS}` })));
    expect(stored.every((a) => text(a).includes('"status":"stored"'))).toBe(true);

    const started = performance.now();
    const answers = await batch([
      ...Array.from({ length: RUNS }, (_, n) => ({ name: 'evaluate_runs', arguments: { run: `run-${n}` } })),
      ...Array.from({ length: LOGGED }, () => slowTrace({ evaluate: true, eval_type: 'completeness' })),
    ]);
    const tookMs = performance.now() - started;

    // The re-scorings and the traces logged share the request's time: past it, each adds what stopping its checks and answering it take.
    expect(tookMs).toBeLessThan(RUN_CHECKING_BUDGET_MS + (RUNS * PER_RUN + LOGGED) * PER_CALL_MS + SLACK_MS);
    const runs = answers.slice(0, RUNS).map((a) => JSON.parse(text(a)) as { evaluated: number; summary: string });
    for (const run of runs) {
      expect(run.evaluated).toBe(PER_RUN);
      // Each counts its own verdicts reached with checks left undone, whatever the other calls left.
      expect(run.summary).toContain(`${PER_RUN} of the new verdicts were reached with schema or pattern checks left undone for want of time`);
    }
    const logged = answers.slice(RUNS).map((a) => (JSON.parse(text(a)) as { evaluation: { rule_results: Row[] } }).evaluation.rule_results.find((r) => r.ruleName === 'valid_tool_arguments'));
    expect(logged.every((row) => row?.skipped === true)).toBe(true);
    expect(logged.filter((row) => String(row?.skipReason).includes(REQUEST_REASON)).length).toBeGreaterThanOrEqual(LOGGED - 2);
  }, 30_000);

  it('a hundred calls the relevance judge would judge make one request\'s judge calls, and a call past them reads as past the cap in one request', async () => {
    await withJudge(undefined, async (judged) => {
      const { batch } = await boot();
      const answers = await batch(Array.from({ length: BATCH }, (_, n) => ({ name: 'evaluate_output', arguments: { eval_type: 'relevance', input: ASK.input, output: `${ASK.output} (${n})` } })));
      const judges = answers.map((a) => (JSON.parse(text(a)) as { rule_results: Array<Row & { judge?: Judge }> }).rule_results.find((r) => r.ruleName === 'answers_the_ask')?.judge);
      // With a request of its own for each call, the provider was asked a hundred times.
      expect(judged()).toBe(DEFAULT_MAX_CALLS_PER_REQUEST);
      expect(judges.filter((j) => j?.withheld === undefined && typeof j?.score === 'number')).toHaveLength(DEFAULT_MAX_CALLS_PER_REQUEST);
      const past = judges.filter((j) => j?.withheld === 'request_cap');
      expect(past).toHaveLength(BATCH - DEFAULT_MAX_CALLS_PER_REQUEST);
      for (const j of past) expect(j?.error).toBe(pastTheCap(DEFAULT_MAX_CALLS_PER_REQUEST));
    });
  }, 30_000);

  it('log_trace scoring what it stores, and evaluate_runs, count against the judge calls of their POST', async () => {
    const CAP = 3;
    await withJudge(CAP, async (judged) => {
      const { batch } = await boot();
      const trace = (n: number, extra: Record<string, unknown>) => ({ name: 'log_trace', arguments: { agent_name: 'bot', input: ASK.input, output: `${ASK.output} (${n})`, ...extra } });
      const stored = await batch(Array.from({ length: 5 }, (_, n) => trace(n, { run: 'judged-run' })));
      expect(stored.every((a) => text(a).includes('"status":"stored"'))).toBe(true);
      expect(judged()).toBe(0);
      const answers = await batch([
        { name: 'evaluate_runs', arguments: { run: 'judged-run' } },
        trace(10, { evaluate: true, eval_type: 'relevance' }),
        trace(11, { evaluate: true, eval_type: 'relevance' }),
        ...Array.from({ length: 3 }, (_, n) => ({ name: 'evaluate_output', arguments: { eval_type: 'relevance', input: ASK.input, output: `${ASK.output} (${20 + n})` } })),
      ]);
      // Eleven evaluations, one request's three judge calls among them.
      expect(judged()).toBe(CAP);
      const run = JSON.parse(text(answers[0]!)) as { evaluated: number; summary: string };
      expect(run.evaluated).toBe(5);
      const own = /asked for (\d+) of them.*read the other (\d+) lexically/.exec(run.summary);
      expect(own, run.summary).not.toBeNull();
      expect(Number(own![1]) + Number(own![2])).toBe(5);
      const others = answers.slice(1).map((a) => {
        const body = JSON.parse(text(a)) as { evaluation?: { rule_results: Array<Row & { judge?: Judge }> }; rule_results?: Array<Row & { judge?: Judge }> };
        return (body.evaluation?.rule_results ?? body.rule_results)?.find((r) => r.ruleName === 'answers_the_ask')?.judge;
      });
      const othersJudged = others.filter((j) => j?.withheld === undefined && typeof j?.score === 'number').length;
      expect(Number(own![1]) + othersJudged).toBe(CAP);
      // The run's summary says how many the calls sent with it made, when they made any.
      const sentWith = /the calls sent with this one in the same request asked it (\d+) times?: together the most one request may make/.exec(run.summary);
      if (othersJudged > 0) expect(Number(sentWith?.[1])).toBe(othersJudged);
      else expect(run.summary).toContain('the most one call may make');
      for (const j of others.filter((o) => o?.withheld !== undefined)) expect(j?.error).toBe(pastTheCap(CAP));
    });
  }, 30_000);

  it('a hundred deploys whose patterns are slow to probe share one request\'s time, and an honest batch of deploys is deployed, or refused as retryable for a busy host', async () => {
    const { batch, health } = await boot();
    const deploy = (name: string, definition: unknown) => ({ name: 'deploy_rule', arguments: { name, eval_type: 'custom', severity: 'medium', definition } });
    // Half are regex rules, half schemas with such a pattern: both are probed before the rule is stored.
    const slow = Array.from({ length: BATCH }, (_, n) =>
      n % 2 === 0
        ? deploy(`pattern-${n}`, { type: 'regex_match', config: { pattern: slowPattern(n) } })
        : deploy(`shape-${n}`, { type: 'json_schema', config: { schema: { type: 'object', properties: { q: { type: 'string', pattern: slowPattern(n) } } } } }),
    );
    const { result: answers, tookMs, longestWaitMs } = await whileAsking(() => batch(slow), health);

    expect(tookMs).toBeLessThan(RUN_CHECKING_BUDGET_MS + BATCH * PER_CALL_MS + SLACK_MS);
    expect(longestWaitMs).toBeLessThan(TURNS_A_PING_WAITS * CALL_CHECKING_BUDGET_MS + SLACK_MS);
    expect(answers).toHaveLength(BATCH);
    // None was stored: those probed in time were refused for the pattern, the others for want of time, saying so, as ones to send again.
    const outOfTime = answers.filter((a) => text(a).includes(REQUEST_REASON) && text(a).includes('Deploy it again in a request of its own.'));
    expect(outOfTime.length).toBeGreaterThanOrEqual(BATCH - 5);
    for (const a of outOfTime) expect((JSON.parse(text(a)) as { error: unknown }).error).toMatchObject({ code: 'IRIS_REQUEST_TIME_SPENT', retryable: true });
    expect(outOfTime.some((a) => text(a).includes('Regex pattern not checked for backtracking'))).toBe(true);
    expect(outOfTime.some((a) => text(a).includes('config.schema was not compiled'))).toBe(true);
    for (const a of answers.filter((x) => !outOfTime.includes(x))) {
      expect((JSON.parse(text(a)) as { error: unknown }).error).toMatchObject({ code: 'IRIS_INVALID_RULE_CONFIG', retryable: false });
      expect(text(a)).toContain('superlinear backtracking');
    }

    const honest = await batch(Array.from({ length: BATCH }, (_, n) => deploy(`honest-${n}`, { type: 'json_schema', config: { schema: { type: 'object', properties: { [`q${n}`]: { type: 'string', pattern: '^x*y$' } } } } })));
    expect(honest).toHaveLength(BATCH);
    // Each is deployed, or refused as retryable because the host was too busy to start its probe's matches: the hundred probes ask
    // for some two thousand starts, and one request waits 5 s at most in all for them, which a busy machine can spend. None is
    // refused for its pattern, nor for the request's time, which the slow batch before it, a request of its own, did not touch.
    // On a quiet machine every one is deployed; on any, the first are, since the waits of this request start from none.
    const deployed = honest.filter((a) => (JSON.parse(text(a)) as { rule?: { name: string } }).rule?.name === `honest-${a.id - 1}`);
    for (const a of honest.filter((x) => !deployed.includes(x))) {
      expect((JSON.parse(text(a)) as { error: unknown }).error).toMatchObject({ code: 'IRIS_REQUEST_TIME_SPENT', retryable: true });
      expect(text(a)).toContain('The host was too busy to start the pattern matcher. Deploy it again.');
    }
    expect(deployed.length).toBeGreaterThan(0);
  }, 30_000);

  it('on a busy host an honest batch of deploys is deployed in full, and slow patterns still spend the time', async () => {
    const { batch, rules } = await boot();
    const deploy = (name: string, pattern: string) => ({ name: 'deploy_rule', arguments: { name, eval_type: 'custom', definition: { type: 'regex_match', config: { pattern } } } });
    try {
      // Two matches wait 1.2 seconds each: past the two seconds a request has, and short of the five it may wait in all (eval/start-waits.ts).
      // Two long waits and not a short one at each of the forty matches: a runner adds something to every wait, on CI's macOS about a tenth of a second (helpers/start-delays.ts), and at forty of them that is four seconds more.
      startsLateBy.push(1_200, 1_200);
      const started = performance.now();
      const honest = await batch(Array.from({ length: 2 }, (_, n) => deploy(`busy-${n}`, `^busy ${n}$`)));
      expect(performance.now() - started).toBeGreaterThanOrEqual(2 * 1_200);
      expect(honest.map((a) => (JSON.parse(text(a)) as { rule?: { name: string } }).rule?.name)).toEqual(['busy-0', 'busy-1']);
      expect(rules.list(LOCAL_TENANT)).toHaveLength(2);
      startsLateBy.push(300, 300);
      // Twenty stars before a letter that never comes: each probe is stopped at its second. Two spend the request's time, and the deploy after the third finds none.
      const slow = (n: number) => deploy(`slow-${n}`, `^${'a*'.repeat(20)}b${n}$`);
      const answers = await batch([slow(1), slow(2), slow(3), deploy('after', '^after$')]);
      for (const a of answers.slice(0, 2)) {
        expect((JSON.parse(text(a)) as { error: unknown }).error).toMatchObject({ code: 'IRIS_INVALID_RULE_CONFIG', retryable: false });
        expect(text(a)).toContain('superlinear backtracking');
      }
      expect((JSON.parse(text(answers[3]!)) as { error: unknown }).error).toMatchObject({ code: 'IRIS_REQUEST_TIME_SPENT', retryable: true });
      expect(rules.list(LOCAL_TENANT)).toHaveLength(2);
    } finally {
      startsLateBy.length = 0;
    }
  }, 30_000);

  it('with a hundred stored rules whose patterns are slow to probe, one deploy probes none of them again, and the server answers meanwhile', async () => {
    const { batch, health, rules } = await boot();
    const at = new Date().toISOString();
    // Each pattern its own, each some 24 ms to probe and passed: written by another process, they are probed once, when the server reads the file.
    const stored = Array.from({ length: BATCH }, (_, n) => ({ id: `rule-stored-${n}`, name: `stored-${n}`, description: '', evalType: 'custom', severity: 'medium', definition: { name: `stored-${n}`, type: 'regex_match', config: { pattern: `a*a*a*a?b$|^z${n}y$` } }, enabled: true, createdAt: at, updatedAt: at, version: 1 }));
    writeFileSync(rules.pathFor(LOCAL_TENANT), JSON.stringify({ version: 1, rules: stored }));
    const clock = performance.now.bind(performance);
    matched.length = 0;
    const reading = clock();
    // A read waits five seconds in all for the sandbox to start its matches, and probes the rest at the next read (eval/start-waits.ts): on a busy machine, at the deploy's. The clock stands still while the server reads the file, so the waits count for nothing and this read judges every one.
    const still = vi.spyOn(performance, 'now').mockReturnValue(clock());
    try {
      expect(rules.list(LOCAL_TENANT).length + rules.quarantined(LOCAL_TENANT).length).toBe(BATCH);
    } finally {
      still.mockRestore();
    }
    const firstReadMs = clock() - reading;
    expect(new Set(matched).size).toBe(BATCH);
    // The server and this client share the thread. A read past five seconds, on a loaded machine, outlasts the time the server keeps an idle connection: the client sees it closed before it sends again.
    await new Promise((resolve) => setTimeout(resolve, 50));

    const deploy = { name: 'deploy_rule', arguments: { name: 'one-more', eval_type: 'custom', definition: { type: 'regex_match', config: { pattern: '\\bTuesday\\b' } } } };
    matched.length = 0;
    const { result: answers, longestWaitMs } = await whileAsking(() => batch([deploy]), health);
    expect((JSON.parse(text(answers[0]!)) as { rule?: { name: string } }).rule?.name).toBe('one-more');
    // The deploy reads the file again and probes none of the stored patterns, which the first read judged: the one pattern matched is its own.
    // Counted, not timed: on a Windows runner that stood still for a second, the deploy took 1,101 ms of the 1,016 a quarter of the first read allowed.
    expect([...new Set(matched)]).toEqual(['\\bTuesday\\b']);
    // So the thread is held for that one probe, and not for as long as the first read held it.
    expect(longestWaitMs).toBeLessThan(firstReadMs / 4 + SLACK_MS);
    expect(rules.list(LOCAL_TENANT).length + rules.quarantined(LOCAL_TENANT).length).toBe(BATCH + 1);
  }, 30_000);
});

describe('the MCP rate limit over a JSON-RPC batch', () => {
  const cleanup: Array<() => Promise<void> | void> = [];
  afterEach(async () => {
    for (const fn of cleanup.splice(0).reverse()) await fn();
  });

  /** The server as it ships, with the default limit, 20 calls a minute: the initialize and its notification spend 2 of them. */
  async function bootDefault(): Promise<{ post: (payload: unknown) => Promise<Response>; rules: ReturnType<typeof createCustomRuleStore> }> {
    expect(config.security.rateLimit.mcp).toBe(20);
    const dir = mkdtempSync(join(tmpdir(), 'iris-one-post-'));
    const storage = new SqliteAdapter(':memory:');
    await storage.initialize();
    const rules = createCustomRuleStore({ pathFor: () => join(dir, 'custom-rules.json'), auditPath: join(dir, 'audit.log') });
    const { newMcpServer } = createIrisServer(config, storage, rules, { warn: () => {} });
    const http = await createHttpTransport(newMcpServer, config, logger);
    cleanup.push(async () => {
      await http.closeSessions();
      await new Promise<void>((resolve) => {
        http.httpServer.closeAllConnections?.();
        http.httpServer.close(() => resolve());
      });
      await storage.close();
      rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
    });
    const base = `http://127.0.0.1:${(http.httpServer.address() as { port: number }).port}`;
    const raw = (payload: unknown, headers: Record<string, string> = {}): Promise<Response> =>
      fetch(`${base}/mcp`, { method: 'POST', headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream', ...headers }, body: JSON.stringify(payload) });
    const opened = await raw({ jsonrpc: '2.0', id: 0, method: 'initialize', params: { protocolVersion: LATEST_PROTOCOL_VERSION, capabilities: {}, clientInfo: { name: 'one-post', version: '1' } } });
    await opened.text();
    const session = { 'mcp-session-id': opened.headers.get('mcp-session-id') ?? '', 'mcp-protocol-version': LATEST_PROTOCOL_VERSION };
    expect((await raw({ jsonrpc: '2.0', method: 'notifications/initialized' }, session)).status).toBe(202);
    return { post: (payload) => raw(payload, session), rules };
  }

  const deploys = (count: number) =>
    Array.from({ length: count }, (_, n) => ({ jsonrpc: '2.0', id: n + 1, method: 'tools/call', params: { name: 'deploy_rule', arguments: { name: `rule-${n + 1}`, eval_type: 'custom', definition: { type: 'regex_match', config: { pattern: `^rule ${n + 1}$` } } } } }));

  it('a batch of 5 spends 5 of the minute, and each of its calls runs', async () => {
    const { post, rules } = await bootDefault();
    const res = await post(deploys(5));
    expect(res.status).toBe(200);
    // 20, less the initialize and its notification, less the five.
    expect(res.headers.get('ratelimit')).toMatch(/^limit=20, remaining=13, /);
    await res.text();
    expect(rules.list(LOCAL_TENANT)).toHaveLength(5);
  });

  it('a batch of 25 is refused whole, none of its calls runs, and the answer is the one a single call over the limit gets', async () => {
    const { post, rules } = await bootDefault();
    const res = await post(deploys(25));
    expect(res.status).toBe(429);
    expect(res.headers.get('retry-after')).toMatch(/^\d+$/);
    const body = (await res.json()) as { jsonrpc: string; id: unknown; error: { code: number; message: string; data: { limit: number } } };
    expect(body).toMatchObject({ jsonrpc: '2.0', id: null, error: { code: JSON_RPC_RATE_LIMITED, data: { limit: 20 } } });
    expect(body.error.message).toMatch(/^Rate limit exceeded: this MCP endpoint allows 20 requests per minute per client address\. Retry in \d+s, or raise security\.rateLimit\.mcp in config\.json for an interactive session\.$/);
    expect(rules.list(LOCAL_TENANT)).toEqual([]);
    // The counts it spent stay spent, as a refused single call's do: the next call meets the same answer.
    const next = await post(deploys(1)[0]);
    expect(next.status).toBe(429);
    const nextBody = (await next.json()) as { error: { message: string } };
    expect(nextBody.error.message.replace(/\d+s,/, 'Ns,')).toBe(body.error.message.replace(/\d+s,/, 'Ns,'));
    expect(rules.list(LOCAL_TENANT)).toEqual([]);
  });
});

/*
 * What src/tools/post-time.ts rests on: the SDK's HTTP transport makes one
 * `requestInfo` for a POST and hands that same object to every call the POST
 * carries (sdk server/webStandardStreamableHttp.js, protocol.js). That is SDK
 * behaviour, not a documented contract. An SDK that made one for each call
 * would give each call of a batch a request of its own again, and this test,
 * read first on any SDK upgrade, is the one that says so in so many words.
 */
describe('what the calls of one POST are found by', () => {
  it('the SDK hands every call of one POST the same requestInfo, and the calls of another POST another', async () => {
    const seen = new Map<number, unknown>();
    const newServer = (): McpServer => {
      const server = new McpServer({ name: 'request-info-probe', version: '1' });
      server.registerTool('probe', { inputSchema: { n: z.number() } }, async ({ n }, extra) => {
        seen.set(n, extra.requestInfo);
        return { content: [{ type: 'text' as const, text: String(n) }] };
      });
      return server;
    };
    const http = await createHttpTransport(newServer, config, logger);
    try {
      const base = `http://127.0.0.1:${(http.httpServer.address() as { port: number }).port}`;
      const post = (payload: unknown, headers: Record<string, string> = {}): Promise<Response> =>
        fetch(`${base}/mcp`, { method: 'POST', headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream', ...headers }, body: JSON.stringify(payload) });
      const opened = await post({ jsonrpc: '2.0', id: 0, method: 'initialize', params: { protocolVersion: LATEST_PROTOCOL_VERSION, capabilities: {}, clientInfo: { name: 'one-post', version: '1' } } });
      await opened.text();
      const session = { 'mcp-session-id': opened.headers.get('mcp-session-id') ?? '', 'mcp-protocol-version': LATEST_PROTOCOL_VERSION };
      await post({ jsonrpc: '2.0', method: 'notifications/initialized' }, session);
      const call = (n: number) => ({ jsonrpc: '2.0', id: n, method: 'tools/call', params: { name: 'probe', arguments: { n } } });
      for (const payload of [[call(1), call(2), call(3)], call(4), [call(5), call(6)]]) {
        const res = await post(payload, session);
        expect(res.status).toBe(200);
        await res.text();
      }
      expect([...seen.keys()].sort()).toEqual([1, 2, 3, 4, 5, 6]);
      const first = seen.get(1);
      expect(typeof first === 'object' && first !== null).toBe(true);
      // One object for the calls of one POST.
      expect(seen.get(2)).toBe(first);
      expect(seen.get(3)).toBe(first);
      expect(seen.get(6)).toBe(seen.get(5));
      // Another for each other POST.
      expect(seen.get(4)).not.toBe(first);
      expect(seen.get(5)).not.toBe(first);
      expect(seen.get(5)).not.toBe(seen.get(4));
    } finally {
      await http.closeSessions();
      await new Promise<void>((resolve) => {
        http.httpServer.closeAllConnections?.();
        http.httpServer.close(() => resolve());
      });
    }
  });
});
