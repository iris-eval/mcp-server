/**
 * An entry in quarantine whose id an enforced rule also has. Iris never
 * writes such a file, and the loader takes one written by hand: an enforced
 * `rule-dup` named `other` and an entry in quarantine, `rule-dup` named
 * `shape`. A deploy of `shape` with replace: true takes the place of the
 * entry in quarantine only. The rule `other` stays stored and running under
 * its id, the entry leaves the file, and the audit row of the delete says it
 * was in quarantine. Through deploy_rule and through the dashboard's deploy.
 */
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { Server } from 'node:http';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { SqliteAdapter } from '../../src/storage/sqlite-adapter.js';
import { createIrisServer } from '../../src/server.js';
import { createDashboardServer } from '../../src/dashboard/server.js';
import { EvalEngine } from '../../src/eval/engine.js';
import { createCustomRule, ruleContentHash } from '../../src/eval/rules/custom.js';
import { createCustomRuleStore } from '../../src/custom-rule-store.js';
import { defaultConfig } from '../../src/config/defaults.js';
import { LOCAL_TENANT } from '../../src/types/tenant.js';
import type { IrisConfig } from '../../src/types/config.js';
import type { CustomRuleDefinition } from '../../src/types/eval.js';

const at = new Date().toISOString();
const OTHER_DEFINITION: CustomRuleDefinition = { name: 'other', type: 'regex_match', config: { pattern: '^other$' } };
const OTHER = { id: 'rule-dup', name: 'other', description: '', evalType: 'custom', severity: 'low', definition: OTHER_DEFINITION, enabled: true, createdAt: at, updatedAt: at, version: 1 };
/** Put in quarantine when the file is read: nested quantifiers. */
const SHAPE = { id: 'rule-dup', name: 'shape', description: '', evalType: 'custom', severity: 'high', definition: { name: 'shape', type: 'regex_match', config: { pattern: '(a+)+$' } }, enabled: true, createdAt: at, updatedAt: at, version: 1 };
const PASSES = { type: 'regex_match', config: { pattern: '^new$' } };

let dir: string;
let rulesPath: string;
let auditPath: string;
let storage: SqliteAdapter;
let store: ReturnType<typeof createCustomRuleStore>;

beforeEach(async () => {
  dir = mkdtempSync(join(tmpdir(), 'iris-replace-shared-id-'));
  rulesPath = join(dir, 'custom-rules.json');
  auditPath = join(dir, 'audit.log');
  writeFileSync(rulesPath, JSON.stringify({ version: 1, rules: [OTHER, SHAPE] }));
  storage = new SqliteAdapter(':memory:');
  await storage.initialize();
  store = createCustomRuleStore({ pathFor: () => rulesPath, auditPath });
  expect(store.list(LOCAL_TENANT).map((rule) => [rule.id, rule.name])).toEqual([['rule-dup', 'other']]);
  expect(store.quarantined(LOCAL_TENANT)).toEqual([SHAPE]);
});

afterEach(async () => {
  await storage.close();
  rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
});

/** As the server does at boot: each enabled stored rule registered with the engine under its id. */
function registerStored(engine: EvalEngine): void {
  for (const rule of store.enabledRules(LOCAL_TENANT)) engine.registerRule(rule.evalType, createCustomRule(rule.definition, rule.severity), rule.id);
}

/** `other` stored and running under its id; the entry in quarantine gone, its delete recorded as one; the new `shape` in its place. */
function expectOnlyTheEntryReplaced(engine: EvalEngine, answer: { rule: { id: string }; replaced: unknown }): void {
  const id = answer.rule.id;
  expect(answer.replaced).toEqual([{ id: 'rule-dup', evalType: 'custom', severity: 'high', quarantined: true }]);
  expect(store.list(LOCAL_TENANT).map((rule) => [rule.id, rule.name])).toEqual([
    ['rule-dup', 'other'],
    [id, 'shape'],
  ]);
  expect(store.quarantined(LOCAL_TENANT)).toEqual([]);
  expect((JSON.parse(readFileSync(rulesPath, 'utf8')) as { rules: Array<{ id: string; name: string }> }).rules.map((rule) => [rule.id, rule.name])).toEqual([
    ['rule-dup', 'other'],
    [id, 'shape'],
  ]);
  expect(engine.registeredAs('rule-dup')).toEqual({ evalType: 'custom', contentHash: ruleContentHash(OTHER_DEFINITION, 'low') });
  expect(engine.hasRule(id)).toBe(true);
  const rows = readFileSync(auditPath, 'utf8')
    .trim()
    .split('\n')
    .map((line) => JSON.parse(line) as { action: string; ruleId: string; ruleName: string; details: { quarantined?: boolean } });
  expect(rows.map((row) => [row.action, row.ruleId, row.ruleName, row.details.quarantined])).toEqual([
    ['rule.delete', 'rule-dup', 'shape', true],
    ['rule.deploy', id, 'shape', undefined],
  ]);
}

describe('deploy_rule with replace: true, beside a rule that has the id of an entry in quarantine', () => {
  let client: Client;
  let engine: EvalEngine;

  beforeEach(async () => {
    const iris = createIrisServer(defaultConfig, storage, store);
    engine = iris.evalEngine;
    registerStored(engine);
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    await iris.mcpServer.connect(serverTransport);
    client = new Client({ name: 'replace-shared-id', version: '0.1.0' });
    await client.connect(clientTransport);
  });

  afterEach(async () => {
    await client.close();
  });

  it('takes the place of the entry, and the rule stays stored and running', async () => {
    const r = (await client.callTool({ name: 'deploy_rule', arguments: { name: 'shape', eval_type: 'custom', severity: 'high', replace: true, definition: PASSES } })) as { content: Array<{ type: string; text?: string }>; isError?: boolean };
    expect(r.isError).toBeFalsy();
    expectOnlyTheEntryReplaced(engine, JSON.parse(r.content.find((c) => c.type === 'text')!.text!) as { rule: { id: string }; replaced: unknown });
  });
});

describe("the dashboard's deploy with replace: true, beside a rule that has the id of an entry in quarantine", () => {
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

  it('takes the place of the entry, and the rule stays stored and running', async () => {
    const r = await fetch(url, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ name: 'shape', evalType: 'custom', severity: 'high', replace: true, definition: PASSES }) });
    expect(r.status).toBe(201);
    expectOnlyTheEntryReplaced(engine, (await r.json()) as { rule: { id: string }; replaced: unknown });
  });
});
