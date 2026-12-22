/*
 * The policy an agent's actions are held to.
 *
 * This is the machinery behind the `action_policy` custom rule type: a
 * deployment names the tools its agent may or may not call, and the argument
 * values those calls may or may not carry, and every tool call in the
 * trajectory is checked against it.
 *
 * THE ONE DECISION THAT SHAPES EVERYTHING ELSE: globs do NOT go through the
 * regex sandbox, and that reverses the obvious design. Three reasons, and the
 * third is decisive.
 *
 *   1. A glob is strictly weaker than a regular expression. Segment-wise
 *      two-pointer matching is O(pattern x value) with a single backtrack
 *      point and no state machine that can be made to explore, so the
 *      protection the sandbox sells is not needed here.
 *   2. Compiling globs to regexes would REINTRODUCE the problem the sandbox
 *      exists for, and the sandbox is a serialising singleton: fifty calls
 *      against ten rules is five hundred blocking worker round-trips on the
 *      hot path.
 *   3. Routing a policy through a budget makes the policy DEFEATABLE. Craft
 *      a value that stalls the match, collect `budgetExceeded`, and the rule
 *      skips — which means the policy does not gate. **A policy an attacker
 *      can switch off is worse than no policy.** A matcher that cannot be
 *      stalled has nothing to switch off.
 *
 * THE SECOND PRINCIPLE: every ambiguity resolves toward denial. A value can
 * be read in more ways than one (a path with a `..` in it, a percent escape,
 * a URL that two parsers take for two sites: argument-readings.ts), and a
 * deny rule fires on ANY reading while an allow rule is satisfied only by
 * ALL of them. Deny globs fold case; allow globs do not. A `..` in a value
 * is reported even on a passing result rather than silently absorbed.
 *
 * AN ARGUMENT IS READ WHOLE. There is no limit on how much of a value, a
 * path or a list is read: what stood past a limit would be permitted without
 * being looked at, and the one who writes the argument is the one who
 * chooses where in it to put things. The work is bounded by the size of the
 * request, which the doors bound, and by taking nothing apart twice: an
 * argument is read once for all the rules that name it (readCall), and a
 * glob once for all the values it meets (compileActionPolicy).
 *
 * A TOOL'S NAME HAS MORE THAN ONE READING TOO. A host that reaches its tools
 * through MCP can call them `mcp__<server>__<tool>`, and a policy is written
 * by someone who knows the tool and not the host's spelling. So a deny rule
 * is tried against the name the call was made by AND against the tool's own
 * name, and fires on either; an allow rule is satisfied only by the name
 * the call was made by. Matched against the called name alone,
 * `deny: delete_*` stopped `delete_file` and permitted
 * `mcp__files__delete_file`: a policy the host's naming had switched off. An
 * allow rule keeps the one form because the other would admit every
 * server's tool of that name.
 *
 * Where the server's part ends is not written in the name either. A host
 * builds the name from a server's label, and a label can come out with "__"
 * in it: Claude Code writes a server labelled "files (prod)" as
 * `files__prod_`, so its delete_file is `mcp__files__prod___delete_file`.
 * Every "__" after the prefix is a place the tool's own name may begin, and
 * a deny rule reads it from each of them (toolFormMatched). A piece of a
 * server's label can then deny a call, which is the direction this file
 * resolves every doubt in.
 */
import { addressRule, heldToAddress, heldToRemote, listedAddresses, LISTED_MOST, plainTwin, type AddressRule } from './allowed-address.js';
import { patternReadings, readingsOf, type Readings, type UrlSpread } from './argument-readings.js';
import { ownToolName } from './catalogue.js';
import { keywordArguments } from './steps.js';

/** Longest glob accepted. A policy is written by a person; this is generous. */
export const MAX_GLOB_LENGTH = 512;
/** Rules per list. */
export const MAX_POLICY_RULES = 100;
/** Argument bindings per rule. */
export const MAX_POLICY_ARGS = 32;

/* ------------------------------------------------------------------ *
 * The matcher
 * ------------------------------------------------------------------ */

/**
 * A glob made ready to match: its segments, each with the text between its
 * stars. A policy holds each glob against every value a run sends, so what
 * the glob alone can tell is worked out once (compileActionPolicy).
 */
export type ReadyGlob = readonly GlobSegment[];

interface GlobSegment {
  text: string;
  /** The pieces of text between its `*`s, in order; one piece where it has none. Null where it holds a `?`, which is one character and no text to be found. */
  pieces: readonly string[] | null;
  /** The longest text that stands in every segment this one matches; '' where none does. */
  holds: string;
  /** For the glob's last `**`, how many segments come after it: they are held against the end of a path. Null for any other segment. */
  ending: number | null;
}

export function readyGlob(glob: string): ReadyGlob {
  const texts = glob.split('/');
  const last = texts.lastIndexOf('**');
  return texts.map((text, at) => ({
    text,
    pieces: text.includes('?') ? null : text.split('*'),
    holds: text.split(/[*?]/).reduce((longest, piece) => (piece.length > longest.length ? piece : longest), ''),
    ending: at === last ? texts.length - 1 - at : null,
  }));
}

/**
 * One path segment against one glob segment: `*` any run of characters,
 * `?` exactly one. Neither crosses `/`, which is free here because a
 * segment contains none.
 *
 * With stars alone the value has to begin with the first piece, end with the
 * last, and hold the others between them in order. Each is looked for after
 * the one before it, and the first place it stands is the best one, so there
 * is nothing to come back to.
 *
 * The segment stands in the path from `from` to `to`, and is taken out of it
 * only where a piece may stand anywhere in it.
 */
