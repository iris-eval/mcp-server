/*
 * What a judge keeps from its provider.
 *
 * The relevance judge sends an evaluation's input and output to Anthropic
 * or OpenAI; evaluate_with_llm_judge sends the output it judges with the
 * input, expected answer or source material its template reads; and
 * verify_citations sends each claim with the page it cites. Every one of
 * them redacts first, with this module, and none of them sends a text this
 * module could not read whole (`unread`).
 * Iris's own no_pii detector exists to say "this text leaks a secret", so
 * sending that secret to a third party in the same breath would be the leak
 * the product warns about. Before a judge call, every span no_pii would flag
 * in either text — PII and credentials, including values hidden in a base64
 * run — is replaced by a marker. The spans are text/private-spans.ts's,
 * read with scanPii from rules/safety.ts, the one no_pii itself reads: no
 * second list of patterns to drift from the first. It is read with
 * everyReading, so every value any of its readings holds is cut.
 *
 * Markers are numbered per distinct value, and the numbering is shared by
 * the input and the output: an answer that repeats the email address the
 * ask gave carries the same marker the ask does, so the judge can still see
 * that the answer is about what was asked. Relevance is a question about
 * subject, not about the digits of a card number, which is why redaction is
 * the default rather than an option (docs/llm-as-judge.md has the reasoning
 * and the opt-out).
 *
 * The email exemption no_pii applies (an address the input supplied is not
 * a leak when the output repeats it) is deliberately NOT applied here: that
 * exemption is about the agent's verdict, while this is about what leaves
 * the machine, and an address is personal data either way.
 */
import { privateSpansIn } from '../text/private-spans.js';
import { piiKindSaid } from '../rules/safety.js';
import { asSaid } from '../text/sentence.js';

export interface RedactedTexts<K extends string> {
  /** Each text by its name, redacted. */
  texts: Record<K, string>;
  /** Values replaced, counted per detector label across every text; empty when nothing was. */
  replaced: Record<string, number>;
  /**
   * The texts no_pii could not read whole, by name, in the order given:
   * their JSON escapes write characters more levels deep than it decodes
   * (text/escapes.ts), so a value in them may stand as written. Empty when
   * every text was read whole. No judge sends a text named here: the
   * relevance judge withholds the evaluation (relevance-judge.ts),
   * evaluate_with_llm_judge refuses the call (evaluator.ts), and
   * verify_citations does not send the citation (citation-verify/verifier.ts).
   */
  unread: K[];
}

export interface RedactedPair {
  input: string;
  output: string;
  /** Values replaced, counted per detector label across both texts; empty when nothing was. */
  replaced: Record<string, number>;
  /**
   * The texts no_pii could not read whole, as it reads them: their JSON
   * escapes write characters more levels deep than it decodes
   * (text/escapes.ts), so a value in them may stand as written. Empty when
   * both were read whole. The judge sends neither text when this is not
   * empty (relevance-judge.ts).
   */
  unread: Array<'input' | 'output'>;
}

/** The marker text for one redacted value. Exported so the judge's prompt and the tests name it once. */
export function redactionMarker(label: string, n: number): string {
  return `[REDACTED:${label}#${n}]`;
}

/**
 * Redact any number of texts with one numbering, in the order given, so a
 * value that appears in more than one carries one marker in each: an
 * answer that repeats the expected answer's account number, or a claim that
 * quotes its source's address, can still be compared with it.
 */
export function redactTextsForJudge<K extends string>(texts: Readonly<Record<K, string>>): RedactedTexts<K> {
  const numbering = new Map<string, number>();
  const nextByLabel = new Map<string, number>();
  const replaced: Record<string, number> = {};
  const unread: K[] = [];

  const redact = (text: string, which: K): string => {
    // What no_pii flags is what is kept from the provider, read as no_pii reads the text (text/private-spans.ts).
    const { spans, readWhole } = privateSpansIn(text);
    if (!readWhole) unread.push(which);
    if (spans.length === 0) return text;
    let out = '';
    let at = 0;
    for (const { start, end, label, key: found } of spans) {
      // The value as the reading that found it reads it (PiiSpan.key, markerKey in rules/safety.ts); the text as written where no reading keyed it.
      // Numbered by the label as well: a merged span's label is its earliest part's, so one set of values can stand under two labels, and the number is drawn from that label's count.
      const key = `${label}\u0002${found ?? `${label}\u0000${text.slice(start, end)}`}`;
      let n = numbering.get(key);
      if (n === undefined) {
        n = (nextByLabel.get(label) ?? 0) + 1;
        nextByLabel.set(label, n);
        numbering.set(key, n);
      }
      replaced[label] = (replaced[label] ?? 0) + 1;
      out += text.slice(at, start) + redactionMarker(label, n);
      at = end;
    }
    return out + text.slice(at);
  };

  const out = {} as Record<K, string>;
  for (const key of Object.keys(texts) as K[]) out[key] = redact(texts[key], key);
  // The counts are keyed by the kind of value, a name from no_pii's own table: Iris's word, said in the answer that carries the counts (text/sentence.ts).
  for (const kind of Object.keys(replaced)) asSaid(piiKindSaid(kind));
  return { texts: out, replaced, unread };
}

/** Redact both texts with one numbering, so a value that appears in both carries one marker. */
export function redactForJudge(input: string, output: string): RedactedPair {
  const { texts, replaced, unread } = redactTextsForJudge({ input, output });
  return { input: texts.input, output: texts.output, replaced, unread };
}
