/*
 * A sentence Iris writes, and the words of a run it quotes.
 *
 * The verdict's words, its next steps and its interpretations are sentences
 * Iris addresses to whoever reads the answer: a person on the dashboard, or
 * the agent that called the tool. They quote the run they are about (what
 * the reply said, what a tool failed with, the name of a step), and a run's
 * words are written by whoever wrote the run. So a sentence keeps the two
 * apart for as long as it exists: its own words are strings, and each thing
 * it quotes is a Quote that says where the text came from.
 *
 * A sentence is written with `say`, as a template. Its own words are the
 * ones written in the template. What may stand between them:
 *
 *   - a number;
 *   - a Quote (`quoted`, `named`, `bare`): text a run chose;
 *   - another Sentence, which is how a choice of words is written
 *     (`${one ? say`its fires are` : say`their fires are`}`);
 *   - `own(text)`: a string that is Iris's and is not written at the place it
 *     is used, such as a line from a table of its words or a URL it built.
 *     `ownWords(list, label)` declares a whole table of them once, beside the
 *     table: a string on the list is Iris's word, and any other is a quote.
 *
 * A string is refused, a literal as much as any other: the compiler knows a
 * value's type and not where the value came from, and a field typed as one
 * of three words is, on a row read back from a database, whatever the row
 * holds. So text read from a trace, a stored row or a caller's argument
 * reaches a sentence as a Quote or not at all, and the same is checked when
 * the sentence is built: a value that is not one of the four is taken as a
 * quote. `own` and `ownWords` are the ones to read in review: each use is a
 * claim that no run chose the text (tests/unit/eval/sentence.test.ts lists
 * them).
 *
 * A Sentence and an Own are made in this file and nowhere else: `say`, `own`
 * and the helpers below hold the key their constructors ask for, and the key
 * is not exported. So there is no second way to write one. A Sentence built
 * without the key has no words of its own (every part of it is a quote), and
 * an Own built without it is not one.
 *
 * A sentence is read in two ways. `String(sentence)` is how a person reads
 * it, each quote in the marks of its style. An answer to an agent renders
 * each quote through the response's fence instead (tools/untrusted.ts), so
 * the run's words stand inside the tag that marks them as data wherever they
 * are in the sentence.
 *
 * A field carries a sentence as a string, and the sentence is kept for the
 * answer being made (`asSaid`, and `said` for one written in place): an
 * answer to an agent is made inside `answering`, which holds every sentence
 * Iris said in its making, by the string each reads as. The answer's fence
 * looks each of its strings up there. One it finds has its quotes fenced
 * where they stand; one it does not find (a string read from a stored row,
 * one a worker thread wrote, one said while another answer was made) is
 * fenced whole. So a missing record costs precision and never the fence.
 *
 * The record is kept by what a sentence reads as, so a copy of the object
 * that carries it, a trip through JSON or a read back from the store inside
 * the same answer all keep it. It also means a string that is, character for
 * character, a sentence Iris said in this answer is read as that sentence
 * wherever it stands. What is left outside the fence is then that sentence's
 * own words, which Iris wrote; a run can repeat a sentence of Iris's, and
 * cannot add a word to one.
 */
import { AsyncLocalStorage } from 'node:async_hooks';

/** How a quote reads to a person: in quotation marks, in code marks, or with no marks. */
export type QuoteStyle = 'said' | 'name' | 'bare';

/** A fence tag's name is written by the source, in these letters; anything else is called `text`. */
const LABEL = /^[a-z][a-z_]{0,31}$/;

/** Text a run chose, standing in a sentence Iris wrote. `label` names where it came from and becomes the fence's tag (`untrusted_<label>`). */
export class Quote {
  readonly label: string;
  readonly text: string;
  constructor(
    label: string,
    text: string,
    readonly style: QuoteStyle,
  ) {
    this.label = typeof label === 'string' && LABEL.test(label) ? label : 'text';
    // A field typed as a string is, on a stored row, whatever the row holds.
    this.text = typeof text === 'string' ? text : String(text);
  }
}

/** What a run said, in quotation marks: a sentence of the reply, a tool's words. */
export const quoted = (label: string, text: string): Quote => new Quote(label, text, 'said');

/** A name a run chose, in code marks: a tool, a text the reply cites. */
export const named = (label: string, text: string): Quote => new Quote(label, text, 'name');

/** Text of a run that stands in the sentence with no marks of its own: a rule's id, an id in a URL. */
export const bare = (label: string, text: string): Quote => new Quote(label, text, 'bare');

/** A quote as a person reads it. */
export function plainQuote(q: Quote): string {
  if (q.style === 'said') return `"${q.text}"`;
  if (q.style === 'name') return `\`${q.text}\``;
  return q.text;
}

/** Held by this file alone: what the constructors of Own and Sentence ask for. */
const HERE: unique symbol = Symbol('made in eval/text/sentence.ts');

