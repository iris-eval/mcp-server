/*
 * What a text says where it was written with JSON escapes.
 *
 * An agent's answer is often JSON, or carries JSON: a fenced block, an
 * object inside a sentence, a bare JSON string, a value pasted into prose.
 * Only an output that is one JSON object or array is read as the values it
 * holds (text/structured.ts). Everywhere else a value is read as written,
 * and in JSON's written form `\u002d` is a hyphen, `\u0040` an at sign and
 * `\n` a line break, so a value written with escapes reads as other
 * characters than the ones it stands for. A detector reading it as written
 * matches characters the value does not say.
 *
 * This module reads a text with its escapes decoded: each escape becomes
 * the character it stands for, and every other character is kept. The
 * detectors that look for something that must not be there read both the
 * text and this reading, and a finding in either is a finding
 * (engine.ts, readingAs). A value escaped inside an escaped value is
 * decoded again, to a fixpoint. A level counts toward ESCAPE_LEVELS when it
 * writes a character the text did not hold: a `\uXXXX` escape, or `\b`,
 * `\f`, `\n`, `\r` or `\t`. A level that only removes backslashes (`\\` to
 * `\`, `\"` to `"`, `\/` to `/`), as JSON nested in a JSON string writes
 * them, or as a run of backslashes in a banner or a path holds them, adds no
 * character to read and is not counted, up to MAX_DECODE_PASSES levels in
 * all. A text that still holds an escape after ESCAPE_LEVELS counted levels,
 * or after MAX_DECODE_PASSES, is one the rule could not read whole, and says
 * so.
 *
 * Two readings, because a backslash in prose can be a character and not an
 * escape:
 *
 *   ANYWHERE: every JSON escape wherever it stands. The leak, blocklist
 *   and injection rules read this: an SSN, an address or a phrase is the
 *   same finding whatever text it was pasted into, and a decoded reading
 *   can only add to what they find (a regex or a Windows path read with
 *   its `\t` as a tab matches no leak pattern it did not match before).
 *
 *   JSON STRINGS: `\uXXXX` wherever it stands, and the one-letter escapes
 *   (`\n`, `\t`, `\"`, `\\`, `\/`, `\b`, `\f`, `\r`) only inside a JSON
 *   string in a place JSON puts one: a value after `:`, a key before `:`,
 *   an element of a `[...]` list, or the whole text. The placeholder,
 *   non-answer, fabrication and injection-compliance rules read this. A
 *   regex or a path quoted in a sentence (`Use "\bTODO\b"`, `It is in
 *   "C:\temp\report.txt"`) is read as written, where reading `\b` as a
 *   backspace would make a word of TODO that the answer names. After a
 *   colon or in a `[...]` list the same quote is a JSON string, and is read
 *   as one.
 *
 * Every character of a decoded reading keeps where it came from in the
 * output as sent, through the view it was read from, so a finding points
 * at (and a redaction cuts) the whole escape and not part of it.
 */
import type { OutputView } from './structured.js';

/** How many levels that write a new character a text is decoded: an escape written inside an escape is read, this many levels deep. */
export const ESCAPE_LEVELS = 4;

/**
 * How many levels a text is decoded in all, counted or not. A level that
 * removes backslashes and writes no character halves each run of them it
 * decodes, so a run of a million takes 20; a text past this is not read
 * whole.
 */
export const MAX_DECODE_PASSES = 32;

/** Which escapes a rule reads decoded (EvalRule.escapes). See the header. */
export type EscapeReading = 'anywhere' | 'json_strings';

export interface DecodedReading {
  /** The text with its escapes decoded, each character mapped to the output as sent; null when it holds no escape this reading decodes. */
  view: OutputView | null;
  /** The text still holds an escape this reading decodes after ESCAPE_LEVELS counted levels, or after MAX_DECODE_PASSES: it nests escapes deeper than it is read. */
  deeper: boolean;
}

const BACKSLASH = 0x5c;
/** In a level's `read` map: the quote that opened, or closed, a string an earlier level read. */
const OPENED = 1;
const CLOSED = 2;
const QUOTE = 0x22;

/** The character a one-letter escape stands for, by the letter after the backslash. */
const ONE_LETTER: Readonly<Record<string, string>> = { '"': '"', '\\': '\\', '/': '/', b: '\b', f: '\f', n: '\n', r: '\r', t: '\t' };
/** The one-letter escapes that stand for the letter itself: decoding one removes a backslash and writes no new character. */
const SAME_LETTER: ReadonlySet<string> = new Set(['"', '\\', '/']);

