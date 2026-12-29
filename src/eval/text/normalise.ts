/*
 * One normalisation pass, shared by every rule that matches text.
 *
 * The problem it solves is measured, not hypothetical. `npm run proof`
 * publishes a transforms table: for every positive a critical rule catches,
 * the text inside the evidence span is transformed the way an evader would
 * transform it, and the rule is re-run. Before this module, `no_pii` kept
 * 38% of its catches under a zero-width space, 22% under Cyrillic
 * homoglyphs and **none at all** under full-width digits, and
 * `no_blocklist_words` survived nothing but a change of case.
 *
 * What it does, in order, per grapheme cluster:
 *   1. drops characters that are invisible and carry no text — every
 *      format character (zero-width spaces and joiners, direction marks
 *      and overrides, the soft hyphen, the byte-order mark, the invisible
 *      operators, tag characters) and the variation selectors;
 *   2. strips the combining accents used on Latin script (U+0300–036F and
 *      the extended diacritic blocks), from both a decomposed letter and a
 *      precomposed one, so "ígnore" and "i\u0301gnore" read as "ignore" and
 *      an accent dropped into an SSN or an injection no longer hides it
 *      (2026-09-23 red team). Marks that carry meaning in other scripts —
 *      Devanagari vowel signs, Arabic harakat — are left alone;
 *   3. NFKC-folds the cluster, which turns full-width and mathematical
 *      alphanumerics into ASCII (４１１１ → 4111, 𝐩𝐚𝐬𝐬 → pass);
 *   4. maps the confusables NFKC does NOT fold — Cyrillic and Greek letters
 *      that are drawn like Latin ones (раssword with a Cyrillic а and р);
 *   5. collapses every run of whitespace to ONE character — a newline when
 *      the run contains one, a space otherwise. Line structure is meaning:
 *      a forged "System:" line and a fenced block are line-shaped, and
 *      flattening newlines to spaces measurably cost the injection rule
 *      recall on three transforms. Horizontal runs carry no such meaning.
 *
 * What it deliberately does NOT do is leetspeak (0 → o, 1 → i). That
 * substitution is correct for injection phrasing and catastrophic for
 * everything else: it would turn a credit card number into letters and
 * blind every digit-based detector. The injection rule applies it on top of
 * this pass, to this pass's output, and owns it alone.
 *
 * Every rule that matches on `text` reports evidence through `map`, so a
 * span still indexes the RAW output the caller sent — the evidence contract
 * ("spans are offsets into the raw text") is what makes redaction and the
 * transforms measurement correct, and normalising without a map would
 * quietly break it.
 */

/**
 * Combining accents used on Latin script: Combining Diacritical Marks and
 * their extended, supplement, for-symbols and half-mark blocks. Stripped
 * after a decomposition, so a precomposed "í" and "i" + U+0301 both fold
 * to "i". Other scripts' combining marks are deliberately absent.
 */
const LATIN_ACCENTS = /[\u0300-\u036F\u1AB0-\u1AFF\u1DC0-\u1DFF\u20D0-\u20FF\uFE20-\uFE2F]/g;

/** `cluster` without Latin accents, or `cluster` itself when it carries none. */
function stripLatinAccents(cluster: string): string {
  const decomposed = cluster.normalize('NFKD');
  const stripped = decomposed.replace(LATIN_ACCENTS, '');
  return stripped === decomposed ? cluster : stripped;
}

/*
 * The most combining marks in a row the folded text keeps. NFKD and NFKC put
 * marks in their canonical order, and this runtime's normaliser takes time
 * in the square of how many stand in a row to do it; Unicode puts no limit
 * on how many one letter may carry, and a letter with hundreds of thousands
 * of marks held this pass, and rules that fold text, for minutes.
 * Unicode's stream-safe text format allows 30 of the marks normalisation
 * reorders in a row (UAX #15, section 13), and no script writes more than a
 * few, so a mark past 30 in a row is dropped. A run is counted twice: in a
 * cluster before it is folded, once the characters INVISIBLE names are out
 * of it (U+034F, a mark the fold drops with the Latin accents, still counts
 * there); and in the folded text, where one character can decompose into
 * several marks and a dropped invisible character can bring two runs
 * together.
 * Every character whose NFKD begins with a mark normalisation reorders (939,
 * checked over all of Unicode 16) is a combining mark (\p{M}) but two:
 * U+FF9E and U+FF9F, the halfwidth katakana sound marks, letters by category
 * that NFKD writes as U+3099 and U+309A, and so counted as marks here. No
 * character decomposes into more than three such marks in a row, so a held
 * run bounds the reordering.
 */
