/*
 * Validating a tool call against the schema its tool declares — and the
 * guard ladder that makes doing so safe.
 *
 * THE PROBLEM THIS MODULE EXISTS TO SOLVE. `inputSchema` is supplied by the
 * caller: over `log_trace` (unauthenticated in stdio mode), over the HTTP
 * ingest route, and inline on `evaluate_output`. ajv does not interpret a
 * schema — it GENERATES JavaScript from it, compiles that with `new
 * Function`, and runs it on the main thread. So a tools catalogue is, in the
 * most literal sense, code someone else wrote arriving over a wire that
 * accepts traces. Five surfaces follow from that: catastrophic backtracking
 * through `pattern`, compile blowup through size or a recursive `$ref`, the
 * generated code itself, unbounded validation on a crafted instance, and a
 * remote `$ref` reaching the network.
 *
 * The ladder below answers each in order, and its shape follows the lesson
 * `rules/regex-sandbox.ts` already learned the hard way: STOP PREDICTING.
 * Rung 2 is a static, total, cheap walk that bounds everything after it, and
 * the only rung that actually EXECUTES an attacker's construct — the regex
 * probe — runs behind the existing worker-thread hard deadline. The compile
 * budget is honestly labelled as what it is: a fool-me-once guard that
 * cannot interrupt a slow compile on a single thread, which is why it is not
 * the boundary.
 *
 * WHEN A RUNG TRIPS, THE WHOLE TOOL'S SCHEMA IS REJECTED — never a partially
 * applied schema. A partial schema reporting a call valid is the false
 * all-clear this codebase is most hostile to, and it would be a false
 * all-clear about a security-relevant class.
 */
import { createHash } from 'node:crypto';
import { Ajv, type ErrorObject, type ValidateFunction } from 'ajv';
import isSafeRegex from 'safe-regex2';
import { finishesWithin, TimeAllowance } from './deadline.js';
import { MAX_PATTERN_LENGTH, NO_TIME_TO_PROBE, probePattern } from './rules/regex-budget.js';

/** Bytes of serialised schema. Bounds every walk and every compile after it. */
export const MAX_TOOL_SCHEMA_BYTES = 32_768;
/** Nesting depth. A deeper schema is a document, not an argument contract. */
export const MAX_TOOL_SCHEMA_DEPTH = 12;
/** Total nodes. Depth alone does not bound a wide schema. */
export const MAX_TOOL_SCHEMA_NODES = 2_000;
/** Compiled validators kept, keyed by schema hash. Negatives cached too — see below. */
export const TOOL_SCHEMA_CACHE_MAX = 256;
/**
 * The most one schema's compile may take, and DELIBERATELY GENEROUS. The
 * compile is stopped there (deadline.ts) and the rejection cached, so a
 * second occurrence is free.
 *
 * It started at 50ms and the guard-ladder test caught the consequence
 * immediately: under a loaded machine, an ordinary three-property object
 * schema exceeded it and was refused, which would take a real deployment's
 * real tool out of checking because CI happened to be busy. That is exactly
 * what regex-budget.ts records learning — "wall-clock includes OS
 * scheduling, and on a busy host a 1ms match can take 60ms of wall time" —
 * and its answer was the same: meter tightly where you can measure honestly,
 * and make the wall-clock number a hang-killer that scheduling noise can
 * never reach. Rung 2 is the boundary here; this is the hang-killer.
 */
export const SCHEMA_COMPILE_BUDGET_MS = 1_000;
/**
 * The least a schema's turn at compiling is. Where every schema of a
 * catalogue needs a little more than an equal share of the time, shares
 * alone stop each one just short and none is compiled; a process that
 * evaluates once never gets a second run to do better in.
 */
const COMPILE_TURN_MS = 100;
/** Instances larger than this are left UNCHECKED rather than failed. */
export const MAX_TOOL_INPUT_BYTES = 65_536;
/** Patterns one schema may carry. Each survivor of the static checks costs a probe. */
export const MAX_PATTERNS_PER_SCHEMA = 24;
/**
 * The most one evaluation may take over schemas in all: the run's calls, and
 * the output under each `json_schema` rule. A catalogue can hold two hundred
 * schemas and a run hundreds of calls, so a limit on each bounds neither the
 * evaluation nor what the server's other callers wait.
 */
