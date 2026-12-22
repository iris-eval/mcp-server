/*
 * Where an allow rule may send a client.
 *
 * An allow rule that names a host says where a call may go. Clients agree on
 * a URL's host where it is written plainly and on little else: one decodes
 * it, one takes the first name after any run of slashes, one the text in a
 * pair of brackets, one the name before a zero byte. So for a scheme whose
 * host the URL parser keeps as it is written, what such a rule takes is one
 * form, and any other is refused without being named here:
 *
 *   scheme://[user@]host[:port], or a list of such hosts
 *
 * with a host of letters, digits, ".", "-", "_" and "+", or an IPv6 address in
 * brackets. Beside it stand the forms with a grammar of their own that
 * argument-readings.ts reads (libpq's, SQL Server's, a word after the host's
 * colon), the text the rule itself writes there, one the parser refuses too,
 * and a user with no host after it where the rule writes the same
 * (ownAddress), and any host at all where the rule covers any.
 *
 * Under `http:`, `https:`, `ws:`, `wss:`, `ftp:` and `file:` the parser says
 * what the host is, and argument-readings.ts what other clients make of it.
 *
 * This only refuses, but for a rule that covers any host and any path: there
 * is nothing such a rule could be held to in a URL, readable or not. Every
 * reading of the value is still held to the rule's glob (action-policy.ts).
 */
import { decodeEscapes, INSTANCE_PORT, LONGER_THAN_A_DRIVE, libpqReads, LIBPQ, patternReadings, SCHEME, SCHEME_NAME, SCHEME_SIGNS, SPELLS_ITS_HOST, SQL_SERVER, SQLALCHEMY, sqlAlchemyHost, sqlServerReads, withoutWrapper } from './argument-readings.js';
import { normalise } from './text/normalise.js';

/** What a rule writes where a value has its host: any one, a host or a part of its name, or none. */
type Names = 'any' | 'host' | 'none';

/** What a rule writes there, by who reads the host of the value's scheme. `whole`: any host, and any path after it. */
interface Place {
  names: Names;
  whole: boolean;
}

/** A glob that writes a URL. */
export interface UrlRule {
  /** It begins with `**\/`, and what that takes could hold the host a client reads: the value must begin with its own scheme. */
  folder: boolean;
  /** Its scheme holds a wildcard, and is nothing but one. */
  wild: boolean;
  anyScheme: boolean;
  /** It takes any URL, whatever its scheme, its host and its path. */
  any: boolean;
  /** The slashes after the scheme, and what stands from there to the next. */
  run: string;
  authority: string;
  /** The host it writes, after any user, as far as the first `/`, `?` or `#`: an instance of SQL Server with it. */
  host: string;
  /** Under a scheme the parser spells the host of, under `file:`, and under any other. */
  web: Place;
  file: Place;
  kept: Place;
  /** The keys of its query that name a host to some client (HOST_KEYS). */
  keys: ReadonlySet<string>;
  /** The glob as it is written, and what its query writes, from the first `?`. */
  text: string;
  query: string;
}

/** A host and a path as git and scp take them with no scheme, `git@host.test:org/x`. */
interface Remote {
  host: string;
  path?: string;
  /** Of a glob that writes no user, what follows the first wildcard, which may stand for one and its `@`: `github.com` in `git*github.com:org/**`. */
  afterUser?: string;
  /** Of a glob that begins with `**\/`, as for a URL: the value must begin with the address. */
  folder?: boolean;
}

/** What a glob says of where a client goes. */
export interface AddressRule {
  /** Stars and slashes alone: it takes any text. */
  anyText: boolean;
  url?: UrlRule;
  /** For a glob that writes a host as git takes one with no scheme, `git@*.vendor.test:org/**`: as a value's text is read, and as it was sent (Readings.sent). */
  remote?: { read: Remote; sent: readonly Remote[] };
  /** The glob without a pair of angle brackets and a `URL:` it writes round one. */
  inside?: string;
  /** For a glob that writes a whole host the parser refuses, `op://My Vault/**`, or a user and no host, `mysql://user:*@/db`: the glob with a plain host there (ownAddress), and how a value is given one (plainTwin). */
  own?: Own;
}