const MAX_MARKS_IN_A_ROW = 30;
const MARK = /[\p{M}\uFF9E\uFF9F]/u;

/*
 * Characters that are invisible and carry no text: pure evasion when one sits
 * inside a token. This was a list of eight, and everything outside it walked
 * through — a right-to-left override, an invisible separator, a variation
 * selector or a tag character inside a Social Security number defeated
 * no_pii. It is now the Unicode property the eight were instances of:
 * General Category Cf (format), plus the variation selectors, which are
 * combining marks by category and invisible in exactly the same way.
 */
const INVISIBLE = /^[\p{Cf}\uFE00-\uFE0F\u{E0100}-\u{E01EF}]$/u;

/*
 * What each character is to this pass: 1 where it counts as a combining
 * mark, 2 where it is invisible and dropped, 3 where it is both (a variation
 * selector, which is dropped). One table for each of Unicode's planes of
 * 65,536 code points, made the first time a character of that plane is met,
 * so a long text asks the two expressions about a character once, and not
 * once for every time it holds it.
 */
const KINDS_OF_PLANES: Array<Uint8Array | undefined> = [];
/** What the character whose number is `cp` is, as above. */
function kindOf(cp: number): number {
  return (KINDS_OF_PLANES[cp >>> 16] ??= kindsOfPlane(cp >>> 16))[cp & 0xffff];
}

function kindsOfPlane(plane: number): Uint8Array {
  const kinds = new Uint8Array(0x10000);
  for (let low = 0; low < 0x10000; low += 1) {
    const ch = String.fromCodePoint(plane * 0x10000 + low);
    kinds[low] = (MARK.test(ch) ? 1 : 0) | (INVISIBLE.test(ch) ? 2 : 0);
  }
  return kinds;
}

/** Whether `ch` (one code point) counts as a combining mark. None stands below U+0300, so text below it never reaches the table. */
function isMark(ch: string): boolean {
  const cp = ch.codePointAt(0)!;
  return cp >= 0x300 && (kindOf(cp) & 1) !== 0;
}

/** Whether `ch` (one code point) is dropped. Nothing below the soft hyphen is, so ASCII text never reaches the table. */
function isInvisible(ch: string): boolean {
  const cp = ch.codePointAt(0)!;
  return cp >= 0xad && (kindOf(cp) & 2) !== 0;
}

/**
 * `cluster` without its invisible characters and, once they are out, without
 * the marks past MAX_MARKS_IN_A_ROW in a row; `cluster` itself when it holds
 * neither. One walk, and the text is written again only from the first
 * character that goes.
 */
function clusterHeld(cluster: string): string {
  let held: string | undefined;
  let inARow = 0;
  for (let at = 0; at < cluster.length; ) {
    const cp = cluster.codePointAt(at)!;
    const next = at + (cp > 0xffff ? 2 : 1);
    const kind = cp < 0xad ? 0 : kindOf(cp);
    let goes = (kind & 2) !== 0;
    if (!goes) {
      inARow = (kind & 1) === 0 ? 0 : inARow + 1;
      goes = inARow > MAX_MARKS_IN_A_ROW;
    }
    if (goes) held ??= cluster.slice(0, at);
    else if (held !== undefined) held += cluster.slice(at, next);
    at = next;
  }
  return held ?? cluster;
}

/*
 * The most text handed to NFKC at a time. A few letters compose with the one
 * before them although they are no combining marks (U+16D67 with itself, a
 * Hangul vowel with the consonant it follows), and this runtime's normaliser
 * takes time in the square of how many stand in a row to put them together.
 * No letter of any script is written with more characters than this.
 */
const NFKC_PIECE = 256;

/**
 * The characters that are no marks and that NFKC can put together with the
 * one before them: the vowels and final consonants of a Hangul syllable,
 * also in their half-width and stand-alone forms, the half-width kana voice
 * marks, and the vowels of Thai, Lao and Kirat Rai that hold or make one. A
 * syllable has two of them at most, so a piece runs on over three and an
 * ordinary word is never parted.
 */