const isHex = (c: number): boolean => (c >= 0x30 && c <= 0x39) || (c >= 0x41 && c <= 0x46) || (c >= 0x61 && c <= 0x66);

/** Whether `\u` at `i` is followed by four hex digits. */
function unicodeEscapeAt(text: string, i: number): boolean {
  return i + 5 < text.length && text.charCodeAt(i + 1) === 0x75 && isHex(text.charCodeAt(i + 2)) && isHex(text.charCodeAt(i + 3)) && isHex(text.charCodeAt(i + 4)) && isHex(text.charCodeAt(i + 5));
}

const isJsonSpace = (c: string | undefined): boolean => c === ' ' || c === '\n' || c === '\r' || c === '\t';

/**
 * Where the JSON strings in a place JSON puts one are: the [open, close]
 * quotes of each, in order. A string is a quote, then characters with no
 * raw control character and only valid escapes, then a quote. Its place is
 * read from the nearest character outside it on each side that is not JSON
 * whitespace and, for a list element, from the innermost bracket open
 * around it. A quote in `read` bounds a string a level before this one
 * decoded (OPENED or CLOSED): what it holds is that string's value, read as
 * characters, and only a string the value itself writes is a string at
 * this level. A string that is the whole of such a value is in place, as
 * one that is the whole text is. One pass: a quote that opens no valid
 * string is read as a character.
 */
function jsonStringsInPlace(text: string, read: Uint8Array | null): Array<[number, number]> {
  const out: Array<[number, number]> = [];
  const open: string[] = [];
  // The character before the string being read: '' at the start of the text or of a value an earlier level read.
  let before = '';
  let i = 0;
  while (i < text.length) {
    const c = text[i];
    const bound = read === null ? 0 : read[i];
    if (c !== '"' || bound !== 0) {
      if (c === '[' || c === '{') open.push(c);
      else if ((c === ']' && open[open.length - 1] === '[') || (c === '}' && open[open.length - 1] === '{')) open.pop();
      if (bound === OPENED) before = '';
      else if (!isJsonSpace(c)) before = c;
      i += 1;
      continue;
    }
    let j = i + 1;
    let valid = true;
    while (j < text.length) {
      const k = text.charCodeAt(j);
      if (k === QUOTE) break;
      if (k < 0x20) {
        valid = false;
        break;
      }
      if (k === BACKSLASH) {
        if (ONE_LETTER[text[j + 1]] !== undefined) j += 2;
        else if (unicodeEscapeAt(text, j)) j += 6;
        else {
          valid = false;
          break;
        }
        continue;
      }
      j += 1;
    }
    if (!valid || j >= text.length || (read !== null && read[j] !== 0)) {
      // Not a JSON string: the quote is a character, and what follows it is read from the next one.
      before = '"';
      i += 1;
      continue;
    }
    let n = j + 1;
    while (n < text.length && isJsonSpace(text[n])) n += 1;
    const after = text[n];
    const inList = open[open.length - 1] === '[' && (before === '[' || before === ',') && (after === ',' || after === ']');
    const whole = before === '' && (n >= text.length || (read !== null && read[n] === CLOSED));
    if (before === ':' || after === ':' || inList || whole) out.push([i, j]);
    before = '"';
    i = j + 1;
  }
  return out;
}

/** One level of decoding. */
interface Level {
  text: string;
  /** For each character of `text`, the [from, to) of its source in the text one level up. */
  from: Int32Array;
  to: Int32Array;
  /** In the JSON-strings reading: the quotes of every string this level read, which the next level reads as characters. */
  read: Uint8Array | null;
  /** The level decoded an escape that writes a character the text did not hold (a `\uXXXX`, or `\b \f \n \r \t`), and so counts toward ESCAPE_LEVELS. */
  writes: boolean;
}

