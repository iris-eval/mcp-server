/**
 * A replace whose old rule the deploy's own read judges otherwise than the
 * read before it (K2). A regex rule `x` whose pattern the probe refuses on a
 * quiet host was read while the sandbox started no match: enforced, not
 * judged, and registered with the engine. A deploy of `x` with replace: true
 * on a quiet host reads the file again, and that read puts the old `x` in
 * quarantine. The deploy deletes it there: one rule of the name in the file,
 * none in quarantine, the old one out of the engine at once, and the answer
 * names what was deleted, as it was found. Through deploy_rule and through
 * the dashboard's deploy. And the case read first as K1: a json_schema rule
 * `j` read in that stall, then replaced on a quiet host, leaves one `j`.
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
import { deployedRulesInStep } from '../../src/eval/shared-state.js';
import { createCustomRuleStore } from '../../src/custom-rule-store.js';
import { defaultConfig } from '../../src/config/defaults.js';
import { __setSandboxStartDelayForTests, shutdownRegexSandbox } from '../../src/eval/rules/regex-sandbox.js';
import { LOCAL_TENANT } from '../../src/types/tenant.js';
import type { IrisConfig } from '../../src/types/config.js';

const at = new Date().toISOString();
/** A pattern the probe refuses on a quiet host. */
const X = { id: 'rule-x', name: 'x', description: '', evalType: 'custom', severity: 'high', definition: { name: 'x', type: 'regex_match', config: { pattern: 'a*a*a*a*a*b' } }, enabled: true, createdAt: at, updatedAt: at, version: 1 };
const PASSES = { type: 'regex_match', config: { pattern: '^x$' } };
/** A json_schema rule whose one pattern a probe on a quiet host passes. */
const J = { id: 'rule-j', name: 'j', description: '', evalType: 'custom', severity: 'high', definition: { name: 'j', type: 'json_schema', config: { schema: { type: 'object', properties: { name: { type: 'string', pattern: '^[a-z]+$' } } } } }, enabled: true, createdAt: at, updatedAt: at, version: 1 };
/** Past the five seconds the sandbox waits for its worker to start a match. */
const NOT_STARTED_MS = 5_100;

let dir: string;
let rulesPath: string;
let auditPath: string;
let storage: SqliteAdapter;
let store: ReturnType<typeof createCustomRuleStore>;

beforeEach(async () => {
  dir = mkdtempSync(join(tmpdir(), 'iris-replace-kind-'));
  rulesPath = join(dir, 'custom-rules.json');
  auditPath = join(dir, 'audit.log');
  writeFileSync(rulesPath, JSON.stringify({ version: 1, rules: [X] }));
  storage = new SqliteAdapter(':memory:');
  await storage.initialize();
  store = createCustomRuleStore({ pathFor: () => rulesPath, auditPath });
});

afterEach(async () => {
  __setSandboxStartDelayForTests(0);
  shutdownRegexSandbox();
  await storage.close();
  rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
});

/** The server booted, the file first read and the engine put in step with it, while the sandbox starts no match: `x` enforced, not judged, and registered. */
function bootInAStall<T>(boot: () => T, engineOf: (booted: T) => EvalEngine, id = 'rule-x'): T {
  __setSandboxStartDelayForTests(NOT_STARTED_MS);
  let booted: T;
  try {
    booted = boot();
    deployedRulesInStep(engineOf(booted), store, LOCAL_TENANT)();
  } finally {
    __setSandboxStartDelayForTests(0);
  }
  expect(store.list(LOCAL_TENANT).map((rule) => rule.id)).toEqual([id]);
  expect(engineOf(booted).hasRule(id)).toBe(true);
  return booted;
}

