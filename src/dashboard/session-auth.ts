/*
 * session-auth — a browser can sign in to an --api-key dashboard.
 *
 * The auth middleware (middleware/auth.ts) is Bearer-only, which is right
 * for MCP clients and capture SDKs and useless for a browser: with
 * `--api-key` set — the README's own "production deployment" command — the
 * dashboard UI 401'd every page load, because nothing lets a browser
 * present the key (#373 item 6).
 *
 * This layer sits in FRONT of the Bearer middleware and adds one thing: a
 * session cookie, obtained by presenting the key once.
 *
 *   GET  /?key=<api key>      exchange the key for a session, then redirect
 *                             to the same URL with the key stripped
 *   POST /session  key=<…>    same exchange from the sign-in form
 *   GET  <any page>           without a session → a 401 sign-in page
 *                             (HTML, only for requests that ask for HTML)
 *
 * A request carrying a valid session cookie skips the Bearer check. Every
 * other request — API calls without a cookie, wrong keys, non-browser
 * clients — falls through to the unchanged Bearer middleware, so nothing
 * that worked before behaves differently.
 *
 * What the cookie is NOT: it is not the API key. It is a random 256-bit
 * token that maps, in this process's memory, to "a request presented the
 * key". HttpOnly (no script can read it), SameSite=Lax (never sent on a
 * cross-site fetch, XHR or form POST — the CSRF vectors; still sent on a
 * plain link into the dashboard so a shared URL opens without re-signing
 * in), Path=/ (this origin only), Secure when the request arrived over
 * HTTPS, directly or through a proxy that `security.trustProxy` names.
 * Sessions die with the process; there is no persistence to leak.
 *
 * A session is only as good as the key it came from. Each one records the
 * id of the key the browser presented; its expiry, and the cookie's
 * Max-Age, are capped at that key's `expiresAt`; and every request asks the
 * ring about that key again. A key that has expired, or that the ring no
 * longer holds, ends every browser session it opened at that instant, the
 * same instant it stops passing the Bearer check. Until 0.20.0 a session
 * outlived an expired key by up to 30 days.
 *
 * Brute force: the key exchange is capped at SIGN_IN_ATTEMPTS_PER_MINUTE
 * per client address by its own limiter below, and the whole of this
 * layer — cookie check, Bearer check and the exchange alike — sits behind
 * the per-address auth-gate limiter server.ts mounts directly in front of
 * it (middleware/rate-limit.ts, createAuthGateRateLimiter), so no
 * authorization decision runs unthrottled.
 */
import { randomBytes } from 'node:crypto';
import type { KeyRing } from '../security/keys.js';
import express, { type Request, type RequestHandler, type Response } from 'express';
import rateLimit from 'express-rate-limit';

export const SESSION_COOKIE = 'iris_session';
const SESSION_TTL_MS = 30 * 24 * 60 * 60 * 1000;
export const MAX_SESSIONS = 256;
const SIGN_IN_ATTEMPTS_PER_MINUTE = 10;

export interface SessionAuthOptions {
  /** Every configured key (src/security/keys.ts); an empty ring makes this layer a pass-through. */
  keys: KeyRing;
  /** The Bearer middleware every non-session request still goes through. */
  bearerAuth: RequestHandler;
  /** Live-session cap; MAX_SESSIONS unless a test lowers it to reach the refusal path. */
  maxSessions?: number;
}

/** The id of the live key the candidate is, or null. */
function keyMatches(candidateRaw: string, keys: KeyRing): string | null {
  // The same ring the Bearer middleware uses: the candidate is
  // hashed and compared to every configured key in constant time.
  return keys.match(candidateRaw);
}

interface Session {
  /** Epoch ms: SESSION_TTL_MS after sign-in, or the key's own expiry when that is sooner. */
  expires: number;
  /** The key the browser presented. The session lives only while that key does. */
  keyId: string;
}

function readCookie(req: Request, name: string): string | undefined {
  const header = req.headers.cookie;
  if (!header) return undefined;
  for (const part of header.split(';')) {
    const eq = part.indexOf('=');
    if (eq === -1) continue;
    if (part.slice(0, eq).trim() !== name) continue;
    try {
      return decodeURIComponent(part.slice(eq + 1).trim());
    } catch {
      return undefined;
    }
  }
  return undefined;
}

function wantsHtml(req: Request): boolean {
  return req.method === 'GET' && !req.path.startsWith('/api/') && /text\/html/i.test(req.headers.accept ?? '');
}