export const RUN_CHECKING_BUDGET_MS = 2_000;
/** What the run's calls may take of that. The rest is the deployment's own `json_schema` rules', whatever a catalogue costs. */
export const CALLS_BUDGET_MS = 1_500;
/** What the schemas of those calls may take to compile, so that the checks have some. What is compiled by then is kept, so the next run of the same catalogue starts from it. */
export const CATALOGUE_COMPILE_BUDGET_MS = 1_000;
/**
 * The most one check may take: one call's arguments, or the output under one
 * `json_schema` rule. Generous for the reason the compile's is: `uniqueItems`
 * over four thousand small objects takes a quarter of a second on a fast
 * machine, and it is an honest schema. What one evaluation can cost is held
 * by the budgets above, and a short call has had its turn before a costly
 * one can take this long.
 */
export const CALL_CHECKING_BUDGET_MS = 1_000;

/** `outOfTime` where the run's time was spent before the schema was read, which says nothing of the schema: it is not cached, and no definition is at fault. */
export type SchemaRejection = { ok: false; reason: string; outOfTime?: true };
export type SchemaAcceptance = { ok: true; validate: ValidateFunction };
export type CompiledSchema = SchemaAcceptance | SchemaRejection;

/**
 * Our ajv instances, never the SDK's: one that checks a schema against its
 * meta-schema and compiles nothing a caller sends, and one for each schema
 * compiled.
 *
 * The SDK keeps its own for protocol messages, and a deployment `$id` could
 * collide with the protocol schemas registered there. An instance keeps
 * every schema it compiles, and the validator made from it, for as long as
 * the instance lives (its own cache, and the code scope its validators
 * share), and it resolves a schema's references through what earlier
 * schemas left in it. So each schema is compiled on an instance of its own:
 * what is kept is what this module's cache keeps, 256 at most, and nothing
 * one schema leaves in ajv reaches another. A schema in the cache costs
 * nothing more for it. Every option below is a decision:
 *
 * - `allErrors: false` — ajv's own documentation names `allErrors` as a
 *   denial-of-service vector on untrusted schemas. One error per call across
 *   a twenty-call trajectory is still twenty rows, and "every wrong field at
 *   once" is not worth a documented amplification.
 * - `validateFormats: false` — `format` is an annotation, not a constraint.
 *   Enforcing it manufactures false findings whenever an emitter's notion of
 *   `date-time` differs from ajv's, and `format: "uri"` routes through
 *   `fast-uri`, the package carrying the two open high-severity advisories
 *   in SECURITY-EXPOSURE.md. Declining removes that exposure question from
 *   this path entirely, and `ajv-formats` is not a dependency.
 * - `coerceTypes`, `useDefaults`, `removeAdditional` all false — a validator
 *   that rewrote the instance would change what `callKey` and the repeat
 *   detector hash. A validator must never mutate the thing it validates.
 * - `$data: false` — `$data` lets a schema read the instance it is checking.
 * - `validateSchema` — ajv refuses a malformed schema before compiling it,
 *   which is a free rung. The shared instance does it (its meta-schema
 *   compiled once), and the instance a schema is compiled on does not do it
 *   again.
 * - `loadSchema` is never configured, so a remote reference cannot be
 *   fetched even if rung 3 were somehow bypassed.
 */
function makeAjv(validateSchema: boolean): Ajv {
  return new Ajv({
    strictSchema: false,
    strictTypes: false,
    strictTuples: false,
    strictRequired: false,
    allowUnionTypes: true,
    allErrors: false,
    validateFormats: false,
    validateSchema,
    $data: false,
    coerceTypes: false,
    useDefaults: false,
    removeAdditional: false,
    ownProperties: true,
    unicodeRegExp: true,
    code: { source: false, esm: false, optimize: 1 },
    loopRequired: 20,
    loopEnum: 20,
  });
}

