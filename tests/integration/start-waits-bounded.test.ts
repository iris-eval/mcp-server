/*
 * A host that starts every match, but seconds late: each match ran, so what
 * one read of the rules, one deploy or one request waits for the sandbox's
 * worker to start its matches is held to the five seconds one match may wait
 * (eval/start-waits.ts). Past it no match is started: a read enforces the
 * rules it did not judge and judges them at the next one, a deploy is refused
 * as one to send again, and an evaluation or a rule's preview says the host
 * was too busy. On a
 * host a little slow, every honest pattern is matched. The sandbox's test
 * hook makes its worker wait before it starts each match, the way a thread
 * waits on a host too busy to schedule it.
 */
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { SqliteAdapter } from '../../src/storage/sqlite-adapter.js';
import { createIrisServer } from '../../src/server.js';
import { createDashboardServer } from '../../src/dashboard/server.js';
import { EvalEngine } from '../../src/eval/engine.js';
import { defaultConfig } from '../../src/config/defaults.js';
import { createCustomRuleStore } from '../../src/custom-rule-store.js';
import { keepInStep } from '../../src/eval/shared-state.js';
import { resetSchemaCache } from '../../src/eval/schema-validator.js';
import { __setSandboxStartDelayForTests, shutdownRegexSandbox } from '../../src/eval/rules/regex-sandbox.js';
import { LOCAL_TENANT } from '../../src/types/tenant.js';

/**
 * A second short of the five seconds after which the sandbox gives a match
 * up: a match on its own starts, with a second to spare for the boot of the
 * sandbox's worker and the lateness of a busy machine, which count among the
 * waits too. The match after it has less than this left to wait, and is not
 * started.
 */
const LATE_MS = 4_000;
/** One read, deploy or request waits five seconds in all, and does the rest of its work in much less than another. */
const ONE_WAIT_AND_THE_REST_MS = 8_000;
const HOST_TOO_BUSY = 'the host was too busy to start a match';

const at = new Date().toISOString();
const regexRule = (name: string, pattern: string) => ({ id: `rule-${name}`, name, description: '', evalType: 'custom', severity: 'high', definition: { name, type: 'regex_match', config: { pattern } }, enabled: true, createdAt: at, updatedAt: at, version: 1 });

type Row = { ruleName: string; passed: boolean; skipped?: boolean; skipReason?: string };
type Answer = { content: Array<{ type: string; text?: string }>; isError?: boolean; structuredContent?: Record<string, unknown> };

let dir: string;
let rulesPath: string;
let storage: SqliteAdapter;
let client: Client | undefined;

beforeEach(async () => {
  dir = mkdtempSync(join(tmpdir(), 'iris-start-waits-'));
  rulesPath = join(dir, 'custom-rules.json');
  storage = new SqliteAdapter(':memory:');
  await storage.initialize();
  resetSchemaCache();
});

afterEach(async () => {
  __setSandboxStartDelayForTests(0);
  shutdownRegexSandbox();
  await client?.close();
  client = undefined;
  await storage.close();
  rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
});

const storeOf = (rules: unknown[]) => {
  writeFileSync(rulesPath, JSON.stringify({ version: 1, rules }));
  return createCustomRuleStore({ pathFor: () => rulesPath, auditPath: join(dir, 'audit.log') });
};

/** A server over `store`, its engine kept in step with it as the server keeps it (index.ts), the rules read on a quiet host. */
async function boot(store: ReturnType<typeof createCustomRuleStore>): Promise<(name: string, args: Record<string, unknown>) => Promise<Answer>> {
  const { mcpServer, evalEngine } = createIrisServer(defaultConfig, storage, store);
  keepInStep(evalEngine, store, storage, LOCAL_TENANT, 0)();
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  await mcpServer.connect(serverTransport);
  client = new Client({ name: 'start-waits-bounded', version: '0.1.0' });
  await client.connect(clientTransport);
  return (name, args) => client!.callTool({ name, arguments: args }, undefined, { timeout: 300_000 }) as Promise<Answer>;
}

async function late<T>(ms: number, work: () => T | Promise<T>): Promise<{ result: T; tookMs: number }> {
  __setSandboxStartDelayForTests(ms);
  try {
    const started = performance.now();
    const result = await work();
    return { result, tookMs: performance.now() - started };
  } finally {
    __setSandboxStartDelayForTests(0);
  }
}

