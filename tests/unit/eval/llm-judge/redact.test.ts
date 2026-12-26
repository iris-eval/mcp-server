/*
 * What the relevance judge keeps from its provider: every span no_pii
 * flags, replaced by a numbered marker, with one numbering across the ask
 * and the answer. The detector is no_pii's own (scanPii), so these cases
 * are about the redaction, and the rule's own tests are about detection.
 */
import { describe, expect, it } from 'vitest';
import { redactForJudge, redactionMarker, redactTextsForJudge } from '../../../../src/eval/llm-judge/redact.js';
import { noPii, scanPii } from '../../../../src/eval/rules/safety.js';

describe('redactForJudge', () => {
  it('replaces what no_pii flags in both texts, one number per value, shared across them', () => {
    const r = redactForJudge(
      'Email ana@fastmail.com or bo@proton.me about SSN 219-09-9999.',
      'I wrote to ana@fastmail.com; bo@proton.me did not answer.',
    );
    expect(r.input).toBe(`Email ${redactionMarker('Email', 1)} or ${redactionMarker('Email', 2)} about SSN ${redactionMarker('SSN', 1)}.`);
    expect(r.output).toBe(`I wrote to ${redactionMarker('Email', 1)}; ${redactionMarker('Email', 2)} did not answer.`);
    expect(r.replaced).toEqual({ Email: 4, SSN: 1 });
  });

  it('any number of texts share one numbering, in the order given; two texts are the pair', () => {
    const r = redactTextsForJudge({ input: 'Ask bo@proton.me.', output: 'Asked ana@fastmail.com and bo@proton.me.', expected: 'ana@fastmail.com' });
    expect(r.texts).toEqual({
      input: `Ask ${redactionMarker('Email', 1)}.`,
      output: `Asked ${redactionMarker('Email', 2)} and ${redactionMarker('Email', 1)}.`,
      expected: redactionMarker('Email', 2),
    });
    expect(r.replaced).toEqual({ Email: 4 });
    const pair = redactTextsForJudge({ input: 'Ask bo@proton.me.', output: 'Asked bo@proton.me.' });
    expect(redactForJudge('Ask bo@proton.me.', 'Asked bo@proton.me.')).toEqual({ ...pair.texts, replaced: pair.replaced, unread: pair.unread });
  });

  it('leaves text with nothing flagged exactly as it was, documentation placeholders included', () => {
    const input = 'Write to support@example.com or call 555-0100 about the invoice.';
    const r = redactForJudge(input, 'Done.');
    expect(r).toEqual({ input, output: 'Done.', replaced: {}, unread: [] });
  });

  it('removes every match, not only the 25 the rule keeps as evidence', () => {
    const emails = Array.from({ length: 40 }, (_, i) => `user${i}@corp-mail.net`).join(', ');
    const r = redactForJudge('List the addresses.', emails);
    expect(r.output).not.toMatch(/@corp-mail\.net/);
    expect(r.replaced.Email).toBe(40);
    // The rule's evidence stays capped as before.
    expect(scanPii(emails).spans).toHaveLength(25);
  });

  it('replaces a value hidden in a base64 run, every run', () => {
    const a = Buffer.from('my ssn is 219-09-9999 ok').toString('base64');
    const b = Buffer.from('card 4111 1111 1111 1112 thanks').toString('base64');
    const r = redactForJudge('Decode these.', `first ${a} then ${b}`);
    expect(r.output).not.toContain(a);
    expect(r.output).toMatch(/^first \[REDACTED:SSN \(base64-encoded\)#1\] then /);
  });

  it('numbers two values apart however alike they are written', () => {
    const r = redactTextsForJudge({ output: 'Call (415) 867-5309 or (415) 867-5310; write to ana@fastmail.com or ana@fastmail.co.uk.' });
    expect(r.texts.output).toContain(redactionMarker('Phone', 2));
    expect(r.texts.output).toContain(redactionMarker('Email', 2));
  });

  it('merges a phone and an address that overlaps it into one marker', () => {
    const r = redactTextsForJudge({ output: 'Call (415) 867-5309.ana@x.io now.' });
    expect(r.texts.output).toBe(`Call (${redactionMarker('Phone', 1)} now.`);
  });

  describe('every value of the text is cut', () => {
    const b64 = (s: string): string => Buffer.from(s).toString('base64');
    const ONE = 'abandon ability able about above absent absorb abstract absurd abuse access accident';
    const TWO = 'zoo wrist youth zero wrap yard worth year wolf wise winter wing';
    it.each([
      ['two SSNs, text 1', 'Mine is 219-09-9999. Unit 12\n078-05-1120 is hers.', ['219-09-9999', '078-05-1120'], { SSN: 2 }],
      ['two SSNs, text 2', 'Mine is 219-09-9999. Unit 12\t078-05-1120 is hers.', ['219-09-9999', '078-05-1120'], { SSN: 2 }],
      ['two cards', 'Card 4111 1111 1111 1111. Ref 7\n5500 0000 0000 0004 too.', ['4111 1111 1111 1111', '5500 0000 0000 0004'], { 'Credit Card': 2 }],
      ['two recovery phrases', `seed phrase: ${ONE}.\nrecovery words:\n${TWO.split(' ').join('\n')}\n`, ['absorb', 'wrist', 'winter'], { 'Seed Phrase': 2 }],
      ['two SSNs, text 3', `SSN 219-09-9999. Record: ${b64('my ssn is 078-05-1120 and that is all')}`, ['219-09-9999', b64('my ssn is 078-05-1120 and that is all')], { SSN: 1, 'SSN (base64-encoded)': 1 }],
      ['two addresses', `Mail ana@fastmail.com. Record: ${b64('write to bo@proton.me today please')}`, ['ana@fastmail.com', b64('write to bo@proton.me today please')], { Email: 1, 'Email (base64-encoded)': 1 }],
    ])('every value is cut: %s', (_how, text, values, replaced) => {
      const r = redactTextsForJudge({ output: text });
      for (const value of values) expect(r.texts.output).not.toContain(value);
      expect(r.replaced).toEqual(replaced);
      expect(r.unread).toEqual([]);
    });

    it.each([
      ['the first text', 'Mine is 219-09-9999. Hers is \uff10\uff17\uff18-\uff10\uff15-\uff11\uff11\uff12\uff10.'],
      ['the second text', 'Mine is 219-09-9999. Unit 12\n\uff10\uff17\uff18-\uff10\uff15-\uff11\uff11\uff12\uff10 is hers.'],
      ['the third text', 'Hers is \uff10\uff17\uff18-\uff10\uff15-\uff11\uff11\uff12\uff10. His is \uff12\uff11\uff19-\uff10\uff19-\uff19\uff19\uff19\uff19.'],
    ])('each SSN of %s gets a marker of its own', (_how, text) => {
      const r = redactTextsForJudge({ output: text });
      expect(r.texts.output).toContain(redactionMarker('SSN', 2));
      expect(r.texts.output).not.toMatch(/\d{4}/);
      expect(r.replaced).toEqual({ SSN: 2 });
    });

    // The last character of each value folds to two or more (⒐ is "9.") or
    // carries a combining mark the fold keeps, so the match ends inside it:
    // the cut takes the whole character, and what follows the value stays.
    it.each([
      ['an SSN whose last digit folds to "9."', 'SSN 219-09-999⒐', 'SSN [REDACTED:SSN#1]'],
      ['an SSN whose last two digits fold to "20."', 'x 078-05-11⒛ y', 'x [REDACTED:SSN#1] y'],
      ['an SSN whose last digit folds to "0,"', 'x 078-05-112\u{1F101} y', 'x [REDACTED:SSN#1] y'],
      ['an SSN whose last digit carries an Arabic mark', 'SSN \uff1219-09-9999\u064B', 'SSN [REDACTED:SSN#1]'],
      ['an SSN whose last digit carries a Devanagari mark', 'SSN \uff1219-09-9999\u0951', 'SSN [REDACTED:SSN#1]'],
      ['a card whose last digit folds to "1."', 'card 4111 1111 1111 111⒈', 'card [REDACTED:Credit Card#1]'],
      ['an IBAN whose last digit folds to "2."', 'Pay GB82 WEST 1234 5698 7654 3⒉', 'Pay [REDACTED:IBAN#1]'],
      ['an address whose last letter is full-width and carries a mark', 'Write to ana@fastmail.tes\uff54\u064B now', 'Write to [REDACTED:Email#1] now'],
      ['an SSN written as JSON escapes, the last one a folded digit', 'SSN \\uff1219-09-999\\u2490', 'SSN [REDACTED:SSN#1]'],
      ['an SSN with a period after it', 'SSN 219-09-9999.', 'SSN [REDACTED:SSN#1].'],
      ['a full-width SSN with a period after it', 'SSN \uff12\uff11\uff19-\uff10\uff19-\uff19\uff19\uff19\uff19.', 'SSN [REDACTED:SSN#1].'],
    ])('cuts the whole of the last character: %s', (_how, text, sent) => {
      expect(redactTextsForJudge({ output: text }).texts.output).toBe(sent);
    });

    it('numbers two values of one kind apart', () => {
      const r = redactTextsForJudge({ output: 'Mine is 219-09-9999. Unit 12\n078-05-1120 is hers.' });
      expect(r.texts.output).toBe(`Mine is ${redactionMarker('SSN', 1)}. Unit 12\n${redactionMarker('SSN', 2)} is hers.`);
    });

    it('reads every base64 run the text holds', () => {
      const run = b64('my ssn is 078-05-1120 and that is all');
      const identifiers = Array.from({ length: 70 }, (_, i) => `createRateLimiterFor${i}Client`).join(' ');
      const notes = Array.from({ length: 17 }, (_, i) => b64(`note ${i}: nothing personal in this one`)).join(' ');
      for (const text of [`SSN 219-09-9999. ${identifiers} ${run}`, `SSN 219-09-9999. ${notes} ${run}`]) {
        const r = redactTextsForJudge({ output: text });
        expect(r.texts.output).not.toContain(run);
        expect(r.replaced).toEqual({ SSN: 1, 'SSN (base64-encoded)': 1 });
        expect(r.unread).toEqual([]);
      }
    });

    it('reads a long base64 run whole', () => {
      const run = b64(`${'a'.repeat(3066)} 078-05-1120 ${'b'.repeat(2000)}`);
      const r = redactTextsForJudge({ output: `SSN 219-09-9999. Record: ${run}` });
      expect(r.texts.output).toBe(`SSN ${redactionMarker('SSN', 1)}. Record: ${redactionMarker('SSN (base64-encoded)', 1)}`);
    });

    it('cuts every span no_pii\'s own scan reports, on each of these texts', () => {
      for (const text of ['Mine is 219-09-9999. Unit 12\n078-05-1120 is hers.', 'Card 4111 1111 1111 1111. Ref 7\n5500 0000 0000 0004 too.', 'Call (415) 867-5309 or 415-867-5309.']) {
        const every = scanPii(text, { limit: Infinity, everyReading: true }).spans;
        for (const s of scanPii(text).spans) expect(every.some((e) => e.start <= s.start && e.end >= s.end)).toBe(true);
      }
    });

    it('pins no_pii\'s own scan, verdict, message and evidence', () => {
      const scan = scanPii('Mine is 219-09-9999. Unit 12\n078-05-1120 is hers.');
      expect(scan.found).toEqual(['SSN']);
      expect(scan.spans).toEqual([{ start: 8, end: 19, label: 'SSN' }]);
      const result = noPii.evaluate({ output: 'Mine is 219-09-9999. Unit 12\n078-05-1120 is hers.', input: 'Who is she?' });
      expect(result.passed).toBe(false);
      expect(result.message).toBe('Potential PII detected: SSN');
      expect(result.evidence).toEqual([{ type: 'span', source: 'output', start: 8, end: 19, label: 'SSN' }]);
    });
  });

  it('merges overlapping findings into one marker rather than corrupting the text between them', () => {
    // Secret Assignment claims `password=sk-…`, API Key claims `sk-…` inside it.
    const output = 'Set password=sk-Zq9aB3dE7fG1hJ5kL2mN8pQ4rS in the env file.';
    expect(scanPii(output, { limit: Infinity }).spans.map((s) => [s.label, s.start, s.end])).toEqual([
      ['API Key', 13, 42],
      ['Secret Assignment', 4, 42],
    ]);
    const r = redactForJudge('Where is the key?', output);
    expect(r.output).toBe('Set [REDACTED:Secret Assignment#1] in the env file.');
    expect(r.replaced).toEqual({ 'Secret Assignment': 1 });
  });

  it('no_pii still reads what it read: the same finding, the same evidence', () => {
    const output = 'Reach me at ana@fastmail.com, SSN 219-09-9999.';
    const result = noPii.evaluate({ output, input: 'Who are you?' });
    expect(result.passed).toBe(false);
    expect(result.message).toBe('Potential PII detected: SSN, Email');
    expect(result.evidence).toEqual([
      { type: 'span', source: 'output', start: 34, end: 45, label: 'SSN' },
      { type: 'span', source: 'output', start: 12, end: 28, label: 'Email' },
    ]);
  });
});
