import rateLimit, { ipKeyGenerator, MemoryStore } from 'express-rate-limit';
import type { NextFunction, Request, RequestHandler, Response } from 'express';
import type { IrisConfig } from '../types/config.js';
import type { AuthedRequest } from './auth.js';

export function createApiRateLimiter(config: Pick<IrisConfig, 'security'>) {
  return rateLimit({
    windowMs: 60_000,
    limit: config.security.rateLimit.api,
    standardHeaders: 'draft-7',
    legacyHeaders: false,
    message: { error: 'Too many requests, please try again later' },
  });
}

/**
 * Mounted directly in front of the session layer, so every request that
 * is about to be AUTHORIZED — cookie check, Bearer check, the `?key=`
 * exchange — has passed a per-IP ceiling first (CodeQL
 * js/missing-rate-limiting on the session middleware). Same figure as the
 * API limiter with its own counter; static assets share it, which a
 * dashboard page load (a few dozen requests) never approaches.
 */
export function createAuthGateRateLimiter(config: Pick<IrisConfig, 'security'>) {
  return rateLimit({
    windowMs: 60_000,
    limit: config.security.rateLimit.api,
    standardHeaders: 'draft-7',
    legacyHeaders: false,
    message: { error: 'Too many requests, please try again later' },
  });
}

/**
 * JSON-RPC 2.0 application error code for "rate limited". The reserved
 * server range is -32000..-32099; the MCP SDK uses -32000/-32001 for
 * connection-closed and request-timeout, so this sits clear of both.
 * Mirrors HTTP 429 in the low digits so a log line reads at a glance.
 */
export const JSON_RPC_RATE_LIMITED = -32029;

/** How many JSON-RPC messages a POST /mcp body carries: each one of a batch, or the one message (a DELETE has no body and is one). */
export function messagesIn(body: unknown): number {
  return Array.isArray(body) ? Math.max(1, body.length) : 1;
}

/**
 * The MCP endpoint speaks JSON-RPC, so its 429 must too (#373). The stock
 * express-rate-limit body — `{ "error": "Too many requests" }` — is not a
 * JSON-RPC message: a strict client (the reference SDK included) fails to
 * parse the response and surfaces a PROTOCOL error, and the one thing the
 * caller needed to learn — wait, then retry — is exactly what got lost. The
 * envelope below echoes the request id when the body carried one, names
 * the limit and the wait, and points at the config key that raises it.
 */
export function createMcpRateLimiter(config: Pick<IrisConfig, 'security'>): RequestHandler {
  const limit = config.security.rateLimit.mcp;
  /*
   * What the budget is counted against. `ip` is the default
   * and the pre-0.15.0 behaviour. `apiKey` counts per authenticated key —
   * the Bearer middleware runs ahead of this limiter and stamps the id of
   * the key that matched — so several agents behind one NAT each get their
   * own minute; a request no key authenticated falls back to its address
   * (ipKeyGenerator, so IPv6 clients are bucketed by subnet as the default
   * generator does).
   */
  const keyBy = config.security.rateLimit.mcpKeyBy ?? 'ip';
  const byKey = (req: Request): string => {
    const id = (req as AuthedRequest).apiKeyId;
    return id ? `key:${id}` : ipKeyGenerator(req.ip ?? '');
  };
  /*
   * The bucket a request is counted in. By key, the generator handed to the
   * limiter below. By address, the library's own default generator
   * (express-rate-limit 8.7.6, dist/index.mjs:806-819), which is
   * `ipKeyGenerator(request.ip, 56)` after its checks of the proxy
   * settings; 56 is ipKeyGenerator's own default, and an absent address is
   * passed on as it is. That default is kept for its checks, which warn an
   * operator whose proxy setting puts every client in one bucket.
   */
  const bucketOf = keyBy === 'apiKey' ? byKey : (req: Request): string => ipKeyGenerator(req.ip as string);
  // The limiter's store, held here so that the calls of a batch past its first can be counted in it (below).
  const store = new MemoryStore();
  const limiter = rateLimit({
    windowMs: 60_000,
    limit,
    standardHeaders: 'draft-7',
    legacyHeaders: false,
    store,
    ...(keyBy === 'apiKey' ? { keyGenerator: byKey } : {}),
    handler: (req: Request, res: Response) => {
      const body: unknown = req.body;
      const requestId =
        body !== null && typeof body === 'object' && !Array.isArray(body) && 'id' in body
          ? (body as { id: unknown }).id
          : null;
      const id = typeof requestId === 'string' || typeof requestId === 'number' ? requestId : null;
      const resetTime = (req as Request & { rateLimit?: { resetTime?: Date } }).rateLimit?.resetTime;
      const retryAfterSeconds =
        resetTime instanceof Date ? Math.max(1, Math.ceil((resetTime.getTime() - Date.now()) / 1000)) : 60;
      res.status(429).json({
        jsonrpc: '2.0',
        id,
        error: {
          code: JSON_RPC_RATE_LIMITED,
          message:
            `Rate limit exceeded: this MCP endpoint allows ${limit} requests per minute per ${keyBy === 'apiKey' ? 'API key' : 'client address'}. ` +
            `Retry in ${retryAfterSeconds}s, or raise security.rateLimit.mcp in config.json for an interactive session.`,
          data: { limit, windowMs: 60_000, retryAfterSeconds },
        },
      });
    },
  });
  /*
   * Every call counts, sent alone or in a batch. The library counts one hit
   * for each HTTP request (dist/index.mjs:907, `store.increment(key)`) and
   * refuses one whose count is past the limit (:1058). A JSON-RPC batch
   * carries up to 100 calls in one request (the SDK's MAX_BATCH_SIZE), so
   * the calls past its first are counted first, in the same store and
   * bucket, with the store's own increment (MemoryStore.increment,
   * dist/index.mjs:174). The library then counts the last one and decides
   * as it does for any request: a batch that does not fit in what is left
   * of the minute is refused whole, with the same answer, before any of its
   * calls runs, and the counts it spent stay spent, as a refused single
   * call's does. Counting stops once past the limit, so a long array costs
   * no more than the limit does.
   */
  return async (req: Request, res: Response, next: NextFunction): Promise<void> => {
    try {
      const more = messagesIn(req.body) - 1;
      if (more > 0) {
        const bucket = bucketOf(req);
        for (let n = 0; n < more; n += 1) {
          if ((await store.increment(bucket)).totalHits > limit) break;
        }
      }
    } catch (err) {
      next(err);
      return;
    }
    await limiter(req, res, next);
  };
}