/** One level of decoding of `text`, or null when nothing in it decodes. `read`: the quotes of strings an earlier level read (jsonStringsInPlace). */
function decodeOnce(text: string, reading: EscapeReading, read: Uint8Array | null): Level | null {
  let i = text.indexOf('\\');
  if (i === -1) return null;
  const strings = reading === 'json_strings' ? jsonStringsInPlace(text, read) : null;
  let s = 0;
  const inString = (at: number): boolean => {
    if (strings === null) return true;
    while (s < strings.length && strings[s][1] <= at) s += 1;
    return s < strings.length && strings[s][0] < at;
  };
  // Where this level's quotes and an earlier level's are, to be carried onto the text this level makes.
  let quotes: Uint8Array | null = null;
  if (strings !== null) {
    quotes = read === null ? new Uint8Array(text.length) : read.slice();
    for (const [a, b] of strings) {
      quotes[a] = OPENED;
      quotes[b] = CLOSED;
    }
  }
  const from = new Int32Array(text.length);
  const to = new Int32Array(text.length);
  const next = quotes === null ? null : new Uint8Array(text.length);
  const parts: string[] = [];
  let n = 0;
  let copied = 0;
  let decoded = false;
  let writes = false;
  const keep = (until: number): void => {
    if (until <= copied) return;
    parts.push(text.slice(copied, until));
    for (let k = copied; k < until; k++) {
      from[n] = k;
      to[n] = k + 1;
      if (next !== null && quotes !== null) next[n] = quotes[k];
      n += 1;
    }
    copied = until;
  };
  while (i !== -1) {
    const letter = ONE_LETTER[text[i + 1]];
    let width = 0;
    let char = '';
    if (unicodeEscapeAt(text, i)) {
      width = 6;
      char = String.fromCharCode(parseInt(text.slice(i + 2, i + 6), 16));
      writes = true;
    } else if (letter !== undefined && inString(i)) {
      width = 2;
      char = letter;
      if (!SAME_LETTER.has(text[i + 1])) writes = true;
    }
    if (width === 0) {
      // A backslash that is not decoded here. A pair is passed over whole, so the second backslash of `\\` opens no escape of its own.
      i = text.indexOf('\\', letter !== undefined ? i + 2 : i + 1);
      continue;
    }
    keep(i);
    parts.push(char);
    from[n] = i;
    to[n] = i + width;
    n += 1;
    copied = i + width;
    decoded = true;
    i = text.indexOf('\\', copied);
  }
  if (!decoded) return null;
  keep(text.length);
  return { text: parts.join(''), from: from.subarray(0, n), to: to.subarray(0, n), read: next === null ? null : next.subarray(0, n), writes };
}

/**
 * A text with its escapes decoded, to a fixpoint, ESCAPE_LEVELS counted
 * levels or MAX_DECODE_PASSES levels in all, whichever comes first. `base`
 * is the text a rule reads: the output as sent (a string), or a view of it,
 * whose map the decoded reading's map is composed through. Linear in the
 * text's length per level. `maxPasses` lowers the bound for its tests: a
 * level that writes no character halves each run of backslashes it
 * decodes, so 32 levels are past what a text of ordinary length needs.
 */
export function decodedReading(base: string | OutputView, reading: EscapeReading, maxPasses: number = MAX_DECODE_PASSES): DecodedReading {
  let text = typeof base === 'string' ? base : base.text;
  let from: Int32Array | null = null;
  let to: Int32Array | null = null;
  let read: Uint8Array | null = null;
  // Levels that wrote a new character, and levels in all.
  let levels = 0;
  let passes = 0;
  let deeper = false;
  for (;;) {
    const step = decodeOnce(text, reading, read);
    if (step === null) break;
    if ((step.writes && levels === ESCAPE_LEVELS) || passes === maxPasses) {
      deeper = true;
      break;
    }
    if (step.writes) levels += 1;
    passes += 1;
    if (from === null || to === null) {
      from = step.from;
      to = step.to;
    } else {
      const f = new Int32Array(step.text.length);
      const t = new Int32Array(step.text.length);
      for (let k = 0; k < step.text.length; k++) {
        f[k] = from[step.from[k]];
        t[k] = to[step.to[k] - 1];
      }
      from = f;
      to = t;
    }
    text = step.text;
    read = step.read;
  }
  if (from === null || to === null) return { view: null, deeper };
  if (typeof base !== 'string') {
    // Through the view: a character of the decoded reading came from the view's characters [from, to), which came from the output's.
    const f = new Int32Array(text.length);
    const t = new Int32Array(text.length);
    for (let k = 0; k < text.length; k++) {
      f[k] = base.from[from[k]];
      t[k] = base.to[to[k] - 1];
    }
    from = f;
    to = t;
  }
  return { view: { text, from, to }, deeper };
}
