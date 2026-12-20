/*
 * What the value of one argument may name.
 *
 * An action policy holds a call's arguments to globs, and what a value names
 * is decided by the tool that gets it: a path on POSIX, a path on Windows, a
 * URL, or no more than its text. The policy is not told which. So a value is
 * read in each of those ways, a deny rule fires on any reading, and an allow
 * rule is satisfied only by all of them.
 *
 * A glob is read by the same rules as the values it is held to. Read by
 * others, `https://docs.vendor.test/**` would match no URL: the empty piece
 * between the scheme and the host goes from the value and not from the glob.
 *
 * What is read here is the text of the value and nothing else. Where a link
 * or a mount leads, what a shell makes of a command line and what a server
 * answers to under another name are not in it. docs/custom-rules.md says so.
 *
 * Every pass below is one walk over the text, whatever it holds: the value
 * is written by whoever the policy is meant to hold.
 */
import { domainToASCII } from 'node:url';
import { normalise } from './text/normalise.js';

/** What one value can be read as. A reading is a path as a glob is matched against it: "/" between its pieces, and no piece empty or ".". */
export interface Readings {
  /** The value as a path or as text, look-alike characters folded: with its percent escapes decoded and as it was written, and where it holds a `..`, with that followed, with it left standing, and with it followed no higher than the root. */
  forms: readonly string[];
  /** The same before look-alike characters are folded, where there are any. An allow rule is held to these too: a name that only looks like the one it allows is another name. */
  sent: readonly string[];
  /** Where the value is a URL, what a URL parser reads, held to the glob read by the same parser. One entry for each way to read it, with the spellings of that one address. */
  url: readonly (readonly string[])[];
  /** The other files the same text can open, for a deny rule alone. */
  reach: readonly string[];
  /** The other spellings of the same page, for a deny rule alone. */
  urlReach: readonly string[];
  /** A `..` stands in the value, which can then be read in more ways than one. */
  escaping: boolean;
}

/** A glob, as each kind of reading is held to it. */
export interface PatternReadings {
  /** For `forms` and `reach`: look-alike characters folded. */
  text: string;
  /** For `sent`: as it is written, in both spellings Unicode has for a letter with an accent, as one character and as a letter and its mark. */
  sent: readonly string[];
  /** For a URL: the glob read as one where it names a scheme, and as its text where it does not. */
  url: readonly string[];
  /** A glob that begins with a drive, without it: for a path from the root that names no drive. */
  driveless?: string;
}

/* ------------------------------------------------------------------ *
 * Percent escapes
 * ------------------------------------------------------------------ */

/**
 * Escapes that write a character: a run of ASCII bytes, or the bytes of one
 * character of UTF-8, as the encoding allows them. `decodeURIComponent`
 * refuses none of these, so a value full of escapes that write nothing costs
 * no exception each. The run is bounded because an unbounded one, megabytes
 * long, exhausts the stack the engine matches on.
 */
const ESCAPED_CHARACTERS =
  /(?:%[0-7][0-9a-f]){1,64}|%(?:c[2-9a-f]|d[0-9a-f])%[89ab][0-9a-f]|%e0%[ab][0-9a-f]%[89ab][0-9a-f]|%e[1-9a-cef](?:%[89ab][0-9a-f]){2}|%ed%[89][0-9a-f]%[89ab][0-9a-f]|%f0%[9ab][0-9a-f](?:%[89ab][0-9a-f]){2}|%f[1-3](?:%[89ab][0-9a-f]){3}|%f4%8[0-9a-f](?:%[89ab][0-9a-f]){2}/gi;

/**
 * Percent escapes decoded ONCE, each where it stands.
 *
 * Iterated decoding is its own attack surface: it turns `%2525` into `%` and
 * invents a value nobody sent. So this decodes a single round, and the value
 * is read both ways.
 *
 * An escape that writes no character stays as it is, and keeps none of the
 * others from being decoded. Decoded all or not at all, a URL with one stray
 * `%` at its end hid every `%2e%2e` in it.
 */
function decodeEscapes(value: string): string {
  return value.includes('%') ? value.replace(ESCAPED_CHARACTERS, (escaped) => decodeURIComponent(escaped)) : value;
}

