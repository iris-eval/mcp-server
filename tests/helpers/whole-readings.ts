/*
 * A policy's answer worked out the long way, and values to ask it about.
 *
 * A rule reads a URL as each spelling of its host before each version of
 * what follows it, and the policy matches a glob against the hosts and the
 * rests apart (action-policy.ts, matchUrl and allowedBy). Here every reading
 * is written out whole and the glob is matched against each: the two must
 * give the same answer to every question.
 */
import { compileActionPolicy, matchGlob, matchPolicyRule, readCall, valueAsString, type PolicyRule } from '../../src/eval/action-policy.js';
import { addressRule, heldToAddress, heldToRemote, listedAddresses, LISTED_MOST, plainTwin } from '../../src/eval/allowed-address.js';
import { patternReadings as readGlob, readingsOf as readValue, type PatternReadings, type Readings, type UrlAddress, type UrlSpread } from '../../src/eval/argument-readings.js';

/** Each text and each glob is read once, here as in a policy, however many rules ask about it. */
const values = new Map<string, Readings>();
const globs = new Map<string, PatternReadings>();
const readingsOf = (text: string): Readings => values.get(text) ?? values.set(text, readValue(text)).get(text)!;
const patternReadings = (glob: string): PatternReadings => globs.get(glob) ?? globs.set(glob, readGlob(glob)).get(glob)!;

/** Each head before each rest, written out: a rest of '' is the head alone. */
export function wholeUrlReadings(spreads: readonly UrlSpread[]): string[] {
  return spreads.flatMap(({ heads, rests }) => heads.flatMap((head) => rests.map((rest) => (rest === '' ? head : `${head}/${rest}`))));
}

/** The texts a value holds, as the policy reads them: a deny rule looks inside lists, an allow rule is not satisfied by one. */
function textsOf(value: unknown, insideLists: boolean): string[] {
  if (Array.isArray(value)) return insideLists ? value.flatMap((each) => textsOf(each, true)) : [];
  const text = valueAsString(value);
  return text === null ? [] : [text];
}

export type DeniedAs = 'text' | 'url' | 'reach' | null;

/** A deny rule's answer, every reading matched whole against the glob: which kind of reading it fires on, first, or null. */
export function deniedWhole(glob: string, value: unknown): DeniedAs {
  const values: Readings[] = textsOf(value, true).map(readingsOf);
  if (values.length === 0) return null;
  const folded = (reading: string): string => reading.toLowerCase();
  const { text: written, url: urlGlobs, urlAddress, driveless } = patternReadings(glob);
  const text = values.flatMap((each) => each.forms).map(folded);
  const url = values.flatMap((each) => wholeUrlReadings(each.urlReach)).map(folded);
  const reach = values.flatMap((each) => each.reach).map(folded);
  const asText = folded(written);
  const asUrl = [...urlGlobs, ...urlAddress].map(folded);
  if (text.some((form) => matchGlob(asText, form))) return 'text';
  if (url.some((form) => asUrl.some((pattern) => matchGlob(pattern, form)))) return 'url';
  if (reach.some((form) => matchGlob(asText, form))) return 'reach';
  if (driveless !== undefined && [...text, ...reach].some((form) => form.startsWith('/') && matchGlob(folded(driveless), form))) return 'reach';
  return null;
}

/** An allow rule's answer, every reading matched whole against the glob, for each value by itself. */
export function allowedWhole(glob: string, value: unknown): boolean {
  const values = textsOf(value, false);
  return values.length > 0 && values.every((each) => meetsWhole(glob, each, true));
}

