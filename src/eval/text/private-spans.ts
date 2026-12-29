/*
 * The spans no_pii would flag in a text: personal data and credentials,
 * values hidden in a base64 run included.
 *
 * A text is read as no_pii reads it: as sent; by its labelled reading where
 * it is structured, so a date of birth is recognised by its label and a
 * secret by the name it is assigned to; and with its JSON escapes decoded,
 * so a value written `123\u002d45\u002d6789` is found whole. Each finding is
 * mapped back onto the text as sent. The detector is scanPii from
 * rules/safety.ts, the one no_pii itself reads, so there is no second list
 * of patterns to drift from the first. It is read with everyReading, so
 * every value any of its readings holds is found.
 *
 * Two readers: the judges, which keep these values from their provider
 * (llm-judge/redact.ts: the relevance judge, evaluate_with_llm_judge and
 * verify_citations), and the words of a failed verdict, which
 * go wherever the verdict goes and mark them in what they quote
 * (eval/next-step.ts, 0.26.0).
 *
 * No exemption is applied: no_pii lets an output repeat an email address the
 * input supplied, a judgement about the agent's verdict, while a reader of
 * these spans is asking what a text carries, and an address is personal data
 * either way.
 */
import { scanPii, type PiiSpan } from '../rules/safety.js';
import { readStructured, spanInOutput } from './structured.js';
import { decodedReading } from './escapes.js';

export interface PrivateSpans {
  /** Where each value is, as offsets into the text as sent, merged where two overlap, earliest first. */
  spans: PiiSpan[];
  /**
   * False where the text's JSON escapes write characters more levels deep
   * than no_pii decodes (text/escapes.ts): a value in it may stand as written,
   * and a reader that must not pass one on does not pass the text on.
   */
  readWhole: boolean;
}

/**
 * Overlapping findings merged into one span, earliest start first. Two
 * patterns can claim one value (a key inside a `password=` assignment), and
 * splicing both would corrupt the text between their ends. A merged span's
 * key is the set of its parts' keys (PiiSpan.key), gathered as the parts
 * are and written once: one value found by several readings is one key, and
 * a span that joins two values shares a marker with neither alone. A part
 * with no key leaves the merged span with none, so the redaction keys it by
 * its text as written.
 */
export function mergeSpans(spans: readonly PiiSpan[]): PiiSpan[] {
  const sorted = [...spans].filter((s) => s.end > s.start).sort((a, b) => a.start - b.start || b.end - a.end);
  const merged: PiiSpan[] = [];
  // Each merged span's parts' keys, or null once a part has none.
  const keys: (Set<string> | null)[] = [];
  for (const s of sorted) {
    const last = merged[merged.length - 1];
    if (last && s.start < last.end) {
      if (s.end > last.end) last.end = s.end;
      const parts = keys[keys.length - 1];
      if (parts !== null) {
        if (s.key === undefined) keys[keys.length - 1] = null;
        else parts.add(s.key);
      }
      continue;
    }
    merged.push({ ...s });
    keys.push(s.key === undefined ? null : new Set([s.key]));
  }
  merged.forEach((span, i) => {
    const parts = keys[i];
    if (parts === null) delete span.key;
    // One part keeps its key (a label, a NUL and the value); a set of parts is written as a JSON array, which no such key is.
    else if (parts.size > 1) span.key = JSON.stringify([...parts].sort());
  });
  return merged;
}

/** The values no_pii would flag in `text`, read as no_pii reads it. */
export function privateSpansIn(text: string): PrivateSpans {
  const found = [...scanPii(text, { limit: Infinity, everyReading: true }).spans];
  const structured = readStructured(text);
  if (structured !== null) {
    for (const s of scanPii(structured.labelled.text, { limit: Infinity, everyReading: true }).spans) found.push({ ...s, ...spanInOutput(structured.labelled, s.start, s.end) });
  }
  const asSent = decodedReading(text, 'anywhere');
  const labelled = structured === null ? null : decodedReading(structured.labelled, 'anywhere');
  for (const decoded of [asSent.view, labelled?.view ?? null]) {
    if (decoded === null) continue;
    for (const s of scanPii(decoded.text, { limit: Infinity, everyReading: true }).spans) found.push({ ...s, ...spanInOutput(decoded, s.start, s.end) });
  }
  // no_pii reads a structured text by its labelled reading, which decodes one level more than the text as sent: that reading says whether the text was read whole.
  return { spans: mergeSpans(found), readWhole: !(labelled ?? asSent).deeper };
}