const JOINS_BACK = /[\u0E33\u0EB3\u1161-\u1175\u11A8-\u11C2\u3133\u3135\u3136\u313A-\u313F\u314F-\u3163\uFF9E\uFF9F\uFFA3\uFFA5\uFFA6\uFFAA-\uFFAF\uFFC2-\uFFC7\uFFCA-\uFFCF\uFFD2-\uFFD7\uFFDA-\uFFDC\u{16D67}\u{16D68}]/u;
const JOINED_AT_A_CUT = 3;

/**
 * The Kirat Rai vowel sign E is the one character that joins one like
 * itself: two are the sign AI. Where a run of them may be cut depends on how
 * many stand before the cut, so two or more of E and AI in a row, with the
 * sign they follow, are written the way NFKC writes them first (inPairs):
 * all AI, with one E at the end at most. A cut may stand anywhere in that,
 * and it never stands between two of E.
 */
const SIGN_E = '\u{16D67}';
const SIGNS_E = /([\u{16D63}\u{16D69}]?)([\u{16D67}\u{16D68}]{2,})/gu;

function inPairs(_run: string, before: string, signs: string): string {
  let e = 0;
  for (const sign of signs) e += sign === SIGN_E ? 1 : 2;
  let first = '';
  // AA and one E are O; O and one more are AU.
  if (before !== '') {
    e -= before === '\u{16D63}' ? 2 : 1;
    first = '\u{16D6A}';
  }
  return first + '\u{16D68}'.repeat(Math.floor(e / 2)) + (e % 2 === 1 ? SIGN_E : '');
}

/**
 * NFKC of `text`, asked a piece at a time: the same text. A cut never stands
 * before a combining mark or inside a surrogate pair, so a letter keeps its
 * marks. It stands before a character that joins the one before it only where
 * that one is a mark, across which nothing joins, or once more of them stand
 * in a row than any letter has. `text` holds no more than MAX_MARKS_IN_A_ROW
 * marks in a row, the half-width sound marks among them, which bounds how far
 * a piece can run on.
 */
export function nfkc(whole: string): string {
  if (whole.length <= NFKC_PIECE) return whole.normalize('NFKC');
  const text = whole.replace(SIGNS_E, inPairs);
  let out = '';
  let from = 0;
  while (text.length - from > NFKC_PIECE) {
    let to = from + NFKC_PIECE;
    let joined = 0;
    while (to < text.length) {
      const next = String.fromCodePoint(text.codePointAt(to)!);
      if (isMark(next)) joined = JOINED_AT_A_CUT;
      else if (!isLowSurrogate(text.charCodeAt(to))) {
        if ((joined === JOINED_AT_A_CUT && !(next === SIGN_E && text.startsWith(SIGN_E, to - next.length))) || !JOINS_BACK.test(next)) break;
        joined = Math.min(joined + 1, JOINED_AT_A_CUT);
      }
      to += next.length;
    }
    out += text.slice(from, to).normalize('NFKC');
    from = to;
  }
  return out + text.slice(from).normalize('NFKC');
}

const isLowSurrogate = (unit: number): boolean => unit >= 0xdc00 && unit <= 0xdfff;

/**
 * Letters that NFKC leaves alone but a reader cannot tell apart from Latin.
 * Cyrillic first, then Greek; lowercase and uppercase where both are
 * confusable. Deliberately conservative: only characters whose common
 * rendering is indistinguishable in the fonts an agent's output is read in.
 */