function meetsWhole(written: string, value: string, wrappers: boolean): boolean {
  if (value === written) return true;
  const { anyText, url, remote, inside, own } = addressRule(written);
  // Each address of a list by itself, to the rule or to the one at its place in a rule that writes a list.
  const listed = listedAddresses(value);
  if (listed !== undefined && !anyText && url !== undefined && heldToAddress(url, value, matchGlob) !== 'whole') {
    const each = listedAddresses(written) ?? [];
    if (listed.length > LISTED_MOST) return false;
    return each.length > 0 ? each.length === listed.length && listed.every((part, i) => meetsWhole(each[i], part, wrappers)) : listed.every((part) => meetsWhole(written, part, wrappers));
  }
  const read = readingsOf(value);
  const { text, sent, url: parsed, urlAllow } = patternReadings(written);
  if (!read.forms.every((form) => matchGlob(text, form)) || !(read.sent.length > 0 ? read.sent : read.forms).every((form) => sent.some((pattern) => matchGlob(pattern, form)))) return false;
  const named = (addresses: readonly UrlAddress[]): boolean => addresses.every(({ heads, rest }) => heads.some((head) => [...parsed, ...urlAllow].some((pattern) => matchGlob(pattern, rest === '' ? head : `${head}/${rest}`))));
  const held = anyText ? 'whole' : url === undefined || heldToAddress(url, value, matchGlob);
  if (held === 'whole') return named(read.url.filter((address) => address.parsed));
  if (!held) return false;
  if (remote !== undefined && !read.forms.every((form) => heldToRemote(remote.read, form, matchGlob))) return false;
  if (remote !== undefined && !read.sent.every((form) => remote.sent.some((rule) => heldToRemote(rule, form, matchGlob)))) return false;
  if (wrappers && read.inside !== undefined && !meetsWhole(written, read.inside, false) && !(inside !== undefined && meetsWhole(inside, read.inside, false))) return false;
  // A host the parser refuses and the rule writes itself, or a user and no host in both: both with a plain one.
  const twin = own === undefined ? undefined : plainTwin(own, value);
  if (read.unreadable) return own !== undefined && twin !== undefined && meetsWhole(own.glob, twin, wrappers);
  return named(read.url);
}

/** One rule of each kind for a glob, as a policy compiles it. */
export function rulesFor(glob: string): { deny: PolicyRule; allow: PolicyRule } {
  const rule = (kind: 'deny' | 'allow'): PolicyRule => {
    const compiled = compileActionPolicy({ [kind]: [{ tool: 'open', args: { '/at': glob } }] });
    if ('error' in compiled) throw new Error(`${glob}: ${compiled.error}`);
    return compiled.policy[kind][0];
  };
  return { deny: rule('deny'), allow: rule('allow') };
}

/** The policy's own answers for one value, to each rule: what a deny rule fires on, and whether an allow rule is satisfied. */
export function judged(rules: readonly { deny: PolicyRule; allow: PolicyRule }[], value: unknown): { denied: DeniedAs; allowed: boolean }[] {
  const call = readCall('open', { at: value });
  return rules.map(({ deny, allow }) => {
    const [denial] = matchPolicyRule(deny, 0, call, true).bindings;
    return { denied: denial.matched ? (denial.readAs ?? 'text') : null, allowed: matchPolicyRule(allow, 0, call, false).matched };
  });
}

/* ------------------------------------------------------------------ *
 * Values from the factors that multiply a URL's readings
 * ------------------------------------------------------------------ */

