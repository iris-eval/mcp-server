/*
 * The key ring — every API key the server accepts, and rotation without a
 * gap.
 *
 * Until 0.15.0 there was one key, `security.apiKey` (IRIS_API_KEY /
 * --api-key), held in plaintext in the environment or the config file, and
 * rotating it meant a moment where either the old clients or the new ones
 * were locked out. Three things change here:
 *
 *   IRIS_API_KEY_FILE / security.apiKeyFile   the primary key read from a
 *                        file — the secret-file pattern Docker and
 *                        Kubernetes mount, so the key never sits in an
 *                        environment block or a process listing.
 *   security.apiKeys     any number of further keys, each with an `id`,
 *                        either a `keyFile` or a `keyHash` (the sha256 hex
 *                        of the key, so the config file itself holds no
 *                        secret), and an optional `expiresAt`.
 *   rotation             add the new key, move the clients, remove the old
 *                        key. The server's ring is live (live-key-ring.ts):
 *                        a change to config.json or a key file applies on
 *                        the next request, no restart. Every key
 *                        authenticates until it is removed or expires; a
 *                        key past `expiresAt`
 *                        stops matching at that instant, no restart needed,
 *                        and so do the browser sessions it opened
 *                        (dashboard/session-auth.ts asks `expiryOf`).
 *
 * Matching walks the whole ring on every candidate and compares with
 * `timingSafeEqual` on same-width buffers, so the compare depends neither
 * on the candidate's length, nor on which key matched, nor on whether any
 * did. A plaintext key (apiKey, apiKeyFile, keyFile) is compared padded —
 * the candidate copied into a buffer of the key's width, the widths
 * compared separately, both results computed before they are combined —
 * the same shape middleware/auth.ts has used since #135. A `keyHash` key is
 * compared as the sha256 of the CANDIDATE against the stored digest. The
 * configured key itself is never hashed: CodeQL's password-hash rule cannot
 * tell "hash a credential for storage" (where sha256 is wrong) from "hash
 * for a constant-time compare" (where it is the idiom), and #135's record
 * is that no keyed variant clears it. The
 * ring is built once at boot (`buildKeyRing`), which is also when a missing
 * or empty key file, a malformed hash or a duplicate id refuses startup
 * with a sentence.
 */
import { createHash, timingSafeEqual } from 'node:crypto';
import { readFileSync } from 'node:fs';
import type { IrisConfig } from '../types/config.js';

export type SecurityConfig = IrisConfig['security'];

/** The id the single `security.apiKey` / `apiKeyFile` key carries. */
export const PRIMARY_KEY_ID = 'primary';

export interface KeyRing {
  /**
   * No key is configured anywhere: the Bearer middleware and the browser
   * session layer are pass-throughs. Both ask on every request, so a live
   * ring (live-key-ring.ts) that started empty starts requiring a key on
   * the first request after one appears. A ring never turns this from false
   * back to true: that would open a server that required a key.
   */
  readonly empty: boolean;
  /** Every configured key's id, primary first, in config order. */
  readonly ids: readonly string[];
  /** Ids whose `expiresAt` had already passed when the ring was built. */
  readonly expired: readonly string[];
  /**
   * Ids of keys given in plaintext (apiKey, apiKeyFile, keyFile) shorter
   * than MIN_KEY_LENGTH characters. A `keyHash` cannot be measured and is
   * never listed.
   */
  readonly short: readonly string[];
  /** The id of the live key `candidate` is, or null. Constant-time over the whole ring. */
  match(candidate: string, now?: number): string | null;
  /**
   * When the key `id` stops matching: epoch ms, null for a key with no
   * `expiresAt`, undefined for an id the ring does not hold (removed). A
   * browser session asks this on every request, so it ends when its key does.
   */
  expiryOf(id: string): number | null | undefined;
}

type Entry = { id: string; expiresAt: number | null } & ({ kind: 'plain'; raw: Buffer } | { kind: 'hash'; digest: Buffer });

/** Whether ANY key is configured — the bind policy's question, answerable without reading a file. */
export function hasAnyApiKey(security: Pick<SecurityConfig, 'apiKey' | 'apiKeyFile' | 'apiKeys'>): boolean {
  return Boolean(security.apiKey) || Boolean(security.apiKeyFile) || (security.apiKeys?.length ?? 0) > 0;
}

/**
 * The shortest key the startup log does not warn about: 32 characters, as
 * `openssl rand -hex 32` makes 64. A shorter key is accepted, and the log
 * names its id and how to make one.
 */
export const MIN_KEY_LENGTH = 32;

/**
 * The sha256 of a value as lowercase hex — the recipe for `security.apiKeys[].keyHash` (`openssl dgst -sha256`).
 * Unsalted on purpose: a key is a random 256-bit value by the documented recipe (`openssl rand -hex 32`), and a salt adds nothing against guessing a random key.
 */
export function sha256Hex(value: string): string {
  return createHash('sha256').update(value, 'utf8').digest('hex');
}

const HEX_64 = /^[0-9a-f]{64}$/i;