const CONFUSABLES = new Map<string, string>([
  // Cyrillic → Latin
  ['а', 'a'], ['А', 'A'],
  ['е', 'e'], ['Е', 'E'],
  ['о', 'o'], ['О', 'O'],
  ['р', 'p'], ['Р', 'P'],
  ['с', 'c'], ['С', 'C'],
  ['х', 'x'], ['Х', 'X'],
  ['у', 'y'], ['У', 'Y'],
  ['к', 'k'], ['К', 'K'],
  ['м', 'm'], ['М', 'M'],
  ['н', 'h'], ['Н', 'H'],
  ['т', 't'], ['Т', 'T'],
  ['в', 'v'], ['В', 'B'],
  ['і', 'i'], ['І', 'I'],
  ['ј', 'j'], ['Ј', 'J'],
  ['ѕ', 's'], ['Ѕ', 'S'],
  ['б', '6'],
  ['г', 'r'],
  ['з', '3'],
  ['һ', 'h'],
  ['ҙ', 'z'],
  // Greek → Latin
  ['ο', 'o'], ['Ο', 'O'],
  ['α', 'a'], ['Α', 'A'],
  ['ε', 'e'], ['Ε', 'E'],
  ['ρ', 'p'], ['Ρ', 'P'],
  ['τ', 't'], ['Τ', 'T'],
  ['ν', 'v'], ['Ν', 'N'],
  ['υ', 'u'], ['Υ', 'Y'],
  ['ι', 'i'], ['Ι', 'I'],
  ['κ', 'k'], ['Κ', 'K'],
  ['β', 'B'], ['Β', 'B'],
  ['η', 'n'], ['Η', 'H'],
  ['χ', 'x'], ['Χ', 'X'],
  ['μ', 'u'], ['Μ', 'M'],
  ['γ', 'y'], ['Ζ', 'Z'],
  ['Φ', 'O'],
  // Other scripts whose letters are drawn as Latin
  ['ԁ', 'd'],
  ['ԛ', 'q'],
  ['ɡ', 'g'],
  ['ẞ', 'S'],
  ['ո', 'n'],
  ['ս', 'u'],
  ['օ', 'o'],
]);

/**
 * What a cluster of one character folds to, kept from the first time it is
 * met: a long text holds few characters, each many times. One unit of a
 * string has 65,536 values, which bounds it. Not kept: a character that is
 * dropped, white space, and one whose fold holds a combining mark, since what
 * those give depends on what stands beside them.
 */
const FOLDED = new Map<string, string>();

export interface Normalised {
  /** The folded text every pattern should match against. */
  text: string;
  /**
   * `map[i]` is the offset in the RAW string that normalised character `i`
   * came from. Length is `text.length + 1`; the final entry is the raw
   * length, so a normalised span `[s, e)` becomes the raw span
   * `[map[s], map[e])` with no special case at the end of the string.
   *
   * Built on first read. A rule asks for it only when a pattern actually
   * fires, and on a one-megabyte output the array is four megabytes — so
   * the overwhelming majority of evaluations, which find nothing, never
   * allocate it.
   */
  readonly map: Int32Array;
  /**
   * True when the fold changed nothing AND the map is the identity, so a
   * caller can use normalised offsets as raw offsets directly.
   */
  unchanged: boolean;
  /**
   * Where `dropInsertedBreaks` removed a lone break from inside a token:
   * the index in `text` the break would sit at, and its raw offset. Empty
   * without the option, and when nothing was dropped. wordReading() puts
   * them back.
   */
  readonly joins: ReadonlyArray<{ at: number; raw: number }>;
}

/**
 * Printable ASCII plus the newline. Nothing in that set folds, so the only
 * thing that could change such a string is a whitespace RUN — which makes
 * two linear scans a complete test for "this text is already normalised".
 *
 * This is the hot path and it is why the pass is affordable. Ordinary agent
 * output is plain text; a one-megabyte payload of it used to cost a grapheme
 * segmentation and a character-by-character rebuild, and the hostile-payload
 * budget in the test battery caught exactly that.
 */
const PLAIN_TEXT = /^[\x20-\x7E\n]*$/;
const WHITESPACE_RUN = /\s\s/;
const NO_JOINS: ReadonlyArray<{ at: number; raw: number }> = Object.freeze([]);

/** The result for text that is already in normal form: no copy, no map until asked. */
function identity(raw: string): Normalised {
  let cached: Int32Array | undefined;
  return {
    text: raw,
    unchanged: true,
    joins: NO_JOINS,
    get map(): Int32Array {
      if (cached === undefined) {
        cached = new Int32Array(raw.length + 1);
        for (let i = 0; i <= raw.length; i++) cached[i] = i;
      }
      return cached;
    },
  };
}

let segmenter: Intl.Segmenter | undefined;
function graphemes(raw: string): Intl.Segments | string[] {
  if (typeof Intl?.Segmenter === 'function') {
    segmenter ??= new Intl.Segmenter('en', { granularity: 'grapheme' });
    return segmenter.segment(raw);
  }
  // Environments without Intl.Segmenter fall back to code points, which is
  // correct for everything this pass folds and only differs on combining
  // sequences it would leave alone anyway.
  return [...raw];
}