/** One `x`, the new one, in the file and the engine; the old one deleted from quarantine, where the deploy's read had put it. */
function expectReplaced(engine: EvalEngine, answer: { rule: { id: string }; replaced: unknown; warning?: string }): void {
  const id = answer.rule.id;
  expect(answer.replaced).toEqual([{ id: 'rule-x', evalType: 'custom', severity: 'high', quarantined: true }]);
  expect(answer.warning).toContain('rule-x, in quarantine');
  expect((JSON.parse(readFileSync(rulesPath, 'utf8')) as { rules: Array<{ id: string }> }).rules.map((rule) => rule.id)).toEqual([id]);
  expect(store.quarantined(LOCAL_TENANT)).toEqual([]);
  expect(engine.hasRule('rule-x')).toBe(false);
  expect(engine.hasRule(id)).toBe(true);
  const rows = readFileSync(auditPath, 'utf8')
    .trim()
    .split('\n')
    .map((line) => JSON.parse(line) as { action: string; ruleId: string; details: { quarantined?: boolean } });
  expect(rows.map((row) => [row.action, row.ruleId, row.details.quarantined])).toEqual([
    ['rule.delete', 'rule-x', true],
    ['rule.deploy', id, undefined],
  ]);
}

describe('a replace whose old rule the deploy reads into quarantine', () => {
  it('deploy_rule deletes it there, and answers so', async () => {
    const iris = bootInAStall(() => createIrisServer(defaultConfig, storage, store), (booted) => booted.evalEngine);
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    await iris.mcpServer.connect(serverTransport);
    const client = new Client({ name: 'replace-kind', version: '0.1.0' });
    await client.connect(clientTransport);
    try {
      const r = (await client.callTool({ name: 'deploy_rule', arguments: { name: 'x', eval_type: 'custom', severity: 'high', replace: true, definition: PASSES } })) as { content: Array<{ type: string; text?: string }>; isError?: boolean };
      expect(r.isError).toBeFalsy();
      expectReplaced(iris.evalEngine, JSON.parse(r.content.find((c) => c.type === 'text')!.text!) as { rule: { id: string }; replaced: unknown; warning?: string });
    } finally {
      await client.close();
    }
  }, 30_000);

  it("the dashboard's deploy deletes it there, and answers so", async () => {
    const config: IrisConfig = { ...defaultConfig, dashboard: { ...defaultConfig.dashboard, port: 0 } };
    const engine = bootInAStall(() => new EvalEngine(config.eval.defaultThreshold, config.eval.ruleThresholds, config.eval), (booted) => booted);
    const quiet = { debug: () => {}, info: () => {}, warn: () => {}, error: () => {} };
    const server: Server = createDashboardServer(storage, config, quiet, { evalEngine: engine, customRuleStore: store }).start();
    await new Promise((r) => server.once('listening', r));
    try {
      const url = `http://127.0.0.1:${(server.address() as { port: number }).port}/api/v1/rules/custom`;
      const r = await fetch(url, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ name: 'x', evalType: 'custom', severity: 'high', replace: true, definition: PASSES }) });
      expect(r.status).toBe(201);
      expectReplaced(engine, (await r.json()) as { rule: { id: string }; replaced: unknown; warning?: string });
    } finally {
      await new Promise((r) => server.close(r));
    }
  }, 30_000);

  it('a json_schema rule read in that stall, then replaced, leaves one rule of its name, in the file and the engine', async () => {
    writeFileSync(rulesPath, JSON.stringify({ version: 1, rules: [J] }));
    const iris = bootInAStall(() => createIrisServer(defaultConfig, storage, store), (booted) => booted.evalEngine, 'rule-j');
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    await iris.mcpServer.connect(serverTransport);
    const client = new Client({ name: 'replace-kind-j', version: '0.1.0' });
    await client.connect(clientTransport);
    try {
      const r = (await client.callTool({ name: 'deploy_rule', arguments: { name: 'j', eval_type: 'custom', severity: 'high', replace: true, definition: { type: 'json_schema', config: J.definition.config } } })) as { content: Array<{ type: string; text?: string }>; isError?: boolean };
      expect(r.isError).toBeFalsy();
      const answer = JSON.parse(r.content.find((c) => c.type === 'text')!.text!) as { rule: { id: string }; replaced: unknown };
      expect(answer.replaced).toEqual([{ id: 'rule-j', evalType: 'custom', severity: 'high' }]);
      expect(store.list(LOCAL_TENANT).map((rule) => rule.id)).toEqual([answer.rule.id]);
      expect(store.quarantined(LOCAL_TENANT)).toEqual([]);
      expect(iris.evalEngine.hasRule('rule-j')).toBe(false);
      expect(iris.evalEngine.hasRule(answer.rule.id)).toBe(true);
    } finally {
      await client.close();
    }
  }, 30_000);
});
