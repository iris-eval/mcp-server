/*
 * A trace sent to the dashboard while another connection holds the
 * database's write lock past the wait: POST /api/v1/traces and POST
 * /v1/traces (OTLP). Each is answered as a busy store, to be sent again:
 * 503 with `code: "IRIS_STORAGE_ERROR"`, `retryable: true` and a
 * Retry-After, and nothing stored. Sent again once the lock is let go, it
 * is stored once. Both answered 500, "Internal server error", which an
 * OTLP exporter does not send again.
 *
 * A request refused for what it sent is not one of these, even where its
 * error quotes the words "database is locked": a body that is not JSON and
 * reads so is refused 400, as it was, and not answered as a held database.
 *
 * The store's own wait is spent at once (busy_timeout 0 on its
 * connection), so each refusal comes without its 5 s; the lock is held by
 * a second connection to the file, as another process holds it.
 */
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { Server } from 'node:http';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { createDashboardServer } from '../../src/dashboard/server.js';
import { defaultConfig } from '../../src/config/defaults.js';
import { SqliteAdapter } from '../../src/storage/sqlite-adapter.js';
import { openDriver, type Driver } from '../../src/storage/driver.js';
import type { IrisConfig } from '../../src/types/config.js';

let dir: string;
let storage: SqliteAdapter;
let server: Server;
let base: string;
let holder: Driver;

const quiet = { debug: () => {}, info: () => {}, warn: () => {}, error: () => {} };
const dbOf = (s: SqliteAdapter) => (s as unknown as { db: Driver }).db;

beforeEach(async () => {
  dir = mkdtempSync(join(tmpdir(), 'iris-held-db-http-'));
  const path = join(dir, 'iris.db');
  storage = new SqliteAdapter(path, { backup: false });
  await storage.initialize();
  await storage.whenIdle();
  const config: IrisConfig = { ...defaultConfig, dashboard: { ...defaultConfig.dashboard, host: '127.0.0.1', port: 0 } };
  server = createDashboardServer(storage, config, quiet, {}).start();
  await new Promise((r) => server.once('listening', r));
  base = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
  dbOf(storage).pragma('busy_timeout = 0');
  holder = openDriver(path, { driver: storage.driver === 'node' ? 'node' : 'native' });
});

afterEach(async () => {
  server.closeAllConnections?.();
  await new Promise((r) => server.close(r));
  holder.close();
  await storage.close();
  rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
});

/** `send()` while the second connection holds the write lock. */
async function whileHeld(send: () => Promise<Response>): Promise<Response> {
  holder.exec('BEGIN IMMEDIATE');
  try {
    return await send();
  } finally {
    holder.exec('ROLLBACK');
  }
}

/** A refusal for the held database: 503, retryable, a Retry-After, and the body in words, which name no path. */
/** The guides that give the body of this answer, word for word. */
const GUIDES = ['docs/api-reference.md', 'docs/http-ingest.md'].map((f) => readFileSync(resolve(import.meta.dirname, '../..', f), 'utf8'));

async function expectBusy(r: Response): Promise<void> {
  expect(r.status).toBe(503);
  expect(r.headers.get('retry-after')).toBe('5');
  const body = (await r.json()) as { error: string; code: string; retryable: boolean };
  expect(body).toMatchObject({ code: 'IRIS_STORAGE_ERROR', retryable: true });
  expect(body.error).toContain('so nothing was changed. Send it again in a few seconds.');
  expect(JSON.stringify(body)).not.toContain(dir);
  for (const guide of GUIDES) expect(guide).toContain(`{ "error": ${JSON.stringify(body.error)}, "code": "IRIS_STORAGE_ERROR", "retryable": true }\`, with \`Retry-After: 5\``);
}

const stored = (sql: string, ...params: unknown[]) => Number((dbOf(storage).prepare(sql).get(...params) as { n: number }).n);

describe('a trace sent while another connection holds the database is one to send again', () => {
  it('POST /api/v1/traces: 503 and nothing stored, then stored once when sent again', async () => {
    const send = () => fetch(`${base}/api/v1/traces`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ agent_name: 'held', output: 'sent while the database was held' }) });
    await expectBusy(await whileHeld(send));
    expect(stored("SELECT COUNT(*) AS n FROM traces WHERE agent_name = 'held'")).toBe(0);
    expect((await send()).status).toBe(201);
    expect(stored("SELECT COUNT(*) AS n FROM traces WHERE agent_name = 'held'")).toBe(1);
  });

  it('POST /v1/traces (OTLP): 503 and nothing stored, then stored once when sent again', async () => {
    const span = { traceId: '0af7651916cd43dd8448eb211c80319c', spanId: 'b7ad6b7169203331', name: 'held', startTimeUnixNano: '1700000000000000000', endTimeUnixNano: '1700000000500000000' };
    const send = () => fetch(`${base}/v1/traces`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ resourceSpans: [{ scopeSpans: [{ spans: [span] }] }] }) });
    await expectBusy(await whileHeld(send));
    // The store holds no other trace: the batch's one trace is all a count can find.
    expect(stored('SELECT COUNT(*) AS n FROM traces')).toBe(0);
    expect((await send()).status).toBe(200);
    expect(stored('SELECT COUNT(*) AS n FROM traces')).toBe(1);
  });

  it('a body that is not JSON and reads "database is locked" is refused 400 at both doors, not answered as a held database', async () => {
    for (const door of ['/api/v1/traces', '/v1/traces']) {
      const r = await fetch(`${base}${door}`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: 'database is locked' });
      expect(r.status, door).toBe(400);
      expect(r.headers.get('retry-after'), door).toBeNull();
      const body = (await r.json()) as Record<string, unknown>;
      expect(body, door).not.toHaveProperty('retryable');
      expect(JSON.stringify(body), door).not.toContain('busy with another writer');
    }
  });
});
