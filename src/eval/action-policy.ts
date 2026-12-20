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
 * THE SECOND PRINCIPLE: every ambiguity resolves toward denial. Percent
 * decoding that changes a value produces two forms to check, and a deny rule
 * fires if EITHER matches while an allow rule is satisfied only if BOTH do.
 * Deny globs fold case; allow globs do not. A `..` that climbs out of its
 * root is reported even on a passing result rather than silently absorbed.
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
import { normalise } from './text/normalise.js';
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
}

export function readyGlob(glob: string): ReadyGlob {
  return glob.split('/').map((text) => ({ text, pieces: text.includes('?') ? null : text.split('*') }));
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
 */
function matchSegment({ text, pieces }: GlobSegment, value: string): boolean {
  if (pieces === null) return matchByCharacter(text, value);
  const last = pieces.length - 1;
  if (last === 0) return text === value;
  const end = value.length - pieces[last].length;
  let at = pieces[0].length;
  if (at > end || !value.startsWith(pieces[0]) || !value.endsWith(pieces[last])) return false;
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
 * Same single-backtrack shape as the character matcher, one level up.
 */
function matchReady(glob: ReadyGlob, value: readonly string[]): boolean {
  let p = 0;
  let v = 0;
  let star = -1;
  let mark = 0;
  while (v < value.length) {
    if (p < glob.length && glob[p].text === '**') {
      star = p;
      p += 1;
      mark = v;
    } else if (p < glob.length && matchSegment(glob[p], value[v])) {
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
  while (p < glob.length && glob[p].text === '**') p += 1;
  return p === glob.length;
}

/** A path against a glob, both as they are written. */
export function matchGlob(pattern: string, value: string): boolean {
  return matchReady(readyGlob(pattern), value.split('/'));
}

/* ------------------------------------------------------------------ *
 * Normalising a value before it is matched
 * ------------------------------------------------------------------ */

export interface NormalisedValue {
  /**
   * The forms to match against — always at least one, and two when percent
   * decoding changed the value. A deny rule fires on ANY; an allow rule is
   * satisfied only by ALL.
   */
  forms: readonly string[];
  /** A `..` climbed above the root, or survives as a literal leading segment. */
  escaping: boolean;
  /** Percent decoding produced a different string, so both forms are carried. */
  decodedDiffered: boolean;
}

/**
 * Decode percent escapes ONCE.
 *
 * Iterated decoding is its own attack surface — it turns `%2525` into `%`
 * and invents a value nobody sent — so this decodes a single round and, when
 * the result differs, the caller matches BOTH forms. That is why the return
 * carries a list rather than a string.
 *
 * Each escape is decoded where it stands: one that writes no character stays
 * as it is, and keeps none of the others from being decoded.
 */
function decodeOnce(value: string): string {
  return value.includes('%') ? value.replace(ESCAPED_CHARACTERS, (escaped) => decodeURIComponent(escaped)) : value;
}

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
 * Canonicalise one path, in the order the attacks require.
 *
 * Percent-decode, then `normalise()` for NFKC, confusables and zero-width
 * characters — which is what kills a fullwidth solidus masquerading as a
 * separator — then backslashes to slashes, then `.` and empty segments, then
 * `..` resolved lexically.
 *
 * A `..` that would climb above the root is KEPT as a literal segment and the
 * value is flagged as escaping. Absorbing it silently would turn
 * `../../etc/passwd` into `etc/passwd` and quietly move the value out from
 * under the glob that was written to catch it.
 */
function canonicalisePath(raw: string): { path: string; literal: string; escaping: boolean } {
  const folded = normalise(raw).text.replace(/\\/g, '/');
  const absolute = folded.startsWith('/');
  const segments = folded.split('/');
  const out: string[] = [];
  /*
   * The same path with `..` left standing.
   *
   * A value can honestly be read two ways, and a policy must be checked
   * against both: `/workspace/../etc/passwd` READS /etc/passwd, and it also
   * CLAIMS to be under /workspace. An author who wrote `deny /workspace/**`
   * meant to catch the second reading; an author who wrote
   * `allow /workspace/**` must not be satisfied by the first. Carrying both
   * forms and keeping the union-for-deny, intersection-for-allow asymmetry
   * gets both right, and it is the same rule percent-decoding already
   * follows rather than a special case bolted on for traversal.
   */
  const literal: string[] = [];
  let escaping = false;
  for (const segment of segments) {
    if (segment === '' || segment === '.') continue;
    literal.push(segment);
    if (segment !== '..') {
      out.push(segment);
      continue;
    }
    const last = out[out.length - 1];
    if (out.length > 0 && last !== '..') {
      out.pop();
      escaping = true;
      continue;
    }
    // Nothing left to climb out of: the value reaches above its own root.
    out.push('..');
    escaping = true;
  }
  const joined = out.join('/');
  const literalJoined = literal.join('/');
  return {
    path: absolute ? `/${joined}` : joined,
    literal: absolute ? `/${literalJoined}` : literalJoined,
    escaping,
  };
}

/**
 * Canonicalise a GLOB the same way a value is canonicalised.
 *
 * Without this the two sides disagree on their own notation and the author
 * pays for it: `https://docs.vendor.test/**` would never match a URL,
 * because the value's empty segment between the scheme and the host is
 * collapsed while the pattern's is not. A pattern and the thing it matches
 * must be read by one set of rules. `**` survives, being an ordinary
 * segment.
 */
export function canonicaliseGlob(glob: string): string {
  return canonicalisePath(glob).path;
}

/** Every form of one argument value that a policy must be checked against. */
export function normaliseValue(raw: string): NormalisedValue {
  const decoded = decodeOnce(raw);
  const decodedDiffered = decoded !== raw;
  const primary = canonicalisePath(decoded);
  const forms = [primary.path];
  const push = (form: string) => {
    if (!forms.includes(form)) forms.push(form);
  };
  push(primary.literal);
  let escaping = primary.escaping;
  if (decodedDiffered) {
    const secondary = canonicalisePath(raw);
    escaping = escaping || secondary.escaping;
    push(secondary.path);
    push(secondary.literal);
  }
  return { forms, escaping, decodedDiffered };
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

/** What one pointer addresses on one call: every form (normaliseValue) of every value, and none where it addresses nothing, or nothing with a text of its own. */
class ReadArgument {
  private written?: readonly (readonly string[])[];
  private folded?: readonly (readonly string[])[];

  constructor(
    private readonly forms: readonly string[],
    /** One of the values climbs above its own root. */
    readonly escaping: boolean,
  ) {}

  get absent(): boolean {
    return this.forms.length === 0;
  }

  /** A deny rule fires on any form, its case folded: case is the cheapest evasion of a deny rule. An allow rule is satisfied only by all of them as they are written: a case-driven miss there fails safe. */
  matches({ glob, folded }: PolicyBindingSpec['ready'], favourDenial: boolean): boolean {
    if (favourDenial) {
      this.folded ??= this.forms.map((form) => form.toLowerCase().split('/'));
      return this.folded.some((form) => matchReady(folded, form));
    }
    this.written ??= this.forms.map((form) => form.split('/'));
    return this.written.every((form) => matchReady(glob, form));
  }
}

/** One call as the rules of a policy read it: the name it was made by, and its arguments. */
export interface PolicyCall {
  name: ReadName;
  at(pointer: string, favourDenial: boolean): ReadArgument;
  /** The arguments read so far that climb above their own root. */
  climbing: ReadonlySet<string>;
}

/** A tool's name, as it was called and, for a deny rule, with its case folded: each as its "/"-separated pieces. */
interface ReadName {
  called: readonly string[];
  folded: string;
  foldedPieces: readonly string[];
}

function readName(toolName: string): ReadName {
  const folded = toolName.toLowerCase();
  return { called: toolName.split('/'), folded, foldedPieces: folded.split('/') };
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
  const forDenial = encoded === undefined ? asSent : new Map<string, ReadArgument>();
  const climbing = new Set<string>();
  return {
    name: readName(toolName),
    climbing,
    at(pointer, favourDenial) {
      const kept = favourDenial ? forDenial : asSent;
      let argument = kept.get(pointer);
      if (argument === undefined) {
        const addressed = resolvePointer(input, pointer);
        argument = readArgument(kept === asSent ? addressed : addressed.concat(resolvePointer(encoded, pointer), keywords === encoded ? [] : resolvePointer(keywords, pointer)));
        kept.set(pointer, argument);
        if (argument.escaping) climbing.add(pointer);
      }
      return argument;
    },
  };
}

/** The object or list a text of arguments encodes; undefined for arguments that are no text, or a text that encodes neither. */
function encodedArguments(input: unknown): object | undefined {
  if (typeof input !== 'string') return undefined;
  // Trimmed as steps.ts trims a span's arguments before it parses them: JSON.parse refuses some of what that takes off.
  const text = input.trim();
  const first = text.charAt(0);
  if (first !== '{' && first !== '[') return undefined;
  try {
    const value: unknown = JSON.parse(text);
    return typeof value === 'object' && value !== null ? value : undefined;
  } catch {
    return undefined;
  }
}

function readArgument(addressed: readonly unknown[]): ReadArgument {
  const forms: string[] = [];
  let escaping = false;
  for (const value of addressed) {
    const text = valueAsString(value);
    if (text === null) continue;
    const read = normaliseValue(text);
    escaping ||= read.escaping;
    for (const form of read.forms) forms.push(form);
  }
  return new ReadArgument(forms, escaping);
}

/* ------------------------------------------------------------------ *
 * The policy itself
 * ------------------------------------------------------------------ */

export interface PolicyBindingSpec {
  pointer: string;
  /** As the author wrote it. Evidence and messages quote this. */
  glob: string;
  /** Canonicalised the same way a value is, which is what actually matches: as it stands for an allow rule, its case folded for a deny rule. */
  ready: { glob: ReadyGlob; folded: ReadyGlob };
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
        const canonical = canonicaliseGlob(glob);
        args.push({ pointer, glob, ready: { glob: readyGlob(canonical), folded: readyGlob(canonical.toLowerCase()) } });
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
 * a deny rule — the same denial-favouring asymmetry as the decoded forms.
 */
function checkBinding(call: PolicyCall, binding: PolicyBindingSpec, favourDenial: boolean): PolicyBinding {
  const argument = call.at(binding.pointer, favourDenial);
  if (argument.absent) return { pointer: binding.pointer, glob: binding.glob, matched: false, absent: true };
  return { pointer: binding.pointer, glob: binding.glob, matched: argument.matches(binding.ready, favourDenial), absent: false };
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
  if (matchReady(ready.folded, name.foldedPieces)) return { by: 'called' };
  if (!name.folded.startsWith(MCP_PREFIX) || !ready.own.some((glob) => matchReady(glob, name.foldedPieces))) return null;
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
    if (rest !== '' && matchReady(folded, rest.split('/'))) return rest;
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
