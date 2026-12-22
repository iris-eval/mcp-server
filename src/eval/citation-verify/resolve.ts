// Citation source resolver — fetches URLs and DOIs so the verifier can
// feed them to the LLM judge. This is the security-sensitive piece: we
// are fetching URLs that appeared in model-generated output, which is
// effectively user-controlled input.
//
// Defense layers (in order):
//   1. Scheme allowlist — http/https only; refuse file:/javascript:/etc.
//   2. SSRF host check — refuse localhost, link-local, private ranges,
//      and cloud metadata (AWS/GCP/Azure/DigitalOcean) IP literals. IPv6
//      literals are de-bracketed and canonicalized (incl. IPv4-mapped
//      forms) before classification so `[::1]`, `[fd00::1]`, and
//      `[::ffff:169.254.169.254]` cannot slip past the ^-anchored checks.
//   3. DNS pre-resolve — every public hostname is resolved via
//      dns.lookup({all:true}) and EVERY returned IP is re-checked against
//      the IP blocklist. Defeats DNS-rebinding via public records pointing
//      at private space (e.g. `*.localtest.me` resolving to 127.0.0.1).
//      Residual TOCTOU window between this lookup and the socket connect
//      is acknowledged — closing it requires a custom undici dispatcher;
//      queued for follow-up if exploitation is observed.
//   4. Optional domain allowlist — IRIS_CITATION_DOMAINS=doi.org,arxiv.org
//      restricts to a curated set; empty/unset = open web (still SSRF-guarded).
//   5. Timeout + size cap — 10s default, 5MB cap on response body.
//   6. Redirect chase cap — follow max 3 redirects, each re-checked.
//   7. Cache — in-process LRU (100 entries) so retries don't re-fetch.
//
// This is opt-in: calls require passing {allowFetch: true} so an agent
// can't trick Iris into fetching random URLs without operator consent.
// Through the server, consent is IRIS_CITATION_ALLOW_FETCH=1 alone: a tool
// argument can turn fetching off, never on (src/tools/operator-ceilings.ts).
import { lookup as dnsLookupCb } from 'node:dns';
import { LONG_HOST, longHostOf } from '../argument-readings.js';
import { expandIpv6, ipv4FromHextets, mappedIpv4 } from '../../utils/ip-address.js';
import { heldTimerMs } from '../../utils/timer.js';
import { promisify } from 'node:util';

const dnsLookupAll = promisify(dnsLookupCb) as (
  hostname: string,
  options: { all: true },
) => Promise<Array<{ address: string; family: 4 | 6 }>>;

export interface ResolveOptions {
  allowFetch: boolean;
  timeoutMs?: number;
  maxBytes?: number;
  domainAllowlist?: readonly string[];
  maxRedirects?: number;
}

export interface ResolvedSource {
  url: string;             // final URL after redirects
  requestedUrl: string;    // URL as passed in
  status: number;
  contentType: string;
  text: string;            // truncated to maxBytes
  truncated: boolean;
  fetchedAt: string;       // ISO
  bytesFetched: number;
  fromCache: boolean;
}

export class CitationResolveError extends Error {
  constructor(
    message: string,
    public readonly kind:
      | 'bad_scheme'
      | 'ssrf'
      | 'not_allowed_domain'
      | 'timeout'
      | 'too_large'
      | 'bad_status'
      | 'redirect_loop'
      | 'not_text'
      | 'fetch_disabled',
    public readonly details?: string,
  ) {
    super(message);
    this.name = 'CitationResolveError';
  }
}

// Private IP ranges + localhost + link-local + cloud metadata.
const BLOCKED_IPV4 = [
  // Localhost
  /^127\./,
  // Link-local
  /^169\.254\./,
  // Private RFC 1918
  /^10\./,
  /^192\.168\./,
  /^172\.(1[6-9]|2\d|3[01])\./,
  // Cloud metadata
  /^169\.254\.169\.254$/,
  // Broadcast
  /^255\.255\.255\.255$/,
  // This-network
  /^0\./,
  // Carrier-grade NAT (RFC 6598). Routable inside an ISP or a corporate
  // overlay — Tailscale hands out 100.64/10 addresses, so this range reaches
  // real internal hosts on a very common setup.
  /^100\.(6[4-9]|[7-9]\d|1[01]\d|12[0-7])\./,
  // IETF protocol assignments (RFC 6890) incl. 192.0.0.0/24
  /^192\.0\.0\./,
  // Benchmarking (RFC 2544) — routed to internal test networks in practice
  /^198\.(1[89])\./,
  // Multicast and reserved/future space
  /^(22[4-9]|23\d)\./,
  /^(24\d|25[0-5])\./,
];

