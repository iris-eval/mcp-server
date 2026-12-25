/*
 * A rule change sent to the dashboard while another Iris process holds the
 * rules file's lock: POST, PATCH and DELETE /api/v1/rules/custom. The change
 * waits out its time for the lock (custom-rule-store.ts) and is answered as
 * a busy store, to be sent again: 503 with `code: "IRIS_STORAGE_ERROR"`,
 * `retryable: true` and a Retry-After, no path in the body, and nothing
 * written. It answered 500, "Internal server error".
 *
 * The lock is held as a process holds it (tests/helpers/held-rules-file.ts):
 * by a second process for the deploy, by a second handle for the others.
 */
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { Server } from 'node:http';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createCustomRuleStore } from '../../src/custom-rule-store.js';
import { createDashboardServer } from '../../src/dashboard/server.js';
import { EvalEngine } from '../../src/eval/engine.js';
import { defaultConfig } from '../../src/config/defaults.js';
import { SqliteAdapter } from '../../src/storage/sqlite-adapter.js';
import { LOCAL_TENANT } from '../../src/types/tenant.js';
import type { IrisConfig } from '../../src/types/config.js';
import { filesNow, holdFromAnotherProcess, holdHere } from '../helpers/held-rules-file.js';

let dir: string;
let rulesPath: string;
let auditPath: string;
let storage: SqliteAdapter;
let server: Server;
let base: string;
/** The rule a delete or a toggle is sent for, deployed before the lock is held. */
let ruleId: string;

beforeEach(async () => {
  dir = mkdtempSync(join(tmpdir(), 'iris-held-rules-http-'));
  rulesPath = join(dir, 'custom-rules.json');
  auditPath = join(dir, 'audit.log');
  storage = new SqliteAdapter(':memory:');
  await storage.initialize();
  const store = createCustomRuleStore({ pathFor: () => rulesPath, auditPath });
  ruleId = store.deploy(LOCAL_TENANT, { name: 'stored', evalType: 'custom', severity: 'high', definition: { name: 'stored', type: 'regex_no_match', config: { pattern: 'Acme' } } }).id;
  const config: IrisConfig = { ...defaultConfig, dashboard: { ...defaultConfig.dashboard, host: '127.0.0.1', port: 0 } };
  const engine = new EvalEngine(config.eval.defaultThreshold, config.eval.ruleThresholds, config.eval);
  const quiet = { debug: () => {}, info: () => {}, warn: () => {}, error: () => {} };
  server = createDashboardServer(storage, config, quiet, { evalEngine: engine, customRuleStore: store }).start();
  await new Promise((r) => server.once('listening', r));
  base = `http://127.0.0.1:${(server.address() as { port: number }).port}/api/v1/rules/custom`;
});

afterEach(async () => {
  await new Promise((r) => server.close(r));
  await storage.close();
  rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
});

/** A refusal for the held lock: 503, retryable, a Retry-After, and the body in words, which name no path. */
async function expectBusy(r: Response): Promise<void> {
  expect(r.status).toBe(503);
  expect(r.headers.get('retry-after')).toBe('5');
  const body = (await r.json()) as { error: string; code: string; retryable: boolean };
  expect(body).toEqual({
    error: 'The rules file is being changed by another Iris process and stayed locked, so the change was not made. Nothing was changed. Send it again in a few seconds.',
    code: 'IRIS_STORAGE_ERROR',
    retryable: true,
  });
}

const json = (method: string, body: unknown): RequestInit => ({ method, headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });

describe('a rule change on the dashboard while another process holds the rules file', () => {
  it('POST is answered 503, retryable, and deploys nothing', async () => {
    const holder = await holdFromAnotherProcess(rulesPath);
    try {
      const before = filesNow(rulesPath, auditPath);
      expect(before.lock).toMatch(new RegExp(`^${holder.pid} `));
      await expectBusy(await fetch(base, json('POST', { name: 'no-competitor', evalType: 'custom', severity: 'high', definition: { type: 'regex_no_match', config: { pattern: 'Acme' } } })));
      expect(filesNow(rulesPath, auditPath)).toEqual(before);
    } finally {
      await holder.release();
    }
    const listed = (await (await fetch(base)).json()) as { rules: Array<{ name: string }> };
    expect(listed.rules.map((r) => r.name)).toEqual(['stored']);
  }, 20_000);

  it('PATCH is answered 503, retryable, and the rule stays on', async () => {
    const release = holdHere(rulesPath);
    try {
      const before = filesNow(rulesPath, auditPath);
      await expectBusy(await fetch(`${base}/${ruleId}`, json('PATCH', { enabled: false })));
      expect(filesNow(rulesPath, auditPath)).toEqual(before);
    } finally {
      release();
    }
    const listed = (await (await fetch(base)).json()) as { rules: Array<{ id: string; enabled: boolean }> };
    expect(listed.rules.find((r) => r.id === ruleId)?.enabled).toBe(true);
  }, 20_000);

  it('DELETE is answered 503, retryable, and the rule stays', async () => {
    const release = holdHere(rulesPath);
    try {
      const before = filesNow(rulesPath, auditPath);
      await expectBusy(await fetch(`${base}/${ruleId}`, { method: 'DELETE' }));
      expect(filesNow(rulesPath, auditPath)).toEqual(before);
    } finally {
      release();
    }
    const listed = (await (await fetch(base)).json()) as { rules: Array<{ id: string }> };
    expect(listed.rules.map((r) => r.id)).toEqual([ruleId]);
  }, 20_000);
});