/** A string that is Iris's own and is not written where it is used: see `own`. */
export class Own {
  /** False for one that was not made by `own`: `say` reads it as a quote. */
  readonly made: boolean;
  constructor(
    key: typeof HERE,
    readonly text: string,
  ) {
    this.made = key === HERE;
  }
}

/**
 * Says a string is Iris's own words: a line from a table in the source, a
 * URL built from its configuration. Never text a run, a stored row or a
 * caller chose; that is a Quote.
 */
export const own = (text: string): Own => new Own(HERE, text);

type Part = string | Quote;

export class Sentence {
  private readonly parts: readonly Part[];

  constructor(key: typeof HERE, parts: readonly Part[]) {
    if (key === HERE) {
      this.parts = parts;
      return;
    }
    // Made anywhere else, it has no words of its own: whatever it was given, in either place, stands as quotes.
    const given: unknown[] = [key as unknown, parts as unknown].flat();
    this.parts = given.filter((p) => p !== undefined && typeof p !== 'symbol').map((p) => (p instanceof Quote ? p : new Quote('text', String(p), 'bare')));
  }

  /** The sentence with each quote as `quote` writes it. */
  render(quote: (q: Quote) => string): string {
    let out = '';
    for (const p of this.parts) out += typeof p === 'string' ? p : quote(p);
    return out;
  }

  /** As a person reads it. */
  toString(): string {
    return this.render(plainQuote);
  }

  /** Whether it says nothing. */
  get empty(): boolean {
    return this.parts.every((p) => typeof p === 'string' && p === '');
  }

  /** The parts, for a sentence that takes this one in. */
  get pieces(): readonly Part[] {
    return this.parts;
  }

  /** How many of its characters are words of its own. */
  get ownLength(): number {
    let n = 0;
    for (const p of this.parts) if (typeof p === 'string') n += p.length;
    return n;
  }

  /**
   * The sentence without the full stops it ends in, for one that is taken
   * into another before a full stop. It reads as the string does with its
   * closing stops cut: a quote that stands in marks ends in its mark, and
   * one with no marks loses its own closing stops.
   */
  withoutClosingStops(): Sentence {
    const parts = [...this.parts];
    while (parts.length > 0) {
      const last = parts[parts.length - 1];
      if (typeof last !== 'string' && last.style !== 'bare') break;
      const text = typeof last === 'string' ? last : last.text;
      let end = text.length;
      while (end > 0 && text.charCodeAt(end - 1) === 0x2e) end -= 1;
      if (end === text.length) break;
      if (end > 0) {
        parts[parts.length - 1] = typeof last === 'string' ? text.slice(0, end) : new Quote(last.label, text.slice(0, end), last.style);
        break;
      }
      parts.pop();
    }
    return new Sentence(HERE, parts);
  }

  /** The sentence with its first letter a capital, where it opens with words of its own; one that opens with a quote is as it is. */
  capitalised(): Sentence {
    const [head, ...rest] = this.parts;
    return typeof head === 'string' && head !== '' ? new Sentence(HERE, [head[0].toUpperCase() + head.slice(1), ...rest]) : this;
  }
}

/**
 * A closed list of Iris's own words that are not written where they are used:
 * the names of the kinds a rule detects, the names of its signals. Declared
 * once, beside the table that holds them, and never from text a run, a stored
 * row or a caller chose. What it gives takes a string into a sentence: as
 * Iris's own word where it is on the list, and as a quote under `label`
 * where it is not. Each declaration is read in review as `own` is
 * (tests/unit/eval/sentence.test.ts counts them).
 */
export function ownWords(list: readonly string[], label: string): (text: string) => Sentence {
  const words = new Set(list.filter((w) => typeof w === 'string'));
  return (text) => (typeof text === 'string' && words.has(text) ? new Sentence(HERE, [text]) : new Sentence(HERE, [new Quote(label, text, 'bare')]));
}

/** What may stand in a sentence between the words written in it. */
export type Word = Sentence | Quote | Own | number;

/** A sentence, written as a template. See the head of this file for what it takes. */
export function say(strings: TemplateStringsArray, ...values: Word[]): Sentence {
  const parts: Part[] = [];
  const text = (s: string): void => {
    if (s === '') return;
    const last = parts[parts.length - 1];
    if (typeof last === 'string') parts[parts.length - 1] = last + s;
    else parts.push(s);
  };
  strings.forEach((s, i) => {
    text(s);
    if (i >= values.length) return;
    const v: unknown = values[i];
    if (v instanceof Sentence) {
      for (const p of v.pieces) {
        if (typeof p === 'string') text(p);
        else parts.push(p);
      }
    } else if (v instanceof Quote) parts.push(v);
    else if (v instanceof Own && v.made === true && typeof v.text === 'string') text(v.text);
    else if (typeof v === 'number') text(String(v));
    // Not one of the four: a value whose type said it was, and that is not. It stands as a quote.
    else parts.push(new Quote('text', String(v), 'bare'));
  });
  return new Sentence(HERE, parts);
}