const PAGE_STYLE = `
  :root { color-scheme: dark; }
  body { margin: 0; min-height: 100vh; display: grid; place-items: center; background: #0b0f14; color: #e6edf3;
         font: 15px/1.6 system-ui, -apple-system, "Segoe UI", sans-serif; }
  main { width: min(92vw, 460px); padding: 32px; border: 1px solid #263140; border-radius: 12px; background: #111820; }
  h1 { margin: 0 0 4px; font-size: 20px; letter-spacing: -0.01em; }
  .tagline { margin: 0 0 20px; color: #8b97a6; font-size: 13px; }
  p { margin: 0 0 14px; color: #c3ccd6; }
  code { font-family: ui-monospace, "JetBrains Mono", Menlo, monospace; font-size: 13px; background: #1a2330; padding: 1px 5px; border-radius: 4px; }
  label { display: block; font-size: 12px; text-transform: uppercase; letter-spacing: .06em; color: #8b97a6; margin-bottom: 6px; }
  input { width: 100%; box-sizing: border-box; padding: 10px 12px; border: 1px solid #2c3949; border-radius: 8px; background: #0b0f14; color: #e6edf3; font: inherit; }
  button { margin-top: 14px; width: 100%; padding: 10px 12px; border: 0; border-radius: 8px; background: #2dd4bf; color: #04201c; font: inherit; font-weight: 600; cursor: pointer; }
  .error { color: #f87171; font-weight: 600; }
  .fine { margin-top: 18px; font-size: 12px; color: #8b97a6; }
`;

