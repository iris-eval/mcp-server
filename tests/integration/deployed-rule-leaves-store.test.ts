/**
 * A rule deployed through this server, registered with its engine by the
 * deploy itself, that leaves the store before the server's next look at the
 * file: another process deletes it or switches it off, or its next read puts
 * it in quarantine. It stops firing at the next evaluation, as a rule read
 * from the file does. The engine is kept in step with the store as the
 * server keeps it, by a look before each evaluation (keepInStep).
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
import { keepInStep } from '../../src/eval/shared-state.js';
import { createCustomRuleStore } from '../../src/custom-rule-store.js';
import { defaultConfig } from '../../src/config/defaults.js';
import { LOCAL_TENANT } from '../../src/types/tenant.js';
import type { IrisConfig } from '../../src/types/config.js';

const NO_COMPETITOR = { type: 'regex_no_match', config: { pattern: 'Acme' } };
const OUTPUT = 'We recommend Acme.';

let dir: string;
let rulesPath: string;
let auditPath: string;
let storage: SqliteAdapter;
let store: ReturnType<typeof createCustomRuleStore>;
/** Another server process on the same data folder. */
let other: ReturnType<typeof createCustomRuleStore>;

beforeEach(async () => {
  dir = mkdtempSync(join(tmpdir(), 'iris-deployed-leaves-'));
  rulesPath = join(dir, 'custom-rules.json');
  auditPath = join(dir, 'audit.log');
  storage = new SqliteAdapter(':memory:');
  await storage.initialize();
  store = createCustomRuleStore({ pathFor: () => rulesPath, auditPath });
  other = createCustomRuleStore({ pathFor: () => rulesPath, auditPath });
});

afterEach(async () => {
  await storage.close();
  rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
});

type Result = { content: Array<{ type: string; text?: string }>; structuredContent?: { rule_results: Array<{ ruleName: string }> }; isError?: boolean };

async function overMcp(): Promise<{ client: Client; engine: EvalEngine; deploy: () => Promise<string>; ran: () => Promise<string[]> }> {
  const iris = createIrisServer(defaultConfig, storage, store);
  // As the server starts: the engine put in step with the file, then looked at before each evaluation.
  keepInStep(iris.evalEngine, store, storage, LOCAL_TENANT, 0)();
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  await iris.mcpServer.connect(serverTransport);
  const client = new Client({ name: 'deployed-leaves', version: '0.1.0' });
  await client.connect(clientTransport);
  const deploy = async (): Promise<string> => {
    const r = (await client.callTool({ name: 'deploy_rule', arguments: { name: 'no-competitor', eval_type: 'custom', severity: 'high', definition: NO_COMPETITOR } })) as Result;
    expect(r.isError).toBeFalsy();
    return (JSON.parse(r.content.find((c) => c.type === 'text')!.text!) as { rule: { id: string } }).rule.id;
  };
  const ran = async (): Promise<string[]> => {
    const r = (await client.callTool({ name: 'evaluate_output', arguments: { output: OUTPUT, eval_type: 'custom' } })) as Result;
    return r.structuredContent!.rule_results.map((row) => row.ruleName).filter((name) => name === 'no-competitor');
  };
  return { client, engine: iris.evalEngine, deploy, ran };
}

describe('a rule deploy_rule registered, that leaves the store before the next look', () => {
  it('deleted by another process, stops firing at the next evaluation', async () => {
    const { client, engine, deploy, ran } = await overMcp();
    try {
      const id = await deploy();
      expect(engine.hasRule(id)).toBe(true);
      expect(other.delete(LOCAL_TENANT, id)).toBe(true);
      expect(await ran()).toEqual([]);
      expect(engine.hasRule(id)).toBe(false);
    } finally {
      await client.close();
    }
  }, 30_000);

  it('rewritten by another process into one its next read puts in quarantine, stops firing there', async () => {
    const { client, engine, deploy, ran } = await overMcp();
    try {
      const id = await deploy();
      // Written by another process under the same id, with nested quantifiers.
      const file = JSON.parse(readFileSync(rulesPath, 'utf8')) as { rules: Array<{ id: string; definition: { config: { pattern: string } } }> };
      file.rules.find((r) => r.id === id)!.definition.config.pattern = '(a+)+$';
      writeFileSync(rulesPath, JSON.stringify(file));
      expect(await ran()).toEqual([]);
      expect(engine.hasRule(id)).toBe(false);
      expect(store.quarantined(LOCAL_TENANT).map((entry) => (entry as { id: string }).id)).toEqual([id]);
    } finally {
      await client.close();
    }
  }, 30_000);

  it('with a look between the deploy and the delete, stops firing too', async () => {
    const { client, engine, deploy, ran } = await overMcp();
    try {
      const id = await deploy();
      expect(await ran()).toEqual(['no-competitor']);
      other.delete(LOCAL_TENANT, id);
      expect(await ran()).toEqual([]);
      expect(engine.hasRule(id)).toBe(false);
    } finally {
      await client.close();
    }
  }, 30_000);
});

describe("a rule the dashboard's deploy registered, switched off by another process", () => {
  it('stops firing at the next evaluation', async () => {
    const config: IrisConfig = { ...defaultConfig, dashboard: { ...defaultConfig.dashboard, port: 0 } };
    const engine = new EvalEngine(config.eval.defaultThreshold, config.eval.ruleThresholds, config.eval);
    keepInStep(engine, store, storage, LOCAL_TENANT, 0)();
    const quiet = { debug: () => {}, info: () => {}, warn: () => {}, error: () => {} };
    const server: Server = createDashboardServer(storage, config, quiet, { evalEngine: engine, customRuleStore: store }).start();
    await new Promise((r) => server.once('listening', r));
    try {
      const url = `http://127.0.0.1:${(server.address() as { port: number }).port}/api/v1/rules/custom`;
      const r = await fetch(url, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ name: 'no-competitor', evalType: 'custom', severity: 'high', definition: NO_COMPETITOR }) });
      expect(r.status).toBe(201);
      const { rule } = (await r.json()) as { rule: { id: string } };
      other.setEnabled(LOCAL_TENANT, rule.id, false);
      const judged = await engine.evaluate('custom', { output: OUTPUT });
      expect(judged.rule_results.map((row) => row.ruleName)).not.toContain('no-competitor');
      expect(engine.hasRule(rule.id)).toBe(false);
    } finally {
      await new Promise((r) => server.close(r));
    }
  }, 30_000);
});