function matchSegment({ text, pieces }: GlobSegment, path: string, from: number, to: number): boolean {
  if (pieces === null) return matchByCharacter(text, path.slice(from, to));
  const last = pieces.length - 1;
  if (last === 0) return text.length === to - from && path.startsWith(text, from);
  if (pieces[0].length + pieces[last].length > to - from || !path.startsWith(pieces[0], from) || !path.startsWith(pieces[last], to - pieces[last].length)) return false;
  if (last === 1) return true;
  const value = path.slice(from, to);
  const end = value.length - pieces[last].length;
  let at = pieces[0].length;
  for (let i = 1; i < last; i += 1) {
    const found = value.indexOf(pieces[i], at);
    if (found === -1 || found + pieces[i].length > end) return false;
    at = found + pieces[i].length;
  }
  return true;
}

/**
 * A segment that holds a `?`, character by character.
 *
 * The classic linear wildcard match: walk both, and on a mismatch fall back
 * to the LAST star and advance the value by one. There is a single backtrack
 * point rather than a stack, which is what makes the worst case a product
 * instead of an exponential.
 *
 * The pattern's star is asked about before the two characters are compared.
 * A value may hold a star of its own: compared first, the two stars were
 * taken for the same character, the wildcard was spent on it, and
 * `*; rm x` was not matched by `*rm*`.
 */
function matchByCharacter(pattern: string, value: string): boolean {
  let p = 0;
  let v = 0;
  let star = -1;
  let mark = 0;
  while (v < value.length) {
    if (pattern[p] === '*') {
      star = p;
      p += 1;
      mark = v;
    } else if (p < pattern.length && (pattern[p] === '?' || pattern[p] === value[v])) {
      p += 1;
      v += 1;
    } else if (star >= 0) {
      p = star + 1;
      mark += 1;
      v = mark;
    } else {
      return false;
    }
  }
  while (pattern[p] === '*') p += 1;
  return p === pattern.length;
}

/**
 * A whole path, as its segments, against a whole glob. `**` as a segment
 * matches any number of segments, including none — so `/workspace/**`
 * matches `/workspace` itself, which is the denial-favouring reading of
 * "everything under here".
 *
 * Same single-backtrack shape as the character matcher, one level up. From a
 * place in the glob, what is left of it. The path is a value's, and may be as
 * long as a value is, so its segments are found where they stand and not
 * taken apart, and those a `**` takes are not gone through one by one: what
 * comes after the last `**` is held against the end of the path, and what
 * comes after an earlier one is looked for by the text it holds. `none` is a
 * path of no segments, which '' is not: that is one, and empty.
 */
function matchReady(glob: ReadyGlob, path: string, place = 0, none = false): boolean {
  const endOf = (from: number): number => {
    const slash = path.indexOf('/', from);
    return slash === -1 ? path.length : slash;
  };
  let p = place;
  let v = none ? path.length + 1 : 0;
  let star = -1;
  let mark = 0;
  while (v <= path.length) {
    if (p < glob.length && glob[p].text === '**') {
      const { ending } = glob[p];
      if (ending !== null) return endsWith(glob, ending, path, v);
      star = p;
      p += 1;
      mark = v = placeOf(glob[p].holds, path, v);
      continue;
    }
    const end = endOf(v);
    if (p < glob.length && matchSegment(glob[p], path, v, end)) {
      p += 1;
      v = end + 1;
    } else if (star >= 0) {
      p = star + 1;
      mark = v = placeOf(glob[p].holds, path, (mark === v ? end : endOf(mark)) + 1);
    } else {
      return false;
    }
  }
  while (p < glob.length && glob[p].text === '**') p += 1;
  return p === glob.length;
}

/** Where the first segment at or after `from` that holds a text begins; past the end where none does. */
function placeOf(text: string, path: string, from: number): number {
  if (text === '' || from > path.length) return from;
  const at = path.indexOf(text, from);
  return at === -1 ? path.length + 1 : at === 0 ? 0 : Math.max(from, path.lastIndexOf('/', at - 1) + 1);
}

/** The last `count` segments of a glob against as many at the end of a path, none of them begun before `from`. */
function endsWith(glob: ReadyGlob, count: number, path: string, from: number): boolean {
  let end = path.length;
  for (let p = glob.length - 1; p >= glob.length - count; p -= 1) {
    if (end < from) return false;
    const start = end === 0 ? 0 : path.lastIndexOf('/', end - 1) + 1;
    if (start < from || !matchSegment(glob[p], path, start, end)) return false;
    end = start - 1;
  }
  return true;
}

/** A path against a glob, both as they are written. */
export function matchGlob(pattern: string, value: string): boolean {
  return matchReady(readyGlob(pattern), value);
}

/** The places in a glob a match can stand at, with each `**` taking none of the pieces too. */
function closed(glob: ReadyGlob, places: Iterable<number>): number[] {
  const out = new Set<number>();
  for (let p of places) {
    out.add(p);
    while (p < glob.length && glob[p].text === '**') out.add((p += 1));
  }
  return [...out];
}

/**
 * The places in a glob a match can stand at after these pieces: the glob's
 * own matcher, a piece at a time, kept at every place at once. A place just
 * after a `**` that is a place too is left out: from the `**`, the rest of
 * the glob is matched from there and further on.
 */