function signInPage(error?: string): string {
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>Iris — sign in</title>
<style>${PAGE_STYLE}</style>
</head>
<body>
<main>
  <h1>Iris dashboard</h1>
  <p class="tagline">This dashboard is protected by an API key.</p>
  ${error ? `<p class="error" role="alert">${error}</p>` : ''}
  <p>This server was started with <code>--api-key</code> (or <code>IRIS_API_KEY</code>), so the dashboard asks for that key once. Your browser then keeps an HttpOnly session cookie for this origin — the key itself is never stored in the browser.</p>
  <form method="post" action="/session">
    <label for="key">API key</label>
    <input id="key" name="key" type="password" autocomplete="off" autofocus required>
    <button type="submit">Open dashboard</button>
  </form>
  <p class="fine">Sharing a link with a teammate? Append <code>?key=&lt;api key&gt;</code> to any dashboard URL — it signs the browser in and redirects to the page with the key removed from the address bar. API clients keep using <code>Authorization: Bearer &lt;api key&gt;</code>.</p>
</main>
</body>
</html>`;
}

export function createSessionAuth(opts: SessionAuthOptions): RequestHandler {
  const { keys, bearerAuth } = opts;
  const maxSessions = opts.maxSessions ?? MAX_SESSIONS;
  // Set on the first request that finds a key in the ring, and never cleared.
  let required = false;

  /** token → session. Insertion order doubles as age order. */
  const sessions = new Map<string, Session>();

  /** A session is live while its own expiry is ahead AND its key is still in the ring and unexpired. */
  function live(session: Session, now: number): boolean {
    if (session.expires <= now) return false;
    const keyExpiry = keys.expiryOf(session.keyId);
    if (keyExpiry === undefined) return false;
    return keyExpiry === null || keyExpiry > now;
  }

  /*
   * At the cap, expired sessions are swept first; if the map is still full
   * the sign-in is refused (null) — a live session is never evicted to make
   * room. Until 0.13.0 the oldest entry was dropped whether or not it was
   * still valid, so a burst of sign-ins — or one holder of the key —
   * silently logged every live browser out.
   */
  function createSession(keyId: string, now: number): { token: string; expires: number } | null {
    if (sessions.size >= maxSessions) {
      for (const [token, session] of sessions) {
        if (!live(session, now)) sessions.delete(token);
      }
      if (sessions.size >= maxSessions) return null;
    }
    const token = randomBytes(32).toString('base64url');
    const expires = Math.min(now + SESSION_TTL_MS, keys.expiryOf(keyId) ?? Number.POSITIVE_INFINITY);
    sessions.set(token, { expires, keyId });
    return { token, expires };
  }

  function hasSession(req: Request): boolean {
    const token = readCookie(req, SESSION_COOKIE);
    if (!token) return false;
    const session = sessions.get(token);
    if (session === undefined) return false;
    if (!live(session, Date.now())) {
      sessions.delete(token);
      return false;
    }
    return true;
  }

  /** False when the cap refused the session; nothing is set then. */
  function setSessionCookie(req: Request, res: Response, keyId: string): boolean {
    const now = Date.now();
    const created = createSession(keyId, now);
    if (created === null) return false;
    const attrs = [
      `${SESSION_COOKIE}=${created.token}`,
      'HttpOnly',
      'SameSite=Lax',
      'Path=/',
      // The browser drops the cookie when the server stops honouring it.
      `Max-Age=${Math.floor((created.expires - now) / 1000)}`,
    ];
    // Over https, or behind a proxy security.trustProxy names that says the client spoke https (X-Forwarded-Proto).
    if (req.protocol === 'https') attrs.push('Secure');
    res.append('Set-Cookie', attrs.join('; '));
    return true;
  }

  const SESSION_CAP_MESSAGE =
    `This server has reached its limit of ${maxSessions} live browser sessions and refuses new sign-ins rather than ` +
    'evict one. Try again later, or use Authorization: Bearer <api key> for API calls.';

  function sendSignIn(res: Response, status: 401 | 403 | 503, error?: string): void {
    res.status(status).type('html').send(signInPage(error));
  }

  const signInLimiter = rateLimit({
    windowMs: 60_000,
    limit: SIGN_IN_ATTEMPTS_PER_MINUTE,
    standardHeaders: 'draft-7',
    legacyHeaders: false,
    message: { error: 'Too many sign-in attempts, please try again later' },
  });

  const formBody = express.urlencoded({ extended: false, limit: '4kb' });

  const exchange: RequestHandler = (req, res, next) => {
    // 1. `?key=` on a page URL — the one-line team recipe.
    if (req.method === 'GET' && !req.path.startsWith('/api/') && typeof req.query.key === 'string') {
      const keyId = keyMatches(req.query.key, keys);
      if (keyId === null) {
        sendSignIn(res, 403, 'That API key did not match.');
        return;
      }
      if (!setSessionCookie(req, res, keyId)) {
        sendSignIn(res, 503, SESSION_CAP_MESSAGE);
        return;
      }
      const url = new URL(req.originalUrl, 'http://localhost');
      url.searchParams.delete('key');
      res.redirect(302, `${url.pathname}${url.search}`);
      return;
    }

    // 2. The sign-in form (or a JSON body with the same shape).
    if (req.method === 'POST' && req.path === '/session') {
      formBody(req, res, (err?: unknown) => {
        if (err) {
          next(err);
          return;
        }
        const body = req.body as { key?: unknown } | undefined;
        const key = typeof body?.key === 'string' ? body.key : '';
        const keyId = key ? keyMatches(key, keys) : null;
        if (keyId === null) {
          sendSignIn(res, 403, 'That API key did not match.');
          return;
        }
        if (!setSessionCookie(req, res, keyId)) {
          sendSignIn(res, 503, SESSION_CAP_MESSAGE);
          return;
        }
        res.redirect(303, '/');
      });
      return;
    }

    next();
  };

  return (req, res, next) => {
    if (req.path === '/health' || req.path === '/api/v1/health') {
      next();
      return;
    }
    /*
     * No key configured: the Bearer middleware is a pass-through and so is
     * this, and a `?key=` on the URL is left alone, as there is nothing to
     * exchange. Asked on every request: on a server started without keys,
     * the first request after a key appears in the live ring is held to it,
     * and a browser signs in (src/security/live-key-ring.ts). Once the ring
     * has held a key this layer stays on, whatever the ring says later.
     */
    if (!required) {
      if (keys.empty) {
        bearerAuth(req, res, next);
        return;
      }
      required = true;
    }
    /*
     * The exchange runs BEFORE the session check on purpose: a browser
     * that already has a session and opens a shared `?key=` link must
     * still be redirected to the key-free URL, or the key sits in its
     * address bar (and history) for the rest of the visit.
     */
    const isExchange =
      (req.method === 'GET' && !req.path.startsWith('/api/') && typeof req.query.key === 'string') ||
      (req.method === 'POST' && req.path === '/session');
    if (isExchange) {
      signInLimiter(req, res, (err?: unknown) => (err ? next(err) : exchange(req, res, next)));
      return;
    }
    if (hasSession(req)) {
      next();
      return;
    }
    if (wantsHtml(req)) {
      sendSignIn(res, 401);
      return;
    }
    bearerAuth(req, res, next);
  };
}