/** A small seeded generator (mulberry32): the same seed, the same values. */
function seeded(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = state;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

const LONG = 1_100;
const SCHEMES = ['http', 'https', 'HTTP', 'ws', 'ftp', 'file', 'postgres', 'postgresql+x', 'mssql', 'redis', 'ssh', 's3', 'x-y+z', 'mailto'];
const HOSTS = [
  'h.test', 'Internal.Corp', 'evil.test', 'docs.vendor.test', 'a.evil.test.', 'localhost', 'LOCALHOST', '127.0.0.1', '169.254.169.254', '0x7f.0.0.1', '127.1', '2130706433', '%31%32%37.0.0.1',
  '[::1]', '[0:0:0:0:0:0:0:1]', '[::ffff:7f00:1]', '[::ffff:a9fe:a9fe]', '[::ffff:169.254.169.254]', '[0:0:0:0:0:FFFF:7F00:1]', '[::7f00:1]',
  '0--1.ipv6-literal.net', '0--ffff-7f00-1.ipv6-literal.net', '0--FFFF-A9FE-A9FE.ipv6-literal.net', '127\u30020\u30020\u30021', '\uff11\uff12\uff17.0.0.1', 'DB\u3002Internal', 'xn--fiq228c.test', '\u4e2d\u6587.test',
  '', '.', '..', '...', 'C:', 'c$', 'a%2fb', 'a%2f..%2fb', 'h\u0130.test', 'h\u03a3.test', '*', `${'\u4e2d'.repeat(LONG)}.evil.test`, `xn--${'9a'.repeat(LONG / 2)}.test`, `0x${'0'.repeat(LONG)}7f.0.0.1`,
  // What a client reads where the parser does not: lists of hosts, escaped too, addresses with a zone, escaped too and of other characters, a "\" a lookup drops, an IPv4 address in brackets, alone or after a user, a `#` libpq reads on through, and SQL Server's instance and properties.
  'docs.vendor.test,evil.test', 'h.test:80,127.0.0.1', 'a,,b', ',', '[fe80::1%25eth0]', '[::ffff:7f00:1%eth0]', 'h.test%2C127.0.0.1', '[::1%25%6c%6f]', '\\evil.test', 'docs.vendor.test\\evil.test', '127.0.0.1%23x', '[127.0.0.1]', '[u@127.0.0.1]', '[::1%25a+b]', 'h.test#,evil.test', 'evil.test\\SQL', '127.0.0.1:80;x=y',
  // A name before a zero byte, a name before a tag, and one before a digest.
  'evil.test%00.vendor.test', '127.0.0.1%2500x', 'nginx:latest',
  // A host the parser refuses, and the folder of a socket as libpq takes one in the host.
  'My Vault', 'My Vault', '%2Frun%2Fpg', `nginx:1.2@sha256:${'0123456789abcdef'.repeat(4)}`,
];
const CREDENTIALS = ['', '', '', 'u:p@', 'x\\@', 'a@b@', 'U:P@', 'x\\y\\@', 'x\\y@', 'u#p@'];
const PORTS = ['', '', '', ':80', ':443', ':8080', ':0080', ':21', ':6379', ':*'];
const PIECES = ['a', 'B', 'etc', 'passwd', 'ETC', '..', '.', '', '%2e%2e', '%2E%2E', '%2f..%2f', 'x%2f..%2f', '..%2f', '%252e%252e', 'secrets', '.env', 'id_rsa', 'k.pem', '*', '?', 'C:', 'c$', 'Windows', 'win.ini', '\u03a3', '\u0130', '\uff0e\uff0e', 'a\\..', ' ', '%20', '@', 'x;y', '..;'];
const QUERIES = ['', '', '?q', '?q/../x', '?a=%2e%2e/b', '?/../../etc/passwd', '?..', '?%2f..%2f', '?@evil.test', '?host=evil.test', '?hostaddr=127.0.0.1,::1', '? host = \\evil.test &port=6379', '?host=/run&port=80', '?host=,@x'];
const FRAGMENTS = ['', '', '#h', '#h/../x', '#/../..', '#%2e%2e/c', '#@127.0.0.1/x'];
const PATHS = [
  '/etc/passwd', '/workspace/../etc/passwd', '../../etc/passwd', 'C:\\x\\..\\Windows\\win.ini', '\\\\?\\C:\\Windows\\win.ini', '\\\\.\\Z:\\..\\C:\\Windows', '\\\\localhost\\C$\\Windows\\win.ini',
  '\\\\;LanmanRedirector\\localhost\\C$\\x\\..\\Windows', '\\\\?\\GLOBALROOT\\??\\Global\\C:\\Windows', '\\\\?\\UNC\\127.0.0.1\\c$\\x', '/a/%2e%2e/etc', 'C:..\\x', '\\Windows\\win.ini', 'src/../../secrets/.env',
  '\\\\.\\Global.\\C:.\\Windows\\win.ini', '//./GLOBALROOT./??./C:/Windows', '\\\\?\\Global.\\C:\\Windows', '\\\\.\\Global..\\C:\\Windows',
  // Addresses with no scheme, and a text that begins with one.
  'git@127.0.0.1:org/x', 'git@[::1]:a/../b', 'u@evil.test:/etc/passwd', 'me@h.test: a/b', 'git@evil.test:x.vendor.test:a', 'x@evil.test:y@docs.vendor.test:a/b', 'git@docs.vendor.test:a/b',
];

/** `count` values, each a URL or a path built from those factors, a few of them lists. */
export function generatedValues(seed: number, count: number): unknown[] {
  const random = seeded(seed);
  const pick = <T>(list: readonly T[]): T => list[Math.floor(random() * list.length)];
  const url = (): string => {
    const scheme = pick(SCHEMES);
    const slashes = scheme === 'mailto' || random() < 0.05 ? '' : random() < 0.9 ? '//' : pick(['/', '///', '\\\\', '/\\']);
    const host = pick(HOSTS);
    const authority = `${pick(CREDENTIALS)}${host}${host.startsWith('[') || !host.includes(':') ? pick(PORTS) : ''}`;
    // Two parsers: what one takes for the host, the other takes for the start of the path.
    const second = random() < 0.15 ? `\\@${pick(HOSTS)}${pick(PORTS)}` : '';
    const pieces = Array.from({ length: Math.floor(random() * 6) }, () => pick(PIECES));
    return `${scheme}:${slashes}${authority}${second}${pieces.length > 0 || random() < 0.5 ? '/' : ''}${pieces.join(random() < 0.9 ? '/' : '\\')}${pick(QUERIES)}${pick(FRAGMENTS)}`;
  };
  const one = (): string => {
    const text = random() < 0.85 ? url() : `${pick(PATHS)}${random() < 0.3 ? `/${pick(PIECES)}` : ''}`;
    const around = random();
    // Spaces and control characters the parser drops, at either end or inside the scheme.
    if (around < 0.08) return ` ${text} `;
    if (around < 0.12) return `\t${text}`;
    if (around < 0.15) return text.replace(':', '\n:');
    if (around < 0.18) return `\u0001${text}`;
    // What urllib takes off a URL.
    if (around < 0.2) return `<${text}>`;
    if (around < 0.22) return `URL:${text}`;
    return text;
  };
  return Array.from({ length: count }, () => (random() < 0.05 ? [one(), one()] : one()));
}

/** Globs of each shape a rule is written in: one that splits at a host, one that does not, and one with no scheme. */
export const GLOBS = [
  '**', '/etc/**', '**/.env', '**/*.pem', '**/secrets/**', '**/id_rsa', '*delete_*', 'https://internal.*/**', 'http://127.0.0.1/**', 'http://127.0.0.1:*/**', 'http://169.254.169.254/**',
  'http://[::ffff:a9fe:a9fe]/**', 'http://[::1]:*/**', 'https://*.evil.test/**', 'https://**', '**evil**', 'http:/**/etc/**', '*:/**/passwd', '*:/*/etc/passwd', 'postgres://127.0.0.1/**', 'redis://127.0.0.1:*/**',
  'file:///etc/**', 'file://localhost/**', 'C:/Windows/**', 'http://localhost/a/**', '**/a/**/b', 'http*://*/**/x', '**/..', '../**', 'https://h.test/a/*', 'ssh://*/**', 'http://0--1.ipv6-literal.net:8080/**',
  'https://*.vendor.test/**', 'https://docs.vendor.test/**', 'http://evil.test', 'http:/evil.test/**/c', '*://*/**', '*:/*', '**/etc/passwd', 'http://h.test/**/..', 's3://*/**', 'x-y+z://**', '//localhost/**',
  // A `**` before a host, and what must follow it: a glob that can stand at more than one place after a host.
  '**/evil.test/**', '**/127.0.0.1/b', '**/h.test/a/**', '*:/**/a/b', 'postgres://internal.corp/**', '**/internal.corp/**/etc/**',
  // A host a client reads where the parser does not.
  'postgres://evil.test/**', 'ssh://[::1]/**', 'ssh://127.0.0.1/**', 'postgres://evil.test:6379/**', 'postgres*://localhost/**', 'postgres://u@/**', 'mssql://evil.test/**', 'mssql://127.0.0.1:80;**', 'mssql://127.0.0.1*',
  // No host written, an address with no scheme, what a client takes off a URL, and a wildcard for a tag.
  'ssh:///**', 'redis:/etc/**', 's3://*.vendor.test/**', '*://**', 'git@*.vendor.test:*', '*@docs.vendor.test:a/**', '*.test:a/**', '<*://*.vendor.test/**', 'URL:*/**', '*://nginx:*', 'redis://nginx*', 'ssh://*:*/**',
  // A host the parser refuses, written by the rule itself.
  's3://My Vault/**', 'redis://My Vault/**', 'ssh://My Vault/**', 'postgres://My Vault/**',
];
