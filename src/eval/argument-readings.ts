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
import { expandIpv6, ipv6LiteralName, mappedIpv4 } from '../utils/ip-address.js';
import { normalise } from './text/normalise.js';

/**
 * The fold of each of a value's texts, in turn. Most end as the one before
 * did, a URL read at one host and then at another or decoded and as it was
 * written, and what they share is folded once. A text may be parted before
 * any visible character of ASCII, which joins nothing that stands before it,
 * and after one, but not before a mark or a character that is dropped, which
 * may join it.
 */
function folding(): (text: string) => string {
  let last = '';
  let lastFolded = '';
  return (text) => {
    let same = 0;
    for (let step = Math.min(last.length, text.length); step > 0; step >>= 1) {
      while (same + step <= Math.min(last.length, text.length) && last.endsWith(text.slice(text.length - same - step, text.length - same), last.length - same)) same += step;
    }
    const parted = [last, text].every((each) => same === each.length || /[!-~]/.test(each[each.length - same - 1]));
    let shared = text.slice(text.length - same);
    if (!parted || /^[\p{M}\p{Cf}\s\uFF9E\uFF9F]/u.test(shared)) shared = shared.replace(/^[^!-~]+/, '');
    let folded: string;
    if (shared === '') folded = normalise(text).text;
    else {
      const before = normalise(last.slice(0, last.length - shared.length)).text;
      folded = `${normalise(text.slice(0, text.length - shared.length)).text}${lastFolded.slice(before.length)}`;
    }
    [last, lastFolded] = [text, folded];
    return folded;
  };
}

/** The fold of the value being read, begun again with each (readingsOf). */
let fold = folding();

const BEYOND_ASCII = /[^\u0000-\u007f]/;

/** What one value can be read as. A reading is a path as a glob is matched against it: "/" between its pieces, and no piece empty or ".". */
export interface Readings {
  /** The value as a path or as text, look-alike characters folded: with its percent escapes decoded and as it was written, and where it holds a `..`, with that followed, with it left standing, and with it followed no higher than the root. */
  forms: readonly string[];
  /** The same before look-alike characters are folded, where there are any. An allow rule is held to these too: a name that only looks like the one it allows is another name. */
  sent: readonly string[];
  /** Where the value is a URL, what a client reads, held to the glob read by the same rules. One entry for each address it names (UrlAddress). */
  url: readonly UrlAddress[];
  /** The value is written as a URL, a slash after its scheme, that the parser does not read as one. It names no page an allow rule for a host can be held to, so none is met by it. */
  unreadable: boolean;
  /** The value itself, and the URL in it where it is one with what Python's urllib takes off one round it (unwrapped). An allow rule is held to that URL as a value of its own. */
  value: string;
  inside?: string;
  /** The other files the same text can open, for a deny rule alone. */
  reach: readonly string[];
  /** Every spelling of the page, for a deny rule alone, as hosts and what follows them (UrlSpread). */
  urlReach: readonly UrlSpread[];
  /** A `..` stands in the value, which can then be read in more ways than one. */
  escaping: boolean;
}

/**
 * Readings of a URL, each head before each rest: `http:/host` and `a/b` are
 * the reading `http:/host/a/b`, and a rest of '' is the head alone. A URL is
 * read with each spelling of its host and each version of its path, so
 * written out whole they are a product, and each new spelling multiplies the
 * text a rule is matched against. Spread, each is written once. A reading
 * whose climb leaves its host is a head of its own, with the rest ''.
 */
export interface UrlSpread {
  heads: readonly string[];
  rests: readonly string[];
}

/**
 * One address a URL names, for an allow rule: each spelling of its host after
 * the scheme (`https:/h.test`), and what follows the host (`a/b?q`), which is
 * the same after every spelling and every host of a list, and is read once.
 * Written out whole, they are `https:/h.test/a/b?q`, and a rest of '' is the
 * head alone.
 *
 * A host before a colon that writes no port is read with that colon too,
 * `docker:/nginx:/latest`, which a wildcard in the place of a port takes
 * (taggedPattern).
 */
export interface UrlAddress {
  heads: readonly string[];
  rest: string;
  /** It is the one the URL parser reads. A rule for any host is held to that alone. */
  parsed: boolean;
}

