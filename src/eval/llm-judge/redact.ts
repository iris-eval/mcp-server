/*
 * What the relevance judge keeps from its provider.
 *
 * The judge sends an evaluation's input and output to Anthropic or OpenAI.
 * Iris's own no_pii detector exists to say "this text leaks a secret", so
 * sending that secret to a third party in the same breath would be the leak
 * the product warns about. Before a judge call, every span no_pii would flag
 * in either text — PII and credentials, including values hidden in a base64
 * run — is replaced by a marker. The spans are text/private-spans.ts's,
 * read with scanPii from rules/safety.ts, the one no_pii itself reads: no
 * second list of patterns to drift from the first.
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

/** Redact both texts with one numbering, so a value that appears in both carries one marker. */
export function redactForJudge(input: string, output: string): RedactedPair {
  const numbering = new Map<string, number>();
  const nextByLabel = new Map<string, number>();
  const replaced: Record<string, number> = {};
  const unread: Array<'input' | 'output'> = [];

  const redact = (text: string, which: 'input' | 'output'): string => {
    // What no_pii flags is what is kept from the provider, read as no_pii reads the text (text/private-spans.ts).
    const { spans, readWhole } = privateSpansIn(text);
    if (!readWhole) unread.push(which);
    if (spans.length === 0) return text;
    let out = '';
    let at = 0;
    for (const { start, end, label } of spans) {
      const value = text.slice(start, end);
      const key = `${label}\u0000${value}`;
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

  return { input: redact(input, 'input'), output: redact(output, 'output'), replaced, unread };
}