const BLOCKED_HOST_SUBSTRINGS = ['localhost', 'internal', '.local', 'metadata.google', 'metadata.azure'];

function isIpv4(host: string): boolean {
  return /^\d{1,3}(\.\d{1,3}){3}$/.test(host);
}

function isIpv6(host: string): boolean {
  return host.includes(':');
}

// WHATWG URL parsing leaves IPv6 literals bracketed:
// `new URL('http://[::1]/').hostname === '[::1]'`. Every historical
// BLOCKED_IPV6 entry was `^`-anchored (`/^::1$/`, `/^fe80/`, …), so the
// leading `[` made ALL of them silently fail to match — the entire IPv6
// SSRF guard was inert for direct address literals (loopback, link-local,
// unique-local, and IPv4-mapped metadata all passed as "safe"). Strip the
// brackets before any IPv6 classification.
function stripIpv6Brackets(host: string): string {
  return host.length > 1 && host.startsWith('[') && host.endsWith(']')
    ? host.slice(1, -1)
    : host;
}

// An IPv6 literal is read in its full form, eight groups of four digits
// (expandIpv6 in src/utils/ip-address.ts, which a policy's deny rule reads
// a host by too), so a prefix is found however the address was written.

// True when an IPv6 literal resolves to a range we refuse: unspecified,
// loopback, link-local, unique-local, NAT64 local-use, or an embedded IPv4
// that itself hits the IPv4 blocklist (IPv4-mapped `::ffff:a.b.c.d` reaches the v4 endpoint on
// dual-stack hosts — e.g. `::ffff:169.254.169.254` == AWS IMDS). Fails closed
// on any colon-bearing host that does not parse as valid IPv6.
function isBlockedIpv6(addr: string): boolean {
  const g = expandIpv6(addr);
  if (!g) return true; // unparseable but IPv6-shaped (has a colon) — refuse
  if (g.every((h) => h === '0000')) return true; // ::   unspecified
  if (g.slice(0, 7).every((h) => h === '0000') && g[7] === '0001') return true; // ::1 loopback
  const first = g[0];
  // fe80::/10 link-local (fe80–febf)
  if (first === 'fe80' || /^fe[89ab]/.test(first)) return true;
  // fc00::/7 unique-local (fc.. / fd..)
  if (first.startsWith('fc') || first.startsWith('fd')) return true;
  /*
   * Transition mechanisms tunnel an IPv4 destination inside an IPv6 literal,
   * so the v4 blocklist has to be applied to the embedded address or the
   * whole v4 ruleset is bypassable by re-encoding the target.
   *
   * 6to4 (2002::/16, RFC 3056): the destination v4 is hextets 1-2, plain.
   * Teredo (2001:0000::/32, RFC 4380): the client v4 is hextets 6-7, stored
   * one's-complemented, so it must be un-obfuscated before classification.
   */
  if (first === '2002') {
    return BLOCKED_IPV4.some((re) => re.test(ipv4FromHextets(g[1], g[2])));
  }
  /*
   * NAT64 (RFC 6052, RFC 8215). A NAT64 gateway turns an IPv6 destination
   * back into the IPv4 address written inside it, so on a network with one
   * `64:ff9b::7f00:1` reaches 127.0.0.1. The well-known prefix 64:ff9b::/96
   * carries the address in the last two hextets. The local-use prefix
   * 64:ff9b:1::/48 is for an operator's own translation, and where the
   * address sits depends on the prefix length the operator chose, so the
   * whole /48 is refused (the gap GHSA-2vr4-cq9g-pvrc reported in the
   * ip-address package, found here while triaging it).
   */
  if (first === '0064' && g[1] === 'ff9b') {
    if (g[2] === '0001') return true;
    if (g.slice(2, 6).every((h) => h === '0000')) {
      return BLOCKED_IPV4.some((re) => re.test(ipv4FromHextets(g[6], g[7])));
    }
  }
  if (first === '2001' && g[1] === '0000') {
    const deobfuscate = (h: string): string =>
      (parseInt(h, 16) ^ 0xffff).toString(16).padStart(4, '0');
    const client = ipv4FromHextets(deobfuscate(g[6]), deobfuscate(g[7]));
    const server = ipv4FromHextets(g[2], g[3]);
    return BLOCKED_IPV4.some((re) => re.test(client) || re.test(server));
  }
  // IPv4-mapped ::ffff:a.b.c.d  and  IPv4-compatible ::a.b.c.d (deprecated)
  const mapped = mappedIpv4(g) !== null;
  const compat = g.slice(0, 6).every((h) => h === '0000') && !(g[6] === '0000' && g[7] === '0000');
  if (mapped || compat) {
    const embedded = ipv4FromHextets(g[6], g[7]);
    return BLOCKED_IPV4.some((re) => re.test(embedded));
  }
  return false;
}

