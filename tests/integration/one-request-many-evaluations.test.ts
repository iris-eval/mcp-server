/*
 * One request that runs many evaluations, where the tools' schemas are slow
 * to check: re-scoring a run, a batch sent over OpenTelemetry, a rule's
 * preview over stored outputs. The request spends about what one evaluation
 * may spend on schemas, the server answers others while it runs, and the
 * answer says which checks it did not make.
 */
import { afterEach, describe, expect, it } from 'vitest';
import type { Server } from 'node:http';
import { randomBytes } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { SqliteAdapter } from '../../src/storage/sqlite-adapter.js';
import { createIrisServer } from '../../src/server.js';
import { createDashboardServer } from '../../src/dashboard/server.js';
import { EvalEngine } from '../../src/eval/engine.js';
import { createCustomRuleStore } from '../../src/custom-rule-store.js';
import { defaultConfig } from '../../src/config/defaults.js';
import { LOCAL_TENANT } from '../../src/types/tenant.js';
import type { IrisConfig } from '../../src/types/config.js';
import { CALLS_BUDGET_MS, RUN_CHECKING_BUDGET_MS, UNCOUNTED_PER_EVALUATION_MS } from '../../src/eval/schema-validator.js';

/** Three repeats of one character before one that never comes: on a long text it runs for minutes. */
const PATTERN = '^x*x*x*y$';
const SCHEMA = { type: 'object', properties: { q: { type: 'string', pattern: PATTERN } } };
const LOOKUP = { name: 'lookup', inputSchema: SCHEMA };
const SLOW = { q: 'x'.repeat(2_500) };
const WRONG = { q: 'xz' };
/** Wrong, and a tenth of a second or so to find so: more than an output has once the time they share is spent, far less than a check may take. */
const SAMPLE = { q: `${'x'.repeat(900)}z` };
/** Slow traces in each request: the calls of each are slow enough to spend the whole of one evaluation's time for calls. */
const SLOW_TRACES = 6;
/** A hosted runner is descheduled for some hundreds of milliseconds now and then. */
const SLACK_MS = 1_500;
/**
 * How many of a request's turns a ping may wait for over OpenTelemetry. The
 * client shares the thread with the server it asks, and on one logical
 * processor the first ping there was answered after the second evaluation
 * ended: the longest wait was 2.2 to 2.4 s against turns of 1.5 s. In the
 * other two rows a ping waited for one turn, 1.4 to 1.5 s.
 */
const TURNS_A_PING_WAITS = 2;
/**
 * What one more evaluation adds to a request once its time is spent: its own
 * UNCOUNTED_PER_EVALUATION_MS, stopping its check, storing and answering it,
 * and room for a slower runner (as in one-post-many-calls.test.ts). Each row's
 * bound is under half of what its slow evaluations take with 1.5 s each, so a
 * request whose evaluations do not share its time fails it.
 */
const PER_EVALUATION_MS = 5 * UNCOUNTED_PER_EVALUATION_MS;
const REQUEST_REASON = 'the time one request may spend on schemas and patterns, shared by everything it checks, was spent';

/**
 * Runs `work` and asks `answer` again and again while it runs, each time
 * after a 25 ms timer: how long the work took, the longest that one question
 * waited past its timer for an answer, and how many were answered before the
 * work was done. A thread that is held answers nothing, timers included.
 */
async function whileAsking<T>(work: () => Promise<T>, answer: () => Promise<unknown>): Promise<{ result: T; tookMs: number; longestWaitMs: number; answered: number }> {
  const started = performance.now();
  let done = false;
  const running = work().finally(() => {
    done = true;
  });
  let longestWaitMs = 0;
  let answered = 0;
  while (!done) {
    const asked = performance.now();
    await sleep(25);
    await answer();
    longestWaitMs = Math.max(longestWaitMs, performance.now() - asked - 25);
    if (!done) answered += 1;
  }
  const result = await running;
  return { result, tookMs: performance.now() - started, longestWaitMs, answered };
}

/**
 * How many of an engine's evaluations began after the event loop had gone
 * round since the one before ended: what arrived meanwhile was read first.
 * Read once the work is done.
 */
function wentRoundBetween(engine: EvalEngine): () => number {
  let count = 0;
  let wentRound = true;
  engine.setObserver(() => {
    if (wentRound) count += 1;
    wentRound = false;
    setImmediate(() => {
      wentRound = true;
    });
  });
  return () => count;
}

type Row = { ruleName: string; passed: boolean; skipped?: boolean; skipReason?: string; message?: string };
const vta = (rows: Row[] | undefined): Row | undefined => rows?.find((r) => r.ruleName === 'valid_tool_arguments');

