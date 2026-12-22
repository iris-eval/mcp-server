/*
 * One request that scores many traces against a tool schema it has not
 * compiled, while the sandbox starts no match: the first trace's probe waits
 * the five seconds the sandbox gives its worker, and that wait spends the
 * request's time. The traces after it do not start the sandbox again on the
 * milliseconds each evaluation has of its own, so the request waits once,
 * not once a trace. Each trace's calls are reported unchecked, and the next
 * request on a quiet host checks them. The sandbox's test hook makes its
 * worker wait before it starts each match, the way a thread waits on a host
 * too busy to schedule it. Past the request's time, the milliseconds an
 * evaluation has of its own compile a schema while the matcher runs, and do
 * not start it: the matcher's answers are stubbed there, so that what is
 * held is which calls are made, not how fast a host makes them. A probe
 * whose match the sandbox did not run, answered at once, is not asked again
 * in the same evaluation.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';

type Answer = ReturnType<typeof import('../../src/eval/rules/regex-sandbox.js').sandboxedRegexTest>;
/** How many matches reached the sandbox; and, when a row sets them, what it answers at once and whether its matcher reads as running. */
const sandbox = vi.hoisted(() => ({ reached: 0, answer: undefined as Answer | undefined, running: undefined as boolean | undefined }));

vi.mock('../../src/eval/rules/regex-sandbox.js', async (importOriginal) => {
  const real = await importOriginal<typeof import('../../src/eval/rules/regex-sandbox.js')>();
  return {
    ...real,
    sandboxedRegexTest: (...args: Parameters<typeof real.sandboxedRegexTest>) => {
      sandbox.reached += 1;
      return sandbox.answer ?? real.sandboxedRegexTest(...args);
    },
    regexSandboxRunning: () => sandbox.running ?? real.regexSandboxRunning(),
  };
});

const { SqliteAdapter } = await import('../../src/storage/sqlite-adapter.js');
const { createIrisServer } = await import('../../src/server.js');
const { defaultConfig } = await import('../../src/config/defaults.js');
const { LOCAL_TENANT } = await import('../../src/types/tenant.js');
const { compileToolSchema, resetSchemaCache, RUN_CHECKING_BUDGET_MS, schemaTimeForEvaluation, schemaTimeForRequest } = await import('../../src/eval/schema-validator.js');
const { validToolArguments } = await import('../../src/eval/rules/completeness.js');
const { __setSandboxStartDelayForTests, shutdownRegexSandbox } = await import('../../src/eval/rules/regex-sandbox.js');

/** Past the five seconds the sandbox waits for its worker to start a match. */
const NOT_STARTED_MS = 5_100;
/** A tool schema with one pattern, which a probe on a quiet host passes in milliseconds. */
const LOOKUP = { name: 'lookup', inputSchema: { type: 'object', properties: { q: { type: 'string', pattern: '^[a-z]+$' } } } };
const TRACES = 4;

type Row = { ruleName: string; passed: boolean; skipped?: boolean; skipReason?: string; message?: string };
const vta = (rows: Row[] | undefined): Row | undefined => rows?.find((r) => r.ruleName === 'valid_tool_arguments');

let storage: InstanceType<typeof SqliteAdapter>;
let client: Client | undefined;

beforeEach(async () => {
  storage = new SqliteAdapter(':memory:');
  await storage.initialize();
  sandbox.answer = undefined;
  sandbox.running = undefined;
});

afterEach(async () => {
  vi.restoreAllMocks();
  __setSandboxStartDelayForTests(0);
  shutdownRegexSandbox();
  await client?.close();
  client = undefined;
  await storage.close();
});