export function isSafeHost(host: string): boolean {
  const bare = stripIpv6Brackets(host);
  const hostLower = bare.toLowerCase();
  for (const sub of BLOCKED_HOST_SUBSTRINGS) {
    if (hostLower === sub || hostLower.endsWith(sub)) return false;
  }
  if (isIpv4(bare)) {
    for (const re of BLOCKED_IPV4) {
      if (re.test(bare)) return false;
    }
  }
  if (isIpv6(bare)) {
    if (isBlockedIpv6(bare)) return false;
  }
  return true;
}

// Resolve `host` via DNS and verify EVERY returned address against the
// IP blocklists. Refuses on any private/link-local/loopback resolution,
// closing the DNS-rebinding bypass where a public hostname (e.g.
// `*.localtest.me`) resolves to 127.0.0.1.
//
// Override hook for tests: `__setDnsLookupForTests` swaps the resolver.
type DnsLookupAll = (host: string) => Promise<Array<{ address: string; family: 4 | 6 }>>;
let dnsLookupImpl: DnsLookupAll = (host) => dnsLookupAll(host, { all: true });

export function __setDnsLookupForTests(impl: DnsLookupAll | null): void {
  dnsLookupImpl = impl ?? ((host) => dnsLookupAll(host, { all: true }));
}

/**
 * A host as an answer names it: whole, or, past the length a name can be, by
 * its first 64 characters, an ellipsis and its length. The answer goes back
 * to the caller, in each citation's resolve_error.
 */
function hostNamed(host: string): string {
  return host.length > LONG_HOST ? `${host.slice(0, 64).replace(/[\ud800-\udbff]$/, '')}… (${host.length} characters)` : host;
}

export async function resolveAndCheckHost(host: string): Promise<void> {
  const named = hostNamed(host);
  if (!isSafeHost(host)) {
    throw new CitationResolveError(`Refusing SSRF-blocked host: ${named}`, 'ssrf', named);
  }
  // IP literals already passed isSafeHost — skip DNS (would just re-resolve to self).
  if (isIpv4(host) || isIpv6(host)) return;

  let addresses: Array<{ address: string; family: 4 | 6 }>;
  try {
    addresses = await dnsLookupImpl(host);
  } catch (err) {
    throw new CitationResolveError(
      // The lookup's own error names the host again: past the length a name can be, once is enough.
      `DNS resolution failed for ${named}: ${(err instanceof Error ? err.message : String(err)).split(host).join(named === host ? host : '…')}`,
      'ssrf',
      named,
    );
  }
  if (addresses.length === 0) {
    throw new CitationResolveError(`DNS returned no addresses for ${named}`, 'ssrf', named);
  }
  for (const { address } of addresses) {
    if (!isSafeHost(address)) {
      throw new CitationResolveError(
        `Refusing SSRF-blocked address ${address} (resolved from ${named})`,
        'ssrf',
        named,
      );
    }
  }
}

/**
 * A host longer than a name in DNS can be, refused as its lookup would be,
 * before any lookup: Node spells a name to ASCII again before it asks.
 */
function refuseLongName(host: string): never {
  const named = hostNamed(host);
  if (!isSafeHost(host)) throw new CitationResolveError(`Refusing SSRF-blocked host: ${named}`, 'ssrf', named);
  throw new CitationResolveError(`DNS resolution failed for ${named}: longer than a name in DNS can be`, 'ssrf', named);
}

