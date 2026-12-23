/*
 * A tool value as its texts.
 *
 * What a tool returned and what a call was given arrive as a string or as a
 * structure, and which one is the harness's choice, not the tool's. The same
 * listing comes back as a string, as `{ stdout }`, as an MCP result
 * `{ content: [{ type: 'text', text }] }` (the form the MCP specification
 * gives every tool result), or as the JSON text of any of those, which is
 * how a span records it. The same arguments arrive as an object, or as the
 * JSON text a provider sends.
 *
 * Until this module, the rules read a string as written and anything else
 * as its JSON text. There a line break inside a string is the two
 * characters `\` and `n`: the word after a break reads with an `n` in front
 * of it (`"docs:\notel-integration.md"` holds `notel-integration.md`), a
 * line that starts with a verdict does not start a line, and a phrase
 * broken across a line is not a phrase. So the same run had a different
 * verdict for the form its record took: a file the agent's own listing
 * showed read as never read, a failed test run read as clean, an
 * instruction broken across a line in a structured page was not found.
 *
 * One reading, used by every rule that reads a tool value for its words:
 *
 *   - Each string is the text it is, with its line breaks and tabs.
 *   - Each key of an object is a text of its own, before its value. An
 *     instruction can be written as a key, and a listing can be keyed by
 *     the paths it lists.
 *   - In the order the value was sent: an object's keys in the order they
 *     were written, as JSON.stringify writes them. Sorted, a field that
 *     sorts first stands in front of what the agent read first, and an
 *     instruction in `note` lost the payload that followed it in `action`.
 *   - A number, a bigint or a boolean is a text as JSON writes it (a port,
 *     a count). Null, and what JSON leaves out (undefined, a function),
 *     are not text.
 *   - A string that is itself the JSON text of an object or an array is
 *     read as that structure, up to MAX_JSON_TEXT_OPENINGS times. That is
 *     how a span carries an MCP result, and how a tool that returns JSON as
 *     text returns it: the same result, so the same reading. A JSON text
 *     that nests deeper than MAX_JSON_TEXT_DEPTH stays the text it is, as a
 *     span's arguments do (steps.ts, argumentsOf).
 *
 * A reader takes the texts ONE AT A TIME. A reader that looks at a window
 * of its input (the first 400 and last 2,000 characters of a command's
 * output, the first line of a call's result) reads each text's own
 * window: joined into one text, `{ stdout: <a failing run>, timings: <5 KB> }`
 * put the run's summary in the middle, where it was not read. The one
 * reader that follows a phrase forward into what comes after it (the
 * injection rule's payload) reads the texts in sent order with
 * BETWEEN_TEXTS between them, so each text keeps its own two ends and a
 * payload still reads on into the texts after it.
 *
 * A value's `toJSON` is not called: it is the caller's account of the
 * value, and not the value.
 */

import { MAX_JSON_TEXT_DEPTH } from '../../utils/element-count.js';

/** How many times a string that is itself JSON text is opened: a result inside a result inside a result. */
export const MAX_JSON_TEXT_OPENINGS = 3;

/**
 * How many values of a structure are read. A request is at most a megabyte,
 * and a megabyte of JSON holds half a million values at most. Only a caller
 * in code can build more (a structure that holds itself twice over holds 2
 * to the power of its depth), and the reading stops there and says so.
 */
export const MAX_VALUE_PARTS = 1_048_576;

/** Characters read of one tool value unless a reader asks for fewer: the most a request can carry. */
export const TOOL_VALUE_CHARS = 1_048_576;

export interface ToolText {
  text: string;
  /** `key`: an object's key. `string`: a string value. `scalar`: a number, a bigint or a boolean, as JSON writes it. */
  kind: 'key' | 'string' | 'scalar';
}