async function logRun(call: Awaited<ReturnType<typeof boot>>, run: string, traces: number): Promise<void> {
  for (let n = 0; n < traces; n++) {
    await call('log_trace', { agent_name: 'runner', input: 'When is the launch?', output: 'the launch is on tuesday', run, timestamp: new Date(Date.UTC(2026, 0, 1) + n * 1_000).toISOString() });
  }
}

/** What the rules named `of` answered on the traces a call rescored from `run`. */
async function rescored(run: string, of: readonly string[]): Promise<Row[]> {
  const { results } = await storage.queryEvalResults(LOCAL_TENANT, { limit: 100 });
  return results.filter((r) => r.run_id !== run).flatMap((r) => (r.rule_results as Row[]).filter((row) => of.includes(row.ruleName)));
}

describe('on a host that starts each match seconds late', () => {
  it('a read of twenty rules waits five seconds in all, enforces them, and judges them at the next read', async () => {
    const store = storeOf([...Array.from({ length: 19 }, (_, n) => regexRule(`r${n}`, `^honest${n}$`)), regexRule('r19', 'a*a*a*a*a*b')]);
    const { result, tookMs } = await late(LATE_MS, () => store.list(LOCAL_TENANT).length);
    expect(tookMs).toBeGreaterThanOrEqual(LATE_MS);
    expect(tookMs).toBeLessThan(ONE_WAIT_AND_THE_REST_MS);
    expect(result).toBe(20);
    expect(store.quarantined(LOCAL_TENANT)).toEqual([]);

    store.setEnabled(LOCAL_TENANT, 'rule-r0', false);
    expect(store.list(LOCAL_TENANT)).toHaveLength(19);
    expect((store.quarantined(LOCAL_TENANT) as Array<{ name: string }>).map((entry) => entry.name)).toEqual(['r19']);
  }, 60_000);

  it('a request over three traces under three rules waits five seconds in all, says the host was too busy, and the next request matches them', async () => {
    const names = ['launch', 'tuesday', 'the'];
    const call = await boot(storeOf(names.map((name) => regexRule(name, name))));
    await logRun(call, 'late', 3);
    const { result, tookMs } = await late(LATE_MS, () => call('evaluate_runs', { run: 'late' }));
    expect(result.structuredContent?.evaluated).toBe(3);
    expect(tookMs).toBeGreaterThanOrEqual(LATE_MS);
    expect(tookMs).toBeLessThan(ONE_WAIT_AND_THE_REST_MS);
    const rows = await rescored('late', names);
    expect(rows).toHaveLength(9);
    // The first match started, late; the others were not started, and none is said to have been out of time.
    expect(rows.filter((row) => row.passed && !row.skipped)).toHaveLength(1);
    const notStarted = rows.filter((row) => row.skipReason === `Regex evaluation skipped: ${HOST_TOO_BUSY}, so the pattern was not run. The rule did not judge this output; a gate that must fail closed should treat budgetExceeded skips as failures.`);
    expect(notStarted).toHaveLength(8);
    for (const row of notStarted) expect(row).toMatchObject({ skipped: true, skipClass: 'defeated', budgetExceeded: true, stoppedBy: 'start_waits' });
    expect(result.content[0]?.text).toContain('3 of the new verdicts were reached with schema or pattern checks left undone for want of time');
    expect(result.content[0]?.text).toContain("and the 5 s one request may wait for a busy host to start its patterns' matches");

    const again = (await call('evaluate_output', { output: 'the launch is on tuesday' })).structuredContent as { rule_results: Row[] };
    const judged = again.rule_results.filter((row) => names.includes(row.ruleName));
    expect(judged).toHaveLength(3);
    for (const row of judged) expect(row).toMatchObject({ passed: true });
  }, 60_000);

  it("a tool's schema and a json_schema rule in the same request say it too, with time left", async () => {
    const schema = { type: 'object', properties: { q: { type: 'string', pattern: '^[a-z]+$' } } };
    const call = await boot(storeOf([]));
    const { result, tookMs } = await late(LATE_MS, () =>
      call('evaluate_output', { output: '{"q":"x"}', eval_type: 'custom', custom_rules: [{ name: 'shape', type: 'json_schema', config: { schema } }, { name: 'after', type: 'regex_match', config: { pattern: 'q' } }] }),
    );
    expect(tookMs).toBeLessThan(ONE_WAIT_AND_THE_REST_MS);
    const rows = (result.structuredContent as { rule_results: Array<Row & { evidence?: unknown }> }).rule_results;
    expect(JSON.stringify(rows.find((row) => row.ruleName === 'shape'))).toContain(`a pattern in the rule's schema was not probed: ${HOST_TOO_BUSY}`);
    expect(rows.find((row) => row.ruleName === 'after')).toMatchObject({ skipped: true, skipReason: expect.stringContaining(HOST_TOO_BUSY) });
  }, 60_000);

  it("a rule's preview over a sample and stored outputs waits five seconds in all, from the check of its definition on", async () => {
    const dashboard = { ...defaultConfig, dashboard: { ...defaultConfig.dashboard, port: 0 } };
    const quiet = { debug: () => {}, info: () => {}, warn: () => {}, error: () => {} };
    const store = storeOf([]);
    const call = await boot(store);
    for (let n = 0; n < 3; n++) await call('log_trace', { agent_name: 'runner', input: 'When is the launch?', output: 'the launch is on tuesday' });
    const server = createDashboardServer(storage, dashboard, quiet as never, { evalEngine: new EvalEngine(), customRuleStore: store }).start();
    await new Promise((r) => server.once('listening', r));
    try {
      const url = `http://127.0.0.1:${(server.address() as { port: number }).port}/api/v1/rules/custom/preview`;
      const preview = async () => {
        const res = await fetch(url, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ definition: { type: 'regex_match', config: { pattern: 'launch' } }, sampleOutput: 'the launch is on tuesday' }) });
        return { status: res.status, body: (await res.json()) as Record<string, unknown> };
      };
      const { result, tookMs } = await late(LATE_MS, preview);
      expect(result.status).toBe(200);
      expect(tookMs).toBeGreaterThanOrEqual(LATE_MS);
      expect(tookMs).toBeLessThan(ONE_WAIT_AND_THE_REST_MS);
      expect(result.body.sample).toMatchObject({ skipped: true, skipReason: expect.stringContaining(HOST_TOO_BUSY) });
      expect((await preview()).body).toMatchObject({ sample: { skipped: false, passed: true }, wouldPass: 3, wouldSkip: 0 });
    } finally {
      await new Promise((r) => server.close(r));
    }
  }, 60_000);

  it.each([
    ['a pattern', { type: 'regex_match', config: { pattern: '^honest$' } }, 'Regex pattern not checked for backtracking'],
    ['a schema with a pattern', { type: 'json_schema', config: { schema: { type: 'object', properties: { q: { type: 'string', pattern: '^honest$' } } } } }, 'config.schema was not compiled'],
  ])('a deploy of %s waits five seconds in all, and is refused as one to send again', async (_, definition, what) => {
    const store = storeOf([]);
    const call = await boot(store);
    const deploy = () => call('deploy_rule', { name: 'honest', eval_type: 'custom', severity: 'high', definition });
    const { result, tookMs } = await late(LATE_MS, deploy);
    expect(tookMs).toBeGreaterThanOrEqual(LATE_MS);
    expect(tookMs).toBeLessThan(ONE_WAIT_AND_THE_REST_MS);
    expect((JSON.parse(result.content[0]!.text!) as { error: unknown }).error).toMatchObject({ code: 'IRIS_REQUEST_TIME_SPENT', retryable: true, message: expect.stringContaining(`${what}: the host was too busy to start checking a pattern. Deploy it again.`) });
    expect(store.list(LOCAL_TENANT)).toEqual([]);

    expect((await deploy()).isError).toBeFalsy();
    expect(store.list(LOCAL_TENANT).map((rule) => rule.name)).toEqual(['honest']);
  }, 60_000);
});

describe('on a host that starts each match 50 ms late', () => {
  it('every honest pattern of a request over four traces is matched', async () => {
    const names = ['launch', 'tuesday', 'the'];
    const call = await boot(storeOf(names.map((name) => regexRule(name, name))));
    await logRun(call, 'slow', 4);
    const { result, tookMs } = await late(50, () => call('evaluate_runs', { run: 'slow' }));
    expect(tookMs).toBeGreaterThanOrEqual(12 * 50);
    const rows = await rescored('slow', names);
    expect(rows).toHaveLength(12);
    for (const row of rows) expect(row).toMatchObject({ passed: true });
    expect(result.content[0]?.text).not.toContain('left undone');
  }, 60_000);
});
