/*
 * Two processes on one rules file, deploying one name at the same moment
 * (O2 and O3 of the second reader's v6). The other process stores its rule
 * while this one's deploy is making its checks: after the name was looked at,
 * before the file's lock is taken. The deploy reads the name again on what
 * the file then holds: with replace: false it is refused as any taken name
 * is, naming the other rule, and with replace: true it takes that rule's
 * place too, and says so. One rule of the name is left either way, in the
 * file and in the engine. Through deploy_rule and through the dashboard.
 *
 * The other process is a write of the rules file, which is all this one sees
 * of it, made when this deploy's own pattern probe reaches the sandbox.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Server } from 'node:http';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import type { IrisConfig } from '../../src/types/config.js';

/** Run once, when the next match reaches the sandbox. */
const during = vi.hoisted(() => ({ theChecks: undefined as (() => void) | undefined }));

vi.mock('../../src/eval/rules/regex-sandbox.js', async (importOriginal) => {
  const real = await importOriginal<typeof import('../../src/eval/rules/regex-sandbox.js')>();
  return {
    ...real,
    sandboxedRegexTest: (...args: Parameters<typeof real.sandboxedRegexTest>) => {
      const run = during.theChecks;
      during.theChecks = undefined;
      run?.();
      return real.sandboxedRegexTest(...args);
    },
  };
});

const { SqliteAdapter } = await import('../../src/storage/sqlite-adapter.js');
const { createIrisServer } = await import('../../src/server.js');
const { createDashboardServer } = await import('../../src/dashboard/server.js');
const { EvalEngine } = await import('../../src/eval/engine.js');
const { keepInStep } = await import('../../src/eval/shared-state.js');
const { createCustomRuleStore } = await import('../../src/custom-rule-store.js');
const { defaultConfig } = await import('../../src/config/defaults.js');
const { shutdownRegexSandbox } = await import('../../src/eval/rules/regex-sandbox.js');
const { LOCAL_TENANT } = await import('../../src/types/tenant.js');

const at = new Date().toISOString();
const stored = (id: string, pattern: string) => ({ id, name: 'shape', description: '', evalType: 'custom', severity: 'high', definition: { name: 'shape', type: 'regex_match', config: { pattern } }, enabled: true, createdAt: at, updatedAt: at, version: 1 });
const MINE = { type: 'regex_match', config: { pattern: '^mine$' } };

let dir: string;
let rulesPath: string;
let storage: InstanceType<typeof SqliteAdapter>;
let store: ReturnType<typeof createCustomRuleStore>;

beforeEach(async () => {
  dir = mkdtempSync(join(tmpdir(), 'iris-same-name-'));
  rulesPath = join(dir, 'custom-rules.json');
  storage = new SqliteAdapter(':memory:');
  await storage.initialize();
  store = createCustomRuleStore({ pathFor: () => rulesPath, auditPath: join(dir, 'audit.log') });
  during.theChecks = undefined;
});

afterEach(async () => {
  shutdownRegexSandbox();
  await storage.close();
  rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
});

const write = (rules: unknown[]): void => writeFileSync(rulesPath, JSON.stringify({ version: 1, rules }));
const inTheFile = (): string[] => (JSON.parse(readFileSync(rulesPath, 'utf8')) as { rules: Array<{ id: string }> }).rules.map((rule) => rule.id);

type Outcome = { engine: InstanceType<typeof EvalEngine>; rule?: { id: string }; replaced?: unknown; warning?: string; refused?: { duplicate: boolean; message: string } };

/** A deploy of `shape` through deploy_rule, as a client makes it. */
async function overMcp(replace: boolean): Promise<Outcome> {
  const iris = createIrisServer(defaultConfig, storage, store);
  keepInStep(iris.evalEngine, store, storage, LOCAL_TENANT, 0)();
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  await iris.mcpServer.connect(serverTransport);
  const client = new Client({ name: 'same-name', version: '0.1.0' });
  await client.connect(clientTransport);
  try {
    const r = (await client.callTool({ name: 'deploy_rule', arguments: { name: 'shape', eval_type: 'custom', severity: 'high', definition: MINE, replace } })) as { content: Array<{ type: string; text?: string }>; isError?: boolean };
    const body = JSON.parse(r.content[0]!.text!) as { rule: { id: string }; replaced?: unknown; warning?: string; error?: { code: string; message: string } };
    return { engine: iris.evalEngine, ...(r.isError ? { refused: { duplicate: body.error!.code === 'IRIS_DUPLICATE_RULE', message: body.error!.message } } : body) };
  } finally {
    await client.close();
  }
}

