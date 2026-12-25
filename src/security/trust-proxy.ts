/*
 * security.trustProxy (IRIS_TRUST_PROXY): which proxies in front of Iris
 * are believed about the client.
 *
 * Behind a reverse proxy, every connection Iris sees comes from the proxy,
 * and behind one that terminates TLS it arrives over plain HTTP. Express
 * reads the client's address from X-Forwarded-For, and the scheme it spoke
 * from X-Forwarded-Proto, only from a hop its `trust proxy` setting trusts.
 * Unset, the default, no hop is trusted and both headers are ignored: every
 * rate limit counts the proxy's one address, and the session cookie never
 * carries Secure. Set, each limiter counts the client's own address
 * (`req.ip`), and the cookie carries Secure when the proxy says the client
 * spoke https (`req.protocol`). Both Express apps take the same value
 * (src/transport/http.ts, src/dashboard/server.ts).
 *
 * It takes the forms of Express's setting that say which hops to trust: a
 * hop count from 1 to MAX_HOPS, or a list of addresses and CIDR subnets,
 * where `loopback`, `linklocal` and `uniquelocal` stand for Express's own
 * lists of them. It refuses `true`, a larger hop count, and a subnet wider
 * than an IPv4 /8 or an IPv6 /7 (Express's own lists are no wider). Each
 * trusts every hop, more hops than the chain has, or clients as well as
 * proxies, so a client could write its own address in X-Forwarded-For and
 * walk around every limit.
 *
 * An IPv6 subnet that holds IPv4 addresses written as IPv6 (`::ffff:0:0/96`)
 * is read for the IPv4 clients it would hold, whatever proxy-addr version
 * Express resolves: one that holds the whole of `::ffff:0:0/96`, such as
 * `::/80`, holds every IPv4 address and is refused, and `::ffff:a.b.c.d/n`
 * with n above 96 is the IPv4 subnet a.b.c.d/(n-96), refused wider than /8.
 * proxy-addr 2.0.8 (the version Express 5.3 requires) matches an IPv4
 * client only against a mapped subnet of /96 or more, but Iris accepts
 * Express from 5.1, so the rule does not rest on that.
 */
import { isIP } from 'node:net';

/** What security.trustProxy may hold in config.json; IRIS_TRUST_PROXY is read as the string form. */
export type TrustProxySetting = number | string | string[] | false;

/** Express's names for lists of addresses (proxy-addr's). */
const NAMED_LISTS = new Set(['loopback', 'linklocal', 'uniquelocal']);

/**
 * The most hops a count may trust. A count longer than the real chain of
 * proxies trusts the client's own entry in X-Forwarded-For, so a count
 * meant as "all" (99, 1000) is refused as `true` is.
 */
export const MAX_HOPS = 8;

export const TRUST_PROXY_RULE = `the number of proxies in front of Iris (1 to ${MAX_HOPS}), or their addresses or subnets (e.g. "loopback" or ["10.0.0.0/8"])`;

const INSTEAD = `Set the number of proxies in front of Iris (1 to ${MAX_HOPS}), or their addresses or subnets (e.g. "loopback" or "10.0.0.0/8")`;

const EVERY_HOP = `trusting every hop lets any client write its own address in X-Forwarded-For and walk around every rate limit. ${INSTEAD}`;

/** The widest subnets taken: an IPv4 /8 (Express's loopback is 127.0.0.0/8) and an IPv6 /7 (its uniquelocal is fc00::/7). */
export const WIDEST_IPV4_PREFIX = 8;
export const WIDEST_IPV6_PREFIX = 7;

const TOO_WIDE =
  'a subnet that wide holds clients as well as proxies, and a client it trusts can write its own address in X-Forwarded-For ' +
  `and walk around every rate limit. ${INSTEAD}`;

/** The 16 bytes of an IPv6 address isIP has taken: a zone id dropped, a dotted IPv4 tail read as two groups. */
function ipv6Bytes(address: string): number[] {
  let text = address.split('%')[0];
  const lastColon = text.lastIndexOf(':');
  const tail = text.slice(lastColon + 1);
  if (tail.includes('.')) {
    const [a, b, c, d] = tail.split('.').map(Number);
    text = `${text.slice(0, lastColon + 1)}${((a << 8) | b).toString(16)}:${((c << 8) | d).toString(16)}`;
  }
  const compressed = text.indexOf('::');
  const head = compressed === -1 ? text.split(':') : text.slice(0, compressed).split(':').filter(Boolean);
  const rest = compressed === -1 ? [] : text.slice(compressed + 2).split(':').filter(Boolean);
  const groups = [...head, ...Array<string>(8 - head.length - rest.length).fill('0'), ...rest].map((g) => parseInt(g, 16));
  return groups.flatMap((g) => [g >> 8, g & 0xff]);
}

