import { describe, it, expect, vi } from 'vitest';
import { once } from 'node:events';
import express from 'express';
import { MemoryStore } from 'express-rate-limit';
import {
  createApiRateLimiter,
  createMcpRateLimiter,
  JSON_RPC_RATE_LIMITED,
  messagesIn,
} from '../../../src/middleware/rate-limit.js';
import type { IrisConfig } from '../../../src/types/config.js';
import type { AuthedRequest } from '../../../src/middleware/auth.js';

function makeConfig(apiLimit: number, mcpLimit = 20): Pick<IrisConfig, 'security'> {
  return {
    security: {
      apiKey: undefined,
      allowUnauthenticated: false,
      allowedOrigins: ['*'],
      rateLimit: { api: apiLimit, mcp: mcpLimit },
      requestSizeLimit: '1mb',
      maxInputElements: 100_000,
    },
  };
}

/*
 * #373 item 4 — the MCP endpoint's 429 must be a JSON-RPC message. The
 * stock express-rate-limit body `{ "error": "Too many requests" }` made a
 * strict client surface a PROTOCOL failure instead of "wait, then retry".
 */
describe('MCP rate limiter speaks JSON-RPC on 429', () => {
  async function bootMcpApp(limit: number): Promise<{ url: string; close: () => void }> {
    const app = express();
    app.use(express.json());
    app.post('/mcp', createMcpRateLimiter(makeConfig(600, limit)), (_req, res) => res.json({ jsonrpc: '2.0', id: 1, result: {} }));
    const server = app.listen(0, '127.0.0.1');
    await once(server, 'listening');
    const addr = server.address() as { port: number };
    return { url: `http://127.0.0.1:${addr.port}/mcp`, close: () => server.close() };
  }

  const post = (url: string, body: unknown) =>
    fetch(url, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });

  it('returns a JSON-RPC error envelope echoing the request id, with the limit and a retry hint', async () => {
    const { url, close } = await bootMcpApp(2);
    try {
      await post(url, { jsonrpc: '2.0', id: 1, method: 'tools/list' });
      await post(url, { jsonrpc: '2.0', id: 2, method: 'tools/list' });
      const res = await post(url, { jsonrpc: '2.0', id: 'req-3', method: 'tools/list' });
      expect(res.status).toBe(429);
      const body = (await res.json()) as {
        jsonrpc: string;
        id: unknown;
        error: { code: number; message: string; data: { limit: number; windowMs: number; retryAfterSeconds: number } };
      };
      expect(body.jsonrpc).toBe('2.0');
      expect(body.id).toBe('req-3');
      expect(body.error.code).toBe(JSON_RPC_RATE_LIMITED);
      expect(body.error.message).toContain('2 requests per minute');
      expect(body.error.message).toContain('security.rateLimit.mcp');
      expect(body.error.data.limit).toBe(2);
      expect(body.error.data.windowMs).toBe(60_000);
      expect(body.error.data.retryAfterSeconds).toBeGreaterThanOrEqual(1);
      expect(body.error.data.retryAfterSeconds).toBeLessThanOrEqual(60);
      // The stock non-JSON-RPC shape is gone.
      expect((body as unknown as { error: unknown }).error).not.toBe('Too many requests, please try again later');
    } finally {
      close();
    }
  });

  it('uses id: null when the request carried no usable id (batch or malformed)', async () => {
    const { url, close } = await bootMcpApp(1);
    try {
      await post(url, { jsonrpc: '2.0', id: 1, method: 'tools/list' });
      const res = await post(url, [{ jsonrpc: '2.0', id: 1, method: 'tools/list' }]);
      expect(res.status).toBe(429);
      const body = (await res.json()) as { jsonrpc: string; id: unknown; error: { code: number } };
      expect(body.jsonrpc).toBe('2.0');
      expect(body.id).toBeNull();
      expect(body.error.code).toBe(JSON_RPC_RATE_LIMITED);
    } finally {
      close();
    }
  });
});

