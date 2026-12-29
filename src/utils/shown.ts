/*
 * Text read from a file, as it is safe to print (0.26.0).
 *
 * A name in a database file is whatever its writer chose: a table can be
 * named with an escape sequence that clears the line a terminal is writing
 * and writes another, a line break, or two hundred thousand characters. A
 * command that prints such a name would let the file choose what the person
 * reads in place of the command's own sentence. So text that came from a
 * file is printed through this:
 *
 *   - a plain name, id or release (letters, digits and `_ . : / @ + # = -`)
 *     is printed as it is;
 *   - anything else is printed inside double quotes, so where the file's
 *     text starts and ends is on the page: a name with a space in it, an
 *     empty one, or one that reads like words of the command's own;
 *   - inside the quotes, every character that is not printed as itself (a
 *     control or format character, a line or paragraph separator, an
 *     unpaired surrogate, a private-use or unassigned code point) is shown
 *     as its code, and a quote or a backslash is written with a backslash
 *     before it, so the text cannot close its own quotes;
 *   - the text is cut at a length a sentence can carry, and says how long
 *     it was.
 */

/** The most characters of a name or an id a sentence shows. */
export const SHOWN_MOST = 80;

const PLAIN = /^[A-Za-z0-9_.:/@+#=-]+$/;
const NOT_PRINTED = /[\p{C}\p{Zl}\p{Zp}"\\]/gu;

/** `text` as a sentence can carry it: as it is when it is a plain name, else in quotes, with each character a terminal would act on, hide or reorder shown as its code (`\x1b`, `\u{202e}`), cut at `most` characters with `…` and how long it was. */
export function shown(text: string, most: number = SHOWN_MOST): string {
  // Where the first `most` characters end, and how many there are, counted without a copy: the text may be as long as the file allows.
  let total = 0;
  let headEnd = text.length;
  for (let i = 0; i < text.length; total += 1) {
    if (total === most) headEnd = i;
    i += text.codePointAt(i)! > 0xffff ? 2 : 1;
  }
  const cut = total > most;
  const head = cut ? text.slice(0, headEnd) : text;
  if (!cut && PLAIN.test(head)) return head;
  const safe = head.replace(NOT_PRINTED, (c) => {
    if (c === '"' || c === '\\') return `\\${c}`;
    const code = c.codePointAt(0)!;
    return code <= 0xff ? `\\x${code.toString(16).padStart(2, '0')}` : `\\u{${code.toString(16)}}`;
  });
  return cut ? `"${safe}"… (${total.toLocaleString('en-US')} characters)` : `"${safe}"`;
}

/** The most characters of what another program said of a failure that a sentence carries: room for the whole of what SQLite or the system says of one. */
export const SAID_MOST = 400;

/**
 * What another program said of a failure (SQLite, the system), as a sentence of Iris's carries it. Its words are not Iris's, and they
 * can hold a name read from a file: SQLite names the thing it could not read. So they are carried as any text from a file is
 * (shown): in quotes, with each character a terminal would act on written as its code.
 */
export function said(err: unknown): string {
  return shown(err instanceof Error ? err.message : String(err), SAID_MOST);
}

/** The most items of a list read from a file that a sentence names one by one. */
export const SHOWN_LIST_MOST = 10;

/** Items already made safe to print, as a sentence lists them: the first `most` by name and the rest by their count, so a file does not choose how long the sentence is. */
export function shownList(items: readonly string[], most: number = SHOWN_LIST_MOST): string {
  if (items.length <= most) return items.join(', ');
  return `${items.slice(0, most).join(', ')} and ${(items.length - most).toLocaleString('en-US')} more`;
}