let meta: Ajv | null = null;
/** The shared instance: it checks a schema against its meta-schema, and compiles nothing a caller sends. */
function metaInstance(): Ajv {
  meta ??= makeAjv(true);
  return meta;
}

/*
 * The cache holds REJECTIONS as well as acceptances, and that is what makes
 * the regex probe affordable. Without it a hostile two-hundred-tool
 * catalogue resent a thousand times pays two hundred sandbox round trips
 * every time; with it, once. It is process-global and tenant-agnostic, which
 * is safe by construction rather than by trust: the key is a hash of the
 * content and the value is a pure function of it, so there is no channel
 * between tenants. Each schema is compiled on an ajv instance of its own, so
 * there is none through ajv either, and what ajv keeps of a schema goes when
 * this cache lets its validator go.
 */
const cache = new Map<string, CompiledSchema>();

/**
 * The longest turn a schema has had to compile in and did not, by its key. A
 * run with less left than a compile may take says nothing of the schema. The
 * next run that needs it gives it twice as long, so it is compiled, or is
 * refused for having had its ceiling, within a few runs of being sent.
 */
const longestTurn = new Map<string, number>();
/** A compile given this much of its ceiling has had it: the rest went to the schemas before it. */
const HAD_ITS_TIME_MS = SCHEMA_COMPILE_BUDGET_MS * 0.9;

function putIn<T>(map: Map<string, T>, key: string, value: T): T {
  if (map.size >= TOOL_SCHEMA_CACHE_MAX && !map.has(key)) {
    const oldest = map.keys().next().value;
    if (oldest !== undefined) map.delete(oldest);
  }
  map.set(key, value);
  return value;
}

function remember(key: string, value: CompiledSchema): CompiledSchema {
  longestTurn.delete(key);
  return putIn(cache, key, value);
}

/** A schema had a turn of `ms`, and did not compile in it. */
function notInTime(key: string, ms: number): CompiledSchema {
  if (ms >= HAD_ITS_TIME_MS) return remember(key, { ok: false, reason: `the inputSchema did not compile within ${SCHEMA_COMPILE_BUDGET_MS}ms` });
  putIn(longestTurn, key, Math.max(ms, longestTurn.get(key) ?? 0));
  return NO_TIME_LEFT;
}

/** Test seam: the cache is process-global, so a test that fills it must clear it. */
export function resetSchemaCache(): void {
  cache.clear();
  longestTurn.clear();
  meta = null;
}

/** Test seam: what the shared instance holds, which checking a schema adds nothing to. */
export function sharedInstanceHolds(): { refs: number; schemas: number; compiled: number } {
  const shared = metaInstance();
  return { refs: Object.keys(shared.refs).length, schemas: Object.keys(shared.schemas).length, compiled: (shared as unknown as { _cache: Map<unknown, unknown> })._cache.size };
}

interface Walked {
  depth: number;
  nodes: number;
  patterns: string[];
  refs: string[];
  forbidden: string[];
}

/**
 * The meta-schemas an ajv instance carries, by the id ajv files each under; a
 * `#` or `#/` after it names the same one.
 */
const META_SCHEMA_IDS: ReadonlySet<string> = new Set(['http://json-schema.org/draft-07/schema', 'http://json-schema.org/schema']);

/**
 * Whether a schema's `$schema` names a meta-schema an ajv instance carries,
 * or nothing. ajv reads `$schema` as a reference before it compiles the
 * schema, and checks the schema against what the reference names. On an
 * instance that held the schema it checked, a pointer (`#`,
 * `#/definitions/x`) named the schema itself or a part of it, which ajv
 * compiled in that check, past the one rung here that reads a compiled
 * validator; and the shared instance that checks every schema keeps
 * whatever a reference resolves to, of which ajv resolves an endless family
 * of spellings into the meta-schema. So only the spellings of an id it
 * carries reach it (the id with `#`, `#/` or neither after it, or none),
 * and none of them adds anything to it.
 */