describe('rate limit middleware', () => {
  it('should allow requests within limit', async () => {
    const app = express();
    app.use(createApiRateLimiter(makeConfig(10)));
    app.get('/test', (_req, res) => res.json({ ok: true }));
    const server = app.listen(0, '127.0.0.1');
    await once(server, 'listening');
    const addr = server.address() as { port: number };
    try {
      const res = await fetch(`http://127.0.0.1:${addr.port}/test`);
      expect(res.status).toBe(200);
    } finally {
      server.close();
    }
  });

  it('should return 429 when limit exceeded', async () => {
    const app = express();
    app.use(createApiRateLimiter(makeConfig(2)));
    app.get('/test', (_req, res) => res.json({ ok: true }));
    const server = app.listen(0, '127.0.0.1');
    await once(server, 'listening');
    const addr = server.address() as { port: number };
    try {
      await fetch(`http://127.0.0.1:${addr.port}/test`);
      await fetch(`http://127.0.0.1:${addr.port}/test`);
      const res = await fetch(`http://127.0.0.1:${addr.port}/test`);
      expect(res.status).toBe(429);
    } finally {
      server.close();
    }
  });
});

/*
 * What the MCP budget is counted against: the client address
 * by default (the pre-0.15.0 behaviour), or the API key that authenticated
 * the request — so two agents behind one address each get their own
 * minute, and a request no key authenticated falls back to its address.
 */
describe('MCP rate limiter — mcpKeyBy', () => {
  async function bootKeyed(keyBy: 'ip' | 'apiKey' | undefined, limit: number): Promise<{ url: string; close: () => void }> {
    const config = makeConfig(600, limit);
    if (keyBy) config.security.rateLimit = { ...config.security.rateLimit, mcpKeyBy: keyBy };
    const app = express();
    app.use(express.json());
    // Stand-in for the Bearer middleware: the id of the key the request presented.
    app.use((req, _res, next) => {
      const id = req.headers['x-test-key-id'];
      if (typeof id === 'string') (req as AuthedRequest).apiKeyId = id;
      next();
    });
    app.post('/mcp', createMcpRateLimiter(config), (_req, res) => res.json({ jsonrpc: '2.0', id: 1, result: {} }));
    const server = app.listen(0, '127.0.0.1');
    await once(server, 'listening');
    const addr = server.address() as { port: number };
    return { url: `http://127.0.0.1:${addr.port}/mcp`, close: () => server.close() };
  }

  const postAs = (url: string, keyId?: string) =>
    fetch(url, {
      method: 'POST',
      headers: { 'content-type': 'application/json', ...(keyId ? { 'x-test-key-id': keyId } : {}) },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'ping' }),
    });

  it("by default the budget is per address: two keys from one address share it, and the sentence says 'client address'", async () => {
    const { url, close } = await bootKeyed(undefined, 2);
    try {
      expect((await postAs(url, 'a')).status).toBe(200);
      expect((await postAs(url, 'b')).status).toBe(200);
      const third = await postAs(url, 'a');
      expect(third.status).toBe(429);
      const body = (await third.json()) as { error: { message: string } };
      expect(body.error.message).toContain('2 requests per minute per client address');
    } finally {
      close();
    }
  });

  it("with mcpKeyBy 'apiKey' each key has its own budget, an unkeyed request falls back to its address, and the sentence says 'API key'", async () => {
    const { url, close } = await bootKeyed('apiKey', 2);
    try {
      expect((await postAs(url, 'a')).status).toBe(200);
      expect((await postAs(url, 'a')).status).toBe(200);
      const aThird = await postAs(url, 'a');
      expect(aThird.status).toBe(429);
      expect(((await aThird.json()) as { error: { message: string } }).error.message).toContain('2 requests per minute per API key');
      // b is untouched by a's spend.
      expect((await postAs(url, 'b')).status).toBe(200);
      expect((await postAs(url, 'b')).status).toBe(200);
      expect((await postAs(url, 'b')).status).toBe(429);
      // No key: the address bucket, still fresh.
      expect((await postAs(url)).status).toBe(200);
      expect((await postAs(url)).status).toBe(200);
      expect((await postAs(url)).status).toBe(429);
    } finally {
      close();
    }
  });
});