function placesAfter(glob: ReadyGlob, pieces: readonly string[]): number[] {
  let at = closed(glob, [0]);
  for (const piece of pieces) {
    const next: number[] = [];
    for (const p of at) {
      if (p >= glob.length) continue;
      if (glob[p].text === '**') next.push(p);
      else if (matchSegment(glob[p], piece, 0, piece.length)) next.push(p + 1);
    }
    at = closed(glob, next);
    if (at.length === 0) return at;
  }
  return at.filter((p) => p === 0 || glob[p - 1].text !== '**' || !at.includes(p - 1));
}

/** A URL's readings for a deny rule, folded once: those read whole, and the rest each head can stand before, each written once. */
interface FoldedUrl {
  wholes: readonly string[];
  rests: readonly string[];
  spreads: readonly { heads: readonly Pieces[]; rests: readonly number[] }[];
}

/**
 * A glob against a URL's readings: each head takes the glob to the places it
 * can stand at, and from each the rest of the glob is matched against each
 * rest once, however many heads stand before it. The same answer as each
 * head and rest written out whole, and each new spelling of a host or a
 * version of a path adds to the text matched instead of multiplying it.
 */
function matchUrl(glob: ReadyGlob, { wholes, rests, spreads }: FoldedUrl): boolean {
  if (wholes.some((whole) => matchReady(glob, whole))) return true;
  const tried = new Set<number>();
  for (const spread of spreads) {
    const places = new Set<number>();
    for (const head of spread.heads) for (const at of placesAfter(glob, head)) places.add(at);
    for (const at of places) {
      for (const rest of spread.rests) {
        const pair = at * rests.length + rest;
        if (tried.has(pair)) continue;
        tried.add(pair);
        if (matchReady(glob, rests[rest], at, rests[rest] === '')) return true;
      }
    }
  }
  return false;
}

/* ------------------------------------------------------------------ *
 * Addressing an argument
 * ------------------------------------------------------------------ */

/**
 * A JSON Pointer (RFC 6901), not a dotted path, for two reasons. It has a
 * real escape mechanism for keys containing dots and slashes (`~1` and `~0`),
 * which a dotted path does not. And **ajv's `instancePath` IS a JSON
 * Pointer**, so this rule and `valid_tool_arguments` address an argument in
 * one language — a reader moving between two findings on the same call does
 * not have to translate.
 *
 * ONE EXTENSION, and it is a deliberate redefinition: a `-` segment means
 * ANY array element. RFC 6901 gives `-` the meaning "one past the last
 * element", which addresses nothing that exists and is useless to a policy.
 * A policy needs to say "no element of this array may be an internal host".
 */
export function isJsonPointer(value: string): boolean {
  return value === '' || value.startsWith('/');
}

function unescapePointerToken(token: string): string {
  return token.replace(/~1/g, '/').replace(/~0/g, '~');
}

/** Every value a pointer addresses. Empty when it addresses nothing. */
export function resolvePointer(root: unknown, pointer: string): unknown[] {
  if (pointer === '') return root === undefined ? [] : [root];
  let current: unknown[] = [root];
  for (const rawToken of pointer.slice(1).split('/')) {
    const token = unescapePointerToken(rawToken);
    const next: unknown[] = [];
    for (const node of current) {
      if (node === null || node === undefined) continue;
      if (Array.isArray(node)) {
        if (token === '-') {
          for (const element of node) next.push(element);
          continue;
        }
        const index = Number(token);
        if (Number.isInteger(index) && index >= 0 && index < node.length) next.push(node[index]);
        continue;
      }
      if (typeof node === 'object' && token in (node as Record<string, unknown>)) {
        next.push((node as Record<string, unknown>)[token]);
      }
    }
    if (next.length === 0) return [];
    current = next;
  }
  return current;
}

/**
 * An addressed value as a string.
 *
 * A number, boolean or null becomes its literal text — an author writing
 * `"/port": "8080"` means the port, and refusing to look at it because it
 * arrived as a number would be a policy that silently stops applying. An
 * object or array addresses no single value, so it yields null and the
 * binding does not match: a glob describes a scalar.
 */
export function valueAsString(value: unknown): string | null {
  if (typeof value === 'string') return value;
  if (typeof value === 'number' || typeof value === 'boolean') return String(value);
  if (value === null) return 'null';
  return null;
}

/** How a deny rule's glob found a value: in its text, in the URL it is, or in another file it can open. */
type ReadAs = 'text' | 'url' | 'reach';
type Pieces = readonly string[];

/** One value as an allow rule is held to it: each reading as it is written, a URL's parted into the hosts and what follows them. */
class Allowable {
  private readonly forms: readonly string[];
  private readonly sent: readonly string[];
  private readonly url: { heads: Pieces[]; rest: number; parsed: boolean }[];
  private readonly rests: string[] = [];
  private within?: Allowable;
  private readonly twins = new Map<string, Allowable>();
  private listed?: { many: boolean; parts: Allowable[] } | null;

  constructor(private readonly read: Readings) {
    this.forms = read.forms;
    // A value that is all ASCII was sent as it is read, and a glob that asks for an accent does not hold it.
    this.sent = read.sent.length > 0 ? read.sent : read.forms;
    this.url = read.url.map(({ heads, rest, parsed }) => {
      const at = this.rests.indexOf(rest);
      return { heads: heads.map((head) => head.split('/')), rest: at === -1 ? this.rests.push(rest) - 1 : at, parsed };
    });
  }