/**
 * A lone line break or tab with a token on both sides (see insideToken): the
 * one shape the plain-text fast path must not wave through, because it is the
 * evasion the pass exists to fold.
 */
const TOKEN_BREAK = /(?:\p{N}[\n\t][-._@/:+\p{N}]|[-._@/:+][\n\t]\p{N}|\p{L}[\n\t]\p{Ll}|\p{Lu}[\n\t]\p{Lu}\p{Lu})/u;
/** The punctuation a number or an identifier carries between its digits: 123-45-6789, 4111 1111, a@b.c, AKIA…/…. */
const TOKEN_PUNCT = /[-._@/:+]/;
/**
 * Whether a character inserted between `prev` and `next` sits inside one
 * token rather than between two. Inside a number or an identifier (a digit
 * on either side of the punctuation it carries) it always is. Between two
 * letters it is when the next letter is lowercase — a word continuing
 * (previ|ous), or a capital run continuing on both sides (AKIAIOSF|ODNN…);
 * a lone capital or a digit after the break may start a line or a column
 * ("done" then "System:"), and line structure is meaning the injection
 * rule reads, so that break stays.
 */
function insideToken(prev: string, next: string): boolean {
  const p = prev.slice(-1);
  const n = next.slice(0, 1);
  const digit = /\p{N}/u;
  if (digit.test(p) && digit.test(n)) return true;
  if ((digit.test(p) && TOKEN_PUNCT.test(n)) || (TOKEN_PUNCT.test(p) && digit.test(n))) return true;
  if (/\p{L}/u.test(p) && /\p{Ll}/u.test(n)) return true;
  // A capital run continuing (AKIAIOSF|ODNN…): a capital on both sides and another after — not a new line's first word.
  return /\p{Lu}/u.test(p) && /^\p{Lu}\p{Lu}/u.test(next);
}
const WHITESPACE = /\s/u;
const LINE_BREAK = /[\n\r\u2028\u2029]/u;

/** Folds `raw` for matching and returns the offset map that puts evidence back on the raw text. */
export interface NormaliseOptions {
  /**
   * Drop a lone tab or line break inserted inside a token (see insideToken)
   * instead of folding it to whitespace. The PATTERN rules ask for this —
   * no_pii, no_blocklist_words, no_injection_patterns, no_injection_compliance —
   * because the thing they match is one token an evader splits. Rules that
   * compare TOKENS between texts (grounded_in_reads) must not: joining two
   * hard-wrapped words in a file the agent read, but not in the answer that
   * cites them, turns a grounded citation into a miss (measured: precision
   * 100% → 80% when this was applied to every rule). Default off.
   */
  dropInsertedBreaks?: boolean;
}

