/**
 * A deploy with replace: true takes the place of the rules of its name only
 * once it has passed its checks: the store deletes them in the deploy's own
 * change. One refused on sight, for its definition, or for time, the sandbox
 * not starting a match of its schema's pattern in five seconds, leaves them
 * as they were: the enforced rule stored and in the engine, the entry in
 * quarantine in the file, nothing written to the audit log. One that passes
 * leaves one rule of the name. Through deploy_rule and through the
 * dashboard's deploy, over a file that holds an enforced rule of the name and
 * an entry in quarantine of it.
 */
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { Server } from 'node:http';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { SqliteAdapter } from '../../src/storage/sqlite-adapter.js';
import { createIrisServer } from '../../src/server.js';
import { createDashboardServer } from '../../src/dashboard/server.js';
import { EvalEngine } from '../../src/eval/engine.js';
import { createCustomRule } from '../../src/eval/rules/custom.js';
import { createCustomRuleStore } from '../../src/custom-rule-store.js';
import { defaultConfig } from '../../src/config/defaults.js';
import { resetSchemaCache } from '../../src/eval/schema-validator.js';
import { __setSandboxStartDelayForTests, shutdownRegexSandbox } from '../../src/eval/rules/regex-sandbox.js';
import { errorEnvelopeSchema } from '../../src/tools/respond.js';
import { LOCAL_TENANT } from '../../src/types/tenant.js';
import type { IrisConfig } from '../../src/types/config.js';

type Result = { content?: unknown; isError?: boolean };
const text = (r: Result): string => (r.content as Array<{ type: string; text?: string }>).find((c) => c.type === 'text')!.text!;

const at = new Date().toISOString();
const stored = (id: string, pattern: string) => ({ id, name: 'shape', description: '', evalType: 'custom', severity: 'high', definition: { name: 'shape', type: 'regex_match', config: { pattern } }, enabled: true, createdAt: at, updatedAt: at, version: 1 });
/** Enforced: an ordinary pattern. */
const ENFORCED = stored('rule-old', '^old$');
/** Put in quarantine when the file is read: nested quantifiers, refused on sight. */
const QUARANTINED = stored('rule-q1', '(a+)+$');

const REFUSED_ON_SIGHT = { type: 'regex_match', config: { pattern: '(a+)+$' } };
/** A schema with a pattern: while the sandbox starts no match, its deploy is refused for time. */
const REFUSED_FOR_TIME = { type: 'json_schema', config: { schema: { type: 'object', properties: { name: { type: 'string', pattern: '^[a-z]+$' } } } } };
const PASSES = { type: 'regex_match', config: { pattern: '^new$' } };
/** Past the five seconds the sandbox waits for its worker to start a match. */
const NOT_STARTED_MS = 5_100;

let dir: string;
let rulesPath: string;
let auditPath: string;
let storage: SqliteAdapter;
let store: ReturnType<typeof createCustomRuleStore>;

beforeEach(async () => {
  dir = mkdtempSync(join(tmpdir(), 'iris-replace-after-checks-'));
  rulesPath = join(dir, 'custom-rules.json');
  auditPath = join(dir, 'audit.log');
  writeFileSync(rulesPath, JSON.stringify({ version: 1, rules: [ENFORCED, QUARANTINED] }));
  storage = new SqliteAdapter(':memory:');
  await storage.initialize();
  store = createCustomRuleStore({ pathFor: () => rulesPath, auditPath });
  expect(store.list(LOCAL_TENANT).map((rule) => rule.id)).toEqual(['rule-old']);
  expect(store.quarantined(LOCAL_TENANT)).toEqual([QUARANTINED]);
  resetSchemaCache();
});

afterEach(async () => {
  __setSandboxStartDelayForTests(0);
  shutdownRegexSandbox();
  await storage.close();
  rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
});

/** As the server does at boot: each enabled stored rule registered with the engine under its id. */
function registerStored(engine: EvalEngine): void {
  for (const rule of store.enabledRules(LOCAL_TENANT)) engine.registerRule(rule.evalType, createCustomRule(rule.definition, rule.severity), rule.id);
}

async function whileNotStarted<T>(work: () => Promise<T>): Promise<T> {
  __setSandboxStartDelayForTests(NOT_STARTED_MS);
  try {
    return await work();
  } finally {
    __setSandboxStartDelayForTests(0);
  }
}

const audited = (): Array<[string, string]> =>
  existsSync(auditPath) ? readFileSync(auditPath, 'utf8').trim().split('\n').map((line) => JSON.parse(line) as { action: string; ruleId: string }).map((row) => [row.action, row.ruleId]) : [];

/** The file, the store, the engine and the audit log, as they were before the refused replace. */
function expectAsItWas(engine: EvalEngine, file: string): void {
  expect(readFileSync(rulesPath, 'utf8')).toBe(file);
  expect(store.list(LOCAL_TENANT).map((rule) => rule.id)).toEqual(['rule-old']);
  expect(store.quarantined(LOCAL_TENANT)).toEqual([QUARANTINED]);
  expect(engine.hasRule('rule-old')).toBe(true);
  expect(audited()).toEqual([]);
}

