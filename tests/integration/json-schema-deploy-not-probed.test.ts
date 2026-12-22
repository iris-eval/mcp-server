/**
 * A rule deployed while the sandbox could not probe its pattern, or a pattern
 * in its schema, its worker not started on a match in five seconds, is
 * refused as a deploy to send again, IRIS_REQUEST_TIME_SPENT with
 * retryable: true, and nothing is stored: a rule is stored only once its own
 * checks have run. Sent again on a quiet host, it is checked in full. Through
 * deploy_rule over a transport of its own and through the dashboard's deploy,
 * neither of which gives a deploy time of its own. The sandbox's test hook
 * makes its worker wait before it starts each match, the way a thread waits
 * on a host too busy to schedule it.
 */
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { Server } from 'node:http';
import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { SqliteAdapter } from '../../src/storage/sqlite-adapter.js';
import { createIrisServer } from '../../src/server.js';
import { createDashboardServer } from '../../src/dashboard/server.js';
import { EvalEngine } from '../../src/eval/engine.js';
import { createCustomRuleStore } from '../../src/custom-rule-store.js';
import { defaultConfig } from '../../src/config/defaults.js';
import { resetSchemaCache } from '../../src/eval/schema-validator.js';
import { __setSandboxStartDelayForTests, shutdownRegexSandbox } from '../../src/eval/rules/regex-sandbox.js';
import { errorEnvelopeSchema } from '../../src/tools/respond.js';
import { LOCAL_TENANT } from '../../src/types/tenant.js';
import type { IrisConfig } from '../../src/types/config.js';

type Result = { content?: unknown; isError?: boolean };
const text = (r: Result): string => (r.content as Array<{ type: string; text?: string }>).find((c) => c.type === 'text')!.text!;

/** Past the five seconds the sandbox waits for its worker to start a match: it gives the match up, and none of it runs. */
const NOT_STARTED_MS = 5_100;
/** A json_schema rule whose one pattern a probe on a quiet host passes in milliseconds. */
const SHAPE = { type: 'json_schema', config: { schema: { type: 'object', properties: { name: { type: 'string', pattern: '^[a-z]+$' } } } } };
/** A regex rule whose pattern a probe on a quiet host passes in milliseconds. */
const PASSES = { type: 'regex_match', config: { pattern: '^[a-z]+$' } };
/** One the probe refuses on a quiet host: superlinear, which the static check does not see. */
const SUPERLINEAR = { type: 'regex_match', config: { pattern: 'a*a*a*a*a*b' } };

async function whileNotStarted<T>(work: () => Promise<T>): Promise<T> {
  __setSandboxStartDelayForTests(NOT_STARTED_MS);
  try {
    return await work();
  } finally {
    __setSandboxStartDelayForTests(0);
  }
}

let dir: string;
let storage: SqliteAdapter;
let store: ReturnType<typeof createCustomRuleStore>;

beforeEach(async () => {
  dir = mkdtempSync(join(tmpdir(), 'iris-schema-deploy-'));
  storage = new SqliteAdapter(':memory:');
  await storage.initialize();
  store = createCustomRuleStore({ pathFor: () => join(dir, 'custom-rules.json'), auditPath: join(dir, 'audit.log') });
  resetSchemaCache();
});

afterEach(async () => {
  __setSandboxStartDelayForTests(0);
  shutdownRegexSandbox();
  await storage.close();
  rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
});

describe('a json_schema rule deployed while the sandbox could not probe its pattern', () => {
  it('deploy_rule answers IRIS_REQUEST_TIME_SPENT, retryable, and deploys it when it is sent again', async () => {
    const { mcpServer } = createIrisServer(defaultConfig, storage, store);
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    await mcpServer.connect(serverTransport);
    const client = new Client({ name: 'schema-deploy', version: '0.1.0' });
    await client.connect(clientTransport);
    try {
      const deploy = () => client.callTool({ name: 'deploy_rule', arguments: { name: 'shape', eval_type: 'custom', severity: 'high', definition: SHAPE } }) as Promise<Result>;
      const refused = await whileNotStarted(deploy);
      expect(refused.isError).toBe(true);
      const error = errorEnvelopeSchema.parse(JSON.parse(text(refused))).error;
      expect(error).toMatchObject({ code: 'IRIS_REQUEST_TIME_SPENT', retryable: true });
      expect(error.message).toContain('config.schema was not compiled: the host was too busy to start checking a pattern');
      expect(error.recovery[0]).toBe('The host was too busy to start the pattern matcher. Deploy it again.');
      expect(store.list(LOCAL_TENANT)).toEqual([]);

      const deployed = await deploy();
      expect(deployed.isError).toBeFalsy();
      expect(store.list(LOCAL_TENANT).map((rule) => rule.name)).toEqual(['shape']);
    } finally {
      await client.close();
    }
  }, 30_000);

  it("the dashboard's deploy answers 503 with IRIS_REQUEST_TIME_SPENT, and deploys it when it is sent again", async () => {
    const config: IrisConfig = { ...defaultConfig, dashboard: { ...defaultConfig.dashboard, port: 0 } };
    const evalEngine = new EvalEngine(config.eval.defaultThreshold, config.eval.ruleThresholds, config.eval);
    const quiet = { debug: () => {}, info: () => {}, warn: () => {}, error: () => {} };
    const server: Server = createDashboardServer(storage, config, quiet, { evalEngine, customRuleStore: store }).start();
    await new Promise((r) => server.once('listening', r));
    try {
      const url = `http://127.0.0.1:${(server.address() as { port: number }).port}/api/v1/rules/custom`;
      const deploy = () => fetch(url, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ name: 'shape', evalType: 'custom', severity: 'high', definition: SHAPE }) });
      const refused = await whileNotStarted(deploy);
      expect(refused.status).toBe(503);
      const body = (await refused.json()) as { error: string; code: string; retryable: boolean };
      expect(body).toMatchObject({ code: 'IRIS_REQUEST_TIME_SPENT', retryable: true });
      expect(body.error).toContain('config.schema was not compiled: the host was too busy to start checking a pattern');
      expect(store.list(LOCAL_TENANT)).toEqual([]);

      const deployed = await deploy();
      expect(deployed.status).toBe(201);
      expect(store.list(LOCAL_TENANT).map((rule) => rule.name)).toEqual(['shape']);
    } finally {
      await new Promise((r) => server.close(r));
    }
  }, 30_000);
});