/*
 * Every call of a JSON-RPC batch counts against the MCP limit, as calls sent
 * one at a time do. A batch that does not fit in what is left of the minute
 * is refused whole, with the answer a single call over the limit gets, and
 * none of its calls reaches the server.
 */
describe('MCP rate limiter — every call of a batch counts', () => {
  async function bootCounting(keyBy: 'ip' | 'apiKey'): Promise<{ url: string; close: () => void; ran: () => number }> {
    const config = makeConfig(600, 20);
    config.security.rateLimit = { ...config.security.rateLimit, mcpKeyBy: keyBy };
    const app = express();
    app.use(express.json());
    app.use((req, _res, next) => {
      const id = req.headers['x-test-key-id'];
      if (typeof id === 'string') (req as AuthedRequest).apiKeyId = id;
      next();
    });
    let ran = 0;
    app.post('/mcp', createMcpRateLimiter(config), (req, res) => {
      ran += messagesIn(req.body);
      res.json({ jsonrpc: '2.0', id: 1, result: {} });
    });
    const server = app.listen(0, '127.0.0.1');
    await once(server, 'listening');
    const addr = server.address() as { port: number };
    return { url: `http://127.0.0.1:${addr.port}/mcp`, close: () => server.close(), ran: () => ran };
  }

  const calls = (count: number) => Array.from({ length: count }, (_, n) => ({ jsonrpc: '2.0', id: n + 1, method: 'tools/list' }));
  const send = (url: string, body: unknown, keyId?: string) =>
    fetch(url, { method: 'POST', headers: { 'content-type': 'application/json', ...(keyId ? { 'x-test-key-id': keyId } : {}) }, body: JSON.stringify(body) });
  type Refusal = { jsonrpc: string; id: unknown; error: { code: number; message: string; data: { limit: number; windowMs: number } } };
  const sameButTheWait = (message: string): string => message.replace(/Retry in \d+s,/, 'Retry in Ns,');

  it('counts each message of a body: a batch by its length, anything else as one', () => {
    expect(messagesIn(calls(5))).toBe(5);
    expect(messagesIn(calls(1))).toBe(1);
    expect(messagesIn({ jsonrpc: '2.0', id: 1, method: 'ping' })).toBe(1);
    expect(messagesIn([])).toBe(1);
    expect(messagesIn(undefined)).toBe(1);
  });

  for (const keyBy of ['ip', 'apiKey'] as const) {
    const key = keyBy === 'apiKey' ? 'a' : undefined;
    const per = keyBy === 'apiKey' ? 'API key' : 'client address';

    describe(`counted per ${per} (mcpKeyBy '${keyBy}')`, () => {
      it('a batch of 5 spends 5 of 20, and the calls after it meet the limit at the twentieth', async () => {
        const { url, close, ran } = await bootCounting(keyBy);
        try {
          const five = await send(url, calls(5), key);
          expect(five.status).toBe(200);
          expect(five.headers.get('ratelimit')).toMatch(/^limit=20, remaining=15, reset=\d+$/);
          expect(ran()).toBe(5);
          const fifteen = await send(url, calls(15), key);
          expect(fifteen.status).toBe(200);
          expect(fifteen.headers.get('ratelimit')).toMatch(/^limit=20, remaining=0, reset=\d+$/);
          expect(ran()).toBe(20);
          const over = await send(url, calls(1)[0], key);
          expect(over.status).toBe(429);
          expect(ran()).toBe(20);
        } finally {
          close();
        }
      });

      it('a batch of 25 is refused whole, none of it run, with the answer a single call over the limit gets', async () => {
        const { url, close, ran } = await bootCounting(keyBy);
        try {
          const batch = await send(url, calls(25), key);
          expect(batch.status).toBe(429);
          expect(batch.headers.get('retry-after')).toMatch(/^\d+$/);
          const refused = (await batch.json()) as Refusal;
          expect(ran()).toBe(0);
          expect(refused).toMatchObject({ jsonrpc: '2.0', id: null, error: { code: JSON_RPC_RATE_LIMITED, data: { limit: 20, windowMs: 60_000 } } });
          expect(refused.error.message).toContain(`allows 20 requests per minute per ${per}`);
          // What it spent stays spent, as a refused single call's does: the next call is refused, in the same words.
          const single = await send(url, { jsonrpc: '2.0', id: 7, method: 'tools/list' }, key);
          expect(single.status).toBe(429);
          const alone = (await single.json()) as Refusal;
          expect(sameButTheWait(alone.error.message)).toBe(sameButTheWait(refused.error.message));
          expect(alone.error.data).toEqual(refused.error.data);
          expect(ran()).toBe(0);
        } finally {
          close();
        }
      });

      it('a batch that does not fit in what is left of the minute is refused whole', async () => {
        const { url, close, ran } = await bootCounting(keyBy);
        try {
          expect((await send(url, calls(18), key)).status).toBe(200);
          expect(ran()).toBe(18);
          expect((await send(url, calls(5), key)).status).toBe(429);
          expect(ran()).toBe(18);
          // The refused batch still counts: the two calls that were left are spent, so a single call now waits too.
          expect((await send(url, calls(1)[0], key)).status).toBe(429);
          expect(ran()).toBe(18);
        } finally {
          close();
        }
      });

      it('a single call is counted and answered as before', async () => {
        const { url, close, ran } = await bootCounting(keyBy);
        try {
          const first = await send(url, calls(1)[0], key);
          expect(first.status).toBe(200);
          expect(first.headers.get('ratelimit-policy')).toBe('20;w=60');
          expect(first.headers.get('ratelimit')).toMatch(/^limit=20, remaining=19, reset=\d+$/);
          for (let n = 2; n <= 20; n += 1) expect((await send(url, calls(1)[0], key)).status).toBe(200);
          const over = await send(url, { jsonrpc: '2.0', id: 'req-21', method: 'tools/list' }, key);
          expect(over.status).toBe(429);
          const body = (await over.json()) as Refusal;
          expect(body.id).toBe('req-21');
          expect(body.error.message).toMatch(new RegExp(`^Rate limit exceeded: this MCP endpoint allows 20 requests per minute per ${per}\\. Retry in \\d+s, or raise security\\.rateLimit\\.mcp in config\\.json for an interactive session\\.$`));
          expect(ran()).toBe(20);
        } finally {
          close();
        }
      });
    });
  }

  it('a long array costs no more than the limit: counting stops once past it', async () => {
    const { url, close, ran } = await bootCounting('ip');
    const increments = vi.spyOn(MemoryStore.prototype, 'increment');
    try {
      // Five thousand messages, ten kilobytes: the SDK takes at most 100 in a batch, but the limiter sees the body first.
      const res = await send(url, Array.from({ length: 5_000 }, () => 0));
      expect(res.status).toBe(429);
      // The calls past the first until the count is past the limit, then the library's own: no more than 20 + 2.
      expect(increments.mock.calls.length).toBeLessThanOrEqual(22);
      expect(ran()).toBe(0);
    } finally {
      increments.mockRestore();
      close();
    }
  });

  it("by API key, one key's batches spend its own minute: not another key's, and not the address bucket of unkeyed calls", async () => {
    const { url, close, ran } = await bootCounting('apiKey');
    try {
      expect((await send(url, calls(20), 'a')).status).toBe(200);
      expect((await send(url, calls(1), 'a')).status).toBe(429);
      expect((await send(url, calls(20), 'b')).status).toBe(200);
      expect((await send(url, calls(20))).status).toBe(200);
      expect((await send(url, calls(1))).status).toBe(429);
      expect(ran()).toBe(60);
    } finally {
      close();
    }
  });
});