describe('a request over many traces against a tool schema not compiled, while the sandbox starts no match', () => {
  it('reaches the sandbox once, and the next request on a quiet host checks the calls', async () => {
    const { mcpServer } = createIrisServer(defaultConfig, storage);
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    await mcpServer.connect(serverTransport);
    client = new Client({ name: 'schema-stall-one-wait', version: '0.1.0' });
    await client.connect(clientTransport);

    const traceIds: string[] = [];
    for (let n = 0; n < TRACES; n++) {
      const logged = await client.callTool({
        name: 'log_trace',
        arguments: {
          agent_name: 'runner',
          input: 'Find the record for the launch.',
          output: 'The record says the launch is on Tuesday, after the review.',
          run: 'stalled',
          timestamp: new Date(Date.UTC(2026, 0, 1) + n * 1_000).toISOString(),
          tools: [LOOKUP],
          tool_calls: [{ tool_name: 'lookup', input: { q: 'Ada 1' }, output: 'ok' }],
        },
      });
      traceIds.push(String((logged.structuredContent as { trace_id: string }).trace_id));
    }
    // The schema each trace's calls need, not compiled: as on a server that has not seen it since it started.
    resetSchemaCache();
    shutdownRegexSandbox();

    sandbox.reached = 0;
    __setSandboxStartDelayForTests(NOT_STARTED_MS);
    const started = performance.now();
    const res = (await client.callTool({ name: 'evaluate_runs', arguments: { run: 'stalled' } }, undefined, { timeout: 120_000 })) as { structuredContent: Record<string, unknown> };
    const tookMs = performance.now() - started;
    __setSandboxStartDelayForTests(0);

    expect(res.structuredContent.evaluated).toBe(TRACES);
    expect(sandbox.reached).toBe(1);
    // One wait, not one a trace.
    expect(tookMs).toBeLessThan(2 * NOT_STARTED_MS);
    const { results } = await storage.queryEvalResults(LOCAL_TENANT, { limit: 100 });
    const rescored = results.filter((r) => r.run_id !== 'stalled');
    expect(rescored).toHaveLength(TRACES);
    for (const r of rescored) expect(vta(r.rule_results as Row[])).toMatchObject({ skipped: true, skipReason: expect.stringMatching(/^no call could be checked/) });

    // On a quiet host the next request compiles the schema and checks the calls.
    const quiet = (await client.callTool({ name: 'evaluate_output', arguments: { trace_id: traceIds[0] } })) as unknown as { structuredContent: { rule_results: Row[] } };
    const row = vta(quiet.structuredContent.rule_results);
    expect(row?.skipped).toBeFalsy();
    expect(row).toMatchObject({ passed: false });
    expect(row?.message).toContain('lookup (/q pattern)');
  }, 60_000);
});

/** A match that ran at once and did not match: what a quiet host answers for an honest pattern, with no time to it. */
const RAN: Answer = { kind: 'match', matched: false, durationMs: 0, ranMs: 0 };
const tools = [{ name: 'find', inputSchema: { type: 'object', properties: { q: { type: 'string', pattern: '^[a-z]+$' } } } }];
const evaluateIn = (request: InstanceType<typeof import('../../src/eval/deadline.js').TimeAllowance>) =>
  validToolArguments.evaluate({ output: 'done', tools, toolCalls: [{ tool_name: 'find', input: { q: 'x' }, output: 'ok' }], schemaTime: schemaTimeForEvaluation(request) } as never);

describe("past the request's time, an evaluation's own milliseconds", () => {
  // The clock stands still while an evaluation runs, so that none of the twenty is the machine's to spend: which calls are made is what is held.
  it('do not start the matcher for a schema, and compile it while the matcher runs', () => {
    resetSchemaCache();
    sandbox.answer = RAN;
    // ajv's first compile, outside the milliseconds the row holds.
    expect(compileToolSchema({ type: 'object', properties: { warm: { type: 'string', pattern: '^w$' } } }).ok).toBe(true);
    const request = schemaTimeForRequest();
    request.charge(RUN_CHECKING_BUDGET_MS);
    vi.spyOn(performance, 'now').mockReturnValue(performance.now());

    sandbox.running = false;
    sandbox.reached = 0;
    const notStarted = evaluateIn(request);
    expect(sandbox.reached).toBe(0);
    expect(notStarted).toMatchObject({ skipped: true });
    expect(notStarted.skipReason).toContain('the time one request may spend on schemas and patterns, shared by everything it checks, was spent');
    // What the static checks refuse needs no matcher: it is refused, not left unchecked.
    expect(compileToolSchema({ type: 'object', properties: { q: { type: 'string', pattern: '(a+)+$' } } }, schemaTimeForEvaluation(request))).toEqual({
      ok: false,
      reason: 'a pattern in the inputSchema is exponential by star height: (a+)+$',
    });
    expect(sandbox.reached).toBe(0);

    sandbox.running = true;
    const checked = evaluateIn(request);
    expect(sandbox.reached).toBeGreaterThan(0);
    expect(checked.skipped).toBeFalsy();
    expect(checked).toMatchObject({ passed: true });
  });
});

describe('a probe whose match the sandbox did not run, answered at once', () => {
  it('is not asked again in the same evaluation, and the next evaluation asks again', () => {
    resetSchemaCache();
    sandbox.answer = { kind: 'error', ranMs: 0.1 };
    sandbox.running = true;
    // 500 ms of the request left: each turn is shorter than a schema's whole one, and a schema not compiled in its turn has another.
    const request = schemaTimeForRequest();
    request.charge(RUN_CHECKING_BUDGET_MS - 500);

    sandbox.reached = 0;
    const first = evaluateIn(request);
    expect(sandbox.reached).toBe(1);
    expect(first).toMatchObject({ skipped: true });
    // Not for want of time: the request's time is still there.
    expect(first.skipReason).toBe('no call could be checked: find (a pattern in the inputSchema was not probed: the sandbox did not run its match)');
    expect(request.undone).toBe(0);
    expect(request.countedLeftMs).toBeGreaterThan(400);

    // Nothing is kept of it: the next evaluation asks again, and, answered, checks the calls.
    sandbox.answer = RAN;
    expect(evaluateIn(request)).toMatchObject({ passed: true });
    expect(sandbox.reached).toBeGreaterThan(1);
  });
});