describe('a regex rule deployed while the sandbox could not probe its pattern', () => {
  const rulesFile = () => join(dir, 'custom-rules.json');

  it('deploy_rule answers IRIS_REQUEST_TIME_SPENT, retryable, stores nothing, and checks it in full when it is sent again', async () => {
    const { mcpServer } = createIrisServer(defaultConfig, storage, store);
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    await mcpServer.connect(serverTransport);
    const client = new Client({ name: 'regex-deploy', version: '0.1.0' });
    await client.connect(clientTransport);
    try {
      const deploy = (name: string, definition: unknown) => client.callTool({ name: 'deploy_rule', arguments: { name, eval_type: 'custom', severity: 'high', definition } }) as Promise<Result>;
      const codeOf = (r: Result) => errorEnvelopeSchema.parse(JSON.parse(text(r))).error;
      for (const [name, definition] of [['plain', PASSES], ['slow', SUPERLINEAR]] as const) {
        const refused = await whileNotStarted(() => deploy(name, definition));
        expect(refused.isError).toBe(true);
        expect(codeOf(refused)).toMatchObject({ code: 'IRIS_REQUEST_TIME_SPENT', retryable: true });
        expect(codeOf(refused).message).toContain('Regex pattern not checked for backtracking: the host was too busy to start checking a pattern');
        expect(codeOf(refused).recovery[0]).toBe('The host was too busy to start the pattern matcher. Deploy it again.');
        expect(existsSync(rulesFile())).toBe(false);
      }
      // On a quiet host each is checked: the plain one is deployed, and the probe refuses the slow one.
      expect((await deploy('plain', PASSES)).isError).toBeFalsy();
      const slow = await deploy('slow', SUPERLINEAR);
      expect(codeOf(slow).code).toBe('IRIS_INVALID_RULE_CONFIG');
      expect(store.list(LOCAL_TENANT).map((rule) => rule.name)).toEqual(['plain']);
    } finally {
      await client.close();
    }
  }, 60_000);

  it("the dashboard's deploy answers 503 with IRIS_REQUEST_TIME_SPENT, stores nothing, and checks it in full when it is sent again", async () => {
    const config: IrisConfig = { ...defaultConfig, dashboard: { ...defaultConfig.dashboard, port: 0 } };
    const evalEngine = new EvalEngine(config.eval.defaultThreshold, config.eval.ruleThresholds, config.eval);
    const quiet = { debug: () => {}, info: () => {}, warn: () => {}, error: () => {} };
    const server: Server = createDashboardServer(storage, config, quiet, { evalEngine, customRuleStore: store }).start();
    await new Promise((r) => server.once('listening', r));
    try {
      const url = `http://127.0.0.1:${(server.address() as { port: number }).port}/api/v1/rules/custom`;
      const deploy = (name: string, definition: unknown) => fetch(url, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ name, evalType: 'custom', severity: 'high', definition }) });
      for (const [name, definition] of [['plain', PASSES], ['slow', SUPERLINEAR]] as const) {
        const refused = await whileNotStarted(() => deploy(name, definition));
        expect(refused.status).toBe(503);
        const body = (await refused.json()) as { error: string; code: string; retryable: boolean };
        expect(body).toMatchObject({ code: 'IRIS_REQUEST_TIME_SPENT', retryable: true });
        expect(body.error).toContain('Regex pattern not checked for backtracking: the host was too busy to start checking a pattern');
        expect(existsSync(rulesFile())).toBe(false);
      }
      expect((await deploy('plain', PASSES)).status).toBe(201);
      expect((await deploy('slow', SUPERLINEAR)).status).toBe(400);
      expect(store.list(LOCAL_TENANT).map((rule) => rule.name)).toEqual(['plain']);
      expect(evalEngine.hasRule(store.list(LOCAL_TENANT)[0]!.id)).toBe(true);
    } finally {
      await new Promise((r) => server.close(r));
    }
  }, 60_000);
});