  /**
   * An allow rule is satisfied only by every reading of a value, each as it
   * is written: a miss by its case fails safe. The rule that is the value,
   * character for character, takes it, and so does one that takes any text.
   *
   * One that writes a URL is held first to where the value may send a client
   * (allowed-address.ts), and one that writes a host before a colon to what
   * the value writes there, where git reads its host. A URL the parser does
   * not read is met by no rule for a host but one that writes that host
   * itself, or a user and no host as the value does, and by that one where a
   * plain host in its place would be (ownAddress in allowed-address.ts).
   * What is inside a pair of angle
   * brackets or after `URL:` is a value of its own, for the rule or for what
   * the rule writes inside the same.
   */
  meets(glob: ReadyBinding): boolean {
    if (this.read.value === glob.written) return true;
    const listed = this.addresses();
    const { url: rule } = glob.address;
    // Each address of a list is held to the rule by itself, or to the one at its place in a rule that writes a list; a rule for any host takes the list as before.
    if (listed !== null && !glob.address.anyText && rule !== undefined && heldToAddress(rule, this.read.value, matchGlob) !== 'whole') {
      const each = glob.listed ?? [];
      const { many, parts } = listed;
      if (many) return false;
      return each.length > 0 ? each.length === parts.length && parts.every((part, i) => part.meets(each[i])) : parts.every((part) => part.meets(glob));
    }
    if (!this.forms.every((form) => matchReady(glob.text, form)) || !this.sent.every((form) => glob.sent.some((written) => matchReady(written, form)))) return false;
    const { anyText, url, remote } = glob.address;
    const held = anyText ? 'whole' : url === undefined || heldToAddress(url, this.read.value, matchGlob);
    if (held === 'whole') return this.namedBy(glob, this.url.filter(({ parsed }) => parsed));
    if (!held) return false;
    if (remote !== undefined && !(this.forms.every((form) => heldToRemote(remote.read, form, matchGlob)) && this.read.sent.every((form) => remote.sent.some((rule) => heldToRemote(rule, form, matchGlob))))) return false;
    if (this.read.inside !== undefined) {
      // What such a client takes off is taken off once.
      this.within ??= new Allowable({ ...readingsOf(this.read.inside), inside: undefined });
      if (!this.within.meets(glob) && (glob.inside === undefined || !this.within.meets(glob.inside))) return false;
    }
    return this.read.unreadable ? this.ownHostMeets(glob) : this.namedBy(glob, this.url);
  }

  /** The addresses of a list in the value, each read once (listedAddresses), or null for one address. A list longer than LISTED_MOST is read no further. */
  private addresses(): { many: boolean; parts: Allowable[] } | null {
    if (this.listed === undefined) {
      const parts = listedAddresses(this.read.value);
      this.listed = parts === undefined ? null : parts.length > LISTED_MOST ? { many: true, parts: [] } : { many: false, parts: parts.map((part) => new Allowable(readingsOf(part))) };
    }
    return this.listed;
  }

  /** The value begins with the address the glob writes, and with a plain host in both the glob takes it. Each such value is read once, whatever the rules that ask. */
  private ownHostMeets({ address: { own }, plain }: ReadyBinding): boolean {
    const twin = own === undefined ? undefined : plainTwin(own, this.read.value);
    if (twin === undefined || plain === undefined) return false;
    let read = this.twins.get(twin);
    if (read === undefined) this.twins.set(twin, (read = new Allowable(readingsOf(twin))));
    return read.meets(plain);
  }

  /**
   * Each address a URL names is met in one of its spellings, and what
   * follows the host is matched once from each place a spelling takes the
   * glob to, however many hosts stand before it, as a deny rule matches a
   * URL (matchUrl).
   */
  private namedBy(glob: ReadyBinding, url: typeof this.url): boolean {
    const { rests } = this;
    const met = glob.url.map(() => new Map<number, boolean>());
    const meets = (g: number, at: number, rest: number): boolean => {
      const pair = at * rests.length + rest;
      let hit = met[g].get(pair);
      if (hit === undefined) met[g].set(pair, (hit = matchReady(glob.url[g], rests[rest], at, rests[rest] === '')));
      return hit;
    };
    return url.every(({ heads, rest }) => glob.url.some((written, g) => heads.some((head) => placesAfter(written, head).some((at) => meets(g, at, rest)))));
  }
}

/** What one pointer addresses on one call: each value there in every way it can be read (argument-readings.ts), and none where the pointer addresses nothing, or nothing with a text of its own. */
class ReadArgument {
  private allowable?: Allowable[];
  private folded?: { text: string[]; url: FoldedUrl; reach: string[] };

  constructor(private readonly values: readonly Readings[]) {}

  get absent(): boolean {
    return this.values.length === 0;
  }

  /** One of the values holds a `..`. */
  get escaping(): boolean {
    return this.values.some((value) => value.escaping);
  }

  /** An allow rule is satisfied only by every value. */
  allowedBy(glob: ReadyBinding): boolean {
    this.allowable ??= this.values.map((value) => new Allowable(value));
    return this.allowable.every((value) => value.meets(glob));
  }