/**
 * A redirect's Location as a URL of its own, where it names a host: as it is,
 * or under this page's scheme where it begins with two slashes. Undefined
 * where it keeps this page's host: a path, a query or a fragment, or this
 * page's own scheme without two slashes after it.
 */
function hostNamedBy(location: string, protocol: string): string | undefined {
  const bare = location.replace(/[\t\n\r]/g, '').replace(/^[\u0000-\u0020]+/, '');
  const scheme = /^[a-z][a-z0-9+.-]*:/i.exec(bare)?.[0].toLowerCase();
  if (scheme === undefined) return /^[\\/]{2}/.test(bare) ? `${protocol}${bare}` : undefined;
  return scheme === protocol && !/^[^:]*:[\\/]{2}/.test(bare) ? undefined : bare;
}

function matchesAllowlist(host: string, allowlist: readonly string[] | undefined): boolean {
  if (!allowlist || allowlist.length === 0) return true;
  const hostLower = host.toLowerCase();
  for (const allowed of allowlist) {
    const a = allowed.toLowerCase();
    if (hostLower === a || hostLower.endsWith('.' + a)) return true;
  }
  return false;
}

// Tiny LRU — short-circuits duplicate fetches in a single batch of
// citations (e.g. 5 citations in one output all pointing to the same
// source). Not durable; every process start is fresh.
const CACHE_MAX = 100;
const cache = new Map<string, ResolvedSource>();

function cacheGet(key: string): ResolvedSource | undefined {
  const hit = cache.get(key);
  if (!hit) return undefined;
  // Re-insert to bump LRU order
  cache.delete(key);
  cache.set(key, hit);
  return { ...hit, fromCache: true };
}

function cacheSet(key: string, value: ResolvedSource): void {
  if (cache.size >= CACHE_MAX) {
    const firstKey = cache.keys().next().value as string | undefined;
    if (firstKey !== undefined) cache.delete(firstKey);
  }
  cache.set(key, value);
}

export function __clearCitationCacheForTests(): void {
  cache.clear();
}