const DRIVE = /^[a-z]:$/i;
const FILE = /^file:$/i;
/** The schemes git reads, and those OpenSSH's own programs do. */
const GIT = /^(?:ssh|git|git\+ssh|ssh\+git):$/i;
const OPENSSH = /^(?:ssh|scp|sftp):$/i;
/**
 * The keys of a query that name a host, a port or a socket to some client of
 * a scheme that keeps its host as written: SQLAlchemy's default lets `host`
 * and `port` replace the URL's and writes the rest into the driver's string,
 * where ODBC's drivers read `Server`, `Address` and the others. libpq reads
 * its own three (libpqReads).
 */
const HOST_KEYS: ReadonlySet<string> = new Set(['host', 'hostaddr', 'port', 'server', 'address', 'addr', 'network address', 'data source', 'dsn', 'filedsn', 'unix_socket', 'socketpath', 'failoverpartner', 'failover_partner', 'odbc_connect', 'proxyhost', 'alt_hosts']);
const LIBPQ_KEYS: ReadonlySet<string> = new Set(['host', 'hostaddr', 'port']);

/**
 * How a glob writes a scheme, or undefined where it writes none and is a
 * text. With a wildcard in it, `*:` or `http*:`, the wildcard could take any
 * text up to a slash, `evil.test?u=https:` among them, and so could one after
 * the colon, `https:*`, or in its place, `http*`, before two slashes. Before
 * one slash `*:` is as likely the host git and scp read before a colon,
 * `server:/srv/x`, and one with a dot names that host. `C:` is a drive.
 */
/** A scheme a glob writes, a wildcard in it or not, the colon, and wildcards after it. */
const WILD_HEAD = new RegExp(`^([*?${SCHEME_SIGNS}]+)(:?)([*?]*)$`, 'i');

function schemeIn(head: string, run: string): 'plain' | 'wild' | undefined {
  if (/^[a-z?]:$/i.test(head)) return undefined;
  if (SCHEME.test(head)) return 'plain';
  const [, before = '', colon = '', after = ''] = WILD_HEAD.exec(head) ?? [];
  const wild = /[*?]/.test(before);
  if (colon === '') return wild && run.length > 1 ? 'wild' : undefined;
  if (after !== '') return SPELLS_ITS_HOST.test(`${before}:`) || (wild && run.length > 1) ? 'wild' : undefined;
  if (run.length > 1) return 'wild';
  return /^\*+$/.test(before) ? 'plain' : before.includes('.') ? undefined : 'wild';
}

/** What the URL parser and Python's `urlsplit` drop wherever it stands in a URL: a tab and a line break. */
const DROPPED = /[\t\n\r]/g;

/** The pairs of a query that set a key libpq reads a host or a port from, in turn and as written, without what a parser drops (DROPPED). */
const libpqPairs = (query: string): string[] => (query === '' ? [] : query.replace(DROPPED, '').split(/[&;]/).filter((pair) => LIBPQ_KEYS.has(decodeEscapes(pair.split('=', 1)[0].replace(/\+/g, ' ')).trim().toLowerCase())));

/** The keys a query sets that name a host, a port or a socket to some client, decoded once, a `+` as a space, in any capitals, and without what a parser drops (DROPPED). */
function hostKeys(query: string, between: RegExp): Set<string> {
  const keys = query.replace(DROPPED, '').split(between).map((pair) => decodeEscapes(pair.split('=', 1)[0].replace(/\+/g, ' ')).trim().toLowerCase());
  return new Set(keys.filter((key) => HOST_KEYS.has(key)));
}

