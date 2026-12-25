/*
 * Behind a reverse proxy that terminates TLS: with security.trustProxy
 * naming the proxy, the session cookie carries Secure when the proxy says
 * the client spoke https, and each rate limiter counts the client's own
 * address, so one client cannot spend another's minute. Unset, the
 * forwarded headers are ignored, as before.
 *
 * The real dashboard server and the real MCP transport over real sockets.
 * The test connects from 127.0.0.1, so the proxy it plays is the loopback
 * hop: `trustProxy: "loopback"` trusts it, and X-Forwarded-For and
 * X-Forwarded-Proto are what a proxy in front of Iris would send.
 */
import { describe, it, expect, afterEach } from 'vitest';
import type { Server } from 'node:http';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { SqliteAdapter } from '../../src/storage/sqlite-adapter.js';
import { createDashboardServer } from '../../src/dashboard/server.js';
import { createHttpTransport } from '../../src/transport/http.js';
import { defaultConfig } from '../../src/config/defaults.js';
import { JSON_RPC_RATE_LIMITED } from '../../src/middleware/rate-limit.js';
import type { IrisConfig } from '../../src/types/config.js';

const mockLogger = { debug: () => {}, info: () => {}, warn: () => {}, error: () => {} };
const KEY = 'a3f1c9e07b2d4685f0e1a2b3c4d5e6f708192a3b4c5d6e7f8091a2b3c4d5e6f7';
const HTML = { accept: 'text/html,application/xhtml+xml' };

const open: Array<{ server: Server; close?: () => Promise<void> }> = [];

afterEach(async () => {
  for (const o of open.splice(0)) {
    o.server.closeAllConnections?.();
    await new Promise<void>((resolve) => o.server.close(() => resolve()));
    await o.close?.();
  }
});

function configWith(security: Partial<IrisConfig['security']>): IrisConfig {
  return {
    ...defaultConfig,
    transport: { ...defaultConfig.transport, host: '127.0.0.1', port: 0 },
    dashboard: { ...defaultConfig.dashboard, port: 0 },
    security: { ...defaultConfig.security, apiKey: KEY, ...security },
  };
}

async function dashboard(security: Partial<IrisConfig['security']>): Promise<string> {
  const storage = new SqliteAdapter(':memory:');
  await storage.initialize();
  const server = createDashboardServer(storage, configWith(security), mockLogger).start();
  open.push({ server, close: () => storage.close() });
  await new Promise((r) => server.once('listening', r));
  return `http://127.0.0.1:${(server.address() as { port: number }).port}`;
}

async function transport(security: Partial<IrisConfig['security']>): Promise<string> {
  const { httpServer } = await createHttpTransport(() => new McpServer({ name: 'iris-eval-test', version: '0.0.0' }), configWith(security), mockLogger);
  open.push({ server: httpServer });
  return `http://127.0.0.1:${(httpServer.address() as { port: number }).port}`;
}

/** A browser's `?key=` sign-in through the proxy, as the client at `client` on `proto`. */
const signIn = (base: string, client: string, proto: string, key = KEY) =>
  fetch(`${base}/?key=${key}`, { headers: { ...HTML, 'x-forwarded-for': client, 'x-forwarded-proto': proto }, redirect: 'manual' });

const cookieAttributes = (res: Response): string[] => (res.headers.get('set-cookie') ?? '').split(';').map((a) => a.trim());

describe('the session cookie behind a TLS-terminating proxy', () => {
  it('carries Secure when the proxy says the client spoke https, with trustProxy set', async () => {
    const base = await dashboard({ trustProxy: 'loopback' });
    const res = await signIn(base, '203.0.113.10', 'https');
    expect(res.status).toBe(302);
    expect(cookieAttributes(res)).toContain('Secure');
    expect(cookieAttributes(res)).toContain('HttpOnly');

    // The proxy says plain http: no Secure, so a browser on http keeps the cookie.
    const plain = await signIn(base, '203.0.113.10', 'http');
    expect(plain.status).toBe(302);
    expect(cookieAttributes(plain)).not.toContain('Secure');
  });

  it('ignores X-Forwarded-Proto when trustProxy is unset, as before', async () => {
    const base = await dashboard({});
    const res = await signIn(base, '203.0.113.10', 'https');
    expect(res.status).toBe(302);
    expect(cookieAttributes(res)).not.toContain('Secure');
  });

  it('a hop count trusts the proxy as a list naming it does', async () => {
    const base = await dashboard({ trustProxy: 1 });
    expect(cookieAttributes(await signIn(base, '203.0.113.10', 'https'))).toContain('Secure');
  });
});

