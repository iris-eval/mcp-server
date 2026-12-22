/**
 * A rule in quarantine keeps its name. It is stored but does not run, because
 * this version refused its stored definition when it read the file, and a
 * later read that passes it (at a restart, say) runs it. So a deploy under its
 * name is refused as for a deployed rule, naming it; replace: true deletes it
 * with the rest of the name; and delete_rule, like the dashboard's delete,
 * removes it by its id. The entry is put in quarantine as one comes to be in
 * a user's file: written there with a definition this version refuses.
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
import { createCustomRuleStore } from '../../src/custom-rule-store.js';
import { defaultConfig } from '../../src/config/defaults.js';
import { errorEnvelopeSchema } from '../../src/tools/respond.js';
import { LOCAL_TENANT } from '../../src/types/tenant.js';
import type { IrisConfig } from '../../src/types/config.js';

type Result = { content?: unknown; isError?: boolean };
const text = (r: Result): string => (r.content as Array<{ type: string; text?: string }>).find((c) => c.type === 'text')!.text!;

const at = new Date().toISOString();
/** A rule named "shape" whose pattern this version refuses on sight (nested quantifiers): read, it goes into quarantine. */
const QUARANTINED = {
  id: 'rule-q1',
  name: 'shape',
  description: '',
  evalType: 'custom',
  severity: 'high',
  definition: { name: 'shape', type: 'regex_match', config: { pattern: '(a+)+$' } },
  enabled: true,
  createdAt: at,
  updatedAt: at,
  version: 1,
};
const SHAPE = { type: 'regex_match', config: { pattern: '^shape$' } };

let dir: string;
let rulesPath: string;
let auditPath: string;
let storage: SqliteAdapter;
let store: ReturnType<typeof createCustomRuleStore>;

beforeEach(async () => {
  dir = mkdtempSync(join(tmpdir(), 'iris-quarantined-name-'));
  rulesPath = join(dir, 'custom-rules.json');
  auditPath = join(dir, 'audit.log');
  writeFileSync(rulesPath, JSON.stringify({ version: 1, rules: [QUARANTINED] }));
  storage = new SqliteAdapter(':memory:');
  await storage.initialize();
  store = createCustomRuleStore({ pathFor: () => rulesPath, auditPath });
  expect(store.list(LOCAL_TENANT)).toEqual([]);
  expect(store.quarantined(LOCAL_TENANT)).toEqual([QUARANTINED]);
});

afterEach(async () => {
  await storage.close();
  rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
});

const storedIds = (): string[] => (JSON.parse(readFileSync(rulesPath, 'utf8')) as { rules: Array<{ id: string }> }).rules.map((r) => r.id);
const lastAudit = (): Record<string, unknown> => JSON.parse(readFileSync(auditPath, 'utf8').trim().split('\n').at(-1)!) as Record<string, unknown>;