/* ------------------------------------------------------------------ *
 * Paths
 * ------------------------------------------------------------------ */

const DRIVE = /^[a-z]:$/i;
/** A scheme, as the first piece of a path. Two characters at least: one is a drive. */
const SCHEME = /^[a-z][a-z0-9+.-]+:$/i;

const slashed = (text: string): string => text.replace(/\\/g, '/');
const piecesOf = (path: string): string[] => path.split('/').filter((piece) => piece !== '' && piece !== '.');
const join = (absolute: boolean, pieces: readonly string[]): string => `${absolute ? '/' : ''}${pieces.join('/')}`;

/** How many of a path's first pieces are its root, which no `..` climbs above: a drive, or a URL's scheme and host. */
function rootOf(pieces: readonly string[]): number {
  const [first = '', second = ''] = pieces;
  if (DRIVE.test(first)) return 1;
  if (!SCHEME.test(first)) return 0;
  return first.toLowerCase() !== 'file:' || DRIVE.test(second) ? 2 : 1;
}

/** The pieces with each `..` followed, and dropped where nothing is left to climb out of but the root. */
function followed(pieces: readonly string[], root: number): string[] {
  const out: string[] = [];
  for (const piece of pieces) {
    if (piece !== '..') out.push(piece);
    else if (out.length > root) out.pop();
  }
  return out;
}

/** A relative path climbs above the folder it starts in. */
function leavesItsFolder(pieces: readonly string[]): boolean {
  let depth = 0;
  for (const piece of pieces) {
    depth += piece === '..' ? -1 : 1;
    if (depth < 0) return true;
  }
  return false;
}

/**
 * The readings of one path, which an allow rule and a deny rule both take.
 *
 * A path that holds a `..` is read in two ways by two authors.
 * `/workspace/../etc/passwd` READS /etc/passwd, and it also CLAIMS to be
 * under /workspace: an author who wrote `deny /workspace/**` meant to catch
 * the second, and one who wrote `allow /workspace/**` must not be satisfied
 * by the first. Both are carried.
 *
 * So is a `..` with nothing left to climb out of. Kept where it stands, it is
 * found by a glob written for it, `../**`. Dropped, it is what opens the
 * file: the folder above "/" is "/", so `/workspace/../../etc/passwd` is
 * /etc/passwd, and a drive and a URL's host are no different. Read only the
 * first way, a deny of `/etc/**` permitted it.
 */
function pathReadings(absolute: boolean, pieces: readonly string[]): string[] {
  if (!pieces.includes('..')) return [join(absolute, pieces)];
  const kept: string[] = [];
  for (const piece of pieces) {
    if (piece === '..' && kept.length > 0 && kept[kept.length - 1] !== '..') kept.pop();
    else kept.push(piece);
  }
  const readings = [join(absolute, kept), join(absolute, pieces)];
  const root = rootOf(pieces);
  // A relative path has no root: where it starts is not in the value (reachOf).
  if (absolute || root > 0) readings.push(join(absolute, followed(pieces, root)));
  // Under "/", a folder may be named `x:`. It is no drive there, and a `..` leaves it.
  if (absolute && root > 0) readings.push(join(true, followed(pieces, 0)));
  return readings;
}

/** What Windows lets stand after a name for the file or the folder itself: the name of the stream that is it. */
const OWN_STREAM = /(?:::\$data|:(?:\$i30)?:\$index_allocation)$/i;

/** A name as Windows opens it: without the dots and spaces at its end, and without the name of the stream that is the file itself. */
function windowsName(piece: string): string {
  let end = piece.length;
  const stream = OWN_STREAM.exec(piece.slice(-24));
  if (stream !== null) end -= stream[0].length;
  while (end > 0 && (piece[end - 1] === '.' || piece[end - 1] === ' ')) end -= 1;
  return end === 0 || end === piece.length ? piece : piece.slice(0, end);
}

/**
 * What else a path can open, for a deny rule.
 *
 * - A relative path that climbs further than the folder it starts in is deep
 *   ends at the root, on POSIX and on Windows. How deep that folder is, the
 *   value does not say, so `../../etc/passwd` is read as /etc/passwd too.
 * - Windows opens `\\?\C:\x`, `C:\x.` and `C:\x::$DATA` as `C:\x`, climbs no
 *   higher than the share in `\\server\share\..`, and takes `C:x` for a path
 *   from wherever that drive stands.
 * - A tool that trims what it is given opens what stands between the spaces.
 */