function urlRule(glob: string, folder: boolean): UrlRule | undefined {
  const [, head = '', run = '', after = ''] = /^([^\\/]*)([\\/]+)([\s\S]*)$/.exec(glob) ?? [];
  const scheme = run === '' ? undefined : schemeIn(head, run);
  if (scheme === undefined) return undefined;
  // A "\" in the user is the user's under a scheme that keeps its host as written, as in a value.
  const user = /^[^/?#]*@/.exec(after)?.[0] ?? '';
  const authority = `${user}${/^[^\\/]*/.exec(after.slice(user.length))?.[0] ?? ''}`;
  const rest = after.slice(authority.length);
  const host = authority.slice(user.length);
  // Any host with any port or none. One with a port, or a part of one, names a host of the accepted form with that port.
  const anyHost = host !== '' && host.split(',').every((each) => /^[*?]+(?::\*+)?$/.test(each));
  const place = (names: Names): Place => ({ names, whole: names === 'any' && /^\*+(?::\*+)?$/.test(host) && /^(?:[\\/]\*\*)*$/.test(rest) });
  // No host stands after one slash or three. After one, a wildcard takes the second slash and a host with it.
  const elsewhere: Names = run.length === 1 && /^\*+$/.test(authority) ? 'any' : 'none';
  const named: Names = anyHost ? 'any' : 'host';
  // A query or a fragment straight after the slashes, `myapp://?code=*` or `ref://#/**`, stands where no host does.
  const kept = place(run.length !== 2 ? elsewhere : host === '' || /^(?:\?[^=/]*=|#)/.test(host) ? 'none' : named);
  const anyScheme = /^\*+:$/.test(head);
  return {
    folder,
    wild: scheme === 'wild',
    anyScheme,
    any: kept.whole && anyScheme,
    run,
    authority,
    host: /^[^/?#]*/.exec(after.slice(user.length))?.[0] ?? '',
    web: place(named),
    file: place(run.length !== 2 ? elsewhere : host === '' || DRIVE.test(host) || /^localhost$/i.test(host) ? 'none' : named),
    kept,
    keys: hostKeys(after, /[?&;]/),
    text: glob,
    query: /^[^?]*\?([\s\S]*)$/.exec(after)?.[1] ?? '',
  };
}

/**
 * A text as git and scp part it: each host one of them takes it to. scp's is
 * what stands before the first colon, after an `@` or not, or the name in a
 * pair of brackets that opens the text or follows an `@` there. git's is the
 * name in the first brackets that follow an `@` anywhere in the text, in the
 * path too, and else scp's. A slash before any colon makes the text a path.
 */
function remotes(text: string): (Remote & { user: boolean })[] {
  const [before] = /^[^/]*/.exec(text) ?? [''];
  const first = before.indexOf(':');
  const read = (host: string, colon: number, user: boolean): Remote & { user: boolean } => ({ host, user, ...(colon !== -1 ? { path: text.slice(colon + 1) } : {}) });
  const bracketed = [before.startsWith('[') ? 0 : -1, (first === -1 ? before : text).indexOf('@[') + 1 || -1].flatMap((open) => {
    const close = open === -1 ? -1 : text.indexOf(']', open);
    return close === -1 ? [] : [{ open, ...read(text.slice(open, close + 1), first === -1 ? -1 : text.indexOf(':', close), open > 0) }];
  });
  if (bracketed.some(({ open }) => first === -1 || open < first)) return bracketed;
  const whole = first === -1 ? before : before.slice(0, first);
  return [read(whole.slice(whole.lastIndexOf('@') + 1), first, whole.includes('@')), ...bracketed];
}

/** A host by its looks, as many a text stands before a colon: it has a dot, is `localhost` or is in brackets. */
const LIKE_HOST = /[.\u3002\uff0e\uff61]|^localhost\*?$|^\[/i;

/** The host and the path a glob writes for git. One that writes a user and a host and no colon, `git@*.vendor.test`, takes what its wildcards do. */
function remoteRule(glob: string, folder: boolean): Remote | undefined {
  const [{ host, user, path }] = remotes(glob);
  // After any folder, `*@*.test` is a file's name.
  if (folder && path === undefined) return undefined;
  // A command line holds a space before its colon.
  if ((path === undefined && !user) || !LIKE_HOST.test(host) || /^[^:]*\s/.test(glob)) return undefined;
  const [, afterUser] = (user ? null : /^[^*?]*[*?]+([^*?][\s\S]*)$/.exec(host)) ?? [];
  return { host, folder, ...(path !== undefined ? { path } : {}), ...(afterUser !== undefined ? { afterUser } : {}) };
}

/** A host the parser refuses where a rule writes it, read with a plain one in its place: what the rule writes as far as there, and the same in signs the parser reads; `user` where that is a user and no host. */
interface Own {
  written: string;
  plain: string;
  user: boolean;
  glob: string;
}

/** A user before no host: no `@` in it and no bracket, as the accepted form has it. A `\` in it is the user's. */
const USER = /^[^/?#@[\]]*@/;

/**
 * Under a scheme that keeps its host as written, what a glob writes as far as
 * its path where the host is one the parser refuses: for a sign that ends
 * nothing, a space or a `<`, with `_` for each such sign, or a user and an
 * `@` and no host, `mysql://user:*@/db`, with `_` after them. Whatever a
 * client makes of that text, it makes the same of it in a value, so what
 * follows the host is all there is to hold a value to: it is read behind the
 * plain one, for the glob with the plain one. A host with a wildcard in it is
 * no whole host. libpq reads a URL with no host itself.
 */
/** A glob's scheme, of two signs at least, and two slashes. */
const OWN_HEAD = new RegExp(`^(${LONGER_THAN_A_DRIVE}:)//`, 'i');

function ownAddress(glob: string): Own | undefined {
  const [head = '', scheme = ''] = OWN_HEAD.exec(glob) ?? [];
  if (head === '' || SPELLS_ITS_HOST.test(scheme)) return undefined;
  const [written = ''] = /^[^\\/?#*]*(?=\/|$)/.exec(glob.slice(head.length)) ?? [];
  const plain = written.replace(/[ <>^|]/g, '_');
  if (plain !== written) return { written: `${head}${written}`, plain: `${head}${plain}`, user: false, glob: `${head}${plain}${glob.slice(head.length + written.length)}` };
  const [user] = LIBPQ.test(scheme) ? [] : (new RegExp(`${USER.source}(?=/|$)`).exec(glob.slice(head.length)) ?? []);
  return user === undefined ? undefined : { written: head, plain: head, user: true, glob: `${head}${user}_${glob.slice(head.length + user.length)}` };
}

/** A value with the plain host the rule's glob has (ownAddress), where it begins as the glob does and writes no other host there. */
export function plainTwin(own: Own, value: string): string | undefined {
  if (!value.startsWith(own.written)) return undefined;
  const after = value.slice(own.written.length);
  if (!own.user) return /^[/?#]?$/.test(after.charAt(0)) ? `${own.plain}${after}` : undefined;
  const [user] = new RegExp(`${USER.source}(?=[/?#]|$)`).exec(after) ?? [];
  return user === undefined ? undefined : `${own.written}${user}_${after.slice(user.length)}`;
}

/** A glob for an allow rule, read as to where it may send a client. */
export function addressRule(glob: string): AddressRule {
  // A wildcard at the end may hold the bracket that closes.
  const inside = withoutWrapper(glob.replace(/^(\s*<[\s\S]*\*)\s*$/, '$1>'));
  if (inside !== undefined) return { anyText: false, inside };
  if (/^\*[*\\/]*$/.test(glob)) return { anyText: true };
  const bare = glob.replace(/^(?:\*\*[\\/]+)+/, '');
  const folder = bare !== glob;
  const url = urlRule(bare, folder);
  const own = ownAddress(glob);
  if (url !== undefined) return { anyText: false, ...(!folder || url.kept.names === 'host' ? { url } : {}), ...(own !== undefined ? { own } : {}) };
  const { text, sent } = patternReadings(bare);
  const read = remoteRule(text, folder);
  return { anyText: false, ...(read !== undefined ? { remote: { read, sent: sent.flatMap((each) => remoteRule(each, folder) ?? []) } } : {}) };
}

/**
 * Whether git takes a value to the host and the path a rule writes, where it
 * takes it to one at all: `git@evil.test:x.vendor.test:org/r` is on evil.test,
 * whatever a wildcard before `.vendor.test:org/r` makes of the text. A rule
 * that writes no colon may be one for an e-mail address, and `mailto:` or
 * `thanks: ` before one is no host to it.
 */
export function heldToRemote(rule: Remote, text: string, matches: (glob: string, text: string) => boolean): boolean {
  return remotes(text).every(({ host, path }) => {
    if (path === undefined) return rule.folder !== true;
    if (rule.path === undefined && (/^(?:\s|$)/.test(path) || !LIKE_HOST.test(host))) return true;
    const named = matches(rule.host, host) || (rule.afterUser !== undefined && matches(rule.afterUser, host));
    return named && (rule.path === undefined || matches(rule.path, path));
  });
}

/** An IPv4 address, in any of the forms a lookup reads, and a "+". MongoDB's Python client reads the "+" as a space, and some systems' lookups end an address there: `10.0.0.5+.vendor.test` is 10.0.0.5 to them. */
const ADDRESS_AND_PLUS = /^(?:0x[\da-f]*|\d+)(?:\.(?:0x[\da-f]*|\d+)){0,3}\+/i;

/** A name every client reads the same: letters, digits, ".", "-", "_" and "+", and still so with its look-alike letters folded. */
function plainName(text: string): boolean {
  const letters = /^[\p{L}\p{M}\p{Nd}._+-]+$/u;
  if (!letters.test(text) || /^\.+$/.test(text)) return false;
  const folded = /^[\w.+-]+$/.test(text) ? text : normalise(text).text;
  return letters.test(folded) && !ADDRESS_AND_PLUS.test(folded);
}

/** An IPv6 address in brackets, its zone too. The parser has read the address in it. */
const IPV6 = /^\[(?=[^\]]*:)[0-9a-f:.]+(?:%(?:%[0-9a-f]{2}|[\w.~-])*)?\]$/i;

/** One host of the form, with a port or none: a name every client reads the same, or an IPv6 address. */
function plainHost(text: string): boolean {
  const [, host = ''] = /^(\[[^\]]*\]|[^:[\]]*)(?::\d*)?$/.exec(text) ?? [];
  return plainName(host) || IPV6.test(host);
}

/**
 * The host of a URL whose host the parser spells again, as it is written: with
 * no sign some client ends a host at, as Node's `url.parse` does at a `%` or a
 * `{`. The parser reads the letters outside ASCII.
 */
function plainWebHost(text: string): boolean {
  const [, host = ''] = /^(\[[^\]]*\]|[^:[\]]*)(?::\d*)?$/.exec(text) ?? [];
  return (!/^\.*$/.test(host) && !/[^\w.+\u0080-\uffff-]/.test(host) && !ADDRESS_AND_PLUS.test(host)) || IPV6.test(host);
}

/** The hosts of a URL are of the form: a list of them, or one, a word after its colon or not. The word is no port, and may be anything but a second host (`org%40evil.test`). */
function plainHosts(text: string): boolean {
  if (text.includes(',')) return text.split(',').every(plainHost);
  const [, host = text, word = ''] = /^(\[[^\]]*\]|[^:[\]]*):(?!\d*$)([\s\S]*)$/.exec(text) ?? [];
  return plainHost(host) && !/@|%(?:25)*40/i.test(word);
}

/** The names SQL Server's clients give this machine, as a rule or a value writes one: `mssql://.\SQLEXPRESS/**`, `mssql://(localdb)\MSSQLLocalDB/**`. */
const THIS_SERVER = /^(\.|\(local\)|\(localdb\))(?=$|[\\:;])/i;

/** The most addresses a list in one value may hold and meet an allow rule that names a host (listedAddresses). */
export const LISTED_MOST = 100;

/** A `;` or a `,` before a scheme that keeps its host as written, and the spaces after it. */
const BEFORE_LISTED = new RegExp(`[;,]\\s*(?=(?!(?:https?|wss?|ftp|file):)${SCHEME_NAME}://)`, 'i');
/** A scheme and two slashes. */
const SCHEME_AND_SLASHES = new RegExp(`^${SCHEME_NAME}://`, 'i');

/**
 * The addresses of a list written in one value, as clients part one: kombu's
 * `Connection` parts `amqp://a//;amqp://b//` at the `;`, and nats.go parts
 * `nats://a:4222,nats://b:4222` at the `,`. A list is parted only before a
 * scheme that keeps its host as written, and of one: a path that holds
 * `,https://` is one address to curl and to a browser. Each is held to the
 * rule by itself. Undefined for a text that is one address.
 */
export function listedAddresses(text: string): string[] | undefined {
  if (!SCHEME_AND_SLASHES.test(text) || /^(?:https?|wss?|ftp|file):/i.test(text) || !BEFORE_LISTED.test(text)) return undefined;
  return text.split(new RegExp(BEFORE_LISTED.source, 'gi')).map((part) => part.trimEnd());
}

/**
 * What stands after the colon of each host a value writes, where the rule's
 * host writes no port: Node's `url.parse` ends a port at a `;` and the signs
 * like it, and SQLAlchemy reads one with Python's `int()`, `2_2` among them, so
 * the rule's `*` would run on past the host. Where the rule's host does not end
 * in a wildcard, nothing but the scheme's own port stands there; where it
 * does, as in `docker://nginx*`, no digits that such a sign follows, which a
 * tag, a time or a key never ends in.
 */
function portsHeld(rule: UrlRule, scheme: string, authority: string): boolean {
  const named = SQL_SERVER.test(scheme) ? rule.host.split(';', 1)[0] : rule.host;
  if (named.replace(/\[[^\]]*\]/g, '').includes(':')) return true;
  const own = SQL_SERVER.test(scheme) ? INSTANCE_PORT : '';
  const open = /[*?]$/.test(named);
  return authority
    .slice(authority.lastIndexOf('@') + 1)
    .split(',')
    .every((host) => {
      const [, port] = /^(?:\[[^\]]*\]|[^:[\]])*:([\s\S]*)$/.exec(SQL_SERVER.test(scheme) ? host.split(';', 1)[0] : host) ?? [];
      return port === undefined || (open ? !/^\p{Nd}+[^\p{L}\p{M}\p{N}._+:-]/u.test(port) : port === own);
    });
}

/** What a URL writes after its two slashes is of the form the head of this file gives, or of one with a grammar of its own. `authority` is what stands before the path. */
function plainAddress(rule: UrlRule, scheme: string, authority: string, after: string): boolean {
  const at = authority.lastIndexOf('@');
  const host = authority.slice(at + 1);
  if (LIBPQ.test(scheme)) {
    // libpq ends the user at the first "@", parts the hosts at an escaped comma too and reads some in the query: each it reads is of the form, and so is the list as written.
    const read = libpqReads(`//${after}`);
    return read?.hosts.every(plainHost) === true && (host === '' || plainHosts(host.replace(/%2c/gi, ',')));
  }
  const user = at === -1 ? '' : authority.slice(0, at);
  if (user.includes('@')) return false;
  const server = SQL_SERVER.test(scheme) ? sqlServerReads(host) : undefined;
  // This machine is met only by a rule that names it the same way, with an instance or not.
  const here = SQL_SERVER.test(scheme) ? THIS_SERVER.exec(host)?.[1].toLowerCase() : undefined;
  if (here !== undefined) return THIS_SERVER.exec(rule.host)?.[1].toLowerCase() === here;
  return plainHosts(server === undefined ? host : server.host);
}

/**
 * Whether git or OpenSSH takes a URL to a host other than the one it writes
 * before its path. git looks through the whole of it, decoded, for the first
 * brackets that follow an `@`, or else that open it, and asks for the name in
 * them; where no two slashes follow the scheme, it does so through the text as
 * written. Where there are none, it ends the host at the first `/` once
 * decoded, not at a `?` or a `#`, and ssh ends the user at the last `@` before
 * it. OpenSSH ends the user at the first `@`, in the path or not.
 */
function hostInPath(scheme: string, run: string, authority: string, after: string): boolean {
  if (!run.startsWith('//')) return after.includes('@[');
  const at = run === '//' ? authority.lastIndexOf('@') : -1;
  if (OPENSSH.test(scheme) && at === -1 && after.includes('@')) return true;
  if (!GIT.test(scheme)) return false;
  const text = decodeEscapes(`${run.slice(2)}${after}`);
  const open = text.includes('@[') ? text.indexOf('@[') + 1 : text.startsWith('[') ? 0 : -1;
  const host = at === -1 ? 0 : decodeEscapes(authority.slice(0, at)).length + 1;
  return (open !== -1 && open !== host) || (/^[^/]*/.exec(text)?.[0] ?? '').lastIndexOf('@') >= host;
}

/** A value's scheme and the run of slashes after it. */
const HELD_HEAD = new RegExp(`^(${SCHEME_NAME}:)([\\\\/]+)`, 'i');

/** The text a rule writes in one place, a wildcard in it, is a name or begins with one. `matches` holds a text to a glob of one segment. */
function startsWithName(glob: string, name: string, matches: (glob: string, text: string) => boolean): boolean {
  return matches(glob, name) || (glob.startsWith(name) && /^[?#*]/.test(glob.slice(name.length)));
}

/**
 * Whether a value may send a client only where a rule for a URL says.
 * 'whole' is a value the rule takes with nothing more to hold it to: a rule
 * for any host and any path takes any URL of its scheme.
 *
 * A rule that writes no host, `redis:///**`, takes no value that names one
 * where a wildcard stands in the host's place, and under `file:` wherever its
 * wildcards stand. One that writes a name there, `s3:/bucket/**`, takes that
 * name. A value that names none goes to this machine with one client and to
 * the first name after its slashes with another, and the rule must cover it.
 * `sqlite:` names a file whatever its slashes are, and `postgresql:///` this
 * machine (libpqReads).
 */
export function heldToAddress(rule: UrlRule, text: string, matches: (glob: string, text: string) => boolean): boolean | 'whole' {
  if (rule.any) return 'whole';
  const value = text.trimEnd();
  const [, scheme = '', run = ''] = HELD_HEAD.exec(value) ?? [];
  // A client gives a text with no scheme one of its own, `http` most often, and `gi*://**` takes none but its own.
  if (scheme === '') return !(rule.wild || rule.folder) || (rule.anyScheme && rule.kept.names === 'any');
  if (DRIVE.test(scheme)) return true;
  const place = FILE.test(scheme) ? rule.file : SPELLS_ITS_HOST.test(scheme) ? rule.web : rule.kept;
  if (rule.wild && place.names !== 'any' && (scheme.includes('.') || !run.startsWith('/'))) return false;
  // A client may read no scheme before a "\", and ask for the URL under `http`.
  if (place.whole && run.startsWith('/')) return 'whole';
  if (place.names === 'any') return true;
  const after = value.slice(scheme.length + run.length);
  const [authority] = (run === '//' && place === rule.kept ? /^[^/?#]*/ : /^[^\\/?#]*/).exec(after) ?? [''];
  if (hostInPath(scheme, run, authority, after)) return false;
  // Under `file:` the parser says whether there is a host. `localhost` is none.
  if (place === rule.file) return place.names === 'host' || (URL.parse(value)?.host ?? '') === '';
  const written = authority === rule.authority && !/[*?]/.test(authority);
  // Clients end the user at the first `@` or at the last, and some at a bracket: a user that holds none of them bare is read the same by all.
  if (place === rule.web) return written || (!/[@[\]]/.test(authority.slice(0, Math.max(authority.lastIndexOf('@'), 0))) && plainWebHost(authority.slice(authority.lastIndexOf('@') + 1)));
  const libpq = LIBPQ.test(scheme);
  // SQLAlchemy reads the query from the first `?` to the end, a `#` in it too.
  const query = /^[^?]*\?([\s\S]*)$/.exec(after)?.[1] ?? '';
  if ([...hostKeys(query, /[&;]/)].some((key) => !rule.keys.has(key) && !(libpq && LIBPQ_KEYS.has(key)))) return false;
  if (libpq) {
    // libpq stops at a port it calls no number, where SQLAlchemy reads one with Python's int(), `5_432` among them, and hands on the host the query sets: such a value meets a rule that writes the same there.
    const set = libpqPairs(query);
    if (set.length > 0 && (libpqReads(value.slice(scheme.length).replace(DROPPED, ''))?.closed.length ?? 0) > 0 && set.join('&') !== libpqPairs(rule.query).join('&')) return false;
    // SQLAlchemy reads the host after the `@` before a bracket, and libpq one after the last `@`.
    if (/@\[[\s\S]*@/.test(after)) return false;
  }
  // SQLAlchemy reads the host after an `@` that follows a port where no password is written (sqlAlchemyHost): that is met by a rule that writes the same text as far as it.
  const elsewhere = place.names === 'host' && run === '//' && SQLALCHEMY.test(scheme) ? sqlAlchemyHost(after) : undefined;
  if (elsewhere !== undefined) {
    const same = value.slice(0, scheme.length + run.length + elsewhere.at + 1);
    if (/[*?]/.test(same) || rule.text.slice(0, scheme.length).toLowerCase() !== scheme.toLowerCase() || !rule.text.slice(scheme.length).startsWith(same.slice(scheme.length))) return false;
  }
  if (place.names === 'host' && run === '//' && !portsHeld(rule, scheme, authority)) return false;
  if (place.names === 'host') {
    if (written && run === rule.run) return true;
    // libpq ends the hosts at a third slash, and reads some in the query.
    if (libpq && run.length > 2 && run.startsWith('//')) return plainAddress(rule, scheme, '', value.slice(scheme.length + 2));
    return run === '//' && plainAddress(rule, scheme, authority, after);
  }
  // A rule that writes a user and no host takes a value that writes the same, after two slashes, and no other: what follows is held where a plain host stands in both (ownAddress).
  if (!libpq && rule.run === '//' && /^[^@[\]]*@$/.test(rule.authority)) return run === '//';
  if (scheme.toLowerCase() === 'sqlite:' || (libpq && rule.run.length > 1 && run.startsWith('//'))) return true;
  if (run.length === 2 && /^[^\\/?#]*[^\\/?#@](?:[\\/?#]|$)/.test(after)) return !/[*?]/.test(rule.authority);
  const [first] = /^[^\\/]*/.exec(after) ?? [''];
  const [name] = /^[^?#]*/.exec(first) ?? [''];
  return name === first || startsWithName(rule.authority, name, matches);
}