export interface ToolTexts {
  /** Each text, in the order the value was sent. */
  texts: ToolText[];
  /**
   * False when the value is a string read as written: its one text is the
   * value itself, so an offset into it is an offset into what was sent. True
   * for a structure and for a string read as the structure its JSON holds.
   */
  structured: boolean;
  /** The characters of every text, added up. */
  length: number;
  /** More than `limit` characters: the texts past it were not read. */
  cut: boolean;
  /** False when values past MAX_VALUE_PARTS were not read. */
  whole: boolean;
  /**
   * An object met a second time (held twice, or holding itself, which only a
   * caller in code can build) was read once. A reader of a set of words
   * loses nothing by it; one that follows a phrase forward reads less than
   * the value holds.
   */
  repeated: boolean;
  /** The value that was read: the value itself, or the structure a string's JSON text holds. */
  structure: unknown;
}

/** Where the JSON string that opens at `at` ends (the offset past its closing mark), or -1 when it is no JSON string. */
function jsonStringEnd(text: string, at: number): number {
  let i = at + 1;
  while (i < text.length) {
    const c = text.charCodeAt(i);
    if (c === 34) return i + 1;
    if (c < 32) return -1;
    if (c !== 92) {
      i += 1;
      continue;
    }
    const escaped = text.charCodeAt(i + 1);
    // \" \\ \/ \b \f \n \r \t
    if (escaped === 34 || escaped === 92 || escaped === 47 || escaped === 98 || escaped === 102 || escaped === 110 || escaped === 114 || escaped === 116) {
      i += 2;
      continue;
    }
    // \u and four hexadecimal digits
    if (escaped !== 117) return -1;
    for (let k = i + 2; k < i + 6; k += 1) {
      const h = text.charCodeAt(k);
      if (!((h >= 48 && h <= 57) || (h >= 65 && h <= 70) || (h >= 97 && h <= 102))) return -1;
    }
    i += 6;
  }
  return -1;
}

const isDigitCode = (c: number): boolean => c >= 48 && c <= 57;

/** Where the JSON value that is not an object or an array ends when one stands at `at` (a string, a number, true, false, null), or -1. */
function jsonScalarEnd(text: string, at: number): number {
  const c = text.charCodeAt(at);
  if (c === 34) return jsonStringEnd(text, at);
  if (c === 116) return text.startsWith('true', at) ? at + 4 : -1;
  if (c === 102) return text.startsWith('false', at) ? at + 5 : -1;
  if (c === 110) return text.startsWith('null', at) ? at + 4 : -1;
  let i = c === 45 ? at + 1 : at;
  // A whole part: a zero alone, or digits that do not begin with one.
  if (text.charCodeAt(i) === 48) i += 1;
  else if (isDigitCode(text.charCodeAt(i))) while (isDigitCode(text.charCodeAt(i))) i += 1;
  else return -1;
  if (text.charCodeAt(i) === 46) {
    i += 1;
    if (!isDigitCode(text.charCodeAt(i))) return -1;
    while (isDigitCode(text.charCodeAt(i))) i += 1;
  }
  const e = text.charCodeAt(i);
  if (e === 101 || e === 69) {
    i += 1;
    const sign = text.charCodeAt(i);
    if (sign === 43 || sign === 45) i += 1;
    if (!isDigitCode(text.charCodeAt(i))) return -1;
    while (isDigitCode(text.charCodeAt(i))) i += 1;
  }
  return i;
}

/**
 * Whether a text is JSON that nests no deeper than `deepest`, read by its
 * grammar and not by parsing it.
 *
 * JSON.parse says a text is not JSON by throwing, and a throw costs about
 * 16 microseconds however short the text: a call given 94,000 strings "{a}"
 * cost 6 s of CPU that way, under a megabyte. This reads the text once, by
 * its characters, and JSON.parse is given only what it will accept.
 */