function reachOf(path: string): string[] {
  const trimmed = path.trim();
  return trimmed === path ? opens(path) : [...opens(path), ...pathReadings(trimmed.startsWith('/'), piecesOf(trimmed)), ...opens(trimmed)];
}

function opens(path: string): string[] {
  const absolute = path.startsWith('/');
  const pieces = piecesOf(path);
  const reach: string[] = [];
  const leaves = !absolute && leavesItsFolder(pieces);
  // Where a climb can leave what looked like a root (`\q:\..`), it is read as Windows opens it too.
  if (leaves || (absolute && rootOf(pieces) > 0)) {
    const climbed = followed(pieces, 0);
    reach.push(join(true, climbed), join(true, climbed.map(windowsName)));
  }
  if (SCHEME.test(pieces[0] ?? '')) return reach;

  // The prefix that hands Windows a path as it is, and the form of it for a share.
  const named = /^\/\/[?.]\//.test(path) ? path.slice(4).replace(/^unc\//i, '//') : path;
  let onWindows = named === path ? pieces : piecesOf(named);
  const fromDrive = /^([a-z]:)(.+)$/i.exec(onWindows[0] ?? '');
  if (fromDrive !== null) onWindows = [fromDrive[1], fromDrive[2], ...onWindows.slice(1)];
  onWindows = followed(onWindows, named.startsWith('//') ? 2 : rootOf(onWindows)).map(windowsName);
  const atRoot = !DRIVE.test(onWindows[0] ?? '') && (named.startsWith('/') || leaves);
  if (onWindows.length > 0) reach.push(join(atRoot, onWindows));
  return reach;
}

/* ------------------------------------------------------------------ *
 * URLs
 * ------------------------------------------------------------------ */

/** Where a value may be a URL: a scheme, after the spaces and control characters the parser drops. */
const BEGINS_AS_URL = /^[\u0000-\u0020]*[a-z][a-z0-9+.-]+:/i;
const DEFAULT_PORT: Readonly<Record<string, string>> = { 'http:': '80', 'ws:': '80', 'https:': '443', 'wss:': '443', 'ftp:': '21' };

const address = (protocol: string, host: string, rest: string): string => join(false, [protocol, ...(host === '' ? [] : [host]), ...piecesOf(slashed(rest))]);
/** A dot at the end of a host is the same host, spelled whole. */
const withoutFinalDot = (host: string): string => host.replace(/\.(?=$|:[^:]*$)/, '');

/**
 * No name longer than 253 characters resolves, and this many are enough to
 * write one that long with every letter and its accents apart.
 */
const LONG_HOST = 1024;