function readKeyFile(path: string, what: string, read: (path: string) => string): string {
  let raw: string;
  try {
    raw = read(path);
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code ?? (err instanceof Error ? err.message : String(err));
    throw new Error(`Cannot read ${what} "${path}" (${code}). The file's trimmed contents are the key; point it at a file this user can read.`);
  }
  const key = raw.trim();
  if (key.length === 0) throw new Error(`${what} "${path}" is empty. The file's trimmed contents are the key.`);
  return key;
}

function parseExpiry(value: string | undefined, id: string): number | null {
  if (value === undefined) return null;
  const ms = Date.parse(value);
  if (!Number.isFinite(ms)) {
    throw new Error(`security.apiKeys: key "${id}" has expiresAt ${JSON.stringify(value)}, which is not a date (use ISO 8601, e.g. 2026-12-31T00:00:00Z).`);
  }
  return ms;
}

/** Padded compare against a plaintext key: same-width buffers, width checked separately, neither short-circuiting the other. */
function plainEquals(candidate: Buffer, key: Buffer): boolean {
  const padded = Buffer.alloc(key.length);
  candidate.copy(padded, 0, 0, key.length);
  const cmpEq = timingSafeEqual(padded, key);
  const lenEq = candidate.length === key.length;
  return cmpEq && lenEq;
}

/**
 * Build the ring from the config. Reads key files here, once, so a bad path
 * is a startup sentence rather than a 403 later. `read` is injectable for
 * tests.
 */
export function buildKeyRing(
  security: Pick<SecurityConfig, 'apiKey' | 'apiKeyFile' | 'apiKeys'>,
  read: (path: string) => string = (path) => readFileSync(path, 'utf8'),
): KeyRing {
  const entries: Entry[] = [];
  const short: string[] = [];
  const seen = new Set<string>();
  const claim = (id: string): void => {
    if (seen.has(id)) throw new Error(`security.apiKeys: two keys carry the id "${id}"; ids must be unique (the single security.apiKey / IRIS_API_KEY is "${PRIMARY_KEY_ID}").`);
    seen.add(id);
  };
  const addPlain = (id: string, key: string, expiresAt: number | null): void => {
    claim(id);
    if ([...key].length < MIN_KEY_LENGTH) short.push(id);
    entries.push({ id, expiresAt, kind: 'plain', raw: Buffer.from(key, 'utf8') });
  };

  if (security.apiKey && security.apiKeyFile) {
    throw new Error(
      'security.apiKey (IRIS_API_KEY / --api-key) and security.apiKeyFile (IRIS_API_KEY_FILE) are both set — one primary key, from one place. Further keys go in security.apiKeys.',
    );
  }
  if (security.apiKey) addPlain(PRIMARY_KEY_ID, security.apiKey, null);
  else if (security.apiKeyFile) addPlain(PRIMARY_KEY_ID, readKeyFile(security.apiKeyFile, 'the API key file (IRIS_API_KEY_FILE / security.apiKeyFile)', read), null);

  for (const [index, entry] of (security.apiKeys ?? []).entries()) {
    const where = `security.apiKeys[${index}]`;
    if (typeof entry.id !== 'string' || entry.id.trim().length === 0) throw new Error(`${where}: every key needs a non-empty id.`);
    const id = entry.id.trim();
    const hasFile = typeof entry.keyFile === 'string' && entry.keyFile.length > 0;
    const hasHash = typeof entry.keyHash === 'string' && entry.keyHash.length > 0;
    if (hasFile === hasHash) {
      throw new Error(`${where} ("${id}"): set exactly one of keyFile (a file whose trimmed contents are the key) or keyHash (the sha256 hex of the key).`);
    }
    const expiresAt = parseExpiry(entry.expiresAt, id);
    if (hasHash) {
      if (!HEX_64.test(entry.keyHash as string)) throw new Error(`${where} ("${id}"): keyHash must be the sha256 of the key as 64 hex characters (openssl dgst -sha256).`);
      claim(id);
      entries.push({ id, expiresAt, kind: 'hash', digest: Buffer.from((entry.keyHash as string).toLowerCase(), 'hex') });
    } else {
      addPlain(id, readKeyFile(entry.keyFile as string, `the key file for security.apiKeys "${id}"`, read), expiresAt);
    }
  }

  const builtAt = Date.now();
  return {
    empty: entries.length === 0,
    ids: entries.map((e) => e.id),
    expired: entries.filter((e) => e.expiresAt !== null && e.expiresAt <= builtAt).map((e) => e.id),
    short,
    match(candidate: string, now: number = Date.now()): string | null {
      // The candidate is the request's token, never a configured key.
      const raw = Buffer.from(candidate, 'utf8');
      const digest = createHash('sha256').update(raw).digest();
      let found: string | null = null;
      // Every entry, every time: the compare must not say which key matched by how long it took.
      for (const entry of entries) {
        const equal = entry.kind === 'hash' ? timingSafeEqual(digest, entry.digest) : plainEquals(raw, entry.raw);
        const live = entry.expiresAt === null || entry.expiresAt > now;
        if (equal && live && found === null) found = entry.id;
      }
      return found;
    },
    expiryOf(id: string): number | null | undefined {
      const entry = entries.find((e) => e.id === id);
      return entry === undefined ? undefined : entry.expiresAt;
    },
  };
}