/** One rule of the name, the new one, in the store and the engine; the two it replaced gone, each with its audit row. */
function expectReplaced(engine: EvalEngine, answer: { rule: { id: string }; replaced: unknown }): void {
  const id = answer.rule.id;
  expect(answer.replaced).toEqual([
    { id: 'rule-old', evalType: 'custom', severity: 'high' },
    { id: 'rule-q1', evalType: 'custom', severity: 'high', quarantined: true },
  ]);
  expect(store.list(LOCAL_TENANT).map((rule) => rule.id)).toEqual([id]);
  expect(store.quarantined(LOCAL_TENANT)).toEqual([]);
  expect((JSON.parse(readFileSync(rulesPath, 'utf8')) as { rules: Array<{ id: string }> }).rules.map((rule) => rule.id)).toEqual([id]);
  expect(engine.hasRule('rule-old')).toBe(false);
  expect(engine.hasRule(id)).toBe(true);
  expect(audited()).toEqual([
    ['rule.delete', 'rule-old'],
    ['rule.delete', 'rule-q1'],
    ['rule.deploy', id],
  ]);
}

describe('deploy_rule with replace: true', () => {
  let client: Client;
  let engine: EvalEngine;

  beforeEach(async () => {
    const iris = createIrisServer(defaultConfig, storage, store);
    engine = iris.evalEngine;
    registerStored(engine);
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    await iris.mcpServer.connect(serverTransport);
    client = new Client({ name: 'replace-after-checks', version: '0.1.0' });
    await client.connect(clientTransport);
  });

  afterEach(async () => {
    await client.close();
  });

  const deploy = (definition: unknown) => client.callTool({ name: 'deploy_rule', arguments: { name: 'shape', eval_type: 'custom', severity: 'high', replace: true, definition } }) as Promise<Result>;
  const codeOf = (r: Result): string => errorEnvelopeSchema.parse(JSON.parse(text(r))).error.code;

  it('refused on sight, leaves the rules of its name as they were', async () => {
    const file = readFileSync(rulesPath, 'utf8');
    const r = await deploy(REFUSED_ON_SIGHT);
    expect(r.isError).toBe(true);
    expect(codeOf(r)).toBe('IRIS_INVALID_RULE_CONFIG');
    expectAsItWas(engine, file);
  });

  it('refused for time, leaves them as they were', async () => {
    const file = readFileSync(rulesPath, 'utf8');
    const r = await whileNotStarted(() => deploy(REFUSED_FOR_TIME));
    expect(r.isError).toBe(true);
    expect(codeOf(r)).toBe('IRIS_REQUEST_TIME_SPENT');
    expectAsItWas(engine, file);
  }, 30_000);

  it('that passes, takes their place: one rule of the name, out of the engine and in again', async () => {
    const r = await deploy(PASSES);
    expect(r.isError).toBeFalsy();
    expectReplaced(engine, JSON.parse(text(r)) as { rule: { id: string }; replaced: unknown });
  });
});

describe("the dashboard's deploy with replace: true", () => {
  let server: Server;
  let url: string;
  let engine: EvalEngine;

  beforeEach(async () => {
    const config: IrisConfig = { ...defaultConfig, dashboard: { ...defaultConfig.dashboard, port: 0 } };
    engine = new EvalEngine(config.eval.defaultThreshold, config.eval.ruleThresholds, config.eval);
    registerStored(engine);
    const quiet = { debug: () => {}, info: () => {}, warn: () => {}, error: () => {} };
    server = createDashboardServer(storage, config, quiet, { evalEngine: engine, customRuleStore: store }).start();
    await new Promise((r) => server.once('listening', r));
    url = `http://127.0.0.1:${(server.address() as { port: number }).port}/api/v1/rules/custom`;
  });

  afterEach(async () => {
    await new Promise((r) => server.close(r));
  });

  const deploy = (definition: unknown) => fetch(url, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ name: 'shape', evalType: 'custom', severity: 'high', replace: true, definition }) });

  it('refused on sight, answers 400 and leaves the rules of its name as they were', async () => {
    const file = readFileSync(rulesPath, 'utf8');
    expect((await deploy(REFUSED_ON_SIGHT)).status).toBe(400);
    expectAsItWas(engine, file);
  });

  it('refused for time, answers 503 and leaves them as they were', async () => {
    const file = readFileSync(rulesPath, 'utf8');
    expect((await whileNotStarted(() => deploy(REFUSED_FOR_TIME))).status).toBe(503);
    expectAsItWas(engine, file);
  }, 30_000);

  it('that passes, answers 201 and takes their place: one rule of the name, out of the engine and in again', async () => {
    const r = await deploy(PASSES);
    expect(r.status).toBe(201);
    expectReplaced(engine, (await r.json()) as { rule: { id: string }; replaced: unknown });
  });
});
