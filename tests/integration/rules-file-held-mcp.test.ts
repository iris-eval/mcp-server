/*
 * A rule change sent over MCP while another Iris process holds the rules
 * file's lock: deploy_rule, delete_rule, and delete_rule with `enabled`.
 * The change waits out its time for the lock (custom-rule-store.ts) and is
 * refused as a busy store, to be sent again: IRIS_STORAGE_ERROR with
 * `retryable: true`, and nothing written. It answered IRIS_INTERNAL_ERROR,
 * not retryable, beside a message that said to try again.
 *
 * The lock is held as a process holds it (tests/helpers/held-rules-file.ts):
 * by a second process for the deploy, by a second handle for the others.
 */
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { createCustomRuleStore } from '../../src/custom-rule-store.js';
import { createIrisServer } from '../../src/server.js';
import { defaultConfig } from '../../src/config/defaults.js';
import { SqliteAdapter } from '../../src/storage/sqlite-adapter.js';
import { errorEnvelopeSchema } from '../../src/tools/respond.js';
import { LOCAL_TENANT } from '../../src/types/tenant.js';
import { filesNow, holdFromAnotherProcess, holdHere } from '../helpers/held-rules-file.js';
import { textOf, type ToolResult } from '../helpers/mcp-results.js';
import { unfenced } from '../helpers/fence.js';

const NO_COMPETITOR = { name: 'no-competitor', type: 'regex_no_match' as const, config: { pattern: 'Acme' } };

let dir: string;
let rulesPath: string;
let auditPath: string;
let storage: SqliteAdapter;
let client: Client;
/** The rule a delete or a toggle is sent for, deployed before the lock is held. */
let ruleId: string;

beforeEach(async () => {
  dir = mkdtempSync(join(tmpdir(), 'iris-held-rules-mcp-'));
  rulesPath = join(dir, 'custom-rules.json');
  auditPath = join(dir, 'audit.log');
  storage = new SqliteAdapter(':memory:');
  await storage.initialize();
  const store = createCustomRuleStore({ pathFor: () => rulesPath, auditPath });
  ruleId = store.deploy(LOCAL_TENANT, { name: 'stored', evalType: 'custom', severity: 'high', definition: { ...NO_COMPETITOR, name: 'stored' } }).id;
  const { mcpServer } = createIrisServer(defaultConfig, storage, store);
  const [c, s] = InMemoryTransport.createLinkedPair();
  await mcpServer.connect(s);
  client = new Client({ name: 'rules-file-held', version: '0.1.0' });
  await client.connect(c);
});

afterEach(async () => {
  await client.close();
  await storage.close();
  rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
});

/** The error envelope of a refused call. */
function refusal(r: ToolResult) {
  expect(r.isError).toBe(true);
  const parsed = errorEnvelopeSchema.safeParse(JSON.parse(textOf(r)));
  expect(parsed.success, textOf(r)).toBe(true);
  return parsed.success ? parsed.data.error : (undefined as never);
}

/** A refusal for the held lock: retryable, with the store's words and a recovery that says to send it again. */
function expectBusy(r: ToolResult): void {
  const error = refusal(r);
  expect(error.code).toBe('IRIS_STORAGE_ERROR');
  expect(error.retryable).toBe(true);
  // The paths are the machine's, so they are quotes: read here with the fence's tags taken out.
  expect(unfenced(error.message)).toMatch(/is being changed by another Iris process and stayed locked for 5 seconds .*Nothing was changed/);
  expect(error.recovery.join(' ')).toMatch(/send the same call again in a few seconds/);
  expect(error.recovery.join(' ')).toMatch(/taken over once it is 30 seconds old/);
}

describe('a rule change over MCP while another process holds the rules file', () => {
  it('deploy_rule is refused as busy, retryable, and deploys nothing', async () => {
    const holder = await holdFromAnotherProcess(rulesPath);
    try {
      const before = filesNow(rulesPath, auditPath);
      expect(before.lock).toMatch(new RegExp(`^${holder.pid} `));
      const r = await client.callTool({ name: 'deploy_rule', arguments: { name: 'no-competitor', eval_type: 'custom', severity: 'high', definition: { type: 'regex_no_match', config: { pattern: 'Acme' } } } });
      expectBusy(r);
      expect(filesNow(rulesPath, auditPath)).toEqual(before);
    } finally {
      await holder.release();
    }
    const listed = textOf(await client.callTool({ name: 'list_rules', arguments: {} }));
    expect(listed).not.toContain('no-competitor');
  }, 20_000);

  it('delete_rule is refused as busy, retryable, and the rule stays', async () => {
    const release = holdHere(rulesPath);
    try {
      const before = filesNow(rulesPath, auditPath);
      expectBusy(await client.callTool({ name: 'delete_rule', arguments: { rule_id: ruleId } }));
      expect(filesNow(rulesPath, auditPath)).toEqual(before);
    } finally {
      release();
    }
    expect(textOf(await client.callTool({ name: 'list_rules', arguments: {} }))).toContain(ruleId);
  }, 20_000);

  it('delete_rule with enabled is refused as busy, retryable, and the rule stays on', async () => {
    const release = holdHere(rulesPath);
    try {
      const before = filesNow(rulesPath, auditPath);
      expectBusy(await client.callTool({ name: 'delete_rule', arguments: { rule_id: ruleId, enabled: false } }));
      expect(filesNow(rulesPath, auditPath)).toEqual(before);
    } finally {
      release();
    }
    const stored = JSON.parse(filesNow(rulesPath, auditPath).rules as string) as { rules: Array<{ id: string; enabled: boolean }> };
    expect(stored.rules.find((r) => r.id === ruleId)?.enabled).toBe(true);
  }, 20_000);
});