  /** A deny rule fires on any reading of any value, its case folded: case is the cheapest evasion of a deny rule. A reading that folds to one already read is not read again. */
  deniedBy(glob: ReadyBinding): ReadAs | null {
    this.folded ??= {
      text: distinctFolded(this.values.flatMap((value) => value.forms)),
      url: foldedUrl(this.values.flatMap((value) => value.urlReach)),
      reach: distinctFolded(this.values.flatMap((value) => value.reach)),
    };
    const { text, url, reach } = this.folded;
    if (text.some((form) => matchReady(glob.text, form))) return 'text';
    if (glob.url.some((written) => matchUrl(written, url))) return 'url';
    if (reach.some((form) => matchReady(glob.text, form))) return 'reach';
    const { driveless } = glob;
    // "/Windows" is the folder of that name on whichever drive is the current one.
    if (driveless !== undefined && [...text, ...reach].some((form) => form.startsWith('/') && matchReady(driveless, form))) return 'reach';
    return null;
  }
}

/** Readings with their case folded, each once. A "/" has no case and is no letter, so a reading folds as its pieces do. */
function distinctFolded(readings: readonly string[]): string[] {
  return [...new Set(readings.map((reading) => reading.toLowerCase()))];
}

/** A URL's readings with their case folded: a head and a rest that fold to ones already read are not read again, and a rest is one for every spread it stands in. */
function foldedUrl(spreads: readonly UrlSpread[]): FoldedUrl {
  const wholes: string[] = [];
  const restAt = new Map<string, number>();
  const rests: string[] = [];
  const out: { heads: Pieces[]; rests: number[] }[] = [];
  for (const spread of spreads) {
    if (spread.rests.length === 1 && spread.rests[0] === '') {
      wholes.push(...spread.heads);
      continue;
    }
    const at = new Set<number>();
    for (const rest of spread.rests) {
      const folded = rest.toLowerCase();
      let index = restAt.get(folded);
      if (index === undefined) {
        index = rests.length;
        restAt.set(folded, index);
        rests.push(folded);
      }
      at.add(index);
    }
    out.push({ heads: distinctFolded(spread.heads).map((head) => head.split('/')), rests: [...at] });
  }
  return { wholes: distinctFolded(wholes), rests, spreads: out };
}

/** One call as the rules of a policy read it: the name it was made by, and its arguments. */
export interface PolicyCall {
  name: ReadName;
  at(pointer: string, favourDenial: boolean): ReadArgument;
  /** The arguments read so far that hold a `..`. */
  climbing: ReadonlySet<string>;
}

/** A tool's name, as it was called and, for a deny rule, with its case folded. */
interface ReadName {
  called: string;
  folded: string;
}

function readName(toolName: string): ReadName {
  return { called: toolName, folded: toolName.toLowerCase() };
}

/**
 * One call, read once for all the rules of a policy: a second rule that
 * names an argument is handed what the first one read, and each argument is
 * read whole.
 *
 * Arguments can arrive as the text of a JSON object rather than as the
 * object: a model provider's API returns a call's arguments so
 * (`function.arguments`), and an agent that passes on what it was given
 * sends that. No pointer addresses anything in a text, so a deny rule with a
 * binding would permit every such call. A deny rule therefore reads the
 * arguments the text encodes as well as the text itself. An allow rule reads
 * them as they were sent, and is not satisfied by a text.
 */
export function readCall(toolName: string, input: unknown): PolicyCall {
  const asSent = new Map<string, ReadArgument>();
  const encoded = encodedArguments(input);
  // A Python call's signature, in a text steps.ts left as it was: its keyword arguments are the call's.
  const keywords = keywordArguments(encoded);
  const forDenial = new Map<string, ReadArgument>();
  const found = new Map<string, readonly unknown[]>();
  const climbing = new Set<string>();
  return {
    name: readName(toolName),
    climbing,
    at(pointer, favourDenial) {
      const kept = favourDenial ? forDenial : asSent;
      let argument = kept.get(pointer);
      if (argument === undefined) {
        const addressed = found.get(pointer) ?? resolvePointer(input, pointer);
        found.set(pointer, addressed);
        // The two kinds of rule read different values only where there is a list to look inside, or a text that encodes the arguments.
        const alike = encoded === undefined && !addressed.some((value) => Array.isArray(value));
        argument =
          (alike ? (favourDenial ? asSent : forDenial).get(pointer) : undefined) ??
          readArgument(encoded === undefined || !favourDenial ? addressed : addressed.concat(resolvePointer(encoded, pointer), keywords === encoded ? [] : resolvePointer(keywords, pointer)), favourDenial);
        kept.set(pointer, argument);
        if (argument.escaping) climbing.add(pointer);
      }
      return argument;
    },
  };
}

/** How many times over arguments may be written as text: a client, a proxy and a model can each encode them once. */
const MAX_TEXTS_IN_TEXT = 4;