describe('evaluate_runs over a run whose schemas are slow to check', () => {
  let client: Client;
  let storage: SqliteAdapter;

  afterEach(async () => {
    await client.close();
    await storage.close();
  });

  it('takes about the time one evaluation has, answers a ping meanwhile, and counts the traces it left unchecked', async () => {
    storage = new SqliteAdapter(':memory:');
    await storage.initialize();
    const { mcpServer, evalEngine } = createIrisServer(defaultConfig, storage);
    const wentRound = wentRoundBetween(evalEngine);
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    await mcpServer.connect(serverTransport);
    client = new Client({ name: 'one-request-many-evaluations', version: '0.1.0' });
    await client.connect(clientTransport);

    // A wrong call, the slow traces, and a wrong call after them.
    const inputs = [WRONG, ...Array.from({ length: SLOW_TRACES }, () => SLOW), WRONG];
    const traceIds: string[] = [];
    for (const [n, input] of inputs.entries()) {
      const logged = await client.callTool({
        name: 'log_trace',
        arguments: {
          agent_name: 'runner',
          input: 'Find the record for the launch.',
          output: 'The record says the launch is on Tuesday, after the review.',
          run: 'slow-schemas',
          timestamp: new Date(Date.UTC(2026, 0, 1) + n * 1_000).toISOString(),
          tools: [LOOKUP],
          tool_calls: Array.from({ length: 3 }, () => ({ tool_name: 'lookup', input, output: 'ok' })),
        },
      });
      traceIds.push(String((logged.structuredContent as { trace_id: string }).trace_id));
    }

    const { result, tookMs, longestWaitMs } = await whileAsking(
      async () => {
        const res = (await client.callTool({ name: 'evaluate_runs', arguments: { run: 'slow-schemas' } }, undefined, { timeout: 120_000 })) as { structuredContent: Record<string, unknown> };
        return res.structuredContent;
      },
      () => client.ping(),
    );

    // The traces share the request's time, and the thread is given up between their evaluations: a ping waits for one evaluation's checks at most.
    expect(longestWaitMs).toBeLessThan(CALLS_BUDGET_MS + SLACK_MS);
    expect(tookMs).toBeLessThan(RUN_CHECKING_BUDGET_MS + inputs.length * PER_EVALUATION_MS + SLACK_MS);
    expect(result.evaluated).toBe(inputs.length);
    // The thread went round before each trace was scored.
    expect(wentRound()).toBe(inputs.length);
    expect(result.summary).toContain(`${SLOW_TRACES} of the new verdicts were reached with schema or pattern checks left undone for want of time`);

    const { results } = await storage.queryEvalResults(LOCAL_TENANT, { limit: 100 });
    const byTrace = new Map(results.map((r) => [r.trace_id, vta(r.rule_results as Row[])]));
    const [first, ...rest] = traceIds.map((id) => byTrace.get(id));
    const last = rest.pop();
    const slow = rest;
    // The wrong calls on either side were checked, the one after the slow traces too.
    for (const row of [first, last]) expect(row && !row.skipped && !row.passed && row.message).toContain('lookup (/q pattern)');
    // No slow trace's calls passed: each says it checked none of them and why.
    expect(slow.every((row) => row?.skipped === true && String(row.skipReason).startsWith('no call could be checked'))).toBe(true);
    expect(slow.filter((row) => String(row?.skipReason).includes(REQUEST_REASON)).length).toBeGreaterThanOrEqual(SLOW_TRACES - 2);
  }, 30_000);
});