/** And through the dashboard. */
async function overDashboard(replace: boolean): Promise<Outcome> {
  const config: IrisConfig = { ...defaultConfig, dashboard: { ...defaultConfig.dashboard, port: 0 } };
  const engine = new EvalEngine(config.eval.defaultThreshold, config.eval.ruleThresholds, config.eval);
  keepInStep(engine, store, storage, LOCAL_TENANT, 0)();
  const quiet = { debug: () => {}, info: () => {}, warn: () => {}, error: () => {} };
  const server: Server = createDashboardServer(storage, config, quiet, { evalEngine: engine, customRuleStore: store }).start();
  await new Promise((r) => server.once('listening', r));
  try {
    const url = `http://127.0.0.1:${(server.address() as { port: number }).port}/api/v1/rules/custom`;
    const r = await fetch(url, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ name: 'shape', evalType: 'custom', severity: 'high', definition: MINE, replace }) });
    const body = (await r.json()) as { rule: { id: string }; replaced?: unknown; warning?: string; error?: string; existing?: unknown };
    if (r.status === 201) return { engine, ...body };
    expect(body.existing).toEqual([{ id: 'rule-other', evalType: 'custom', severity: 'high', enabled: true }]);
    return { engine, refused: { duplicate: r.status === 409, message: body.error! } };
  } finally {
    await new Promise((r) => server.close(r));
  }
}

describe.each([['deploy_rule', overMcp], ["the dashboard's deploy", overDashboard]] as const)('%s, while another process stores a rule of its name', (_, deploy) => {
  it('with replace: false is refused, naming that rule, which is left as it is', async () => {
    write([]);
    during.theChecks = () => write([stored('rule-other', '^other$')]);
    const { engine, refused } = await deploy(false);
    expect(refused?.duplicate).toBe(true);
    expect(refused?.message).toContain('A rule named "shape" is already deployed: rule-other (eval_type custom, severity high, enabled).');
    expect(refused?.message).toContain('Nothing was deployed.');
    expect(inTheFile()).toEqual(['rule-other']);
    expect(engine.deployedRuleIds()).toEqual([]);
  }, 30_000);

  it('with replace: true takes its place as well as that of the rule it found, and names both', async () => {
    write([stored('rule-old', '^old$')]);
    // Read first, so that the next match to reach the sandbox is the deploy's own probe and not this rule's.
    store.list(LOCAL_TENANT);
    during.theChecks = () => write([stored('rule-old', '^old$'), stored('rule-other', '^other$')]);
    const { engine, rule, replaced, warning } = await deploy(true);
    expect(replaced).toEqual([
      { id: 'rule-old', evalType: 'custom', severity: 'high' },
      { id: 'rule-other', evalType: 'custom', severity: 'high' },
    ]);
    expect(warning).toContain('Replaced 2 previously deployed rule(s) named "shape" (rule-old, rule-other)');
    expect(inTheFile()).toEqual([rule!.id]);
    expect(engine.deployedRuleIds()).toEqual([rule!.id]);
    const audited = readFileSync(join(dir, 'audit.log'), 'utf8').trim().split('\n').map((line) => JSON.parse(line) as { action: string; ruleId: string; details: { replaces?: string[] } });
    expect(audited.map((row) => [row.action, row.ruleId])).toEqual([['rule.delete', 'rule-old'], ['rule.delete', 'rule-other'], ['rule.deploy', rule!.id]]);
    expect(audited[2]!.details.replaces).toEqual(['rule-old', 'rule-other']);
  }, 30_000);
});