/** What stands before the host in the text of a URL, and the host with its port. A `file:` URL has one only after exactly two slashes. */
function hostIn(url: string): { before: number; host: string } {
  if (/^[\u0000-\u0020]*file:(?![\\/]{2}[^\\/])/i.test(url)) return { before: 0, host: '' };
  const before = /^[^:]*:[\\/]*(?:[^\\/?#]*@)?/.exec(url)?.[0].length ?? 0;
  return { before, host: /^[^\\/?#]*/.exec(url.slice(before))?.[0] ?? '' };
}

interface Address {
  url: URL;
  /** The text names a port, the default one too, which the parser leaves out. */
  portWritten: boolean;
}

/**
 * A URL as the parser reads it, in time that grows with the length of the
 * text. The parser puts the accents of a host in order, escaped ones too, in
 * time that grows with the square of how many there are. So a long host is
 * first brought down to what the parser makes of it: decoded once, without
 * the characters it drops, and without the zeros that may stand before a port
 * in any number. One that is still long, and outside ASCII, is the address
 * of no page.
 */
function addressOf(text: string): Address | null {
  const { before, host } = hostIn(text);
  const portWritten = /:\d+$/.test(host);
  let readable = text;
  if (host.length > LONG_HOST) {
    let name = decodeEscapes(host).replace(/\p{Default_Ignorable_Code_Point}+/gu, '').replace(/:0+(?=\d{1,5}$)/, ':');
    if (name.length > LONG_HOST) name = normalise(name).text;
    if ((name.length > LONG_HOST && BEYOND_ASCII.test(name)) || /[\\/?#@%]/.test(name)) return null;
    readable = `${text.slice(0, before)}${name}${text.slice(before + host.length)}`;
  }
  const url = URL.parse(readable);
  return url === null ? null : { url, portWritten };
}

/**
 * The addresses a value can be, as a URL parser reads it (the URL Standard's,
 * which Node and browsers carry): none, one, or two where parsers differ.
 *
 * They differ on a "\" before an "@". By the URL Standard the host ends at
 * the first, and by RFC 3986 it begins after the second.
 */
function addressesOf(value: string): { slashes: boolean; addresses: Address[] } {
  // The parser drops tabs and line breaks wherever they stand, in the scheme too.
  const bare = value.replace(/[\t\n\r]/g, '');
  const scheme = BEGINS_AS_URL.exec(bare)?.[0];
  if (scheme === undefined) return { slashes: false, addresses: [] };
  const after = bare.slice(scheme.length);
  const slashes = /^[\\/]/.test(after);
  const first = addressOf(bare);
  // No host: `mailto:`, `urn:`, or a text whose first word ends in a colon. It is the address of no page, and its text is all there is to read.
  const addresses = first === null || (first.url.host === '' && first.url.protocol !== 'file:') ? [] : [first];
  const authority = /^\/\/([^/?#]*)/.exec(after)?.[1] ?? '';
  const at = authority.lastIndexOf('@');
  if (at !== -1 && authority.slice(0, at).includes('\\')) {
    const second = addressOf(`${scheme}//${authority.slice(at + 1)}${after.slice(2 + authority.length)}`);
    if (second !== null && second.url.host !== '') addresses.push(second);
  }
  return { slashes, addresses };
}

/**
 * A value's readings as a URL: the host in one spelling whatever it was
 * written as (an address in hexadecimal, a name in capitals, an escape), the
 * credentials gone, and the path with each `..` followed.
 *
 * An allow rule needs it for its wildcards: `https://evil.test?.vendor.test`
 * matches `https://*.vendor.test` as text, and goes to evil.test.
 */
function urlReadings(value: string): Pick<Readings, 'url' | 'urlReach'> & { files: string[] } {
  const { slashes, addresses } = addressesOf(value);
  const url: string[][] = [];
  const reach = new Set<string>();
  const files: string[] = [];
  for (const { url: { protocol, host: asParsed, port, pathname, search, hash }, portWritten } of addresses) {
    const host = withoutFinalDot(asParsed);
    const hosts = portWritten && port === '' && DEFAULT_PORT[protocol] !== undefined ? [host, `${host}:${DEFAULT_PORT[protocol]}`] : [host];
    // No escape spans two of the parts, so each is decoded once.
    const [path, query, fragment] = [pathname, search, hash].map(decodeEscapes);
    const read = hosts.map((at) => address(protocol, at, `${path}${query}${fragment}`));
    // A scheme and no slash after it is a URL to the parser, and as likely a text: for an allow rule it is a text.
    if (slashes) url.push(read);
    // What stands after the "#" is not sent, and a page is the same page whatever its query.
    const rests = new Set([`${pathname}${search}${hash}`, `${pathname}${search}`, pathname, `${path}${query}`, path]);
    for (const rest of rests) {
      // A server that decodes `%2f..%2f` follows the climb it finds there, which the parser left standing.
      for (const at of hosts) for (const reading of pathReadings(false, piecesOf(address(protocol, at, rest)))) reach.add(reading);
    }
    if (protocol === 'file:') files.push(host === '' ? path.replace(/^\/(?=[a-z]:)/i, '') : `//${host}${path}`);
  }
  const named = new Set(url.flat());
  return { url, urlReach: [...reach].filter((reading) => !named.has(reading)), files };
}

/** A glob for URLs with its host in the spelling the parser gives one; undefined for a glob that names no scheme. */
function urlPattern(glob: string): string[] | undefined {
  const parts = /^((?:\*(?=:[\\/]{2})|[a-z*?][a-z0-9+.*?-]+):)[\\/]+([^\\/]*)([\s\S]*)$/i.exec(glob);
  if (parts === null) return undefined;
  const [, scheme, authority, rest] = parts;
  const protocol = scheme.toLowerCase();
  // `file:///x` names no host: what follows the third slash is the path. Nor does `file://C:/x`.
  if (protocol === 'file:' && (!/^file:[\\/]{2}[^\\/]/i.test(glob) || DRIVE.test(authority))) return [pathReadings(false, [protocol, ...piecesOf(slashed(`${authority}${rest}`))])[0]];
  const named = authority.slice(authority.lastIndexOf('@') + 1);
  const wild = /[*?]/;
  let host = named;
  if (!wild.test(named)) host = URL.parse(`${wild.test(protocol) ? 'https:' : protocol}//${named}/`)?.host ?? named;
  else if (wild.test(protocol) || DEFAULT_PORT[protocol] !== undefined) {
    const port = `:${DEFAULT_PORT[protocol]}`;
    // Label by label: one with a wildcard is not a name a parser takes.
    host = (named.endsWith(port) ? named.slice(0, -port.length) : named)
      .split('.')
      .map((label) => (/[^\u0000-\u007f]/.test(label) && !wild.test(label) ? domainToASCII(label) || label : label.toLowerCase()))
      .join('.');
  }
  const pieces = piecesOf(slashed(rest));
  host = withoutFinalDot(host);
  // `localhost:*` is any port of that host, the default one among them, which is seldom written. `*:*` asks for a port that is.
  const anyPort = /^(.*[^*].*):\*$/.exec(host)?.[1];
  return [...new Set([host, ...(anyPort === undefined ? [] : [anyPort])])].map((at) => pathReadings(false, [protocol, ...(at === '' ? [] : [at]), ...pieces])[0]);
}

/* ------------------------------------------------------------------ *
 * A value, and a glob
 * ------------------------------------------------------------------ */

/** White space as the fold leaves it, and nothing else changed. */
const asWritten = (text: string): string => text.replace(/[\t\n\v\f\r ]+/g, (run) => (/[\n\r]/.test(run) ? '\n' : ' '));
const BEYOND_ASCII = /[^\u0000-\u007f]/;

/** Every way one value is read. */
export function readingsOf(value: string): Readings {
  const forms = new Set<string>();
  const sent = new Set<string>();
  const reach = new Set<string>();
  let escaping = false;
  const read = (text: string): string => slashed(normalise(text).text);
  const decoded = decodeEscapes(value);
  for (const text of decoded === value ? [value] : [decoded, value]) {
    const path = read(text);
    const pieces = piecesOf(path);
    escaping ||= pieces.includes('..');
    for (const reading of pathReadings(path.startsWith('/'), pieces)) forms.add(reading);
    for (const reading of reachOf(path)) reach.add(reading);
    if (BEYOND_ASCII.test(text)) {
      const written = slashed(asWritten(text));
      for (const reading of pathReadings(written.startsWith('/'), piecesOf(written))) sent.add(reading);
    }
  }
  const { url, urlReach, files } = urlReadings(value);
  for (const file of files) {
    const path = read(file);
    for (const reading of [...pathReadings(path.startsWith('/'), piecesOf(path)), ...reachOf(path)]) reach.add(reading);
  }
  return { forms: [...forms], sent: [...sent], url, reach: [...reach].filter((reading) => !forms.has(reading)), urlReach, escaping };
}

/** A glob, read by the rules its values are read by. */
export function patternReadings(glob: string): PatternReadings {
  const canonical = (path: string): string => pathReadings(path.startsWith('/'), piecesOf(path))[0];
  const text = canonical(slashed(normalise(glob).text));
  const written = canonical(slashed(asWritten(glob)));
  const url = urlPattern(glob);
  const both = (spelled: string): string[] => [...new Set([spelled, spelled.normalize('NFC'), spelled.normalize('NFD')])];
  return {
    text,
    sent: both(written),
    url: (url ?? [written]).flatMap(both),
    // `C:/**` and `C:/**/*.*` name nothing but the drive: without it, they are every path there is.
    ...(/^[a-z]:\/.*[^/*?.]/is.test(text) ? { driveless: text.slice(2) } : {}),
  };
}