export function isJson(text: string, deepest: number = Number.POSITIVE_INFINITY): boolean {
  const n = text.length;
  /** The arrays (1) and objects (2) that are open. */
  const open: number[] = [];
  // What may stand next: 0 a value; 1 a value or the end of an empty array; 2 a comma or the end of the array; 3 a key or the end of an empty object; 4 a key; 5 a colon; 6 a comma or the end of the object; 7 nothing more.
  let next = 0;
  const afterValue = (): number => (open.length === 0 ? 7 : open[open.length - 1] === 1 ? 2 : 6);
  let i = 0;
  for (;;) {
    while (i < n) {
      const space = text.charCodeAt(i);
      if (space !== 32 && space !== 10 && space !== 13 && space !== 9) break;
      i += 1;
    }
    if (i >= n) return next === 7;
    const c = text.charCodeAt(i);
    if (next === 7) return false;
    if (next === 0 || next === 1) {
      if (next === 1 && c === 93) {
        open.pop();
        next = afterValue();
        i += 1;
      } else if (c === 123 || c === 91) {
        if (open.length >= deepest) return false;
        open.push(c === 123 ? 2 : 1);
        next = c === 123 ? 3 : 1;
        i += 1;
      } else {
        i = jsonScalarEnd(text, i);
        if (i < 0) return false;
        next = afterValue();
      }
    } else if (next === 3 || next === 4) {
      if (next === 3 && c === 125) {
        open.pop();
        next = afterValue();
        i += 1;
      } else {
        if (c !== 34) return false;
        i = jsonStringEnd(text, i);
        if (i < 0) return false;
        next = 5;
      }
    } else if (next === 5) {
      if (c !== 58) return false;
      next = 0;
      i += 1;
    } else {
      // 2 or 6: after a value inside an array or an object
      const closes = next === 2 ? 93 : 125;
      if (c === 44) next = next === 2 ? 0 : 4;
      else if (c === closes) {
        open.pop();
        next = afterValue();
      } else return false;
      i += 1;
    }
  }
}

/** The structure a string holds when it is the JSON text of an object or an array (JSON whitespace around it) nested no deeper than MAX_JSON_TEXT_DEPTH, and undefined when it is not. */
export function jsonStructure(text: string): object | undefined {
  let from = 0;
  while (from < text.length && isEdgeSpace(text.charCodeAt(from))) from += 1;
  const first = text[from];
  if (first !== '{' && first !== '[') return undefined;
  let to = text.length - 1;
  while (to > from && isEdgeSpace(text.charCodeAt(to))) to -= 1;
  if (text[to] !== (first === '{' ? '}' : ']')) return undefined;
  const body = from === 0 && to === text.length - 1 ? text : text.slice(from, to + 1);
  if (!isJson(body, MAX_JSON_TEXT_DEPTH)) return undefined;
  try {
    const parsed: unknown = JSON.parse(body);
    return parsed !== null && typeof parsed === 'object' ? parsed : undefined;
  } catch {
    return undefined;
  }
}

/** What String.prototype.trim removes, a byte-order mark among it: the white space a tool may write around a JSON text. */
function isEdgeSpace(c: number): boolean {
  if (c < 128) return c === 32 || (c >= 9 && c <= 13);
  return c === 0xa0 || c === 0x1680 || (c >= 0x2000 && c <= 0x200a) || c === 0x2028 || c === 0x2029 || c === 0x202f || c === 0x205f || c === 0x3000 || c === 0xfeff;
}

type Pending = { value: unknown; opened: number } | { key: string };

/**
 * A tool value as its texts, in the order it was sent.
 *
 * Reading stops once the texts hold more than `limit` characters (`cut`).
 * The walk keeps its own list of what is left to read, where a function
 * that called itself would use the stack, so a value nested thousands deep
 * is read like any other.
 */