/** `::ffff:0:0`, the start of the IPv4-mapped block (::ffff:0:0/96). */
const MAPPED = [0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0xff, 0xff, 0, 0, 0, 0];

/** Whether the first `bits` bits of two addresses agree. */
function samePrefix(a: number[], b: number[], bits: number): boolean {
  for (let i = 0; i < bits; i++) {
    const shift = 7 - (i % 8);
    if (((a[i >> 3] >> shift) & 1) !== ((b[i >> 3] >> shift) & 1)) return false;
  }
  return true;
}

/** Why a subnet is too wide to trust, or null when it is not. */
function tooWide(family: number, address: string, bits: number): string | null {
  if (family === 4) return bits < WIDEST_IPV4_PREFIX ? `is wider than an IPv4 /${WIDEST_IPV4_PREFIX}` : null;
  const bytes = ipv6Bytes(address);
  if (bits <= 96 && samePrefix(bytes, MAPPED, bits)) return 'holds every IPv4 address written as IPv6';
  if (bits > 96 && samePrefix(bytes, MAPPED, 96) && bits - 96 < WIDEST_IPV4_PREFIX) {
    return `reads as the IPv4 subnet ${bytes.slice(12).join('.')}/${bits - 96}, wider than an IPv4 /${WIDEST_IPV4_PREFIX}`;
  }
  return bits < WIDEST_IPV6_PREFIX ? `is wider than an IPv6 /${WIDEST_IPV6_PREFIX}` : null;
}

const tooManyHops = (count: number): string =>
  `${count} hops is more than any chain of proxies in front of Iris: a count longer than the chain trusts the client's own entry in X-Forwarded-For, ` +
  `which lets any client walk around every rate limit. ${INSTEAD}`;

/** One entry of a list as Express takes it, or a sentence saying why not. */
function entryOf(raw: string): string {
  const entry = raw.trim();
  if (entry.toLowerCase() === 'true' || entry === '*') throw new Error(EVERY_HOP);
  if (NAMED_LISTS.has(entry) || isIP(entry) !== 0) return entry;
  const slash = entry.indexOf('/');
  if (slash > 0) {
    const family = isIP(entry.slice(0, slash));
    const prefix = entry.slice(slash + 1);
    if (family !== 0 && /^\d{1,3}$/.test(prefix) && Number(prefix) <= (family === 4 ? 32 : 128)) {
      if (Number(prefix) === 0) throw new Error(`"${entry}" is every address: ${EVERY_HOP}`);
      const wide = tooWide(family, entry.slice(0, slash), Number(prefix));
      if (wide !== null) throw new Error(`"${entry}" ${wide}: ${TOO_WIDE}`);
      return entry;
    }
  }
  throw new Error(`"${entry}" is not an address, a subnet (CIDR, e.g. 10.0.0.0/8) or one of loopback, linklocal, uniquelocal; it must be ${TRUST_PROXY_RULE}`);
}

/**
 * What `app.set('trust proxy', …)` is given, or undefined to leave Express's
 * default, which trusts no hop. Throws a sentence, without the setting's
 * name, for a value it refuses; the caller names the setting.
 */
export function trustProxyOf(value: unknown): number | string[] | undefined {
  if (value === undefined || value === false) return undefined;
  if (value === true) throw new Error(EVERY_HOP);
  if (typeof value === 'number') {
    if (!Number.isSafeInteger(value) || value < 0) throw new Error(`${JSON.stringify(value)} is not a hop count; it must be ${TRUST_PROXY_RULE}`);
    if (value > MAX_HOPS) throw new Error(tooManyHops(value));
    return value === 0 ? undefined : value;
  }
  if (typeof value === 'string' && /^\s*\d+\s*$/.test(value)) return trustProxyOf(Number(value));
  const entries = typeof value === 'string' ? value.split(',') : Array.isArray(value) ? value : null;
  if (entries === null) throw new Error(`it must be ${TRUST_PROXY_RULE}`);
  const list: string[] = [];
  for (const raw of entries) {
    if (typeof raw !== 'string') throw new Error(`${JSON.stringify(raw)} is not an address; it must be ${TRUST_PROXY_RULE}`);
    if (raw.trim() === '') continue;
    list.push(entryOf(raw));
  }
  return list.length === 0 ? undefined : list;
}

/** trustProxyOf for a config's security block, as each Express app reads it: a refusal names the setting. */
export function trustProxyFrom(security: { trustProxy?: unknown }): number | string[] | undefined {
  try {
    return trustProxyOf(security.trustProxy);
  } catch (err) {
    throw new Error(`security.trustProxy: ${err instanceof Error ? err.message : String(err)}`);
  }
}

/** The problem with a value, for the config file's schema, or null when it is taken. */
export function trustProxyProblem(value: unknown): string | null {
  try {
    trustProxyOf(value);
    return null;
  } catch (err) {
    return err instanceof Error ? err.message : String(err);
  }
}