describe('deploy_rule and delete_rule, with a rule of the name in quarantine', () => {
  let client: Client;

  beforeEach(async () => {
    const { mcpServer } = createIrisServer(defaultConfig, storage, store);
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    await mcpServer.connect(serverTransport);
    client = new Client({ name: 'quarantined-name', version: '0.1.0' });
    await client.connect(clientTransport);
  });

  afterEach(async () => {
    await client.close();
  });

  const deploy = (extra: Record<string, unknown> = {}) => client.callTool({ name: 'deploy_rule', arguments: { name: 'shape', eval_type: 'custom', severity: 'high', definition: SHAPE, ...extra } }) as Promise<Result>;

  it('a deploy under its name is refused with IRIS_DUPLICATE_RULE, naming it and how to replace it, and nothing is deployed', async () => {
    const r = await deploy();
    expect(r.isError).toBe(true);
    const error = errorEnvelopeSchema.parse(JSON.parse(text(r))).error;
    expect(error.code).toBe('IRIS_DUPLICATE_RULE');
    expect(error.message).toContain('A rule named "shape" is already stored: rule-q1 (in quarantine).');
    expect(error.message).toContain('Pass replace: true to delete every rule of this name, those in quarantine too, and deploy this one in its place; call delete_rule with rule_id rule-q1 first');
    expect(store.list(LOCAL_TENANT)).toEqual([]);
    expect(storedIds()).toEqual(['rule-q1']);
  });

  it('delete_rule deletes it by its id, with an audit row, and the name is free again', async () => {
    const deleted = JSON.parse(text((await client.callTool({ name: 'delete_rule', arguments: { rule_id: 'rule-q1' } })) as Result)) as { deleted: boolean };
    expect(deleted.deleted).toBe(true);
    expect(store.quarantined(LOCAL_TENANT)).toEqual([]);
    expect(storedIds()).toEqual([]);
    expect(lastAudit()).toMatchObject({ action: 'rule.delete', user: 'mcp', ruleId: 'rule-q1', ruleName: 'shape', details: { quarantined: true, severity: 'high' } });
    // Deleted once: a second delete finds nothing.
    expect((JSON.parse(text((await client.callTool({ name: 'delete_rule', arguments: { rule_id: 'rule-q1' } })) as Result)) as { deleted: boolean }).deleted).toBe(false);

    const r = await deploy();
    expect(r.isError).toBeFalsy();
    expect(store.list(LOCAL_TENANT).map((rule) => rule.name)).toEqual(['shape']);
  });

  it('replace: true deletes it and deploys the rule in its place, the one rule of the name from then on', async () => {
    const r = await deploy({ replace: true });
    expect(r.isError).toBeFalsy();
    const answer = JSON.parse(text(r)) as { rule: { id: string }; replaced: Array<{ id: string; quarantined?: boolean }>; warning: string };
    expect(answer.replaced).toEqual([expect.objectContaining({ id: 'rule-q1', quarantined: true })]);
    expect(answer.warning).toContain('(rule-q1, in quarantine); none of them runs');
    expect(store.quarantined(LOCAL_TENANT)).toEqual([]);
    expect(storedIds()).toEqual([answer.rule.id]);
    // A later read finds one rule of the name.
    writeFileSync(rulesPath, readFileSync(rulesPath, 'utf8'));
    expect(store.list(LOCAL_TENANT).map((rule) => rule.id)).toEqual([answer.rule.id]);
  });
});

describe("the dashboard's deploy and delete, with a rule of the name in quarantine", () => {
  let server: Server;
  let base: string;

  beforeEach(async () => {
    const config: IrisConfig = { ...defaultConfig, dashboard: { ...defaultConfig.dashboard, port: 0 } };
    const evalEngine = new EvalEngine(config.eval.defaultThreshold, config.eval.ruleThresholds, config.eval);
    const quiet = { debug: () => {}, info: () => {}, warn: () => {}, error: () => {} };
    server = createDashboardServer(storage, config, quiet, { evalEngine, customRuleStore: store }).start();
    await new Promise((r) => server.once('listening', r));
    base = `http://127.0.0.1:${(server.address() as { port: number }).port}/api/v1/rules/custom`;
  });

  afterEach(async () => {
    await new Promise((r) => server.close(r));
  });

  it('a deploy under its name is answered 409, naming it, and DELETE deletes it by its id', async () => {
    const refused = await fetch(base, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ name: 'shape', evalType: 'custom', severity: 'high', definition: SHAPE }) });
    expect(refused.status).toBe(409);
    const body = (await refused.json()) as { error: string; existing: unknown[]; quarantined: Array<{ id: string }> };
    expect(body.error).toContain('rule-q1 (in quarantine)');
    expect(body.existing).toEqual([]);
    expect(body.quarantined).toEqual([{ id: 'rule-q1' }]);
    expect(storedIds()).toEqual(['rule-q1']);

    expect((await fetch(`${base}/rule-q1`, { method: 'DELETE' })).status).toBe(204);
    expect(store.quarantined(LOCAL_TENANT)).toEqual([]);
    expect(storedIds()).toEqual([]);
    expect(lastAudit()).toMatchObject({ action: 'rule.delete', ruleId: 'rule-q1', details: { quarantined: true } });
    expect((await fetch(`${base}/rule-q1`, { method: 'DELETE' })).status).toBe(404);
  });
});