describe('over HTTP', () => {
  const quiet = { debug: () => {}, info: () => {}, warn: () => {}, error: () => {} };
  const open: Array<{ storage: SqliteAdapter; server: Server; dir: string }> = [];

  afterEach(async () => {
    for (const { storage, server, dir } of open.splice(0)) {
      await new Promise((r) => server.close(r));
      await storage.close();
      rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
    }
  });

  async function boot(): Promise<{ base: string; health: () => Promise<unknown>; evalEngine: EvalEngine }> {
    const storage = new SqliteAdapter(':memory:');
    await storage.initialize();
    const config: IrisConfig = { ...defaultConfig, dashboard: { ...defaultConfig.dashboard, port: 0 } };
    const evalEngine = new EvalEngine(config.eval.defaultThreshold, config.eval.ruleThresholds, config.eval);
    const dir = mkdtempSync(join(tmpdir(), 'iris-many-evaluations-'));
    const customRuleStore = createCustomRuleStore({ pathFor: () => join(dir, 'custom-rules.json'), auditPath: join(dir, 'audit.log') });
    const server = createDashboardServer(storage, config, quiet, { evalEngine, customRuleStore }).start();
    await new Promise((r) => server.once('listening', r));
    open.push({ storage, server, dir });
    const base = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
    return { base, health: async () => (await fetch(`${base}/api/v1/health`)).text(), evalEngine };
  }

  const post = async (url: string, body: unknown): Promise<{ status: number; body: Record<string, unknown> }> => {
    const res = await fetch(url, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
    return { status: res.status, body: (await res.json()) as Record<string, unknown> };
  };

  it('a batch of traces sent over OpenTelemetry to be evaluated', async () => {
    const { base, health, evalEngine } = await boot();
    const wentRound = wentRoundBetween(evalEngine);
    const hex = (bytes: number) => randomBytes(bytes).toString('hex');
    const text = (value: string) => ({ stringValue: value });
    const trace = (input: unknown, n: number) => {
      const traceId = hex(16);
      const root = hex(8);
      const calls = Array.from({ length: 3 }, (_, c) => ({
        traceId,
        spanId: hex(8),
        parentSpanId: root,
        name: 'execute_tool lookup',
        startTimeUnixNano: String(3 + c),
        endTimeUnixNano: String(4 + c),
        attributes: [{ key: 'gen_ai.tool.name', value: text('lookup') }, { key: 'gen_ai.tool.call.arguments', value: text(JSON.stringify(input)) }],
      }));
      const attributes = [
        { key: 'iris.input', value: text('Find the record for the launch.') },
        { key: 'iris.output', value: text('The record says the launch is on Tuesday, after the review.') },
        { key: 'gen_ai.tool.definitions', value: text(JSON.stringify([LOOKUP])) },
        { key: 'iris.evaluate', value: { boolValue: true } },
      ];
      return { resource: { attributes: [{ key: 'service.name', value: text(`agent-${n}`) }] }, scopeSpans: [{ spans: [{ traceId, spanId: root, name: 'agent', startTimeUnixNano: '1', endTimeUnixNano: '2', attributes }, ...calls] }] };
    };
    const inputs = [...Array.from({ length: SLOW_TRACES }, () => SLOW), WRONG];
    const { result, tookMs, longestWaitMs } = await whileAsking(() => post(`${base}/v1/traces`, { resourceSpans: inputs.map(trace) }), health);

    expect(result.status).toBe(200);
    expect(longestWaitMs).toBeLessThan(TURNS_A_PING_WAITS * CALLS_BUDGET_MS + SLACK_MS);
    expect(tookMs).toBeLessThan(RUN_CHECKING_BUDGET_MS + inputs.length * PER_EVALUATION_MS + SLACK_MS);
    expect(wentRound()).toBe(inputs.length);
    const stored = (result.body['iris-eval'] as { stored: Array<{ evaluation?: { rule_results: Row[] } }> }).stored;
    const rows = stored.map((entry) => vta(entry.evaluation?.rule_results));
    const wrong = rows.pop();
    expect(wrong && !wrong.skipped && !wrong.passed && wrong.message).toContain('lookup (/q pattern)');
    expect(rows.every((row) => row?.skipped === true && String(row.skipReason).startsWith('no call could be checked'))).toBe(true);
    expect(rows.filter((row) => String(row?.skipReason).includes(REQUEST_REASON)).length).toBeGreaterThanOrEqual(SLOW_TRACES - 2);
  }, 30_000);

  it("a rule's preview over stored outputs", async () => {
    const { base, health } = await boot();
    // Enough slow outputs that, once the time they share is spent, stopping each in turn takes a while: a thread held to the end answers nothing meanwhile.
    const slowOutputs = 20;
    for (const output of [...Array.from({ length: slowOutputs }, () => SLOW), WRONG]) {
      expect((await post(`${base}/api/v1/traces`, { agent_name: 'shaper', input: 'Give the shape.', output: JSON.stringify(output) })).status).toBe(201);
    }
    const { result, tookMs, longestWaitMs, answered } = await whileAsking(
      () => post(`${base}/api/v1/rules/custom/preview`, { definition: { type: 'json_schema', config: { schema: SCHEMA } }, sampleOutput: JSON.stringify(SAMPLE), maxTraces: 100 }),
      health,
    );

    expect(result.status).toBe(200);
    expect(longestWaitMs).toBeLessThan(CALLS_BUDGET_MS + SLACK_MS);
    expect(answered).toBeGreaterThanOrEqual(3);
    // The stored outputs and the sample: an evaluation each.
    expect(tookMs).toBeLessThan(RUN_CHECKING_BUDGET_MS + (slowOutputs + 2) * PER_EVALUATION_MS + SLACK_MS);
    // The sample is judged first, before the stored outputs spend the time it shares with them, so a check that takes it a tenth of a second is made.
    expect(result.body.sample).toMatchObject({ skipped: false, passed: false });
    // The stored outputs whose checks the shared time left undone are not judged, not skipped: one scored on its own has a request's time to itself.
    expect(result.body).toMatchObject({ tracesEvaluated: slowOutputs + 1, wouldPass: 0, wouldFail: 1, wouldSkip: 0, notJudged: slowOutputs });
    const by = result.body.notJudgedBy as Record<string, number>;
    expect(Object.keys(by).filter((limit) => limit !== 'request_time' && limit !== 'evaluation_time')).toEqual([]);
    expect(Object.values(by).reduce((a, b) => a + b, 0)).toBe(slowOutputs);
  }, 30_000);
});