/** The ending of a plural: nothing for one, `s` otherwise. */
export const plural = (n: number): Sentence => (n === 1 ? say`` : say`s`);

/**
 * A number written to a fixed count of decimals (`0.8`, `1.0`). A value that
 * is not a number is refused, as `toFixed` refuses it: a rule handed a cost
 * that is text fails while it judges, and its row says it gave no answer
 * (eval/engine.ts), where a comparison of text with a ceiling would have
 * answered.
 */
export function fixed(n: number, digits: number): Sentence {
  if (typeof n !== 'number') throw new TypeError(`a number is written here, and this value is ${n === null ? 'null' : typeof n}`);
  return new Sentence(HERE, [n.toFixed(digits)]);
}

/** A whole number with its thousands grouped (`150,000`). */
export const grouped = (n: number): Sentence => (typeof n === 'number' ? new Sentence(HERE, [n.toLocaleString('en-US')]) : say`${n}`);

/**
 * Pieces of one text, listed: the words Iris took from an ask, the places a
 * reply cites, the keywords a rule was given. One alone is the quote it would
 * be anywhere. Several are one quote, with `between` between them: a text cut
 * into its words is still that text, so the list stands inside one fence
 * however plain each piece is.
 */
export function pieces(label: string, texts: readonly string[], between: ', ' | '; ' = ', ', style: QuoteStyle = 'bare'): Sentence {
  if (texts.length === 0) return say``;
  if (texts.length === 1) return say`${new Quote(label, texts[0], style)}`;
  return say`${new Quote(label, texts.map((text) => plainQuote(new Quote(label, text, style))).join(between), 'bare')}`;
}

/** What stands between the sentences of a list. */
const BETWEEN = [', ', '; ', ' and ', ' or ', ' ', '. '] as const;
export type Between = (typeof BETWEEN)[number];

/** Sentences one after another, with `between` between each two: one of the marks above, or words of its own as a sentence. */
export function joined(items: readonly Sentence[], between: Between | Sentence): Sentence {
  const mark: readonly Part[] = between instanceof Sentence ? between.pieces : BETWEEN.includes(between) ? [between] : [new Quote('text', String(between), 'bare')];
  const parts: Part[] = [];
  items.forEach((item, i) => {
    if (i > 0) parts.push(...mark);
    parts.push(...item.pieces);
  });
  return say`${new Sentence(HERE, parts)}`;
}

/*
 * The sentences Iris said in the making of one answer, each under the string
 * it reads as. Held for the answer and no longer: nothing is serialized, a
 * stored row cannot bring one, and what one answer said is not known to the
 * next.
 */
const ANSWER = new AsyncLocalStorage<Map<string, Sentence>>();

/**
 * The most sentences one answer keeps. An answer carries far fewer; a call
 * that scores a whole run says more than that on its way, and the ones said
 * first are let go, so the answer's own sentences, said last, are kept.
 */
const KEPT = 8192;

/** Runs `work` as the making of one answer: the sentences said during it are kept for that answer's fence. Inside another answer's making, it is part of that one. */
export function answering<T>(work: () => T): T {
  return ANSWER.getStore() !== undefined ? work() : ANSWER.run(new Map(), work);
}

/** A sentence as the string a field carries, kept for the answer being made. Outside the making of an answer it is the string alone. */
export function asSaid(sentence: Sentence): string {
  const text = sentence.toString();
  const kept = ANSWER.getStore();
  if (kept === undefined || sentence.empty) return text;
  const held = kept.get(text);
  // Of two sentences that read the same, the one with fewer words of its own is kept: the one that quotes more. Said again, it is among the last said.
  kept.delete(text);
  kept.set(text, held !== undefined && held.ownLength <= sentence.ownLength ? held : sentence);
  if (kept.size > KEPT) kept.delete(kept.keys().next().value as string);
  return text;
}

/** A sentence written in place, as the string a field carries: `say`, then `asSaid`. */
export const said = (strings: TemplateStringsArray, ...values: Word[]): string => asSaid(say(strings, ...values));

/** The sentence Iris said, in the making of this answer, that reads exactly as `text`. */
export const sentenceSaid = (text: string): Sentence | undefined => ANSWER.getStore()?.get(text);

/**
 * A string taken into a sentence: the sentence it was said as in the making
 * of this answer, and otherwise a quote under `label`. For a part of a
 * finding that reached its writer as a string (a reason a comparison gave, a
 * skip another rule wrote).
 */
export const saidOr = (label: string, text: string): Sentence => sentenceSaid(text) ?? say`${bare(label, text)}`;
