/*
 * The MCP transport's key check sits behind a per-address limit on refused
 * key checks: a missing or wrong key is counted against
 * security.rateLimit.api, on every path but /health and /api/v1/health, and past
 * the limit a request from that address is answered 429 before any key is
 * compared. A request whose key is taken is taken back off that count
 * before it is answered, so neither a long call nor an event stream, held
 * open or dropped, holds any of it. Requests that present no key (no
 * header, a bare Bearer, another scheme) are counted apart from requests
 * that present one, so a client that sends none cannot make a keyed one
 * wait; one that sends as many wrong keys as the limit can, at its address.
 * The 429 is a JSON-RPC message, as the MCP limiter's is (#373).
 *
 * The real transport over a real socket.
 */
import { describe, it, expect, afterEach } from 'vitest';
import type { Server } from 'node:http';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { createHttpTransport } from '../../src/transport/http.js';
import { defaultConfig } from '../../src/config/defaults.js';
import { JSON_RPC_RATE_LIMITED } from '../../src/middleware/rate-limit.js';
import type { IrisConfig } from '../../src/types/config.js';

const mockLogger = { debug: () => {}, info: () => {}, warn: () => {}, error: () => {} };
const KEY = '5b0e8c2a7f914d36a1c0e9b8d7f6a5c4b3a2918070f6e5d4c3b2a19087f6e5d4';
const LIMIT = 5;

let server: Server | undefined;

afterEach(async () => {
  if (!server) return;
  server.closeAllConnections?.();
  await new Promise<void>((resolve) => server!.close(() => resolve()));
  server = undefined;
});

async function boot(rateLimit: IrisConfig['security']['rateLimit'] = { api: LIMIT, mcp: 20 }): Promise<string> {
  const config: IrisConfig = {
    ...defaultConfig,
    transport: { ...defaultConfig.transport, host: '127.0.0.1', port: 0 },
    security: { ...defaultConfig.security, apiKey: KEY, rateLimit },
  };
  ({ httpServer: server } = await createHttpTransport(() => new McpServer({ name: 'iris-eval-test', version: '0.0.0' }), config, mockLogger));
  return `http://127.0.0.1:${(server.address() as { port: number }).port}`;
}

const post = (base: string, authorization?: string) =>
  fetch(`${base}/mcp`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', ...(authorization ? { authorization } : {}) },
    body: JSON.stringify({ jsonrpc: '2.0', id: 'guess-6', method: 'tools/list' }),
  });

const send = (base: string, method: string, path: string, authorization: string) => fetch(`${base}${path}`, { method, headers: { authorization } });

const rpcCode = async (res: Response): Promise<number> => ((await res.json()) as { error: { code: number } }).error.code;

/** A new MCP session over the right key; its id. */
async function session(base: string): Promise<string> {
  const res = await fetch(`${base}/mcp`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream', authorization: `Bearer ${KEY}` },
    body: JSON.stringify({ jsonrpc: '2.0', id: 0, method: 'initialize', params: { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'test', version: '0' } } }),
  });
  await res.arrayBuffer();
  const id = res.headers.get('mcp-session-id');
  if (id === null) throw new Error(`initialize answered ${res.status} with no session id`);
  return id;
}

