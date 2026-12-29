/*
 * Reading a fenced answer in a test.
 *
 * An answer marks what Iris did not write: each quote stands inside
 * `<untrusted_label id="…">` tags, on lines of its own (src/tools/untrusted.ts).
 * A test that holds a sentence to its words reads it with the tags taken
 * out, and one that holds a quote to its place reads the quotes.
 */

const QUOTE = /<untrusted_([A-Za-z0-9_]+) id="([0-9a-f]+)">\n([\s\S]*?)\n<\/untrusted_\1 id="\2">/g;

/** A fenced text with the tags taken out: the words as they read, with each quote in its place. */
export function unfenced(text: string): string {
  return text.replace(QUOTE, '$3');
}

/** A value with the tags taken out of every string in it. */
export function unfencedAll<T>(value: T): T {
  if (typeof value === 'string') return unfenced(value) as T;
  if (Array.isArray(value)) return value.map(unfencedAll) as T;
  if (value !== null && typeof value === 'object') return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, unfencedAll(v)])) as T;
  return value;
}

/** What stands inside the fence in a text, in order: each quote and the label it carries. */
export function quotesIn(text: string): Array<{ label: string; text: string }> {
  return [...text.matchAll(QUOTE)].map((m) => ({ label: m[1], text: m[3] }));
}