function normalizeDoiToUrl(doiOrUrl: string): string {
  const trimmed = doiOrUrl.trim();
  if (/^https?:\/\//i.test(trimmed)) return trimmed;
  if (/^10\.\d{4,9}\//.test(trimmed)) return `https://doi.org/${trimmed}`;
  return trimmed;
}

/**
 * Reads one source inside its timeout: the names looked up, every redirect
 * and the whole body share it, so a page that answers at once and then sends
 * its body a byte at a time ends where one that never answers does.
 */
async function fetchInTime(url: string, opts: ResolveOptions): Promise<ResolvedSource> {
  const timeoutMs = opts.timeoutMs ?? 10_000;
  const controller = new AbortController();
  let timer: ReturnType<typeof setTimeout> | undefined;
  const late = new Promise<never>((_resolve, reject) => {
    timer = setTimeout(() => reject(new CitationResolveError(`Fetch timed out after ${timeoutMs}ms`, 'timeout')), heldTimerMs(timeoutMs));
  });
  try {
    return await Promise.race([doFetch(url, opts, opts.maxRedirects ?? 3, controller.signal), late]);
  } finally {
    clearTimeout(timer);
    // Whatever came of it, nothing is left open: a source given up on, or refused in the middle (its type, its size), goes on arriving until its connection is dropped.
    controller.abort();
  }
}

async function doFetch(url: string, opts: ResolveOptions, redirectsLeft: number, signal: AbortSignal): Promise<ResolvedSource> {
  const maxBytes = opts.maxBytes ?? 5 * 1024 * 1024;

  // A host the parser would spell again in time that grows with the square of
  // its length is not given to it: no timeout ends a parse, and fetch() would
  // parse the URL once more. Each such host is a name too long for any name
  // server, refused below as its lookup would be, only sooner.
  const long = longHostOf(url);
  const parsed = long ?? new URL(url);
  if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') {
    throw new CitationResolveError(
      `Refusing non-http(s) scheme: ${parsed.protocol}`,
      'bad_scheme',
      parsed.protocol,
    );
  }
  // The allowlist is checked before the host is resolved: the hostname comes
  // from the text being judged, and a DNS query for a host the operator did
  // not list is itself a request leaving the machine.
  if (!matchesAllowlist(parsed.hostname, opts.domainAllowlist)) {
    throw new CitationResolveError(
      `Host ${hostNamed(parsed.hostname)} not in IRIS_CITATION_DOMAINS allowlist`,
      'not_allowed_domain',
      hostNamed(parsed.hostname),
    );
  }
  if (long !== undefined) refuseLongName(long.hostname);
  await resolveAndCheckHost(parsed.hostname);

  const res = await fetch(url, {
    signal,
    redirect: 'manual',
    headers: {
      'user-agent': 'iris-eval-citation-verifier (+https://iris-eval.com)',
      accept: 'text/html, text/plain, application/pdf, application/xhtml+xml, */*;q=0.1',
    },
  });

  // Manual redirect chase — we re-check each target against SSRF rules.
  if (res.status >= 300 && res.status < 400) {
    const loc = res.headers.get('location');
    if (!loc) {
      throw new CitationResolveError(`Redirect with no Location header (${res.status})`, 'bad_status');
    }
    if (redirectsLeft <= 0) {
      throw new CitationResolveError(`Exceeded max redirects (${opts.maxRedirects ?? 3})`, 'redirect_loop');
    }
    // A Location that names a long host of its own goes to the guard above
    // as it is, before the parser resolves it against this page.
    const named = hostNamedBy(loc, parsed.protocol);
    const next = named !== undefined && longHostOf(named) !== undefined ? named : new URL(loc, url).toString();
    return doFetch(next, opts, redirectsLeft - 1, signal);
  }

  if (res.status < 200 || res.status >= 300) {
    throw new CitationResolveError(`Bad status ${res.status}`, 'bad_status', String(res.status));
  }

  const contentType = (res.headers.get('content-type') ?? '').toLowerCase();
  // We only extract text. PDFs could be supported later with pdf-parse
  // but that's an opt-in + heavy dep. For now we refuse non-text.
  const textLike =
    contentType.includes('text/') ||
    contentType.includes('xml') ||
    contentType.includes('json') ||
    contentType === '';
  if (!textLike) {
    throw new CitationResolveError(
      `Refusing non-text content-type: ${contentType}`,
      'not_text',
      contentType,
    );
  }

  // Stream with a byte cap so we don't DoS ourselves on a huge body.
  if (!res.body) {
    throw new CitationResolveError('Response had no body stream', 'bad_status');
  }
  const reader = res.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  let truncated = false;
  for (;;) {
    const { value, done } = await reader.read();
    if (done) break;
    total += value.byteLength;
    if (total > maxBytes) {
      truncated = true;
      chunks.push(value.slice(0, Math.max(0, maxBytes - (total - value.byteLength))));
      await reader.cancel();
      break;
    }
    chunks.push(value);
  }

  // Concat + decode. UTF-8 is good enough for this use case — any weird
  // encoding will surface as mojibake for the LLM judge, still safe.
  const buf = new Uint8Array(total > maxBytes ? maxBytes : total);
  let off = 0;
  for (const c of chunks) {
    buf.set(c, off);
    off += c.byteLength;
  }
  const text = new TextDecoder('utf-8', { fatal: false }).decode(buf);

  return {
    url: res.url || url,
    requestedUrl: url,
    status: res.status,
    contentType,
    text,
    truncated,
    fetchedAt: new Date().toISOString(),
    bytesFetched: Math.min(total, maxBytes),
    fromCache: false,
  };
}

export async function resolveSource(
  identifier: string,
  opts: ResolveOptions,
): Promise<ResolvedSource> {
  if (!opts.allowFetch) {
    throw new CitationResolveError(
      'Citation fetch is off. The operator turns it on: IRIS_CITATION_ALLOW_FETCH=1 for the server, allowFetch: true in code.',
      'fetch_disabled',
    );
  }

  const url = normalizeDoiToUrl(identifier);
  const cacheKey = url;
  const cached = cacheGet(cacheKey);
  if (cached) return cached;

  const fetched = await fetchInTime(url, opts);
  cacheSet(cacheKey, fetched);
  return fetched;
}