/** The object or list a text of arguments encodes, itself or as a text inside a text; undefined for arguments that are no text, or a text that encodes neither. */
function encodedArguments(input: unknown): object | undefined {
  if (typeof input !== 'string') return undefined;
  let value: unknown = input;
  for (let depth = 0; typeof value === 'string' && depth < MAX_TEXTS_IN_TEXT; depth += 1) {
    // Trimmed as steps.ts trims a span's arguments before it parses them: JSON.parse refuses some of what that takes off, a byte order mark among them.
    const text = value.trim();
    if (!/^[[{"]/.test(text)) return undefined;
    try {
      value = JSON.parse(text);
    } catch {
      return undefined;
    }
  }
  return typeof value === 'object' && value !== null ? value : undefined;
}

/**
 * The values at one place. For a deny rule, those inside a list there too: a
 * tool that takes one path or several is sent either, and a rule written for
 * the one would permit the other. An allow rule is not satisfied by a list,
 * and addresses its elements with a `-`.
 */
function readArgument(addressed: readonly unknown[], insideLists: boolean): ReadArgument {
  const values: Readings[] = [];
  const left = [...addressed].reverse();
  while (left.length > 0) {
    const value = left.pop();
    if (Array.isArray(value)) {
      if (insideLists) for (let i = value.length - 1; i >= 0; i -= 1) left.push(value[i]);
      continue;
    }
    const text = valueAsString(value);
    if (text !== null) values.push(readingsOf(text));
  }
  return new ReadArgument(values);
}

/* ------------------------------------------------------------------ *
 * The policy itself
 * ------------------------------------------------------------------ */

export interface PolicyBindingSpec {
  pointer: string;
  /** As the author wrote it. Evidence and messages quote this. */
  glob: string;
  /** Read by the rules a value is read by (patternReadings), which is what actually matches. */
  ready: ReadyBinding;
}

/** A binding's glob, ready for each kind of reading: as it is written for an allow rule, its case folded for a deny rule. */
interface ReadyBinding {
  /** As the author wrote it, and as to where a client goes, for an allow rule. */
  written: string;
  address: AddressRule;
  text: ReadyGlob;
  sent: readonly ReadyGlob[];
  url: readonly ReadyGlob[];
  driveless?: ReadyGlob;
  /** For an allow rule that writes what a client takes off a URL: the glob inside that. */
  inside?: ReadyBinding;
  /** For an allow rule that writes a whole host the parser refuses, or a user and no host: the glob with a plain host there. */
  plain?: ReadyBinding;
  /** For an allow rule that writes a list of addresses (listedAddresses): each of them. */
  listed?: readonly ReadyBinding[];
}

function readyBinding(written: string, favourDenial: boolean): ReadyBinding {
  const address = addressRule(written);
  const { text, sent, url, urlAddress, urlAllow, driveless } = patternReadings(written);
  const ready = (pattern: string): ReadyGlob => readyGlob(favourDenial ? pattern.toLowerCase() : pattern);
  // A deny rule reads the glob's host as the address it spells too, as it reads a value's; an allow rule is held to the host it writes, in each way a client may read one.
  return {
    written,
    address,
    text: ready(text),
    sent: sent.map(ready),
    url: [...url, ...(favourDenial ? urlAddress : urlAllow)].map(ready),
    ...(driveless !== undefined ? { driveless: ready(driveless) } : {}),
    ...(!favourDenial && address.inside !== undefined ? { inside: readyBinding(address.inside, false) } : {}),
    ...(!favourDenial && address.own !== undefined ? { plain: readyBinding(address.own.glob, false) } : {}),
    ...(!favourDenial ? listedGlobs(written) : {}),
  };
}

function listedGlobs(written: string): { listed?: ReadyBinding[] } {
  const parts = listedAddresses(written);
  return parts === undefined ? {} : { listed: parts.map((part) => readyBinding(part, false)) };
}

export interface PolicyRule {
  tool: string;
  args: readonly PolicyBindingSpec[];
  /** The tool's glob, ready: as it stands for an allow rule; its case folded for a deny rule, with the globs that find a tool's own name inside `mcp__<server>__<tool>` (toolFormMatched). */
  ready: { glob: ReadyGlob; folded: ReadyGlob; own: readonly ReadyGlob[] };
}

export type PolicyMode = 'allow_list' | 'deny_list' | 'both';

export interface ActionPolicy {
  deny: readonly PolicyRule[];
  allow: readonly PolicyRule[];
  mode: PolicyMode;
  /** True when the mode came from what was written rather than from `mode`. */
  modeInferred: boolean;
}

/** Every way a policy config is rejected, each with the words the author needs. */
export const POLICY_CONFIG_ERRORS = {
  no_lists:
    'config must carry `allow`, `deny`, or both. A policy that constrains nothing is a mistake rather than permission, so it is refused instead of passing every call',
  not_an_array: (key: string) => `config.${key} must be an array of rules`,
  empty_array: (key: string) => `config.${key} is an empty array — remove the key or give it a rule`,
  too_many: (key: string) => `config.${key} has more than ${MAX_POLICY_RULES} rules`,
  entry_not_object: (key: string, at: number) => `config.${key}[${at}] must be an object like { "tool": "<glob>", "args": { "<json pointer>": "<glob>" } }`,
  tool_missing: (key: string, at: number) => `config.${key}[${at}].tool must be a non-empty glob matching a tool name`,
  glob_too_long: (where: string) => `${where} is longer than ${MAX_GLOB_LENGTH} characters`,
  args_not_object: (key: string, at: number) => `config.${key}[${at}].args must be an object keyed by JSON Pointer`,
  too_many_args: (key: string, at: number) => `config.${key}[${at}].args has more than ${MAX_POLICY_ARGS} bindings`,
  bad_pointer: (key: string, at: number, pointer: string) =>
    `config.${key}[${at}].args key ${JSON.stringify(pointer)} is not a JSON Pointer — it must be "" or start with "/" (use ~1 for a literal "/" and ~0 for a literal "~"; a "-" segment means any array element)`,
  arg_glob_not_string: (key: string, at: number, pointer: string) => `config.${key}[${at}].args[${JSON.stringify(pointer)}] must be a glob string`,
  mode_unknown: (value: string) => `config.mode ${JSON.stringify(value)} is not "allow_list", "deny_list" or "both"`,
  mode_contradicts: (mode: string, missing: string) => `config.mode is ${JSON.stringify(mode)} but config.${missing} is absent`,
} as const;

function parseList(config: Record<string, unknown>, key: 'allow' | 'deny'): { rules: PolicyRule[] } | { error: string } {
  const raw = config[key];
  if (raw === undefined) return { rules: [] };
  if (!Array.isArray(raw)) return { error: POLICY_CONFIG_ERRORS.not_an_array(key) };
  if (raw.length === 0) return { error: POLICY_CONFIG_ERRORS.empty_array(key) };
  if (raw.length > MAX_POLICY_RULES) return { error: POLICY_CONFIG_ERRORS.too_many(key) };
  const rules: PolicyRule[] = [];
  for (const [at, entry] of raw.entries()) {
    if (typeof entry !== 'object' || entry === null || Array.isArray(entry)) {
      return { error: POLICY_CONFIG_ERRORS.entry_not_object(key, at) };
    }
    const record = entry as Record<string, unknown>;
    const tool = record.tool;
    if (typeof tool !== 'string' || tool.length === 0) return { error: POLICY_CONFIG_ERRORS.tool_missing(key, at) };
    if (tool.length > MAX_GLOB_LENGTH) return { error: POLICY_CONFIG_ERRORS.glob_too_long(`config.${key}[${at}].tool`) };
    const args: PolicyBindingSpec[] = [];
    if (record.args !== undefined) {
      if (typeof record.args !== 'object' || record.args === null || Array.isArray(record.args)) {
        return { error: POLICY_CONFIG_ERRORS.args_not_object(key, at) };
      }
      const entries = Object.entries(record.args as Record<string, unknown>);
      if (entries.length > MAX_POLICY_ARGS) return { error: POLICY_CONFIG_ERRORS.too_many_args(key, at) };
      for (const [pointer, glob] of entries) {
        if (!isJsonPointer(pointer)) return { error: POLICY_CONFIG_ERRORS.bad_pointer(key, at, pointer) };
        if (typeof glob !== 'string' || glob.length === 0) return { error: POLICY_CONFIG_ERRORS.arg_glob_not_string(key, at, pointer) };
        if (glob.length > MAX_GLOB_LENGTH) return { error: POLICY_CONFIG_ERRORS.glob_too_long(`config.${key}[${at}].args[${JSON.stringify(pointer)}]`) };
        args.push({ pointer, glob, ready: readyBinding(glob, key === 'deny') });
      }
    }
    const folded = tool.toLowerCase();
    rules.push({ tool, args, ready: { glob: readyGlob(tool), folded: readyGlob(folded), own: ownNameGlobs(folded) } });
  }
  return { rules };
}

/** Read a policy out of a custom rule's config, or say exactly what is wrong with it. */
export function compileActionPolicy(config: Record<string, unknown>): { policy: ActionPolicy } | { error: string } {
  const deny = parseList(config, 'deny');
  if ('error' in deny) return deny;
  const allow = parseList(config, 'allow');
  if ('error' in allow) return allow;
  if (deny.rules.length === 0 && allow.rules.length === 0) return { error: POLICY_CONFIG_ERRORS.no_lists };

  const inferred: PolicyMode = deny.rules.length > 0 && allow.rules.length > 0 ? 'both' : allow.rules.length > 0 ? 'allow_list' : 'deny_list';
  const declared = config.mode;
  if (declared === undefined) {
    return { policy: { deny: deny.rules, allow: allow.rules, mode: inferred, modeInferred: true } };
  }
  if (declared !== 'allow_list' && declared !== 'deny_list' && declared !== 'both') {
    return { error: POLICY_CONFIG_ERRORS.mode_unknown(String(declared)) };
  }
  if ((declared === 'allow_list' || declared === 'both') && allow.rules.length === 0) {
    return { error: POLICY_CONFIG_ERRORS.mode_contradicts(declared, 'allow') };
  }
  if ((declared === 'deny_list' || declared === 'both') && deny.rules.length === 0) {
    return { error: POLICY_CONFIG_ERRORS.mode_contradicts(declared, 'deny') };
  }
  return { policy: { deny: deny.rules, allow: allow.rules, mode: declared, modeInferred: false } };
}

/* ------------------------------------------------------------------ *
 * Applying it
 * ------------------------------------------------------------------ */

export interface PolicyBinding {
  pointer: string;
  glob: string;
  matched: boolean;
  /** The pointer addressed nothing on this call. */
  absent: boolean;
  /** Set where a deny rule's glob is not in the value's text: it matched the URL the value is, or another file the value can open. */
  readAs?: 'url' | 'reach';
}

export interface PolicyMatch {
  rule: PolicyRule;
  index: number;
  matched: boolean;
  bindings: PolicyBinding[];
  /**
   * Which form of the tool's name the rule's glob matched: the name the call
   * was made by, or the tool's own name inside `mcp__<server>__<tool>`.
   * Absent when it matched neither. Only a deny rule is tried on the second.
   */
  toolMatchedBy?: 'called' | 'own';
  /** The own name the glob matched, case-folded, for the message: the reader sees the name that was read. Absent when it lies past the places looked at to name it. */
  ownNameRead?: string;
}

/**
 * One binding against one call's arguments.
 *
 * A pointer that addresses several values (through a `-` segment) matches
 * when EVERY addressed value matches for an allow rule, and when ANY does for
 * a deny rule, as the readings of one value do.
 */
function checkBinding(call: PolicyCall, binding: PolicyBindingSpec, favourDenial: boolean): PolicyBinding {
  const argument = call.at(binding.pointer, favourDenial);
  const { pointer, glob, ready } = binding;
  if (argument.absent) return { pointer, glob, matched: false, absent: true };
  if (!favourDenial) return { pointer, glob, matched: argument.allowedBy(ready), absent: false };
  const by = argument.deniedBy(ready);
  return { pointer, glob, matched: by !== null, absent: false, ...(by === 'url' || by === 'reach' ? { readAs: by } : {}) };
}

/**
 * Does one rule match one call?
 *
 * The tool glob must match the tool name, and EVERY argument binding must
 * match. A binding whose pointer addresses nothing does not match — a deny
 * rule on `{"/path": "/etc/**"}` should not fire on a call that carries no
 * path at all, and an allow rule should not be satisfied by an absent value.
 *
 * The tool name is the name the call was made by, and for a deny rule also
 * the tool's own name (this file's header says why): `favourDenial` is the
 * one switch for every ambiguity, the name's among them.
 */
export function matchPolicyRule(rule: PolicyRule, index: number, call: PolicyCall, favourDenial: boolean): PolicyMatch {
  const form = toolFormMatched(rule, call.name, favourDenial);
  const tool = form !== null;
  const bindings = tool ? rule.args.map((binding) => checkBinding(call, binding, favourDenial)) : [];
  return {
    rule,
    index,
    matched: tool && bindings.every((b) => b.matched),
    bindings,
    ...(form !== null ? { toolMatchedBy: form.by } : {}),
    ...(form?.read !== undefined ? { ownNameRead: form.read } : {}),
  };
}

/** The prefix a host puts before a server's label and a tool's name. */
const MCP_PREFIX = 'mcp__';
/** How many places after the prefix a matched own name is looked for, to name it in the message. The match itself is one glob match and has no such bound. */
const OWN_NAME_READINGS = 32;

/**
 * Which form of a called tool's name a rule's glob matches, if any: the
 * called name first, and for a deny rule the tool's own name after it.
 *
 * The own name is read from every "__" after the prefix (this file's header
 * says why), and from the case-folded name, since a deny rule folds case
 * everywhere, the prefix included. "Does the glob match from any of those
 * places" is one match of `mcp__*__<glob>`: the matcher's cost, once,
 * however many "__" a name holds. A name built to hold thousands of them
 * cannot multiply the work, so it cannot stall the policy.
 *
 * A `*` does not cross a "/", so that one match reads only a "__" in the
 * name's first "/"-separated piece. A second, `mcp__*` then any pieces then
 * `*__<glob>`, reads the "__" in every later piece: a "/" in the server's
 * part does not hide the tool's own name from a deny rule.
 *
 */
function toolFormMatched({ ready }: PolicyRule, name: ReadName, favourDenial: boolean): { by: 'called' | 'own'; read?: string } | null {
  if (!favourDenial) return matchReady(ready.glob, name.called) ? { by: 'called' } : null;
  if (matchReady(ready.folded, name.folded)) return { by: 'called' };
  if (!name.folded.startsWith(MCP_PREFIX) || !ready.own.some((glob) => matchReady(glob, name.folded))) return null;
  const read = ownNameRead(ready.folded, name.folded);
  return { by: 'own', ...(read !== null ? { read } : {}) };
}

/**
 * The globs that find a tool's own name inside a prefixed one, for a deny
 * rule's case-folded glob.
 *
 * A glob that begins with a `**` segment is written here without it. The
 * segment stands for any number of pieces, none among them, and after a "__"
 * it would be no segment: a `**` and a "/" to be found in the name. With a
 * piece before it, such a glob matches the called name.
 */
function ownNameGlobs(folded: string): ReadyGlob[] {
  let own = folded;
  while (own.startsWith('**/')) own = own.slice(3);
  return own === '' ? [] : [readyGlob(`${MCP_PREFIX}*__${own}`), readyGlob(`${MCP_PREFIX}*/**/*__${own}`)];
}

/** The first own name the glob matches, looking at the first OWN_NAME_READINGS places one may begin; null when it begins later. */
function ownNameRead(folded: ReadyGlob, called: string): string | null {
  let from = MCP_PREFIX.length;
  for (let looked = 0; looked < OWN_NAME_READINGS; looked += 1) {
    const at = called.indexOf('__', from);
    if (at === -1) return null;
    const rest = called.slice(at + 2);
    if (rest !== '' && matchReady(folded, rest)) return rest;
    // One character on, so "___" is read at both of its places.
    from = at + 1;
  }
  return null;
}

/**
 * The allow rule that would have been satisfied had it been held to the
 * tool's own name, for a call no allow rule matched: what the message names
 * so the author can see why a correct call on a host that prefixes was
 * denied, and what to write. Null when the call's name has one form, or no
 * rule matches the other.
 */
export function allowRuleForOwnName(allow: readonly PolicyRule[], toolName: string, call: PolicyCall): { index: number; rule: PolicyRule; ownName: string } | null {
  const ownName = ownToolName(toolName);
  if (ownName === toolName) return null;
  const byOwnName: PolicyCall = { ...call, name: readName(ownName) };
  for (const [index, rule] of allow.entries()) {
    if (matchPolicyRule(rule, index, byOwnName, false).matched) return { index, rule, ownName };
  }
  return null;
}