/** A glob, as each kind of reading is held to it. */
export interface PatternReadings {
  /** For `forms` and `reach`: look-alike characters folded. */
  text: string;
  /** For `sent`: as it is written, in both spellings Unicode has for a letter with an accent, as one character and as a letter and its mark. */
  sent: readonly string[];
  /** For a URL: the glob read as one where it names a scheme, and as its text where it does not. */
  url: readonly string[];
  /** For a deny rule: the glob with its host read as the address it spells, as a value's host is (`[::ffff:a9fe:a9fe]` is 169.254.169.254). An allow rule is held to the host as it is written. */
  urlAddress: readonly string[];
  /** For an allow rule: the glob whose wildcard takes a word after a host and a colon (taggedPattern). */
  urlAllow: readonly string[];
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
export function decodeEscapes(value: string): string {
  return value.includes('%') ? value.replace(ESCAPED_CHARACTERS, (escaped) => decodeURIComponent(escaped)) : value;
}

/* ------------------------------------------------------------------ *
 * Paths
 * ------------------------------------------------------------------ */

/**
 * The signs a scheme is written in after its first letter: letters, digits,
 * `+`, `.`, `_` and `-`, which stays last in a class. The parser takes no `_` in a scheme, and SQLAlchemy
 * writes one in a driver's name, `oracle+cx_oracle:`, and keeps the host as
 * written. Every place the policy asks whether a text begins with a scheme
 * reads these signs, and only the parser is given a `-` for the `_` (parseUrl).
 */
export const SCHEME_SIGNS = 'a-z0-9+._-';
/** A scheme's name. */
export const SCHEME_NAME = `[a-z][${SCHEME_SIGNS}]*`;
/** A scheme's name of two signs at least: one before a colon is a drive. */
export const LONGER_THAN_A_DRIVE = `(?![a-z]:)${SCHEME_NAME}`;
/** A scheme's name as a glob writes it, a wildcard in it or not. The `-` the signs end with stays last. */
const WILD_SCHEME = `[a-z*?][*?${SCHEME_SIGNS}]*`;
/** A driver's name after a `+`, as SQLAlchemy writes one, or none. */
const DRIVER = `(?:\\+[${SCHEME_SIGNS}]+)?`;

const DRIVE = /^[a-z]:$/i;
/** A scheme, as the first piece of a path. Two characters at least: one is a drive. */
export const SCHEME = new RegExp(`^${LONGER_THAN_A_DRIVE}:$`, 'i');

const slashed = (text: string): string => text.replace(/\\/g, '/');
const piecesOf = (path: string): string[] => path.split('/').filter((piece) => piece !== '' && piece !== '.');
const join = (absolute: boolean, pieces: readonly string[]): string => `${absolute ? '/' : ''}${pieces.join('/')}`;
/** A path of "/"s as its pieces make it, in one walk that parts it nowhere: `join(false, piecesOf(path))`. */
function tidy(path: string): string {
  const text = /\/\.?\//.test(path) ? path.replace(/\/(?:\.?\/)+/g, '/') : path;
  const from = text.startsWith('/') ? 1 : text.startsWith('./') ? 2 : 0;
  const to = text.endsWith('/') ? text.length - 1 : text.endsWith('/.') ? text.length - 2 : text.length;
  const held = from < to ? text.slice(from, to) : '';
  return held === '.' ? '' : held;
}
/** A tidy path holds a `..`. */
const CLIMBS = /(?:^|\/)\.\.(?:\/|$)/;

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

/** A tidy path with each `..` followed inside it, and how many are left, which go on above it. Read from its end, where a `..` takes the next piece that no other has taken. */
function climbedOut(path: string): { left: string; above: number } {
  if (!CLIMBS.test(path)) return { left: path, above: 0 };
  const runs: string[] = [];
  let above = 0;
  let from = path.length + 1;
  let kept = -1;
  for (let to = path.length; to >= 0; to = from - 1) {
    let at = to === 0 ? 0 : path.lastIndexOf('/', to - 1) + 1;
    const up = to - at === 2 && path.startsWith('..', at);
    if (!up && above === 0) {
      if (kept === -1) kept = to;
      // The pieces up to the next `..` all stay.
      const next = path.lastIndexOf('/../', at - 4);
      at = next !== -1 ? next + 4 : path.startsWith('../') ? 3 : 0;
    } else {
      if (kept !== -1) runs.push(path.slice(from, kept));
      kept = -1;
      above += up ? 1 : -1;
    }
    from = at;
  }
  if (kept !== -1) runs.push(path.slice(from, kept));
  return { left: runs.reverse().join('/'), above };
}

/** A tidy path with each `..` followed no higher than its first piece: `followed(piecesOf(path), 1)`. */
function followedInside(path: string): string {
  let from = 0;
  while (path.startsWith('../', from)) from += 3;
  const first = path.indexOf('/', from);
  if (first === -1) return path.endsWith('..') && path.length - from === 2 ? '' : path.slice(from);
  const { left } = climbedOut(path.slice(first + 1));
  return left === '' ? path.slice(from, first) : `${path.slice(from, first)}/${left}`;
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
 *   from wherever that drive stands. Behind `\\?\` and `\\.\`, Node follows a
 *   climb from the prefix itself, past a drive or a share to another, and
 *   `Global\C:\x` and `GLOBALROOT\??\C:\x` are `C:\x` (fromTheRoot). A
 *   share named through the redirector, `\\;LanmanRedirector\server\share`,
 *   is that share. A drive's administrative share on this machine is the
 *   drive: `\\localhost\C$\x` is `C:\x`.
 * - A tool that trims what it is given opens what stands between the spaces.
 * - A text that begins with a scheme is read as Windows names each piece of
 *   it too, with a climb followed as far as its scheme and host, and past
 *   them, as a text with no scheme is: a deny rule for
 *   `oracle+cx_oracle://evil.test/**` reads `oracle+cx_oracle://evil.test.\x`.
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

  // The prefix that hands Windows a path as it is. Node follows a climb behind it from the prefix itself, past a drive or a share to another: `\\?\Z:\..\C:\x` is C:\x.
  const behind = /^\/\/[?.]\//.test(path) ? path.slice(4) : undefined;
  const behindPieces = behind === undefined ? [] : piecesOf(behind);
  // Behind `\\.\`, Windows drops one period from the end of a piece, the prefix's own names among them: `\\.\Global.\C:.\x` is C:\x. Behind `\\?\` it reads each as written.
  const asOpened = (rest: string): string => (path[2] === '.' ? join(false, piecesOf(rest).map((piece) => (/[^.]\.$/.test(piece) ? piece.slice(0, -1) : piece))) : rest);
  const rests = behind === undefined ? [] : behindPieces.includes('..') ? [behind, join(false, followed(behindPieces, 0))] : [behind];
  // And the form of it for a share, from the root of the names Windows gives its objects too, beside what stands behind the prefix as it is written.
  const share = (name: string): string => name.replace(/^unc\//i, '//');
  for (const named of behind === undefined ? [path] : new Set([share(behind), ...rests.map((rest) => share(fromTheRoot(asOpened(rest))))])) {
    let onWindows = named === path ? pieces : piecesOf(named);
    const fromDrive = /^([a-z]:)(.+)$/i.exec(onWindows[0] ?? '');
    if (fromDrive !== null) onWindows = [fromDrive[1], fromDrive[2], ...onWindows.slice(1)];
    const root = named.startsWith('//') ? 2 : rootOf(onWindows);
    // A text with a scheme is read with a climb followed past its scheme and host too, as a text with none is.
    if (root > 0 && SCHEME.test(onWindows[0] ?? '')) {
      const past = followed(onWindows, 0).map(windowsName);
      if (past.length > 0) reach.push(join(!DRIVE.test(past[0]) && (named.startsWith('/') || leaves), past));
    }
    onWindows = followed(onWindows, root).map(windowsName);
    // Before a server, the redirector's own name for its shares: `\\;LanmanRedirector\server\share` is \\server\share, with one piece more that begins with `;` or none. Windows has followed a climb by then, from the first two pieces. A rule may write the share either way, and both are read.
    if (named.startsWith('//') && onWindows[0]?.toLowerCase() === ';lanmanredirector') {
      reach.push(join(true, onWindows));
      onWindows = onWindows.slice(onWindows[1]?.startsWith(';') ? 2 : 1);
    }
    const atRoot = !DRIVE.test(onWindows[0] ?? '') && (named.startsWith('/') || leaves);
    if (onWindows.length > 0) reach.push(join(atRoot, onWindows));
    // A drive's administrative share on this machine is the drive: `\\localhost\C$\x` opens C:\x.
    const [server = '', shared = ''] = onWindows;
    if (named.startsWith('//') && /^[a-z]\$$/i.test(shared) && isThisMachine(server)) reach.push(join(false, [`${shared[0]}:`, ...onWindows.slice(2)]));
  }
  return reach;
}

/**
 * Behind the prefix stand the drives, and from there a drive and a share are
 * named again, as often as it is written and in any order:
 * - `Global` is a link to the drives of every session: `Global\C:\x` is C:\x.
 * - `GLOBALROOT` is the root of the names Windows gives its objects, and from
 *   it `??`, `GLOBAL??`, `DosDevices` and a logon's own directory,
 *   `Sessions\0\DosDevices\<logon>`, are the drives again.
 * - `GLOBALROOT\Device\Mup\server\share` is \\server\share, and so is
 *   `Device\Mup\;LanmanRedirector\` or `Device\LanmanRedirector\` before it,
 *   with one piece more that begins with `;` or none.
 * The path is returned as it stands behind the prefix: `C:/x`, or
 * `UNC/server/share` for a share.
 */
function fromTheRoot(rest: string): string {
  const pieces = piecesOf(rest);
  const piece = (at: number): string => (pieces[at] ?? '').toLowerCase();
  let at = 0;
  for (;;) {
    if (piece(at) === 'global') {
      at += 1;
      continue;
    }
    if (piece(at) !== 'globalroot') break;
    const [directory, device] = [piece(at + 1), piece(at + 2)];
    if (directory === '??' || directory === 'global??' || directory === 'dosdevices') at += 2;
    else if (directory === 'sessions' && device !== '' && piece(at + 3) === 'dosdevices' && piece(at + 4) !== '') at += 5;
    else if (directory === 'device' && (device === 'mup' || device === 'lanmanredirector')) {
      const redirector = device === 'lanmanredirector' || piece(at + 3) === ';lanmanredirector';
      let through = at + (device === 'mup' && redirector ? 4 : 3);
      // The redirector takes one name of a connection before the server (`;Z:0000000000012345`) and refuses two.
      if (redirector && piece(through).startsWith(';')) through += 1;
      return join(false, ['UNC', ...pieces.slice(through)]);
    } else break;
  }
  return at === 0 ? rest : join(false, pieces.slice(at));
}

/** The names Windows opens a share on as this machine: localhost, 127.0.0.1, and ::1 in each way it is written, `[::1]` and `0--1.ipv6-literal.net` among them. No other address in 127.0.0.0/8 is, nor ::ffff:127.0.0.1. */
function isThisMachine(server: string): boolean {
  const name = server.toLowerCase();
  if (name === 'localhost' || name === '127.0.0.1') return true;
  return expandIpv6(ipv6LiteralName(name) ?? name.replace(/^\[(.*)\]$/, '$1'))?.join(':') === '0000:0000:0000:0000:0000:0000:0000:0001';
}

/* ------------------------------------------------------------------ *
 * URLs
 * ------------------------------------------------------------------ */

/** Where a value may be a URL: a scheme, after the spaces and control characters the parser drops. */
const BEGINS_AS_URL = new RegExp(`^[\\u0000-\\u0020]*${LONGER_THAN_A_DRIVE}:`, 'i');
const DEFAULT_PORT: Readonly<Record<string, string>> = { 'http:': '80', 'ws:': '80', 'https:': '443', 'wss:': '443', 'ftp:': '21' };

/** A dot at the end of a host is the same host, spelled whole. */
const withoutFinalDot = (host: string): string => host.replace(/\.(?=$|:[^:]*$)/, '');

/**
 * A name in DNS is at most 253 characters (RFC 1035), and this many are
 * enough to write one that long with every letter and its accents apart. A
 * hosts file can still name a longer one, so a long host is read without
 * being spelled again (addressOf).
 */
export const LONG_HOST = 1024;
/** The schemes whose host the parser spells again by the rules for names on the web (IDNA). Any other keeps its host as it is written. */
export const SPELLS_ITS_HOST = /^[\u0000-\u0020]*(?:https?|wss?|ftp|file):/i;

/** The dots the parser takes for a dot, besides the dot. */
const DOTS = /[\u3002\uff0e\uff61]/g;

/**
 * A host as the parser begins to read it, in time that grows with its
 * length: decoded once, without the characters it drops (no other: counted
 * over every code point), and without the zeros that may stand before a port
 * in any number.
 */
function bringDown(host: string): string {
  return decodeEscapes(host).replace(/\p{Default_Ignorable_Code_Point}+/gu, '').replace(/:0+(?=\d{1,5}$)/, ':');
}

/** What stands before the host in the text of a URL, and the host with its port. A `file:` URL has one only after exactly two slashes. */
function hostIn(url: string): { before: number; host: string } {
  if (/^[\u0000-\u0020]*file:(?![\\/]{2}[^\\/])/i.test(url)) return { before: 0, host: '' };
  const before = /^[^:]*:[\\/]*(?:[^\\/?#]*@)?/.exec(url)?.[0].length ?? 0;
  return { before, host: /^[^\\/?#]*/.exec(url.slice(before))?.[0] ?? '' };
}

interface Parsed {
  url: Pick<URL, 'protocol' | 'host' | 'hostname' | 'port' | 'pathname' | 'search' | 'hash'>;
  /** The text names a port, the default one too, which the parser leaves out. */
  portWritten: boolean;
}

/**
 * A URL as the parser reads it, in time that grows with the length of the
 * text. The parser puts the accents of a host in order, escaped ones too, and
 * spells a label of a name on the web to and from `xn--`, in time that grows
 * with the square of its length. So a long host is first brought down to
 * what the parser makes of it: decoded once, without the characters it drops,
 * and without the zeros that may stand before a port in any number.
 *
 * One that is still long, and that the parser would spell again, is not
 * given to it. Where it writes an IPv4 address in many characters (`0x`, a
 * thousand zeros, `7f.0.0.1`), the parser is given the address in few. Any
 * other is read as it is written, in lower case and with its dots as the
 * parser takes them: the text the parser gives an `xn--` name it takes, and
 * the name a hosts file would be asked for. The host of any other scheme goes
 * to the parser as it is, however long.
 */
function addressOf(text: string): Parsed | null {
  const { before, host } = hostIn(text);
  const portWritten = /:\d+$/.test(host);
  let readable = text;
  // A scheme that keeps its host as written has the parser escape it, in time that grows with its length, and spell nothing again.
  if (host.length > LONG_HOST && SPELLS_ITS_HOST.test(text)) {
    let name = bringDown(host);
    if (name.length > LONG_HOST) name = fold(name);
    if (/[\\/?#@%]/.test(name)) return null;
    if (name.length > LONG_HOST && !name.startsWith('[') && (BEYOND_ASCII.test(name) || /xn--/i.test(name))) {
      const [, written = '', port = ''] = /^([^:]*)([\s\S]*)$/.exec(name) ?? [];
      const hostname = written.toLowerCase().replace(DOTS, '.');
      const ipv4 = ipv4Written(hostname);
      if (ipv4 === undefined) return writtenAddress(`${text.slice(0, before)}h${port}${text.slice(before + host.length)}`, hostname, portWritten);
      name = `${ipv4}${port}`;
    } else if (name.length > LONG_HOST && BEYOND_ASCII.test(name)) return null;
    readable = `${text.slice(0, before)}${name}${text.slice(before + host.length)}`;
  }
  const url = parseUrl(readable);
  return url === null ? null : { url, portWritten };
}

/** A URL with a host of one letter, as the parser reads it, and the host as it was written in its place. */
function writtenAddress(text: string, hostname: string, portWritten: boolean): Parsed | null {
  const url = parseUrl(text);
  if (url === null) return null;
  const { protocol, port, pathname, search, hash } = url;
  return { url: { protocol, hostname, host: port === '' ? hostname : `${hostname}:${port}`, port, pathname, search, hash }, portWritten };
}

/**
 * A host the parser reads as an IPv4 address, in the fewest characters that
 * write the same one; undefined for any other. Each part is a number in
 * decimal, in octal after a `0`, or in hexadecimal after `0x`, and the host
 * is in lower case with its dots as the parser takes them.
 */
function ipv4Written(host: string): string | undefined {
  const parts = host.replace(/\.$/, '').split('.');
  if (parts.length > 4 || !parts.every((part) => /^(?:0x[0-9a-f]*|\d+)$/.test(part))) return undefined;
  return parts.map((part) => (part.startsWith('0x') ? `0x${part.slice(2).replace(/^0+/, '')}` : part.length > 1 && part.startsWith('0') ? `0${part.replace(/^0+/, '')}` : part)).join('.');
}

/**
 * The scheme and host of a URL whose host the parser would spell again in
 * time that grows with the square of its length, the host in lower case and
 * with its dots as the parser takes them; undefined for any other URL.
 *
 * That is a host still longer than LONG_HOST once brought down as the parser
 * begins (bringDown), written outside ASCII or in `xn--`, of a scheme whose
 * host the parser spells by the rules for names on the web: it puts the
 * accents in order and spells the name to `xn--`, or from it to check it. An
 * IPv4 address written in many characters is not one: with no accent in it,
 * the parser maps it a character at a time. Each host this names is a name
 * longer than a name in DNS can be.
 *
 * addressOf gives the parser such a host brought down further. A caller that
 * must give the parser the URL itself, as fetch() does, answers it without.
 */
export function longHostOf(url: string): { protocol: string; hostname: string } | undefined {
  const bare = url.replace(/[\t\n\r]/g, '');
  const scheme = SPELLS_ITS_HOST.exec(bare)?.[0];
  const { host } = hostIn(bare);
  if (scheme === undefined || host.length <= LONG_HOST || host.startsWith('[')) return undefined;
  // The host ends at its first colon, before an escape in it is decoded.
  const name = bringDown(/^[^:]*/.exec(host)?.[0] ?? '');
  if (name.length <= LONG_HOST || !(BEYOND_ASCII.test(name) || /xn--/i.test(name))) return undefined;
  if (!/\p{M}/u.test(name) && ipv4Written(name.normalize('NFKC').toLowerCase().replace(DOTS, '.')) !== undefined) return undefined;
  return { protocol: scheme.replace(/^[\u0000-\u0020]+/, '').toLowerCase(), hostname: name.toLowerCase().replace(DOTS, '.') };
}

/** An IPv6 address with a zone, `[fe80::1%25eth0]`, its zone in escapes or not, as the address, and what follows it. */
const unzoned = (host: string): string => host.replace(/^(\[[0-9a-f:.]*)%[^\]]+(\](?::\d*)?)$/i, '$1$2');
/** A zone of characters RFC 6874 gives none, which curl drops all the same: for a deny rule, that is the address too. */
const ODD_ZONE = /^\[[0-9a-f:.]*%(?!(?:25)?(?:%[0-9a-f]{2}|[\w.~-])+\])/i;
/** The schemes whose URLs libpq reads, PostgreSQL's client, and those names with a driver after a `+`, as SQLAlchemy writes them. */
export const LIBPQ = new RegExp(`^[\\u0000-\\u0020]*postgres(?:ql)?${DRIVER}:`, 'i');
const LIBPQ_PORT = '5432';
/** The same of SQL Server's (sqlServerReads). */
export const SQL_SERVER = new RegExp(`^[\\u0000-\\u0020]*(?:mssql|sqlserver)${DRIVER}:`, 'i');
/** The port an instance is asked for on where a URL writes both: the same as none. */
export const INSTANCE_PORT = '1433';
/**
 * The schemes SQLAlchemy and its dialects read, with a driver after a `+` or
 * without. Its pattern ends a user at the first colon and a password at the
 * next `@`, wherever that stands, so in a URL that writes a port and no
 * password a later `@` begins the host it goes to (sqlAlchemyHost).
 */
export const SQLALCHEMY = new RegExp(`^[\\u0000-\\u0020]*(?:postgres|postgresql|mysql|mariadb|mssql|sqlserver|oracle|cockroachdb|redshift|clickhouse|snowflake|trino|presto|hive|impala|databricks|teradata|teradatasql|vertica|db2|ibm[_-]db[_-]sa|firebird|sybase|awsathena|exa|crate|druid|drill|duckdb|monetdb|singlestoredb|starrocks|doris|risingwave|yugabytedb|tidb|hana|elasticsearch|opensearch|clickhousedb|iris|dremio|pinot|databend|questdb|timescaledb|kusto)${DRIVER}:`, 'i');

/**
 * A URL as the parser reads it. Under a scheme with a `_` in it, which the
 * parser takes for none, it is given a `-` in each one's place, and what it
 * reads keeps the scheme as written: a rule and a value are compared on that.
 */
function parseUrl(text: string): Parsed['url'] | null {
  const [scheme] = BEGINS_AS_URL.exec(text) ?? [];
  if (scheme?.includes('_') !== true) return URL.parse(text);
  const url = URL.parse(`${scheme.replace(/_/g, '-')}${text.slice(scheme.length)}`);
  if (url === null) return null;
  const { host, hostname, port, pathname, search, hash } = url;
  return { protocol: scheme.replace(/^[\u0000-\u0020]+/, '').toLowerCase(), host, hostname, port, pathname, search, hash };
}

/**
 * Where SQLAlchemy reads a host other than the one a URL writes, what follows
 * its two slashes: a colon before the first `/` with no `@` after it there,
 * and a bare `@` after that colon. `at` is that `@`, and `host` and `rest`
 * what SQLAlchemy reads after it, a host in brackets or as far as the next
 * `/`, `:` or `?`, and a port of digits with it. Undefined where it reads the
 * host the URL writes.
 */
export function sqlAlchemyHost(authorityOn: string): { at: number; host: string; rest: string } | undefined {
  const [before] = /^[^/]*/.exec(authorityOn) ?? [''];
  const colon = before.indexOf(':');
  if (colon === -1 || before.includes('@', colon)) return undefined;
  const at = authorityOn.indexOf('@', colon);
  if (at === -1) return undefined;
  const [taken = '', name = '', port = ''] = /^(\[[^/?]+\]|[^/:?]*)(?::([^/?]*))?/.exec(authorityOn.slice(at + 1)) ?? [];
  return { at, host: `${name}${/^\d+$/.test(port) ? `:${port}` : ''}`, rest: authorityOn.slice(at + 1 + taken.length) };
}

/**
 * What a client reads where the parser reads a URL another way, or not at
 * all, as the hosts it names and what follows them:
 * - under a scheme that keeps its host as written, a list of hosts,
 *   `h1:27017,h2:27017`, is each of them, as MongoDB and libpq read it;
 * - under the same, a host before a colon that writes no port,
 *   `git@github.com:org/repo.git`, is that host with that path, as npm
 *   reads such an address, and as git reads it, a host in brackets is the
 *   address in them, `git@[::1]:org/repo.git`;
 * - under any scheme, an IPv6 address with a zone, `[fe80::1%25eth0]`, its
 *   zone in escapes or not, is that address (unzoned).
 * Undefined where none of these is written.
 */
function otherForms(scheme: string, after: string): { hosts: string[]; rest: string; tag?: boolean } | undefined {
  const special = SPELLS_ITS_HOST.test(scheme);
  const parts = (special ? /^[\\/]+([^\\/?#]*)([\s\S]*)$/ : /^\/\/([^/?#]*)([\s\S]*)$/).exec(after);
  if (parts === null) return undefined;
  const [, authority, rest] = parts;
  const host = authority.slice(authority.lastIndexOf('@') + 1);
  if (unzoned(host) !== host) return { hosts: [host], rest };
  if (special) return undefined;
  // A list may name one host many times, and each is read once.
  if (host.includes(',')) return { hosts: [...new Set(host.split(','))], rest };
  const scp = /^(\[[^\]]*\]|[^:[\]]*):(?!\d*$)([\s\S]*)$/.exec(host);
  // git gives ssh the text in the brackets, an IPv6 address or a name.
  return scp === null ? undefined : { hosts: [scp[1].replace(/^\[([^:]*)\]$/, '$1')], rest: `/${scp[2]}${rest}`, tag: true };
}

/** A part of a URL as libpq reads it: without the spaces round it, and decoded. */
const plain = (text: string): string => decodeEscapes(text.trim());
/** A socket on this machine, as libpq is given one: a path, or a name after an `@`. */
const SOCKET = /^[/@]/;
/** One folder of a socket and nothing another client may part: names alone, each after a `/`, as in `/cloudsql/project:region:instance`. */
const FOLDER = /^(?:\/[\w.:-]+)+\/?$/;
/** A host with a port, in the form a URL has them: an IPv6 address in brackets, and a port already written kept. */
const withPort = (host: string, port: string): string => {
  if (/(?:^[^:]*|\]):[\d*?]*$/.test(host)) return host;
  return `${host.includes(':') && !host.startsWith('[') ? `[${host}]` : host}${/^[\d*?]+$/.test(port) ? `:${port}` : ''}`;
};

/** What the query of a URL libpq reads sets, each value of a key in turn: libpq takes the last, and SQLAlchemy every host. */
function connection(rest: string): Record<'host' | 'hostaddr' | 'port', string[]> {
  const set = { host: [] as string[], hostaddr: [] as string[], port: [] as string[] };
  const query = rest.indexOf('?');
  for (const pair of query === -1 ? [] : rest.slice(query + 1).split('&')) {
    const equals = pair.indexOf('=');
    const key = equals === -1 ? '' : plain(pair.slice(0, equals));
    if (key === 'host' || key === 'hostaddr' || key === 'port') set[key].push(plain(pair.slice(equals + 1)));
  }
  return set;
}

/**
 * A URL as libpq reads it, PostgreSQL's client, by a grammar of its own:
 * - the user ends at the first `@` before a `/`, and the hosts at the first
 *   `/` or `?` after it. A `#` ends nothing;
 * - they are joined, decoded and parted again at `,`, so `%2C` parts them
 *   too, and brackets hold a name as they hold an address;
 * - `host=` in the query stands for them, and `hostaddr=`, the address of a
 *   host, is connected to without a lookup;
 * - `port=` stands for their ports, and one port is every host's;
 * - an empty host is the one libpq picks itself, and a socket (SOCKET) is on
 *   this machine: both are `localhost` here.
 * `none` says that no host stands where a URL has one, and `elsewhere` that
 * none does or that the query names some. `closed` are the hosts whose port is
 * no number, or one outside 1 to 65535, and libpq connects to none of them: a
 * port that is no number ends the whole connection, and one outside the range
 * sends libpq on to the next host (`pqParseIntParam` and the range check after
 * it in PostgreSQL's `src/interfaces/libpq/fe-connect.c`).
 * `spaced` says
 * that a host it reads where a URL has one holds white space or a control
 * character once decoded, inside it, where a lookup may end the name and take
 * what stands before.
 * Undefined for a URL libpq refuses for its brackets, and for a text that is
 * none. In a glob, a port may be written with wildcards, and is a number.
 */
export function libpqReads(after: string, glob = false): { hosts: string[]; closed: string[]; rest: string; local: boolean; none: boolean; elsewhere: boolean; spaced: boolean } | undefined {
  if (!after.startsWith('//')) return undefined;
  // A later "@" before a bracket is one of the password's to a client that reads the host after the last: libpq asks for no name that holds one. One right after the first begins a socket's, and an escape there may be a comma.
  let at = /^\/\/(?:[^/@]*@(?:(?:[^/?,:[@%]+@)+(?=\[))?)?/.exec(after)?.[0].length ?? 0;
  const take = (piece: RegExp): string => {
    piece.lastIndex = at;
    const [taken] = piece.exec(after) ?? [''];
    at += taken.length;
    return taken;
  };
  const named: string[] = [];
  const written: string[] = [];
  for (;;) {
    if (after[at] === '[') {
      const end = after.indexOf(']', at);
      if (end <= at + 1 || !/^[:/?,]?$/.test(after.charAt(end + 1))) return undefined;
      named.push(after.slice(at + 1, end));
      at = end + 1;
    } else named.push(take(/[^:/?,]*/y));
    written.push(take(/(?::[^/?,]*)?/y).slice(1));
    if (after[at] !== ',') break;
    at += 1;
  }
  const rest = after.slice(at);
  const { host, hostaddr, port } = connection(rest);
  const ports = (port.at(-1) ?? plain(written.join(','))).split(',');
  const afterLast = (name: string): string => (SOCKET.test(name) ? name : name.slice(name.lastIndexOf('@') + 1));
  const names = host.length > 0 ? host.map((list) => list.split(',')) : [plain(named.join(',')).split(',').map(afterLast)];
  const addresses = hostaddr.map((list) => list.split(','));
  const hosts = new Set<string>();
  const closed = new Set<string>();
  let local = false;
  const read = (list: readonly string[], beside: readonly string[] = []): void => {
    for (const [i, name] of list.entries()) {
      // A host and its address stand in the same place, and either may be left empty.
      if (name === '' && (beside[i] ?? '') !== '') continue;
      const here = name === '' || SOCKET.test(name);
      local ||= here;
      const given = ports.length === 1 ? ports[0] : (ports[i] ?? '');
      // libpq reads a port with strtol (`pqParseIntParam`): white space at either end, a sign before the digits, and nothing else, and tries no host at a port outside 1 to 65535, so a `-` gives one below 1. A host at any other port is read without it.
      const [, digits] = (glob ? /^[ \t\n\v\f\r]*\+?([\d*?]+)[ \t\n\v\f\r]*$/ : /^[ \t\n\v\f\r]*\+?(\d+)[ \t\n\v\f\r]*$/).exec(given) ?? [];
      const port = digits !== undefined && (glob || (Number(digits) >= 1 && Number(digits) <= 65535)) ? digits : undefined;
      (port !== undefined || given === '' ? hosts : closed).add(withPort(here ? 'localhost' : name, port ?? ''));
    }
  };
  for (const list of names) read(list, addresses.at(-1));
  for (const list of addresses) read(list, names.at(-1));
  const none = named.join('') === '';
  const spaced = named.some((name) => /[\s\p{Cc}]/u.test(decodeEscapes(name).trim()));
  return { hosts: [...hosts], closed: [...closed], rest, local, none, elsewhere: none || host.length + hostaddr.length > 0, spaced };
}

/**
 * A host as SQL Server's clients read one: `h\SQLEXPRESS:1433` is the
 * instance of that name on `h`, and `h:1433;database=app` is `h`, with
 * properties after it. `rest` is what then stands before the path, the name
 * and the properties, so a rule can name them. `sure` is false where a name
 * is none SQL Server takes for an instance, where a list stands for the host,
 * and where a property names a server in its place. Undefined where neither
 * is written.
 */
export function sqlServerReads(host: string): { host: string; rest: string; instance: boolean; sure: boolean } | undefined {
  const [, server = '', instance, port = '', properties = ''] = /^(\[[^\]]*\]|[^\\:;]*)(?:\\([^\\:;]*))?((?::[\d*?]*)?)((?:;[\s\S]*)?)$/.exec(host) ?? [];
  if (server === '' || (instance === undefined && properties === '')) return undefined;
  const sure = (instance === undefined || /^[\p{L}_][\p{L}\p{N}_$]*$/u.test(instance)) && /^[^,]+(?:,\d+)?$/.test(server) && !properties.split(';').some((property) => /^\s*(?:server|servername|data source|addr|address|network address|failover[ _]?partner)\s*(?:=|$)/i.test(decodeEscapes(property)));
  return { host: `${server}${port}`, rest: `/${instance ?? ''}${properties}`, instance: instance !== undefined, sure };
}

/**
 * The name a lookup on Linux is asked for, for a host that holds a `\`, as
 * glibc reads one: a `\` before three digits is the character of that
 * decimal code, `\101` is `e`, and one before any other letter, digit, `-`
 * or `_` is dropped. Undefined for a host that holds no `\`, and where what
 * is left is no host name, for which it asks for nothing.
 */
function unescapedName(host: string): string | undefined {
  if (!host.includes('\\')) return undefined;
  const name = host.replace(/\\(\d{3}|[a-z0-9_-])/gi, (_, code: string) => (code.length === 3 ? String.fromCharCode(Number(code)) : code));
  return /^[a-z0-9_-]+(?:\.[a-z0-9_-]+)*\.?$/i.test(name) ? name.toLowerCase() : undefined;
}

/** Each host of a list that holds a `\`, as that name, with its port. */
const unescapedNames = (hosts: readonly string[]): string[] =>
  hosts.flatMap((host) => {
    const [, name = '', port = ''] = /^([^:]*)([\s\S]*)$/.exec(host) ?? [];
    const unescaped = unescapedName(name);
    return unescaped === undefined ? [] : [`${unescaped}${port}`];
  });

/**
 * An address as git and scp take one with no scheme, `git@host.test:org/x`,
 * as its host and its path. Many texts have that shape, so the host is one
 * that looks like one: it has a dot, in any of the characters the parser
 * takes for one, is `localhost`, or is in brackets. An image digest
 * (`nginx@sha256:…`) and a package (`foo@npm:bar@1.0`) are texts, and so is
 * what goes on with a space, as a sentence does after an address
 * (`me@example.com: thanks`), or with digits alone, a port. ssh takes one
 * host, so a list is none. A host takes no `@`, so the time grows with the
 * length.
 */
const SCP = /^[^\s:/\\]+@(\[[^\s/\\@,[\]]*\]|localhost|[^\s:/\\@?#,[\].\u3002\uff0e\uff61]*[.\u3002\uff0e\uff61][^\s:/\\@?#,[\]]*):(?=\S)(?!\d+\s*$)([\s\S]*)$/i;

/**
 * A URL inside what Python's urllib takes off one before it opens it, a pair
 * of angle brackets round it and `URL:` before it (RFC 1738's own way to
 * write one in a text), and Java's `URL` takes off the second. Undefined
 * where there is neither.
 */
function unwrapped(value: string): string | undefined {
  const inner = withoutWrapper(value);
  return inner !== undefined && BEGINS_AS_URL.test(inner) ? inner : undefined;
}

/** A text without that pair of brackets and that `URL:`. Undefined where it has neither. */
export function withoutWrapper(text: string): string | undefined {
  const whole = text.trim();
  const inner = (whole.startsWith('<') && whole.endsWith('>') ? whole.slice(1, -1).trim() : whole).replace(/^url:/i, '').trim();
  return inner.length < whole.length ? inner : undefined;
}

/**
 * An image named by its digest, `docker://nginx:1.25@sha256:…`, to the tools
 * that take one: what stands before the `@` is the image, and no user. The
 * schemes containers' own tools write, Kubernetes' `docker-pullable:` among
 * them, name an image the same way.
 */
const DIGEST = /^([\u0000-\u0020]*(?:docker(?:-pullable|-image|-daemon)?|oci|containers-storage):\/\/[^\s\\/?#@,]+)@sha(?:256|384|512):[0-9a-f]{64,128}\s*$/i;

/** One host a URL names, as the parser reads it. */
interface Host extends Pick<URL, 'host' | 'hostname' | 'port'> {
  /** The text names a port, the default one too, which is left out. */
  portWritten: boolean;
  /** Read for a deny rule alone. */
  denied: boolean;
  /** What follows is written after a colon that writes no port, `nginx:latest`. */
  tag?: boolean;
}

/** The addresses that differ only in their host: each host once, by how it is written, and what follows them all. */
interface Address extends Pick<URL, 'protocol' | 'pathname' | 'search' | 'hash'> {
  hosts: Map<string, Host>;
  /** The parser reads it in the value as it is written. */
  parsed?: boolean;
}

/**
 * The addresses a value can be, as a URL parser reads it (the URL Standard's,
 * which Node and browsers carry), and as a client reads it where they differ
 * (otherForms, libpqReads).
 *
 * A password may hold the `/`, `?` or `#` that ends a host, and a client may
 * read the host after the `@` that follows it: in doubt where an `@` stands
 * after a host a client reads otherwise, or, under a scheme that keeps its
 * host as written, anywhere after a `?` or `#` that ends the host
 * (`postgres://db.vendor.test:5432#@evil.test/db`, whose password is `5432#`
 * to such a client). An allow rule is not met by a URL in doubt, and a deny
 * rule also reads the host after the first such `@`.
 *
 * Parsers also differ on a "\" before an "@". By the URL Standard the host
 * ends at the first, and by RFC 3986 it begins after the second; curl reads
 * the host after it behind any run of slashes and backslashes, and, where no
 * slash follows the scheme, under `http`. RFC 3986 reads an authority only
 * after `//`, to the first `/`, `?` or `#`, and Python's urllib gives a
 * lookup the host in it as written, a `\` in it too (unescapedName): an
 * allow rule is not met by a URL whose host holds one, nor, under a scheme
 * whose host the parser spells again, one whose authority does, and a deny
 * rule reads the name that lookup is asked for. Under any other scheme a `\`
 * in the user is the user's, as in `ssh://CORP\jdoe@host/x`, and SQL
 * Server's clients read one after the host otherwise (sqlServerReads).
 *
 * A `file:` URL written so is held to the parser alone: Node and curl open
 * `file://C:\Users\me\x` as the parser reads it, and urllib opens nothing. In
 * one, an allow rule is held to the host after a "\" and an "@" only where a
 * client reads it: by RFC 3986 after `//`, as Java on Linux does in
 * `file://\w\@evil.test/x`, and by curl under `http` in
 * `file:\\w\@evil.test/x`, where no "\" follows the "@". None reads a host in
 * `file:///C:\p\@babel\core`.
 *
 * Read for a deny rule alone are that name, and any other such host, under
 * `file:`, what a pair of brackets holds that is no IPv6 address, which git
 * takes for the host (`ssh://[127.0.0.1]/x`) and the parser refuses, what git
 * reads where no scheme is written (SCP), which an allow rule is held to as
 * a text (allowed-address.ts), and each host of a query and of a decoded list
 * without the port libpq gives it.
 *
 * Under a scheme that keeps its host as written, two slashes that are not both
 * `/` are read as `//` too: `smb:\\server\share` is on `server`.
 */
function addressesOf(value: string): { slashes: boolean; unreadable: boolean; addresses: Address[] } {
  // The parser drops tabs and line breaks wherever they stand, in the scheme too.
  const bare = value.replace(/[\t\n\r]/g, '');
  const scheme = BEGINS_AS_URL.exec(bare)?.[0];
  if (scheme === undefined) {
    const [, host, path] = SCP.exec(value) ?? [];
    if (host === undefined) return { slashes: false, unreadable: false, addresses: [] };
    const { addresses } = addressesOf(`ssh://${host}/${path}`);
    for (const { hosts } of addresses) for (const each of hosts.values()) each.denied = true;
    return { slashes: true, unreadable: false, addresses };
  }
  const after = bare.slice(scheme.length);
  const [run] = /^[\\/]*/.exec(after) ?? [''];
  const slashes = run !== '';
  const keeps = !SPELLS_ITS_HOST.test(scheme);
  const file = /^[\u0000-\u0020]*file:$/i.test(scheme);
  const rfc = /^\/\/([^/?#]*)([\s\S]*)$/.exec(after);
  const host = rfc?.[1].slice(rfc[1].lastIndexOf('@') + 1) ?? '';

  const addresses: Address[] = [];
  /** Adds what the parser read whole. No host: `mailto:`, `urn:`, or a text whose first word ends in a colon. It is the address of no page, and its text is all there is to read. */
  const add = (parsed: Parsed | null, denied = false): Address | undefined => {
    if (parsed === null || (parsed.url.host === '' && parsed.url.protocol !== 'file:')) return undefined;
    const { protocol, host: asParsed, hostname, port, pathname, search, hash } = parsed.url;
    const address = { protocol, pathname, search, hash, hosts: new Map([['', { host: asParsed, hostname, port, portWritten: parsed.portWritten, denied }]]) };
    addresses.push(address);
    return address;
  };
  const first = addressOf(bare);
  const whole = add(first);
  if (whole !== undefined) whole.parsed = true;
  /** Each address the hosts below are added to, by what follows it. */
  const byRest = new Map<string, Address>();
  if (whole !== undefined && keeps && rfc !== null) {
    whole.hosts = new Map([[host, whole.hosts.get('')!]]);
    byRest.set(rfc[2], whole);
  }
  /**
   * Adds each host alone before what follows them all, which is read once,
   * and says whether each is one an allow rule can be held to. A host that
   * holds what ends one is none the parser reads. `standard` is the port
   * every host has where none is written.
   */
  const addEach = (hosts: readonly string[], rest: string, { denied = false, standard = '', tag = false } = {}): boolean => {
    let every = true;
    let address = byRest.get(rest);
    for (const written of hosts) {
      const seen = address?.hosts.get(written);
      if (seen !== undefined) {
        seen.denied &&= denied;
        seen.tag ||= tag;
        continue;
      }
      const name = unzoned(written);
      const alone = /[\\/?#@]/.test(name) ? null : addressOf(`${scheme}//${name}/`);
      const read = alone !== null && (alone.url.host !== '' || file);
      every &&= read && !ODD_ZONE.test(written);
      if (!read) continue;
      if (address === undefined) {
        const shared = addressOf(`${scheme}//h${rest}`)?.url;
        if (shared === undefined) return false;
        const { protocol, pathname, search, hash } = shared;
        address = { protocol, pathname, search, hash, hosts: new Map() };
        byRest.set(rest, address);
        addresses.push(address);
      }
      const { host: asParsed, hostname, port } = alone.url;
      const left = port !== '' && port === standard;
      address.hosts.set(written, { host: left ? asParsed.slice(0, -port.length - 1) : asParsed, hostname, port: left ? '' : port, portWritten: alone.portWritten, denied, tag });
    }
    return every;
  };

  // Written as a URL and refused by the parser, under any scheme: it names no page an allow rule can be held to.
  let unreadable = slashes && first === null;
  if (keeps && run.length === 2 && rfc === null && first?.url.host === '' && after !== run) {
    const read = addressesOf(`${scheme}//${slashed(after.slice(2))}`);
    addresses.push(...read.addresses);
    unreadable = read.unreadable;
  }
  const other = otherForms(scheme, after);
  const server = rfc !== null && SQL_SERVER.test(scheme) ? sqlServerReads(host) : undefined;
  // After `file:/` the parser reads a path, whatever its first folder is called, and an allow rule is held to that alone.
  const path = file && rfc === null && first !== null;
  // Every host must be one the parser reads.
  if (other !== undefined) {
    const every = addEach(other.hosts, other.rest, { denied: path || server !== undefined, tag: other.tag });
    if (!path) unreadable = !every;
    // Before spaces at the end, a port is one to the parser and none to git: a deny rule reads the host without it before what the parser reads after it.
    if (first !== null) addEach(other.hosts, rfc?.[2] ?? other.rest, { denied: true });
  }
  // The commas of a list may be written in escapes, to a client that decodes the hosts before it parts them.
  const decoded = rfc !== null && LIBPQ.test(scheme) ? decodeEscapes(host) : host;
  const listed = rfc !== null && decoded !== host && decoded.includes(',') ? { hosts: [...new Set(decoded.split(','))], rest: rfc[2] } : other;
  const rest = listed?.rest ?? rfc?.[2] ?? '';

  if (rfc !== null && LIBPQ.test(scheme)) {
    const read = libpqReads(after);
    if (read !== undefined) {
      if (!addEach(read.hosts, read.rest, { standard: LIBPQ_PORT })) unreadable = true;
      // The parser refuses a user or a port before no host, and libpq has read which it is.
      else if (/^(?::\d*)?$/.test(host)) unreadable = false;
      // A host with white space in it names none an allow rule can be held to, with the tabs and line breaks the parser drops.
      if (read.spaced || (bare !== value && libpqReads(value.slice(value.indexOf(':') + 1))?.spaced === true)) unreadable = true;
      // The folder of a socket, written in escapes, is a name to the parser alone: to a client it is this machine, at the port the URL writes.
      const [, folder = '', port = ''] = /^(%2f[^:]*)(:\d*)?$/i.exec(host) ?? [];
      const socket = FOLDER.test(decodeEscapes(folder)) ? whole?.hosts.get(host) : undefined;
      if (socket !== undefined) {
        socket.denied = true;
        addEach([`localhost${port}`], rfc[2], { standard: LIBPQ_PORT });
      }
      addEach([...read.closed, ...(read.local ? ['localhost'] : []), ...unescapedNames([...read.hosts, ...read.closed])], read.rest, { denied: true });
    }
    const { host: named, hostaddr } = connection(rfc[2]);
    addEach([...new Set([...named, ...hostaddr].flatMap((list) => list.split(',')))].filter((each) => each !== '' && !SOCKET.test(each)).map((each) => withPort(each, '')), rest, { denied: true });
    if (listed !== undefined) addEach(listed.hosts, rest, { denied: true });
  }

  if (rfc !== null && server !== undefined) {
    unreadable = !addEach([server.host], `${server.rest}${rfc[2]}`, { standard: server.instance ? INSTANCE_PORT : '' }) || !server.sure;
    addEach([server.host], rfc[2], { denied: true });
  }

  // The host SQLAlchemy reads after an `@` that follows a port, `mysql://db.vendor.test:3306/app@evil.test/x`.
  const elsewhere = rfc !== null && SQLALCHEMY.test(scheme) ? sqlAlchemyHost(after.slice(2)) : undefined;
  if (elsewhere !== undefined && elsewhere.host !== '') addEach([elsewhere.host], elsewhere.rest, { denied: true });

  const following = listed?.rest ?? (keeps ? /^\/\/[^/?#]*([?#][\s\S]*)$/.exec(after)?.[1] : undefined);
  if (following?.includes('@')) {
    add(addressOf(`${scheme}//${following.slice(following.indexOf('@') + 1)}`), path);
    unreadable ||= !path;
  }

  const [authority] = /^[^/?#]*/.exec(after.slice(run.length)) ?? [''];
  const at = authority.lastIndexOf('@');
  const hidden = `${run}${authority.slice(0, at)}`.includes('\\');
  // Under a scheme that keeps its host as written, the parser has read the host after the "@" behind `//`.
  if (at !== -1 && (hidden ? !keeps || run !== '//' : !keeps && run === '')) {
    const behind = `//${authority.slice(at + 1)}${after.slice(run.length + authority.length)}`;
    // curl reads a scheme only before a slash, and guesses `http` where none follows it.
    const guess = !run.startsWith('/') && !/^[\u0000-\u0020]*http:$/i.test(scheme);
    const asks = !file || rfc?.[1].includes('@') === true || (guess && !authority.slice(at).includes('\\'));
    const second = hidden ? addressOf(`${scheme}${behind}`) : first;
    const guessed = guess ? addressOf(`http:${behind}`) : second;
    for (const address of [hidden ? second : null, guess ? guessed : null]) if (address !== null && address.url.host !== '') add(address, !asks);
    // A client that reads the host after the "@" would ask for one the parser refuses: Python's urllib asks for the whole authority, a name under the other site's.
    if ((second === null || guessed === null) && run !== '' && asks) unreadable = true;
  }

  // A client that ends the user at the first `@` reads an address in brackets after it as the host, whatever stands before a later one.
  const [, early] = rfc === null ? [] : (/^[^@]*@(\[[^\]]*\])[\s\S]*@/.exec(rfc[1]) ?? []);
  if (rfc !== null && early !== undefined) addEach([early], rfc[2], { denied: true });

  if (rfc !== null && keeps) {
    const held = [...(listed?.hosts ?? [host]), rfc[1].slice(rfc[1].lastIndexOf('['))].flatMap((each) => {
      const [, held, port = ''] = /^\[(?:[^\]]*@)?([^:[\]@]+)\](:\d*)?$/.exec(each) ?? [];
      return held === undefined ? [] : [`${held}${port}`];
    });
    addEach(held, rest, { denied: true });
  }
  if (rfc !== null && rfc[1].includes('\\')) {
    if (!file && server === undefined && (!keeps || host.includes('\\'))) unreadable = true;
    addEach(unescapedNames(keeps ? [...new Set(host.split(','))] : [host]), rfc[2], { denied: file || server !== undefined });
  }
  return { slashes, unreadable, addresses };
}

/**
 * A value's readings as a URL: the host in one spelling whatever it was
 * written as (an address in hexadecimal, a name in capitals, an escape), the
 * credentials gone, and the path with each `..` followed. What follows the
 * hosts of an address is read once, whatever their number.
 *
 * An allow rule needs it for its wildcards: `https://evil.test?.vendor.test`
 * matches `https://*.vendor.test` as text, and goes to evil.test. A deny rule
 * reads the URL inside what a client takes off one (unwrapped) as well.
 */
function urlReadings(value: string): Pick<Readings, 'url' | 'unreadable' | 'urlReach' | 'inside'> & { files: string[] } {
  const named = addressesOf(value);
  const { unreadable } = named;
  const inside = unwrapped(value);
  const url: UrlAddress[] = [];
  const reach: UrlSpread[] = [];
  const files: string[] = [];
  const read = ({ protocol, pathname, search, hash, hosts: named, parsed = false }: Address, slashes: boolean, inner = false): void => {
    // No escape spans two of the parts, so each is decoded once.
    const [asPath, asQuery, asFragment] = [pathname, search, hash].map(slashed);
    const [path, query, fragment] = [pathname, search, hash].map((part) => slashed(decodeEscapes(part)));
    const rest = tidy(`${path}${query}${fragment}`);
    const standard = DEFAULT_PORT[protocol] ?? (LIBPQ.test(protocol) ? LIBPQ_PORT : SQL_SERVER.test(protocol) ? INSTANCE_PORT : undefined);
    const reached: string[] = [];
    for (const { host: asParsed, hostname, port, portWritten, denied, tag } of named.values()) {
      const host = withoutFinalDot(asParsed);
      const hosts = portWritten && port === '' && standard !== undefined ? [host, `${host}:${standard}`] : [host];
      // A scheme and no slash after it is a URL to the parser, and as likely a text: for an allow rule it is a text.
      if (slashes && !denied && !inner) url.push({ heads: (tag === true ? [host, `${host}:`] : hosts).map((at) => join(false, [protocol, ...(at === '' ? [] : [at])])), rest, parsed });
      // For a deny rule, the host is also the address it spells, `[::ffff:a9fe:a9fe]` is 169.254.169.254, and the name a lookup is asked for.
      const name = withoutFinalDot(hostname);
      const asked = lookedUp(protocol, name);
      const others = [...asked, ...sameAddress(name), ...asked.flatMap(sameAddress)];
      reached.push(...hosts, ...others.flatMap((at) => hosts.map((spelled) => `${at}${spelled.slice(name.length)}`)));
      // A host of `.` is the prefix: Node opens `file://./Global/C:/x` as `\\.\Global\C:\x`.
      if (protocol === 'file:') files.push(...(asParsed === '.' ? [`//.${path}`] : []), host === '' ? path.replace(/^\/(?=[a-z]:)/i, '') : `//${host}${path}`);
    }
    if (slashes) reach.push(...spread(protocol, reached, [`${path}${query}${fragment}`], false));
    // What stands after the "#" is not sent, and a page is the same page whatever its query. A server that decodes `%2f..%2f` follows the climb it finds there, which the parser left standing.
    reach.push(...spread(protocol, reached, [`${asPath}${asQuery}${asFragment}`, `${asPath}${asQuery}`, asPath, `${path}${query}`, path], true));
  };
  if (inside !== undefined) {
    const { slashes, addresses } = addressesOf(inside);
    for (const address of addresses) read(address, slashes, true);
  }
  for (const address of named.addresses) read(address, named.slashes);
  // An image named by its digest is met by a rule for the image and by one for the digest.
  const image = DIGEST.exec(value)?.[1];
  if (image !== undefined) {
    const whole = [...url, ...urlReadings(image).url].flatMap(({ heads, rest }) => heads.map((head) => (rest === '' ? head : `${head}/${rest}`)));
    url.splice(0, url.length, { heads: whole, rest: '', parsed: false });
  }
  return { url, unreadable, urlReach: reach, files, ...(inside !== undefined ? { inside } : {}) };
}

/**
 * Each rest after each host, read as `address` writes the whole and, where
 * `climbs`, as pathReadings reads it, without writing each whole out: a rest
 * is as long as the value, and a host is not.
 *
 * What is left of a rest once each `..` in it has taken the piece before it
 * is the same after every host (climbedOut), and so is how many of its `..`
 * go on above it, into what stands before. Those are followed there, in the
 * scheme and the host, twice: to where they lead, and, as a file is opened,
 * no higher than the root (rootOf), which is the host, or for `file:` the
 * scheme.
 */
function spread(protocol: string, spelled: readonly string[], written: readonly string[], climbs: boolean): UrlSpread[] {
  // A list may name one host many times, and each is read once.
  const hosts = [...new Set(spelled)];
  const before = (host: string): string => (host === '' ? protocol : `${protocol}/${host}`);
  const rests = [...new Set(written.map(tidy))];
  if (!climbs) return [{ heads: hosts.map(before), rests }];

  const follow = rests.map((rest) => ({ rest, climbs: CLIMBS.test(rest), ...climbedOut(rest) }));
  // A host of one piece, as all but a few are, is the root itself: what climbs above the rest leads to the same place for each.
  const onePiece = (host: string): boolean => host !== '' && host !== '.' && host !== '..' && !host.includes('/');
  const one = hosts.filter(onePiece);
  const root = protocol === 'file:' ? 1 : 2;
  const out: UrlSpread[] = [];
  if (one.length > 0) out.push({ heads: one.map(before), rests: [...new Set([...rests, ...follow.filter(({ above }) => root === 2 || above === 0).map(({ left }) => left)])] });

  // Any other is read piece by piece, and so is one of one piece where a climb takes it.
  for (const pieces of [...(one.length > 0 ? [[protocol, one[0]]] : []), ...hosts.filter((host) => !onePiece(host)).map((host) => piecesOf(before(host)))]) {
    const taken = pieces.length === 2 && pieces[1] === one[0];
    if (!taken) out.push({ heads: [join(false, pieces)], rests });
    for (const { rest, climbs: some, left, above } of follow) {
      if (taken ? above === 0 : !some && !pieces.includes('..')) continue;
      const up = [...pieces, ...Array.from({ length: above }, () => '..')];
      const heads = [];
      const [kept] = pathReadings(false, up);
      // Where the climb takes the scheme too, what is left is the whole reading.
      if (kept === '') out.push({ heads: [left], rests: [''] });
      else heads.push(kept);
      const last = rootOf([...pieces, rest.slice(0, 3).split('/')[0]]);
      const stands = followed(pieces, last);
      if (stands.length >= last) heads.push(join(false, followed(up, last)));
      // No host stands before the rest, so its first piece is the root.
      else out.push({ heads: [protocol], rests: [followedInside(rest)] });
      if (heads.length > 0) out.push({ heads: [...new Set(heads)], rests: [left] });
    }
  }
  return out;
}

/**
 * The host of a scheme the parser keeps as it is written, as a name lookup
 * reads it, for a deny rule. A client of such a scheme gives the host to the
 * lookup, which spells it again by the rules for names on the web, so
 * `127。0。0。1` and `１２７.0.0.1` are 127.0.0.1, and on Linux reads an IPv4
 * address in the parser's short forms too (`0x7f.0.0.1`, `127.1`), as
 * `domainToASCII` does.
 *
 * The host is first brought down as the lookup takes it (bringDown): decoded
 * once, and without the characters it drops. A lookup on Linux reads a name
 * of any length, so one still longer than LONG_HOST is read as a special
 * scheme's long host is (addressOf), in time that grows with its length: in
 * lower case, look-alike letters folded, with its dots as the parser takes
 * them, and where it writes an IPv4 address in many characters, as that
 * address.
 *
 * A name holding what ends a host is no name, but for a `\` the lookup
 * drops (unescapedName). Such a host is also read as the parser gives it
 * after one decode, which reads the name before what ends it, and before a
 * zero byte, which ends one to the lookup: `127.0.0.1%23x` and
 * `127.0.0.1%00x` are 127.0.0.1. None where that is the host as the parser
 * gave it, or no name at all.
 */
function lookedUp(protocol: string, hostname: string): string[] {
  if (SPELLS_ITS_HOST.test(protocol) || hostname === '' || hostname.startsWith('[')) return [];
  let written = bringDown(hostname);
  if (written.length > LONG_HOST) written = fold(written);
  const asked = (text: string): string => {
    if (text.length <= LONG_HOST) return withoutFinalDot(domainToASCII(text));
    const name = text.toLowerCase().replace(DOTS, '.');
    const ipv4 = ipv4Written(name);
    return withoutFinalDot(ipv4 === undefined ? name : domainToASCII(ipv4));
  };
  const names: string[] = [];
  if (!/[\\/?#@%\u0000]/.test(written)) names.push(asked(written));
  else {
    // The parser ends a host at the first of these, and refuses one still long that holds an `@` or a `%`.
    const parsed = /^[^\\/?#\u0000]*/.exec(decodeEscapes(hostname))?.[0] ?? '';
    if (parsed.length <= LONG_HOST) names.push(withoutFinalDot(domainToASCII(parsed)));
    else if (!/[@%]/.test(parsed)) names.push(withoutFinalDot(parsed.toLowerCase().replace(DOTS, '.')));
    const unescaped = unescapedName(written);
    if (unescaped !== undefined) names.push(asked(unescaped));
  }
  // A deny rule folds case, so a name that differs only in its capitals is the same reading.
  return [...new Set(names)].filter((name) => name !== '' && name !== hostname.toLowerCase());
}

/**
 * The address a host spells another way, for a deny rule: an IPv4-mapped
 * IPv6 address as the IPv4 address it carries, which a dual-stack machine
 * reaches through it, and a name Windows reads as an IPv6 address as the
 * IPv4 address it carries (`0--ffff-7f00-1.ipv6-literal.net` is 127.0.0.1)
 * or, where it carries none, as that IPv6 address (`0--1.ipv6-literal.net`
 * is `[::1]`). The parser has already put an address in brackets in one
 * spelling, `[::ffff:a9fe:a9fe]` for each way of writing it.
 *
 * A name that carries an IPv4 address is not read as the IPv6 one too: only
 * a glob written as a mapped address would ask for it, and each reading of
 * the host is a reading of the whole path again.
 */
function sameAddress(hostname: string): string[] {
  const literal = ipv6LiteralName(hostname);
  const groups = expandIpv6(literal ?? (hostname.startsWith('[') ? hostname.slice(1, -1) : ''));
  if (groups === null) return [];
  const ipv4 = mappedIpv4(groups);
  if (ipv4 !== null) return [ipv4];
  const ipv6 = literal === null ? undefined : URL.parse(`http://[${groups.join(':')}]/`)?.hostname;
  return ipv6 === undefined ? [] : [ipv6];
}

/** A glob with a scheme, its wildcards among it, and two slashes: the scheme, the authority and the rest. */
const TAGGED_GLOB = new RegExp(`^(${WILD_SCHEME}:)[\\\\/]{2}([^\\\\/]*)([\\s\\S]*)$`, 'i');
/** A glob with a scheme of two signs at least, or a wildcard before two slashes, and its slashes: the scheme, the authority and the rest. */
const URL_GLOB = new RegExp(`^((?:\\*(?=:[\\\\/]{2})|(?![a-z*?]:)${WILD_SCHEME}):)[\\\\/]+([^\\\\/]*)([\\s\\S]*)$`, 'i');

/**
 * A glob whose wildcard takes what a value writes after a host and a colon,
 * where that is no port (otherForms): `docker://nginx:*` and `docker://nginx*`
 * as the host `nginx` and its colon before any tag.
 */
function taggedPattern(glob: string): string[] {
  const [, scheme = '', authority = '', rest = ''] = TAGGED_GLOB.exec(glob) ?? [];
  const written = authority.slice(authority.lastIndexOf('@') + 1);
  const [, host = '', tag = host.endsWith('*') ? '*' : ''] = /^(\[[^\]]*\]|[^:[\],]*)(?::([^,]*))?$/.exec(written) ?? [];
  if (scheme === '' || SPELLS_ITS_HOST.test(scheme) || host === '' || /^\d*$/.test(tag)) return [];
  return [`${scheme.toLowerCase()}/${withoutFinalDot(host.replace(/^\[([^:]*)\]$/, '$1'))}:/${pathReadings(false, piecesOf(slashed(`${tag}${rest}`)))[0]}`];
}

/**
 * A glob for URLs with its host in the spelling the parser gives one, and for
 * a deny rule the address that host spells, as a value's is (sameAddress):
 * `http://[::ffff:a9fe:a9fe]/**` is `http://169.254.169.254/**` too.
 * Undefined for a glob that names no scheme.
 */
function urlPattern(glob: string): { url: string[]; address: string[] } | undefined {
  const parts = URL_GLOB.exec(glob);
  if (parts === null) return undefined;
  const scheme = parts[1];
  const protocol = scheme.toLowerCase();
  // Under a scheme that keeps its host as written, a "\" in the user is the user's, as in a value: `ssh://CORP\jdoe@host/**`.
  const account = SPELLS_ITS_HOST.test(protocol) ? null : /^\/\/([^/]*)@([^\\/@]*)([\s\S]*)$/.exec(glob.slice(scheme.length));
  const [authority, rest] = account?.[1].includes('\\') === true ? [account[2], account[3]] : [parts[2], parts[3]];
  // `file:///x` names no host: what follows the third slash is the path. Nor does `file://C:/x`.
  if (protocol === 'file:' && (!/^file:[\\/]{2}[^\\/]/i.test(glob) || DRIVE.test(authority))) return { url: [pathReadings(false, [protocol, ...piecesOf(slashed(`${authority}${rest}`))])[0]], address: [] };
  const written = authority.slice(authority.lastIndexOf('@') + 1);
  const wild = /[*?]/;
  const special = wild.test(protocol) || DEFAULT_PORT[protocol] !== undefined;
  const pieces = piecesOf(slashed(rest));
  // Read as a value's host is (otherForms): an IPv6 address with a zone is the address, and under a scheme that keeps its host as written, a list of hosts is the list and each of them, and a host before a colon that writes no port is that host with that path, a host in brackets the text in them.
  const zoned = /^(\[[0-9a-f:.*?]*)%(?:25)?(?:%[0-9a-f]{2}|[\w.~*?-])+(\](?::[\d*?]*)?)$/i.exec(written);
  const scp = /^(\[[^\]]*\]|[^:[\]]*):(?![\d*?]*$)([\s\S]*)$/.exec(written);
  let forms: [string, string[]][] = [[written, pieces]];
  if (zoned !== null) forms = [[`${zoned[1]}${zoned[2]}`, pieces]];
  else if (special || SPELLS_ITS_HOST.test(protocol)) forms = [[written, pieces]];
  else if (written.includes(',')) forms = [[written, pieces], ...written.split(',').map((each): [string, string[]] => [each, pieces])];
  else if (scp !== null) forms = [[scp[1].replace(/^\[([^:]*)\]$/, '$1'), [...piecesOf(scp[2]), ...pieces]]];
  // SQL Server's clients read a host before the name of an instance and before properties (sqlServerReads), and a wildcard at the end of one stands for those too: `sqlserver://db.corp.test*`.
  const [, instance = '', path = ''] = (SQL_SERVER.test(protocol) ? /^\/\/(?:[^/]*@)?([^/]*)([\s\S]*)$/.exec(glob.slice(scheme.length)) : null) ?? [];
  const server = sqlServerReads(instance);
  if (server !== undefined) forms.push([server.host, [...piecesOf(server.rest), ...piecesOf(slashed(path))]]);
  else if (SQL_SERVER.test(protocol) && written.endsWith('*')) forms.push([written, [';*', ...pieces]]);
  // And where the hosts libpq reads do not stand where a URL has its host, as in `postgresql://app@/db?host=/cloudsql/*`, they are its hosts (libpqReads): `postgresql:///**` allows this machine, and denies any host, as its text does.
  const read = LIBPQ.test(protocol) ? libpqReads(glob.slice(scheme.length), true) : undefined;
  const own = read?.elsewhere === true ? read.hosts.map((each): [string, string[]] => [each, piecesOf(slashed(read.rest))]) : [];
  // A `?` that begins the host and sets nothing is a wildcard, `postgresql://?*.vendor.test/**`, and begins a query to libpq alone.
  const wildcard = /^\?[^=]*$/.test(written);
  // What the URL parser reads there stands beside whatever else a client reads, for a deny rule: `redis://h.test:6379#x` is a host with its port to it, and a host and a path to git.
  const parsed: [string, string[]] = [parts[2].slice(parts[2].lastIndexOf('@') + 1), piecesOf(slashed(parts[3]))];
  const denied = [parsed, ...(read?.none !== true ? [] : wildcard ? own : forms)];
  forms = [...forms, ...own, parsed];
  const url: string[] = [];
  const address: string[] = [];
  for (const form of forms) {
    const [named, after] = form;
    let host = named;
    if (!wild.test(named)) host = parseUrl(`${wild.test(protocol) ? 'https:' : protocol}//${named}/`)?.host ?? named;
    else if (special) {
      const port = `:${DEFAULT_PORT[protocol]}`;
      // Label by label: one with a wildcard is not a name a parser takes.
      host = (named.endsWith(port) ? named.slice(0, -port.length) : named)
        .split('.')
        .map((label) => (/[^\u0000-\u007f]/.test(label) && !wild.test(label) ? domainToASCII(label) || label : label.toLowerCase()))
        .join('.');
    }
    host = withoutFinalDot(host);
    // `localhost:*` is any port of that host, the default one among them, which is seldom written. `*:*` asks for a port that is.
    const anyPort = /^(.*[^*].*):\*$/.exec(host)?.[1];
    const hosts = [...new Set([host, ...(anyPort === undefined ? [] : [anyPort])])];
    const reading = (at: string): string => pathReadings(false, [protocol, ...(at === '' ? [] : [at]), ...after])[0];
    (denied.includes(form) ? address : url).push(...hosts.map(reading));
    for (const at of hosts) {
      const [, name = '', port = ''] = /^(\[[^\]]*\]|[^:]*)([\s\S]*)$/.exec(at) ?? [];
      if (!wild.test(name)) address.push(...sameAddress(name.toLowerCase()).map((spelled) => reading(`${spelled}${port}`)));
    }
  }
  const both = new Set(url);
  return { url: [...both], address: [...new Set(address)].filter((each) => !both.has(each)) };
}

/* ------------------------------------------------------------------ *
 * A value, and a glob
 * ------------------------------------------------------------------ */

/** White space as the fold leaves it, and nothing else changed. */
const asWritten = (text: string): string => text.replace(/[\t\n\v\f\r ]+/g, (run) => (/[\n\r]/.test(run) ? '\n' : ' '));

/** Every way one value is read. */
export function readingsOf(value: string): Readings {
  const forms = new Set<string>();
  const sent = new Set<string>();
  const reach = new Set<string>();
  let escaping = false;
  fold = folding();
  const read = (text: string): string => slashed(fold(text));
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
  const { url, unreadable, urlReach, files, inside } = urlReadings(value);
  for (const file of files) {
    const path = read(file);
    for (const reading of [...pathReadings(path.startsWith('/'), piecesOf(path)), ...reachOf(path)]) reach.add(reading);
  }
  fold = folding();
  return { value, ...(inside !== undefined ? { inside } : {}), forms: [...forms], sent: [...sent], url, unreadable, reach: [...reach].filter((reading) => !forms.has(reading)), urlReach, escaping };
}

/** A glob, read by the rules its values are read by. */
export function patternReadings(glob: string): PatternReadings {
  const canonical = (path: string): string => pathReadings(path.startsWith('/'), piecesOf(path))[0];
  const text = canonical(slashed(normalise(glob).text));
  const written = canonical(slashed(asWritten(glob)));
  const url = urlPattern(glob);
  const both = (spelled: string): string[] => [...new Set([spelled, spelled.normalize('NFC'), spelled.normalize('NFD')])];
  // A glob whose scheme holds an `_`, which the parser takes in no scheme, is read as it is written too, for a deny rule.
  const asWrittenToo = url !== undefined && /^[^:]*_/.test(glob) && !url.url.includes(written) ? [written] : [];
  return {
    text,
    sent: both(written),
    url: (url?.url ?? [written]).flatMap(both),
    urlAddress: [...new Set([...(url?.address ?? []), ...asWrittenToo])].flatMap(both),
    urlAllow: taggedPattern(glob).flatMap(both),
    // `C:/**` and `C:/**/*.*` name nothing but the drive: without it, they are every path there is.
    ...(/^[a-z]:\/.*[^/*?.]/is.test(text) ? { driveless: text.slice(2) } : {}),
  };
}