describe('each rate limiter counts the client, not the proxy', () => {
  const WRONG = 'not-the-key';

  it('the sign-in limit: one client spending its ten attempts leaves another its own, with trustProxy set', async () => {
    const base = await dashboard({ trustProxy: 'loopback' });
    for (let i = 0; i < 10; i++) expect((await signIn(base, '203.0.113.1', 'https', WRONG)).status).toBe(403);
    expect((await signIn(base, '203.0.113.1', 'https', WRONG)).status).toBe(429);
    // Another client behind the same proxy.
    expect((await signIn(base, '203.0.113.2', 'https', WRONG)).status).toBe(403);
    expect((await signIn(base, '203.0.113.2', 'https')).status).toBe(302);
  });

  it('unset, X-Forwarded-For is ignored: every client behind the proxy shares its one address', async () => {
    const base = await dashboard({});
    for (let i = 0; i < 10; i++) expect((await signIn(base, '203.0.113.1', 'https', WRONG)).status).toBe(403);
    expect((await signIn(base, '203.0.113.2', 'https', WRONG)).status).toBe(429);
  });

  it('the dashboard API and its key check, by client address', async () => {
    const base = await dashboard({ trustProxy: 'loopback', rateLimit: { api: 3, mcp: 20 } });
    const api = (client: string) => fetch(`${base}/api/v1/summary`, { headers: { authorization: `Bearer ${KEY}`, 'x-forwarded-for': client } });
    for (let i = 0; i < 3; i++) expect((await api('198.51.100.1')).status).toBe(200);
    expect((await api('198.51.100.1')).status).toBe(429);
    expect((await api('198.51.100.2')).status).toBe(200);
    // The client's address comes from the hop nearest the proxy: an address the client wrote further left is not believed.
    expect((await api('198.51.100.9, 198.51.100.1')).status).toBe(429);
  });

  it('the MCP endpoint, by client address, with trustProxy set', async () => {
    const base = await transport({ trustProxy: 'loopback', rateLimit: { api: 600, mcp: 2 } });
    // No session: answered 400 once the limiter has counted it.
    const call = (client: string) =>
      fetch(`${base}/mcp`, {
        method: 'POST',
        headers: { authorization: `Bearer ${KEY}`, 'content-type': 'application/json', accept: 'application/json, text/event-stream', 'x-forwarded-for': client },
        body: JSON.stringify({ jsonrpc: '2.0', id: 7, method: 'tools/list' }),
      });
    expect((await call('192.0.2.1')).status).toBe(400);
    expect((await call('192.0.2.1')).status).toBe(400);
    const limited = await call('192.0.2.1');
    expect(limited.status).toBe(429);
    expect(((await limited.json()) as { error: { code: number } }).error.code).toBe(JSON_RPC_RATE_LIMITED);
    expect((await call('192.0.2.2')).status).toBe(400);
  });

  it('the MCP endpoint, unset: one address for every client behind the proxy', async () => {
    const base = await transport({ rateLimit: { api: 600, mcp: 2 } });
    const call = (client: string) =>
      fetch(`${base}/mcp`, {
        method: 'POST',
        headers: { authorization: `Bearer ${KEY}`, 'content-type': 'application/json', accept: 'application/json, text/event-stream', 'x-forwarded-for': client },
        body: JSON.stringify({ jsonrpc: '2.0', id: 7, method: 'tools/list' }),
      });
    expect((await call('192.0.2.1')).status).toBe(400);
    expect((await call('192.0.2.1')).status).toBe(400);
    expect((await call('192.0.2.2')).status).toBe(429);
  });

  it("the MCP port's key check, by client address: wrong keys from one client do not lock out another", async () => {
    const base = await transport({ trustProxy: 'loopback', rateLimit: { api: 3, mcp: 20 } });
    const wrong = (client: string) => fetch(`${base}/mcp`, { method: 'POST', headers: { authorization: `Bearer ${WRONG}`, 'x-forwarded-for': client } });
    for (let i = 0; i < 3; i++) expect((await wrong('192.0.2.50')).status).toBe(403);
    expect((await wrong('192.0.2.50')).status).toBe(429);
    expect((await wrong('192.0.2.51')).status).toBe(403);
  });
});