describe('refused keys on the MCP port', () => {
  it('are counted on every method: past security.rateLimit.api refusals a key is answered 429, the right one included', async () => {
    const base = await boot();
    // GET and DELETE on /mcp count as POST does.
    expect((await post(base, 'Bearer wrong-key-1')).status).toBe(403);
    expect((await post(base, 'Bearer wrong-key-2')).status).toBe(403);
    expect((await send(base, 'GET', '/mcp', 'Bearer wrong-key-3')).status).toBe(403);
    expect((await send(base, 'GET', '/mcp', 'Bearer wrong-key-4')).status).toBe(403);
    expect((await send(base, 'DELETE', '/mcp', 'Bearer wrong-key-5')).status).toBe(403);

    const limited = await post(base, 'Bearer wrong-key-6');
    expect(limited.status).toBe(429);
    const body = (await limited.json()) as { jsonrpc: string; id: unknown; error: { code: number; message: string; data: { limit: number; retryAfterSeconds: number } } };
    expect(body.jsonrpc).toBe('2.0');
    expect(body.id).toBe('guess-6');
    expect(body.error.code).toBe(JSON_RPC_RATE_LIMITED);
    expect(body.error.message).toContain(`this server answers ${LIMIT} requests a minute with a missing or wrong key from one client address`);
    expect(body.error.message).toContain('security.rateLimit.api');
    expect(body.error.message).toContain('security.trustProxy');
    expect(body.error.data.limit).toBe(LIMIT);
    expect(body.error.data.retryAfterSeconds).toBeGreaterThanOrEqual(1);
    expect(limited.headers.get('ratelimit-policy')).toContain(`${LIMIT}`);

    // Past the limit, every method and path waits, and the right key too: a guess learns nothing.
    for (const [method, path] of [['GET', '/mcp'], ['DELETE', '/mcp'], ['GET', '/anything']] as const) {
      const res = await send(base, method, path, 'Bearer wrong-key-7');
      expect(res.status).toBe(429);
      expect(await rpcCode(res)).toBe(JSON_RPC_RATE_LIMITED);
    }
    expect((await post(base, `Bearer ${KEY}`)).status).toBe(429);
    // Health is outside every limit.
    expect((await fetch(`${base}/health`)).status).toBe(200);
  });

  it('do not spend a keyed client\'s calls: with security.rateLimit.mcp above security.rateLimit.api, every call of the MCP minute is answered', async () => {
    const base = await boot({ api: 3, mcp: 8 });
    // No session id: the MCP layer answered, so the key was taken and the MCP limit counted the call.
    for (let i = 0; i < 8; i++) expect((await post(base, `Bearer ${KEY}`)).status).toBe(400);
    const limited = await post(base, `Bearer ${KEY}`);
    expect(limited.status).toBe(429);
    expect(((await limited.json()) as { error: { message: string } }).error.message).toContain('security.rateLimit.mcp');
  });

  it('do not include keyed event streams: more GET /mcp streams than security.rateLimit.api, held open or dropped, leave a keyed call answered, and a wrong key is still counted', async () => {
    const base = await boot({ api: 3, mcp: 100 });
    const ids: string[] = [];
    for (let i = 0; i < 5; i++) ids.push(await session(base));
    const streams = new AbortController();
    for (const id of ids) {
      const res = await fetch(`${base}/mcp`, {
        headers: { accept: 'text/event-stream', authorization: `Bearer ${KEY}`, 'mcp-session-id': id },
        signal: streams.signal,
      });
      expect(res.status).toBe(200);
    }
    // Five streams open from one address, with a limit of 3: a keyed call is still answered.
    expect((await post(base, `Bearer ${KEY}`)).status).toBe(400);
    streams.abort();
    await new Promise((resolve) => setTimeout(resolve, 100));
    expect((await post(base, `Bearer ${KEY}`)).status).toBe(400);
    expect((await post(base, `Bearer ${KEY}`)).status).toBe(400);
    // A wrong key is counted, and is not taken back.
    for (let i = 0; i < 3; i++) expect((await post(base, `Bearer wrong-key-${i}`)).status).toBe(403);
    expect((await post(base, 'Bearer wrong-key-3')).status).toBe(429);
    expect((await post(base, `Bearer ${KEY}`)).status).toBe(429);
  });

  it('from a client with no key do not make a keyed client at the same address wait', async () => {
    const base = await boot();
    for (let i = 0; i < LIMIT; i++) expect((await post(base)).status).toBe(401);
    expect((await post(base)).status).toBe(429);
    // Requests that carry a key are counted apart from requests that carry none.
    expect((await post(base, `Bearer ${KEY}`)).status).toBe(400);
    expect((await post(base, 'Bearer wrong-key')).status).toBe(403);
  });

  it('that present no key, whatever the header holds, do not make a keyed client wait; a wrong Bearer key is counted', async () => {
    const base = await boot();
    // A bare Bearer, another scheme and an empty header present no key: refused 401 before any compare, counted apart.
    const keyless = (authorization: string) =>
      fetch(`${base}/mcp`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', authorization },
        body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' }),
      });
    for (const authorization of ['Bearer', 'Bearer ', 'Basic dXNlcjpwYXNz', '', 'bearer x']) {
      expect((await keyless(authorization)).status, JSON.stringify(authorization)).toBe(401);
    }
    expect((await keyless('Basic dXNlcjpwYXNz')).status).toBe(429);
    expect((await post(base, `Bearer ${KEY}`)).status).toBe(400);
    // A wrong key in the Bearer form is compared, and counted with the keyed requests.
    for (let i = 0; i < LIMIT; i++) expect((await post(base, `Bearer wrong-key-${i}`)).status).toBe(403);
    expect((await post(base, `Bearer ${KEY}`)).status).toBe(429);
  });

  it('within the limit, the right key is answered and a wrong one refused, as before', async () => {
    const base = await boot();
    expect((await post(base)).status).toBe(401);
    expect((await post(base, 'Bearer wrong-key')).status).toBe(403);
    expect((await post(base, `Bearer ${KEY}`)).status).toBe(400);
  });
});
