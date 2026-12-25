import type { Request, RequestHandler } from 'express';
import type { IrisConfig } from '../types/config.js';
import { buildKeyRing, type KeyRing } from '../security/keys.js';

/** A request the Bearer middleware authenticated carries the id of the key it presented. */
export interface AuthedRequest extends Request {
  apiKeyId?: string;
}

/**
 * The key a request presents: what follows `Bearer ` in its Authorization
 * header, or null when there is no header, it names another scheme, or no
 * key follows `Bearer `. The Bearer middleware answers null with 401 before
 * any key is compared, and the MCP port's key-check limit counts a request
 * with null apart from one that presents a key (src/middleware/rate-limit.ts).
 */
export function presentedKey(authorization: string | undefined): string | null {
  if (authorization === undefined || !authorization.startsWith('Bearer ')) return null;
  const key = authorization.slice(7);
  return key.length > 0 ? key : null;
}

/**
 * Bearer authentication over the key ring.
 *
 * With no key configured anywhere this is a pass-through — the loopback
 * bind is the exposure control, and a bind beyond loopback with no key is
 * refused at startup (src/utils/bind-policy.ts). It asks the ring on every
 * request, so on a server started without keys the first request after a
 * key appears in the live ring is checked (src/security/live-key-ring.ts),
 * and so is every request after it. With keys, every request
 * except health must carry `Authorization: Bearer <key>`; the ring hashes
 * the candidate and compares it to every configured key in constant time
 * (src/security/keys.ts), so the compare depends neither on the candidate's
 * length nor on which key matched. The id of the key that matched is set
 * on the request for the per-key rate limiter and for logs; the key itself
 * is never stored on it.
 *
 * `ring` is built from the config when not given, so an embedder that
 * calls this directly gets the same behaviour; the server builds it once
 * and shares it with the dashboard's session layer.
 */
export function createAuthMiddleware(config: Pick<IrisConfig, 'security'>, ring: KeyRing = buildKeyRing(config.security)): RequestHandler {
  // Once the ring has held a key, every request is checked for good, whatever the ring says later: closed, never open again.
  let required = false;
  return (req, res, next) => {
    if (req.path === '/health' || req.path === '/api/v1/health') {
      return next();
    }
    if (!required) {
      if (ring.empty) return next();
      required = true;
    }

    const key = presentedKey(req.headers.authorization);
    if (key === null) {
      res.status(401).json({ error: 'Missing or invalid Authorization header' });
      return;
    }

    const id = ring.match(key);
    if (id === null) {
      res.status(403).json({ error: 'Invalid API key' });
      return;
    }
    (req as AuthedRequest).apiKeyId = id;
    next();
  };
}