export function textsOf(value: unknown, limit: number = TOOL_VALUE_CHARS): ToolTexts {
  const held = typeof value === 'string' && value.length <= limit ? jsonStructure(value) : undefined;
  if (typeof value === 'string' && held === undefined) {
    return { texts: [{ text: value, kind: 'string' }], structured: false, length: value.length, cut: value.length > limit, whole: true, repeated: false, structure: value };
  }
  const texts: ToolText[] = [];
  let length = 0;
  let parts = 0;
  let whole = true;
  let cut = false;
  let repeated = false;
  const seen = new Set<object>();
  const add = (text: string, kind: ToolText['kind']): void => {
    texts.push({ text, kind });
    length += text.length;
  };
  const pending: Pending[] = [held !== undefined ? { value: held, opened: 1 } : { value, opened: 0 }];
  while (pending.length > 0) {
    if (length > limit) {
      cut = true;
      break;
    }
    parts += 1;
    if (parts > MAX_VALUE_PARTS) {
      whole = false;
      break;
    }
    const item = pending.pop() as Pending;
    if ('key' in item) {
      add(item.key, 'key');
      continue;
    }
    let current = item.value;
    let opened = item.opened;
    if (typeof current === 'string') {
      const inner = opened < MAX_JSON_TEXT_OPENINGS && current.length <= limit - length ? jsonStructure(current) : undefined;
      if (inner === undefined) {
        add(current, 'string');
        continue;
      }
      current = inner;
      opened += 1;
    }
    if (typeof current === 'number') {
      // JSON writes NaN and the infinities as null.
      if (Number.isFinite(current)) add(String(current), 'scalar');
      continue;
    }
    if (typeof current === 'bigint' || typeof current === 'boolean') {
      add(String(current), 'scalar');
      continue;
    }
    if (current === null || typeof current !== 'object') continue;
    if (seen.has(current)) {
      // Met before: an object held twice, or one that holds itself. Read once.
      repeated = true;
      continue;
    }
    seen.add(current);
    // Pushed last first, so that they are read first to last.
    if (Array.isArray(current)) {
      for (let i = current.length - 1; i >= 0; i -= 1) pending.push({ value: current[i], opened });
      continue;
    }
    const record = current as Record<string, unknown>;
    const keys = Object.keys(record);
    for (let i = keys.length - 1; i >= 0; i -= 1) {
      const field = record[keys[i]];
      // What JSON leaves out of an object, its key with it.
      if (field === undefined || typeof field === 'function' || typeof field === 'symbol') continue;
      pending.push({ value: field, opened });
      pending.push({ key: keys[i] });
    }
  }
  return { texts, structured: true, length, cut: cut || length > limit, whole, repeated, structure: held ?? value };
}

/** The texts of a value that are strings it holds: what a tool wrote, without the names it filed them under. */
export function stringsOf(read: ToolTexts): string[] {
  const strings: string[] = [];
  for (const t of read.texts) if (t.kind === 'string') strings.push(t.text);
  return strings;
}

/**
 * What stands between two texts when a reader follows a phrase forward into
 * the texts after it: a closing bracket and a line break. Chosen so that a
 * text reads at its two ends as it would alone. A closing bracket may
 * follow the end of a sentence or a closing quotation mark, as the end of a
 * text may, and it starts no list item or table row after a text that
 * ended in a line break. The line break is what the start of a text is to
 * a mark that opens there. It does not begin with a space (a text that
 * ended in one ran into it and read a character shorter), and it is not a
 * blank line (a run of line breaks sends the fold down its slow path).
 */
export const BETWEEN_TEXTS = ')\n';

/** The texts in sent order with BETWEEN_TEXTS between them, for a reader that follows a phrase forward; and where each text begins. */
export function joinTexts(texts: readonly ToolText[]): { text: string; starts: number[] } {
  const starts: number[] = [];
  let at = 0;
  for (const [n, t] of texts.entries()) {
    if (n > 0) at += BETWEEN_TEXTS.length;
    starts.push(at);
    at += t.text.length;
  }
  return { text: texts.map((t) => t.text).join(BETWEEN_TEXTS), starts };
}