function namesMetaSchema(value: string): boolean {
  return value === '' || META_SCHEMA_IDS.has(value.replace(/#\/?$/, ''));
}

/** Rung 2 and 3 in one pass: bound the shape, and collect what rung 5 must lint. */
function walk(node: unknown, depth: number, acc: Walked): void {
  if (depth > acc.depth) acc.depth = depth;
  if (acc.depth > MAX_TOOL_SCHEMA_DEPTH || acc.nodes > MAX_TOOL_SCHEMA_NODES) return;
  if (Array.isArray(node)) {
    for (const child of node) {
      acc.nodes += 1;
      walk(child, depth + 1, acc);
    }
    return;
  }
  if (node === null || typeof node !== 'object') return;
  for (const [key, value] of Object.entries(node as Record<string, unknown>)) {
    acc.nodes += 1;
    if (key === 'pattern' && typeof value === 'string') acc.patterns.push(value);
    if (key === 'patternProperties' && value !== null && typeof value === 'object') {
      acc.patterns.push(...Object.keys(value as Record<string, unknown>));
    }
    if (key === '$ref' && typeof value === 'string') acc.refs.push(value);
    /*
     * Rejected outright. $id gives a schema, or a part of it, an address its
     * references resolve against, which no schema compiled here needs (a
     * remote reference is refused below); the dynamic and recursive keywords
     * produce validation whose depth cannot be bounded from the schema alone;
     * $vocabulary changes what the dialect means underneath the guards above.
     */
    if (key === '$id' || key === '$dynamicRef' || key === '$dynamicAnchor' || key === '$recursiveRef' || key === '$recursiveAnchor' || key === '$vocabulary') {
      acc.forbidden.push(key);
    }
    walk(value, depth + 1, acc);
  }
}

/**
 * Compile one tool's `inputSchema`, or say precisely why it will not be used.
 *
 * The rejection reason is written for the operator who has to fix it: it
 * names the rung and the offending construct, because "invalid schema" sends
 * someone reading a two-hundred-line document with no idea what to look for.
 */
export function compileToolSchema(schema: unknown, time: TimeAllowance = new TimeAllowance(RUN_CHECKING_BUDGET_MS)): CompiledSchema {
  return compileToolSchemas([schema], time)[0]!;
}

/**
 * The same for each schema a run needs, inside the time there is. Each is
 * looked up once, which needs no time to be left. The others are compiled in
 * turns, the shortest first: those take a millisecond or two each, and the
 * one that takes longest has what they leave.
 */
export function compileToolSchemas(schemas: readonly unknown[], time: TimeAllowance): CompiledSchema[] {
  const answers: CompiledSchema[] = schemas.map(() => NO_TIME_LEFT);
  const toCompile: Array<{ at: number; had: number; key: string; text: string }> = [];
  time.spend(() => {
    for (const [at, schema] of schemas.entries()) {
      const written = writtenOut(schema);
      if ('ok' in written) {
        answers[at] = written;
        continue;
      }
      const cached = cache.get(written.key);
      if (cached !== undefined) answers[at] = cached;
      else toCompile.push({ at, had: longestTurn.get(written.key) ?? 0, ...written });
    }
  });
  toCompile.sort((a, b) => a.text.length - b.text.length);
  inTurns(toCompile, time, { least: COMPILE_TURN_MS, most: SCHEMA_COMPILE_BUDGET_MS }, ({ at, key, text }, ms) => {
    const answer = time.spend(() => compileWithin(key, text, ms));
    answers[at] = answer;
    return answer.ok || answer.outOfTime !== true;
  });
  return answers;
}

/**
 * Gives each piece of work a turn: an equal share of the time left, or twice
 * the longest it has had, `least` at least and `most` at most. One that did
 * not finish in its turn (`take` answers false) waits until the others have
 * had theirs, and has another, until one was `most` long or the time is spent.
 */
function inTurns<T extends { had: number }>(work: readonly T[], time: TimeAllowance, { least, most }: { least: number; most: number }, take: (one: T, ms: number) => boolean): void {
  let waiting = [...work];
  while (waiting.length > 0) {
    const again: T[] = [];
    for (const [n, one] of waiting.entries()) {
      const left = time.leftMs;
      if (left < 1) return;
      const ms = Math.min(most, left, Math.max(least, left / (waiting.length - n), one.had * 2));
      if (!take(one, ms) && ms < most) again.push({ ...one, had: ms });
    }
    waiting = again;
  }
}

const OUT_OF_TIME = 'the time one evaluation may spend on schemas was spent';
const SHARE_SPENT = 'the check did not finish in its share of the time one evaluation may spend on schemas';
/** Nothing about the schema: there was no time left to compile it in. */
const NO_TIME_LEFT: SchemaRejection = { ok: false, reason: OUT_OF_TIME, outOfTime: true };

/** A schema as text and what the cache files it under, or why it is not looked up. */
function writtenOut(schema: unknown): { key: string; text: string } | SchemaRejection {
  if (schema === null || typeof schema !== 'object' || Array.isArray(schema)) {
    return { ok: false, reason: 'the inputSchema is not a JSON Schema object' };
  }
  let text: string | undefined;
  try {
    text = JSON.stringify(schema);
  } catch {
    return { ok: false, reason: 'the inputSchema is not serialisable (a cycle, a BigInt, a field that throws as it is read, or a toJSON that answers nothing)' };
  }
  // An object whose toJSON answers nothing has no text to file it under.
  if (typeof text !== 'string') return { ok: false, reason: 'the inputSchema is not serialisable (a cycle, a BigInt, a field that throws as it is read, or a toJSON that answers nothing)' };
  // Rung 2: static, total, cheap. This is the real boundary against blowup.
  if (text.length > MAX_TOOL_SCHEMA_BYTES) {
    return { ok: false, reason: `the inputSchema is ${text.length} bytes; the limit is ${MAX_TOOL_SCHEMA_BYTES}` };
  }
  return { key: createHash('sha256').update(text).digest('hex'), text };
}

function compileWithin(key: string, text: string, turnMs: number): CompiledSchema {
  let began = performance.now();
  const left = (): number => turnMs - (performance.now() - began);
  /*
   * What is checked and compiled is the schema the cache key describes: its
   * text, read back. Every rung below, the meta-schema check and ajv read one
   * plain value, so two schemas filed under one key answer alike, whichever
   * came first and whoever sent it; an object built in code is read once, by
   * the writing above, so a getter, a Proxy or an inherited field cannot
   * answer these checks and ajv differently; and a value JSON cannot carry
   * reads as its text says.
   */
  const plain: unknown = JSON.parse(text);
  if (plain === null || typeof plain !== 'object' || Array.isArray(plain)) {
    return remember(key, { ok: false, reason: 'the inputSchema is not a JSON Schema object' });
  }
  const acc: Walked = { depth: 0, nodes: 1, patterns: [], refs: [], forbidden: [] };
  walk(plain, 1, acc);
  if (acc.depth > MAX_TOOL_SCHEMA_DEPTH) {
    return remember(key, { ok: false, reason: `the inputSchema nests ${acc.depth} deep; the limit is ${MAX_TOOL_SCHEMA_DEPTH}` });
  }
  if (acc.nodes > MAX_TOOL_SCHEMA_NODES) {
    return remember(key, { ok: false, reason: `the inputSchema has more than ${MAX_TOOL_SCHEMA_NODES} nodes` });
  }
  if (acc.forbidden.length > 0) {
    return remember(key, { ok: false, reason: `the inputSchema uses ${[...new Set(acc.forbidden)].join(', ')}, which Iris does not compile (a recursive or dynamic schema cannot be validated under a bounded depth)` });
  }
  // Read as ajv reads it, at the root only: ajv reads no other `$schema`. A value that is not text, ajv refuses itself.
  const dialect = (plain as { $schema?: unknown }).$schema;
  if (typeof dialect === 'string' && !namesMetaSchema(dialect)) {
    return remember(key, { ok: false, reason: `the inputSchema's $schema is "${truncatePattern(dialect)}"; only the draft-07 meta-schema (http://json-schema.org/draft-07/schema#) is compiled, since ajv reads any other value as a reference` });
  }

  // Rung 3: a remote reference is impossible by construction, not by option.
  for (const ref of acc.refs) {
    if (!ref.startsWith('#')) {
      return remember(key, { ok: false, reason: `the inputSchema references "${ref}"; only local #-references are compiled, so nothing is ever fetched` });
    }
  }

  // Rung 5: every pattern, in the order that reports the right diagnosis
  // and in the order that costs the least.
  if (acc.patterns.length > MAX_PATTERNS_PER_SCHEMA) {
    return remember(key, { ok: false, reason: `the inputSchema carries ${acc.patterns.length} regex patterns; the limit is ${MAX_PATTERNS_PER_SCHEMA}` });
  }
  for (const pattern of acc.patterns) {
    if (pattern.length > MAX_PATTERN_LENGTH) {
      return remember(key, { ok: false, reason: `a pattern in the inputSchema is ${pattern.length} characters; the limit is ${MAX_PATTERN_LENGTH}` });
    }
    // Syntax first: safe-regex2 returns false for anything it cannot parse,
    // so checking it first would report a plain typo as catastrophic
    // backtracking. The same ordering custom.ts already documents.
    try {
      new RegExp(pattern, 'u');
    } catch {
      return remember(key, { ok: false, reason: `a pattern in the inputSchema does not compile: ${truncatePattern(pattern)}` });
    }
    /*
     * Star height, statically and instantly. This rung was missing from the
     * first draft of this module and the guard-ladder test found it the way
     * these things are supposed to be found: an exponential pattern hidden
     * in a patternProperties KEY sailed straight through, because the probe
     * below has to GUESS an igniting payload and its alphabet heuristic did
     * not guess one. safe-regex2 catches the whole exponential family
     * without running anything, which is both the correctness fix and the
     * reason a hostile catalogue no longer costs a second per pattern.
     */
    if (!isSafeRegex(pattern)) {
      return remember(key, { ok: false, reason: `a pattern in the inputSchema is exponential by star height: ${truncatePattern(pattern)}` });
    }
    /*
     * The only rung that RUNS an attacker's construct, behind the
     * worker-thread hard deadline that exists for exactly this. It catches
     * the polynomial family star height misses. It is a courtesy rather than
     * a boundary — igniting a pattern means guessing its fuel, which is not
     * possible in general — and on THIS path there is no boundary behind it,
     * because ajv inlines a pattern into generated code and runs it on the
     * main thread. So the honest protection is the bounds around it: the
     * instance is capped, the pattern count is capped, this loop has a wall
     * budget, and a refusal is cached so a resent catalogue costs nothing.
     */
    const verdict = probePattern(pattern, 'u', left);
    if (verdict === NO_TIME_TO_PROBE) return notInTime(key, turnMs);
    if (verdict !== null) {
      return remember(key, { ok: false, reason: `a pattern in the inputSchema showed superlinear backtracking: ${truncatePattern(pattern)}` });
    }
  }
  if (left() < 1) return notInTime(key, turnMs);

  let refused: SchemaRejection | undefined;
  let validate: ValidateFunction | undefined;
  let onShared = false;
  /*
   * The shared instance is compiled for its first use here, not under the
   * deadline: stopped in the middle, the instance every schema is checked on
   * would be left half made. It is the run's time and not this schema's turn,
   * or a catalogue's first schema would pay for every other's.
   */
  const making = performance.now();
  void metaInstance().validateSchema({});
  began += performance.now() - making;
  const compileIt = (): void => {
    /*
     * In the order of ajv's own compile, so a schema with two faults is
     * refused for the one ajv names first: its anchors are collected on the
     * instance it is compiled on, then the shared instance checks it against
     * its meta-schema, with the words ajv's own compile gives, then it is
     * compiled.
     */
    const own = makeAjv(false);
    own.addSchema(plain as Record<string, unknown>);
    onShared = true;
    const checked = metaInstance().validateSchema(plain as Record<string, unknown>, true);
    onShared = false;
    if (checked !== true) {
      // ajv answers at once for every meta-schema a schema may name here (above); an answer that comes later is no answer.
      if (checked instanceof Promise) checked.catch(() => undefined);
      refused = { ok: false, reason: 'the inputSchema was not checked against its meta-schema at once, so it is not compiled' };
      return;
    }
    validate = own.compile(plain as Record<string, unknown>);
  };
  let finished: boolean;
  try {
    finished = finishesWithin(left(), compileIt);
  } catch (err) {
    return remember(key, { ok: false, reason: `the inputSchema did not compile: ${err instanceof Error ? err.message : String(err)}` });
  }
  if (!finished) {
    // Stopped in the middle of a check, the shared instance is not used again: the next schema gets a new one.
    if (onShared) meta = null;
    return notInTime(key, turnMs);
  }
  if (refused !== undefined) return remember(key, refused);
  if (validate === undefined) return remember(key, { ok: false, reason: 'the inputSchema did not compile' });
  /*
   * A schema whose root carries `$async` with a value that reads as true (in
   * JSON, anything but false, 0, "" and null) compiles to a validator that
   * answers with a promise. Every value would read as valid, since a promise
   * is truthy, and the promise an invalid value rejects would have nobody to
   * catch it, which ends the process. A check here answers at once, so such a
   * schema is refused. What is read is the validator ajv made, not the
   * schema's field. Below the root, ajv refuses `$async` wherever it would
   * compile it into the check ("async schema in sync schema"); a definition
   * nothing references is never compiled, and the one way it was compiled on
   * its own, a `$schema` naming it, is refused above.
   */
  if ((validate as { $async?: unknown }).$async === true) {
    return remember(key, { ok: false, reason: 'the inputSchema is marked $async, which makes its check answer later; Iris checks arguments at once, so it is not compiled' });
  }
  return remember(key, { ok: true, validate });
}

function truncatePattern(pattern: string): string {
  return pattern.length <= 60 ? pattern : `${pattern.slice(0, 59)}…`;
}

export interface ArgumentCheck {
  /** 'valid' | 'invalid' | 'unchecked' — never a silent pass. */
  state: 'valid' | 'invalid' | 'unchecked';
  /** For 'invalid': the JSON Pointer into the instance, and the keyword that rejected it. */
  instancePath?: string;
  keyword?: string;
  /** For 'unchecked': why. */
  reason?: string;
  /** For 'unchecked': the time for it ran out, its own or the evaluation's. Nothing about the call or the schema. */
  outOfTime?: true;
}

/**
 * Check one call's arguments against a compiled schema.
 *
 * NEVER returns ajv's own `message`. A message can carry schema-supplied
 * text — `errorMessage`, enum values, a title — which is attacker-influenced
 * and would be echoed into a stored evidence row and onto a dashboard. The
 * instance path and the keyword say where and what without quoting anyone.
 *
 * Given the time an evaluation has left, the check may take half of it. The
 * rules that check one thing each come one after another, so they take no
 * turns with each other: with all of it, two costly rules left a third, that
 * would have failed the output, no time to say so.
 */
export function checkArguments(compiled: CompiledSchema, input: unknown, time?: TimeAllowance): ArgumentCheck {
  if (time === undefined) return checkCalls([{ compiled, input }])[0]!;
  const answer = checkCalls([{ compiled, input }], new TimeAllowance(time.leftMs / 2, time))[0]!;
  return answer.reason === OUT_OF_TIME && time.leftMs >= 1 ? { ...answer, reason: SHARE_SPENT } : answer;
}

/**
 * Check each call's arguments against its compiled schema, inside the time
 * the run has left. ajv writes a schema's patterns into the code it
 * generates, and a pattern no static check or probe refused can still take
 * minutes on the text a call carries; so can `uniqueItems` on a long list,
 * or a schema that refers to itself. So the checks run under a deadline that
 * stops them (deadline.ts), as many calls to a deadline as fit. The calls
 * with the shortest arguments go first, because what a check can cost grows
 * with what it reads, and every call has a turn before a costly one has a
 * second (inTurns): so costly calls do not hold back a short wrong one,
 * wherever they stand in the run. Stopping a check takes 15 ms on some
 * systems whatever its turn was, so without the order sixty costly calls
 * spent the time before the sixty-first had a turn. A call that has had
 * CALL_CHECKING_BUDGET_MS to itself is left unchecked; once the time is
 * spent, so are the ones still waiting.
 */
export function checkCalls(calls: ReadonlyArray<{ compiled: CompiledSchema; input: unknown }>, time: TimeAllowance = new TimeAllowance(RUN_CHECKING_BUDGET_MS)): ArgumentCheck[] {
  const answers: ArgumentCheck[] = calls.map(({ compiled }) =>
    compiled.ok || compiled.outOfTime === true ? { state: 'unchecked', reason: OUT_OF_TIME, outOfTime: true } : { state: 'unchecked', reason: compiled.reason },
  );
  const settled = calls.map(({ compiled }) => !compiled.ok);
  const order = time.spend(() => shortestFirst(calls));
  /** Checks from place `n` of the order on, until one does not finish. */
  const from = (n: number): void => {
    for (const at of order.slice(n)) {
      if (settled[at]) continue;
      answers[at] = checkOne(calls[at]!.compiled, calls[at]!.input);
      settled[at] = true;
    }
  };
  inTurns(order.map((at, n) => ({ at, n, had: 0 })), time, { least: 1, most: CALL_CHECKING_BUDGET_MS }, ({ at, n }, ms) => {
    if (settled[at]) return true;
    // What it leaves of its turn goes to the calls after it, so one turn is all most runs need.
    time.spend(() => finishesWithin(ms, () => from(n)));
    if (settled[at]) return true;
    if (ms >= CALL_CHECKING_BUDGET_MS) answers[at] = { state: 'unchecked', reason: `the check did not finish within ${CALL_CHECKING_BUDGET_MS} ms`, outOfTime: true };
    return false;
  });
  return answers;
}

/** The places of the calls, those with the shortest arguments first. */
function shortestFirst(calls: ReadonlyArray<{ input: unknown }>): number[] {
  const length = calls.map(({ input }) => {
    try {
      return JSON.stringify(input)?.length ?? 0;
    } catch {
      return 0; // checkOne refuses it without reading further
    }
  });
  return calls.map((_, at) => at).sort((a, b) => length[a]! - length[b]! || a - b);
}

function checkOne(compiled: CompiledSchema, input: unknown): ArgumentCheck {
  if (!compiled.ok) return { state: 'unchecked', reason: compiled.reason };

  let size: number;
  try {
    size = input === undefined ? 0 : JSON.stringify(input)?.length ?? 0;
  } catch {
    return { state: 'unchecked', reason: 'the call arguments are not serialisable' };
  }
  if (size > MAX_TOOL_INPUT_BYTES) {
    return { state: 'unchecked', reason: `the call arguments are ${size} bytes; the limit for checking is ${MAX_TOOL_INPUT_BYTES}` };
  }

  /*
   * A local `$ref` may refer to itself, and the validator ajv generates for
   * it calls itself: once for each level of the value, or as many times a
   * level as a ring of definitions is long, or without end under a
   * definition that is only itself. Neither the size of the value nor the
   * caps on the schema bound that, so the check can run out of stack
   * (measured: at 4,400 levels under a schema that is its own `items`, at 256
   * under a ring of 32 definitions, at 64 under a ring of 100, and on
   * `{"a":1}` under a definition that is only itself). Thrown out of here it
   * would leave the rule with no answer (#1040). So it is answered as a
   * value too large to check is: unchecked, with the reason.
   */
  let ok: boolean;
  try {
    ok = compiled.validate(input ?? {});
  } catch (error) {
    if (!(error instanceof RangeError)) throw error;
    return { state: 'unchecked', reason: 'the check ran out of stack: the schema refers to itself, and its validator calls itself for each level of the value' };
  }
  if (ok) return { state: 'valid' };
  const first: ErrorObject | undefined = compiled.validate.errors?.[0];
  return {
    state: 'invalid',
    instancePath: first?.instancePath === '' ? '(root)' : (first?.instancePath ?? '(root)'),
    keyword: first?.keyword ?? 'schema',
  };
}