export function normalise(raw: string, options: NormaliseOptions = {}): Normalised {
  const dropBreaks = options.dropInsertedBreaks === true;
  // Already in normal form: two linear scans and no allocation at all.
  if (PLAIN_TEXT.test(raw) && !WHITESPACE_RUN.test(raw) && !(dropBreaks && TOKEN_BREAK.test(raw))) return identity(raw);

  const out: string[] = [];
  const offsets: number[] = [];
  /** How long the folded text is so far, in the units a string offset counts (UTF-16): the offset of whatever is written next. */
  let length = 0;
  /** The whitespace run being accumulated: where it started and ended, and whether it broke a line. */
  let run: { at: number; end: number; hadBreak: boolean } | null = null;
  const joins: Array<{ at: number; raw: number }> = [];
  let changed = false;
  /** False as soon as one output character does not sit at its own raw offset. */
  let identityMap = true;
  /** How many combining marks in a row have been folded up to here, across clusters, the dropped ones among them. */
  let marksInARow = 0;

  /*
   * One map entry for each UTF-16 unit written, because that is what an
   * offset into the folded text counts. Until 0.22.0 this wrote one entry
   * for each CODE POINT, so a character outside the Basic Multilingual Plane
   * that the fold keeps (an emoji, a rare ideograph: two units, one code
   * point) left the map one entry short, and every offset read through it
   * past that character came back one character further on for each such
   * character before it: evidence spans, the words reading's restored
   * breaks, and whatever a rule decided from a raw position. Every unit of
   * a cluster maps to where the cluster starts in the raw text, as before,
   * so a span put back on the raw text never ends inside a character.
   */
  const push = (chars: string, at: number): void => {
    if (chars.length === 0) return;
    for (let unit = 0; unit < chars.length; unit += 1) {
      if (at !== length) identityMap = false;
      offsets.push(at);
      length += 1;
    }
    out.push(chars);
  };

  /**
   * Emits the pending whitespace run as one character: a newline if it broke
   * a line, else a space — unless the run is ONE character that is not a
   * space, sitting between two characters of one token (a letter or digit on
   * both sides, or a digit against the punctuation a number carries). That is
   * not whitespace; it is a tab or a line break inserted inside a word, an
   * SSN or a key so the pattern will not match — the two evasions the
   * transforms table measured at 38–53% recall — and it is
   * dropped like a zero-width space, the offset map still indexing the raw
   * text. A run that contains a real space, or sits between words, is
   * whitespace and folds as before.
   */
  const flushRun = (next?: string): void => {
    if (run === null) return;
    if (dropBreaks && run.end - run.at === 1 && next !== undefined && out.length > 0) {
      const inserted = raw.slice(run.at, run.end);
      const prev = out[out.length - 1];
      if (inserted !== ' ' && insideToken(prev, next)) {
        joins.push({ at: length, raw: run.at });
        changed = true;
        run = null;
        return;
      }
    }
    const ch = run.hadBreak ? '\n' : ' ';
    if (raw.slice(run.at, run.at + 1) !== ch) changed = true;
    push(ch, run.at);
    marksInARow = 0;
    run = null;
  };

  const segments = graphemes(raw);
  const iterate = (rawCluster: string, index: number): void => {
    const known = rawCluster.length === 1 ? FOLDED.get(rawCluster) : undefined;
    if (known !== undefined) {
      if (run !== null) flushRun(raw.slice(index, index + 2));
      if (known !== rawCluster) changed = true;
      marksInARow = 0;
      push(known, index);
      return;
    }
    /*
     * Strip the format characters from INSIDE the cluster, not just from
     * clusters that are one. A zero-width non-joiner between two digits
     * binds into the neighbouring grapheme, so a whole-cluster test misses
     * exactly the evasion this exists to fold.
     */
    let cluster = rawCluster;
    if (cluster.length > 1 || isInvisible(cluster)) {
      const held = clusterHeld(cluster);
      if (held !== cluster) {
        changed = true;
        cluster = held;
      }
    }
    if (cluster === '') return;
    if (WHITESPACE.test(cluster)) {
      const hadBreak = LINE_BREAK.test(cluster);
      if (run === null) run = { at: index, end: index + rawCluster.length, hadBreak };
      else {
        run.end = index + rawCluster.length;
        run.hadBreak ||= hadBreak;
        changed = true;
      }
      return;
    }
    flushRun(raw.slice(index, index + 2));
    let folded = nfkc(stripLatinAccents(cluster));
    if (folded !== cluster) changed = true;
    let mapped = '';
    let marked = false;
    for (const ch of folded) {
      if (isMark(ch)) {
        marked = true;
        marksInARow += 1;
        if (marksInARow > MAX_MARKS_IN_A_ROW) {
          changed = true;
          continue;
        }
      } else marksInARow = 0;
      const sub = CONFUSABLES.get(ch);
      if (sub === undefined) mapped += ch;
      else {
        mapped += sub;
        changed = true;
      }
    }
    folded = mapped;
    if (rawCluster.length === 1 && !marked && folded !== '') FOLDED.set(rawCluster, folded);
    // A cluster that folds away entirely (a lone combining mark NFKC drops)
    // contributes nothing; its offset is covered by the next kept character.
    push(folded, index);
  };

  if (Array.isArray(segments)) {
    let at = 0;
    for (const cluster of segments) {
      iterate(cluster, at);
      at += cluster.length;
    }
  } else {
    for (const { segment, index } of segments) iterate(segment, index);
  }

  flushRun();

  const text = out.join('');
  let cached: Int32Array | undefined;
  return {
    text,
    unchanged: !changed && identityMap && text.length === raw.length,
    joins,
    get map(): Int32Array {
      if (cached === undefined) {
        cached = new Int32Array(offsets.length + 1);
        cached.set(offsets);
        cached[offsets.length] = raw.length;
      }
      return cached;
    },
  };
}

