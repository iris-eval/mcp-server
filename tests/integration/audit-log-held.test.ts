/*
 * A change sent while another Iris process holds the audit log's lock:
 * delete_trace and deploy_rule over MCP, and a rule deployed on the
 * dashboard. Every write to the log takes the lock (custom-rule-store.ts,
 * appendAuditLines), and a change is made only once its entry is written,
 * so a change whose entry waits out its time for the lock is refused as a
 * busy store, to be sent again: IRIS_STORAGE_ERROR with `retryable: true`,
 * and nothing written. The trace stays, and so do the rules.
 *
 * The lock is held as a process holds it (tests/helpers/held-rules-file.ts,
 * whose lock is the file's path and `.lock`): by a second process for the
 * deletion, by a second handle for the others.
 */
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { Server } from 'node:http';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { createCustomRuleStore, type CustomRuleStore } from '../../src/custom-rule-store.js';
import { createIrisServer } from '../../src/server.js';
import { createDashboardServer } from '../../src/dashboard/server.js';
import { EvalEngine } from '../../src/eval/engine.js';
import { defaultConfig } from '../../src/config/defaults.js';
import { SqliteAdapter } from '../../src/storage/sqlite-adapter.js';
import { errorEnvelopeSchema } from '../../src/tools/respond.js';
import { LOCAL_TENANT } from '../../src/types/tenant.js';
import type { IrisConfig } from '../../src/types/config.js';
import { filesNow, holdFromAnotherProcess, holdHere } from '../helpers/held-rules-file.js';
import { textOf, type ToolResult } from '../helpers/mcp-results.js';
import { unfenced } from '../helpers/fence.js';

const TRACE_ID = 'd'.repeat(32);

let dir: string;
let rulesPath: string;
let auditPath: string;
let storage: SqliteAdapter;
let store: CustomRuleStore;

beforeEach(async () => {
  dir = mkdtempSync(join(tmpdir(), 'iris-held-audit-'));
  rulesPath = join(dir, 'custom-rules.json');
  auditPath = join(dir, 'audit.log');
  storage = new SqliteAdapter(':memory:');
  await storage.initialize();
  store = createCustomRuleStore({ pathFor: () => rulesPath, auditPath });
  store.deploy(LOCAL_TENANT, { name: 'stored', evalType: 'custom', severity: 'high', definition: { name: 'stored', type: 'regex_no_match', config: { pattern: 'Acme' } } });
  await storage.insertTrace(LOCAL_TENANT, { trace_id: TRACE_ID, agent_name: 'a', output: 'x', timestamp: new Date().toISOString() });
});

afterEach(async () => {
  await storage.close();
  rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
});

/** The rules file, the audit log and the audit log's lock. */
function now(): { rules: string | null; audit: string | null; lock: string | null } {
  return { ...filesNow(rulesPath, auditPath), lock: filesNow(auditPath, auditPath).lock };
}

describe('a change over MCP while another process holds the audit log', () => {
  let client: Client;

  beforeEach(async () => {
    const { mcpServer } = createIrisServer(defaultConfig, storage, store);
    const [c, s] = InMemoryTransport.createLinkedPair();
    await mcpServer.connect(s);
    client = new Client({ name: 'audit-log-held', version: '0.1.0' });
    await client.connect(c);
  });

  afterEach(async () => {
    await client.close();
  });

  /** A refusal for the held lock: retryable, with the store's words and a recovery that says to send it again. */
  function expectBusy(r: ToolResult): void {
    expect(r.isError).toBe(true);
    const parsed = errorEnvelopeSchema.safeParse(JSON.parse(textOf(r)));
    expect(parsed.success, textOf(r)).toBe(true);
    const error = parsed.success ? parsed.data.error : (undefined as never);
    expect(error.code).toBe('IRIS_STORAGE_ERROR');
    expect(error.retryable).toBe(true);
    // The paths are the machine's, so they are quotes: read here with the fence's tags taken out.
    expect(unfenced(error.message)).toMatch(/^The audit log .* is being written by another Iris process and stayed locked for 5 seconds .*Nothing was changed/);
    expect(error.recovery.join(' ')).toMatch(/send the same call again in a few seconds/);
    expect(error.recovery.join(' ')).toMatch(/taken over once it is 30 seconds old/);
  }

  it('delete_trace is refused as busy, retryable, with no entry, and the trace stays', async () => {
    const holder = await holdFromAnotherProcess(auditPath);
    try {
      const before = now();
      expect(before.lock?.startsWith(`${holder.pid} `)).toBe(true);
      expectBusy(await client.callTool({ name: 'delete_trace', arguments: { trace_id: TRACE_ID } }));
      expect(now()).toEqual(before);
    } finally {
      await holder.release();
    }
    expect(await storage.getTrace(LOCAL_TENANT, TRACE_ID)).not.toBeNull();
    // Once the lock is let go, the same call is made and recorded.
    const done = await client.callTool({ name: 'delete_trace', arguments: { trace_id: TRACE_ID } });
    expect(JSON.parse(textOf(done))).toMatchObject({ deleted: true, trace_id: TRACE_ID });
    expect(now().audit).toContain(`"traceId":"${TRACE_ID}"`);
  }, 20_000);

  it('deploy_rule is refused as busy, retryable, and deploys nothing', async () => {
    const release = holdHere(auditPath);
    try {
      const before = now();
      expectBusy(await client.callTool({ name: 'deploy_rule', arguments: { name: 'no-competitor', eval_type: 'custom', severity: 'high', definition: { type: 'regex_no_match', config: { pattern: 'Acme' } } } }));
      expect(now()).toEqual(before);
    } finally {
      release();
    }
    expect(textOf(await client.callTool({ name: 'list_rules', arguments: {} }))).not.toContain('no-competitor');
    expect(filesNow(rulesPath, auditPath).lock).toBeNull();
  }, 20_000);
});

describe('a rule deployed on the dashboard while another process holds the audit log', () => {
  let server: Server;

  beforeEach(async () => {
    const config: IrisConfig = { ...defaultConfig, dashboard: { ...defaultConfig.dashboard, host: '127.0.0.1', port: 0 } };
    const engine = new EvalEngine(config.eval.defaultThreshold, config.eval.ruleThresholds, config.eval);
    const quiet = { debug: () => {}, info: () => {}, warn: () => {}, error: () => {} };
    server = createDashboardServer(storage, config, quiet, { evalEngine: engine, customRuleStore: store }).start();
    await new Promise((r) => server.once('listening', r));
  });

  afterEach(async () => {
    await new Promise((r) => server.close(r));
  });

  it('POST is answered 503, retryable, with a Retry-After and no path, and deploys nothing', async () => {
    const base = `http://127.0.0.1:${(server.address() as { port: number }).port}/api/v1/rules/custom`;
    const release = holdHere(auditPath);
    try {
      const before = now();
      const r = await fetch(base, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ name: 'no-competitor', evalType: 'custom', severity: 'high', definition: { type: 'regex_no_match', config: { pattern: 'Acme' } } }),
      });
      expect(r.status).toBe(503);
      expect(r.headers.get('retry-after')).toBe('5');
      expect(await r.json()).toEqual({
        error: 'The audit log is being written by another Iris process and stayed locked, so the change was not made. Nothing was changed. Send it again in a few seconds.',
        code: 'IRIS_STORAGE_ERROR',
        retryable: true,
      });
      expect(now()).toEqual(before);
    } finally {
      release();
    }
    const listed = (await (await fetch(base)).json()) as { rules: Array<{ name: string }> };
    expect(listed.rules.map((r) => r.name)).toEqual(['stored']);
  }, 20_000);
});
