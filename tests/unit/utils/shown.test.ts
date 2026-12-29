/*
 * Text read from a file, as a command prints it (src/utils/shown.ts): a name
 * in a database file is whatever its writer chose, and the terminal is where
 * the person reads Iris's own sentence.
 */
import { describe, expect, it } from 'vitest';
import { said, SAID_MOST, shown, shownList, SHOWN_LIST_MOST, SHOWN_MOST } from '../../../src/utils/shown.js';

describe('text read from a file, as a sentence prints it', () => {
  it('a plain name, id, release or path is printed as it is', () => {
    for (const plain of ['traces', '003-eval-passed-index', '0.26.0-rc.1+build.5', 'local', 'idx_traces_tenant_timestamp', 'a/b:c@d#e=f', 'x', '0']) expect(shown(plain)).toBe(plain);
  });

  it('anything else is printed in quotes, so where the text of the file starts and ends is on the page', () => {
    expect(shown('')).toBe('""');
    expect(shown(' ')).toBe('" "');
    expect(shown('my table')).toBe('"my table"');
    expect(shown('notes (3 rows)')).toBe('"notes (3 rows)"');
    expect(shown('x. A restore copies')).toBe('"x. A restore copies"');
    expect(shown('日本語')).toBe('"日本語"');
    expect(shown('é')).toBe('"é"');
    expect(shown('a,b')).toBe('"a,b"');
    // A quote or a backslash inside cannot close the quotes, or pass for a code this wrote.
    expect(shown('a"b')).toBe('"a\\"b"');
    expect(shown('say "done". Iris')).toBe('"say \\"done\\". Iris"');
    expect(shown('\\x1b')).toBe('"\\\\x1b"');
    expect(shown('"')).toBe('"\\""');
  });

  it('every character a terminal acts on, hides or reorders is printed as its code', () => {
    expect(shown('a\x1b[2K\rb')).toBe('"a\\x1b[2K\\x0db"');
    expect(shown('line\nbreak\ttab\0nul')).toBe('"line\\x0abreak\\x09tab\\x00nul"');
    expect(shown('\x7f\x85\x9b')).toBe('"\\x7f\\x85\\x9b"');
    // A right-to-left override, a zero-width space and joiner, a byte-order mark, a line and a paragraph separator, a soft hyphen.
    expect(shown('a\u202eb\u200bc\u200dd\ufeffe\u2028f\u2029g\u00adh')).toBe('"a\\u{202e}b\\u{200b}c\\u{200d}d\\u{feff}e\\u{2028}f\\u{2029}g\\xadh"');
    // Half of a pair on its own, a private-use character, a code point no character has, a tag character.
    expect(shown('a\ud800b')).toBe('"a\\u{d800}b"');
    expect(shown('\ue000\u0378\u{e0041}')).toBe('"\\u{e000}\\u{378}\\u{e0041}"');
    // Whatever the text, what is printed holds none of them: every character below U+3000, sixty at a time.
    const every = Array.from({ length: 0x3000 }, (_, i) => String.fromCodePoint(i)).join('');
    for (let at = 0; at < every.length; at += 60) expect(shown(every.slice(at, at + 60))).not.toMatch(/[\p{C}\p{Zl}\p{Zp}]/u);
  });

  it('a long text is cut at the most a sentence carries, and says how long it was', () => {
    expect(SHOWN_MOST).toBe(80);
    expect(shown('a'.repeat(80))).toBe('a'.repeat(80));
    expect(shown('a'.repeat(81))).toBe(`"${'a'.repeat(80)}"… (81 characters)`);
    expect(shown('a'.repeat(200_000))).toBe(`"${'a'.repeat(80)}"… (200,000 characters)`);
    // Counted in characters, so a cut never leaves half of one.
    expect(shown('𝄞'.repeat(80))).toBe(`"${'𝄞'.repeat(80)}"`);
    expect(shown('𝄞'.repeat(81))).toBe(`"${'𝄞'.repeat(80)}"… (81 characters)`);
    expect(shown('ab\ncd', 3)).toBe('"ab\\x0a"… (5 characters)');
    expect(shown('abc', 3)).toBe('abc');
    expect(shown('abcd', 3)).toBe('"abc"… (4 characters)');
  });

  it('a list names its first ten and counts the rest', () => {
    expect(SHOWN_LIST_MOST).toBe(10);
    const items = (n: number) => Array.from({ length: n }, (_, i) => `i${i}`);
    expect(shownList([])).toBe('');
    expect(shownList(items(1))).toBe('i0');
    expect(shownList(items(10))).toBe(items(10).join(', '));
    expect(shownList(items(11))).toBe(`${items(10).join(', ')} and 1 more`);
    expect(shownList(items(4096))).toBe(`${items(10).join(', ')} and 4,086 more`);
    expect(shownList(items(5), 2)).toBe('i0, i1 and 3 more');
  });

  it('what another program said of a failure is carried as a text from a file is: in quotes, each character a terminal would act on as its code, and cut at 400 characters', () => {
    expect(SAID_MOST).toBe(400);
    expect(said(new Error('database disk image is malformed'))).toBe('"database disk image is malformed"');
    expect(said(new Error('malformed database schema (seen\x1b[2J\x07\rover)'))).toBe('"malformed database schema (seen\\x1b[2J\\x07\\x0dover)"');
    // Words that would read as the end of Iris's sentence stay inside the quotes.
    expect(said(new Error('it said "done"). Nothing was changed.'))).toBe('"it said \\"done\\"). Nothing was changed."');
    expect(said('not an error')).toBe('"not an error"');
    expect(said(new Error('SQLITE_BUSY'))).toBe('SQLITE_BUSY');
    expect(said(new Error('a '.repeat(200)))).toBe(`"${'a '.repeat(200)}"`);
    expect(said(new Error('a '.repeat(250)))).toBe(`"${'a '.repeat(200)}"… (500 characters)`);
  });
});