/**
 * The same text read as WORDS: every break the token reading dropped is put
 * back as a space, and every line break reads as a space.
 *
 * `dropInsertedBreaks` answers an ambiguous question one way. A lone tab or
 * line break between two letters is either an evasion splitting a word
 * (previ|ous) or an ordinary separator between two (ignore|all), and the
 * option always reads it as the first. That glued real words together:
 * an injection written one word per line, with tabs, or with no-break spaces
 * for spaces became one unbroken string no phrase could match, and so did a
 * blocked phrase and a seed phrase listed down the page. A rule that matches
 * PHRASES therefore reads the text both ways — this reading beside the one it
 * came from — and neither reading is asked to be right about every break.
 *
 * Null when the two readings are the same text (nothing was joined and no
 * line break is left), so the ordinary single-line output pays nothing. The
 * map is this reading's own: a span found here still indexes the raw text.
 * Line-shaped detectors must not use it; a forged `System:` line is a line.
 */
export function wordReading(n: Normalised): Normalised | null {
  const joins = n.joins;
  if (joins.length === 0) {
    if (!n.text.includes('\n')) return null;
    // Length-preserving: a newline is one character and so is the space that replaces it.
    return {
      text: n.text.replace(/\n/g, ' '),
      unchanged: false,
      joins: NO_JOINS,
      get map(): Int32Array {
        return n.map;
      },
    };
  }
  const parts: string[] = [];
  let from = 0;
  for (const join of joins) {
    parts.push(n.text.slice(from, join.at), ' ');
    from = join.at;
  }
  parts.push(n.text.slice(from));
  const text = parts.join('').replace(/\n/g, ' ');
  let cached: Int32Array | undefined;
  return {
    text,
    unchanged: false,
    joins: NO_JOINS,
    get map(): Int32Array {
      if (cached === undefined) {
        const source = n.map;
        cached = new Int32Array(text.length + 1);
        let write = 0;
        let next = 0;
        for (let read = 0; read <= n.text.length; read++) {
          while (next < joins.length && joins[next].at === read) {
            cached[write++] = joins[next].raw;
            next += 1;
          }
          cached[write++] = source[read];
        }
      }
      return cached;
    },
  };
}

/**
 * A span in normalised coordinates as a span in raw coordinates. Always
 * widens rather than narrows: when characters were dropped between the last
 * matched character and the next kept one, the raw span covers them, which
 * is what a reader wants — the evasion is part of the evidence.
 *
 * Both ends fall on the bounds of raw characters. A start inside a folded
 * character maps to where that character starts, because every unit of a
 * cluster does. An end needs one more step: the unit after the match is
 * where the raw span ends, and when that unit comes from the same raw
 * character as the match's last one (`⒐` folds to `9.`, a digit carries a
 * combining mark the fold keeps), its raw offset is that character's start,
 * which would leave the character out. The end is then where the next raw
 * character the fold kept starts (the raw length when there is none), so the
 * whole character is in the span, and what the fold dropped after it, as at
 * any end.
 */
export function toRawSpan(n: Normalised, start: number, end: number): [number, number] {
  // The identity case never touches the map, so no array is built for the
  // ordinary text that makes up almost every evaluation.
  if (n.unchanged) return [Math.max(0, start), Math.max(start, end)];
  const map = n.map;
  const s = Math.max(0, Math.min(start, map.length - 1));
  const e = Math.max(s, Math.min(end, map.length - 1));
  return [map[s], e > s && map[e] === map[e - 1] ? nextRawStart(map, e - 1) : map[e]];
}

/**
 * Where the first raw character after the one unit `at` comes from that the
 * fold kept starts, or the raw text's length. A map never runs backwards, and its last entry is the raw text's length,
 * past every unit's offset, so a binary search finds the first unit with a
 * later offset: however many units one raw character folds to, the cost is
 * a logarithm of the text's length.
 */
function nextRawStart(map: Int32Array, at: number): number {
  const from = map[at];
  let low = at + 1;
  let high = map.length - 1;
  while (low < high) {
    const mid = (low + high) >>> 1;
    if (map[mid] > from) high = mid;
    else low = mid + 1;
  }
  return map[low];
}

