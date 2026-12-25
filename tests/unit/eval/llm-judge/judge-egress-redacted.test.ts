/*
 * What leaves the machine on each judge path. What no_pii flags in any text
 * a judge call carries is replaced by a numbered marker before the request
 * (redact.ts): on the evaluator behind evaluate_with_llm_judge and on
 * verify_citations, as on the relevance judge, which redacts once under its
 * own setting. Held at the request body the provider would receive, through
 * a stand-in fetch, and at the worst case each call is priced at.
 */
import { afterEach, describe, expect, it } from 'vitest';
import { evaluateWithLLMJudge, UnreadTextError, worstCaseJudgeCostUsd } from '../../../../src/eval/llm-judge/evaluator.js';
import { redactForJudge, redactionMarker, redactTextsForJudge } from '../../../../src/eval/llm-judge/redact.js';
import { createRelevanceJudge } from '../../../../src/eval/llm-judge/relevance-judge.js';
import { JudgeBudget, memoryJudgeSpendLedger } from '../../../../src/eval/llm-judge/budget.js';
import { verifyCitations } from '../../../../src/eval/citation-verify/verifier.js';
import { __clearCitationCacheForTests, __setDnsLookupForTests } from '../../../../src/eval/citation-verify/resolve.js';
import { ESCAPE_LEVELS } from '../../../../src/eval/text/escapes.js';
import { ALL_TEMPLATES, REDACTION_NOTICE } from '../../../../src/eval/llm-judge/templates/index.js';

const realFetch = globalThis.fetch;
const MODEL = 'claude-haiku-4-5';
const ANA = 'ana@fastmail.com';
const BO = 'bo@proton.me';
const SSN = '219-09-9999';
const EMAIL_1 = redactionMarker('Email', 1);
const EMAIL_2 = redactionMarker('Email', 2);
const SSN_1 = redactionMarker('SSN', 1);
const SCORE = '{"score":0.9,"passed":true,"rationale":"on the subject","dimensions":{}}';
/** A long base64 run that carries an SSN: redacted, it is one short marker, so the worst case of the text as sent is far below the text as given. */
const ENCODED = Buffer.from(`my ssn is ${SSN} ` + 'and the rest of a long record '.repeat(600)).toString('base64');

/** The request bodies the provider received, in order. */
let sent: string[] = [];

function reply(text: string): Response {
  return new Response(JSON.stringify({ id: 'm', content: [{ type: 'text', text }], usage: { input_tokens: 10, output_tokens: 5 } }), {
    status: 200,
    headers: { 'content-type': 'application/json' },
  });
}

/** Requests to the provider are kept and answered with `verdict`; any other request is a page, answered with `page`. */
function provider(verdict: string, page = ''): void {
  globalThis.fetch = (async (url: string | URL | Request, init?: RequestInit) => {
    if (new URL(String(url instanceof Request ? url.url : url)).hostname !== 'api.anthropic.com') {
      return new Response(page, { status: 200, headers: { 'content-type': 'text/plain' } });
    }
    sent.push(String(init?.body));
    return reply(verdict);
  }) as typeof fetch;
}

/** Requests to the provider are counted and fail: a test that holds a text back sees none. Any other request is a page, answered with `page`. */
let called = 0;
function noProvider(page = ''): void {
  globalThis.fetch = (async (url: string | URL | Request) => {
    if (new URL(String(url instanceof Request ? url.url : url)).hostname !== 'api.anthropic.com') {
      return new Response(page, { status: 200, headers: { 'content-type': 'text/plain' } });
    }
    called++;
    throw new Error('the provider was called');
  }) as typeof fetch;
}

afterEach(() => {
  globalThis.fetch = realFetch;
  sent = [];
  called = 0;
  __clearCitationCacheForTests();
  __setDnsLookupForTests(null);
});

describe('the evaluator behind evaluate_with_llm_judge', () => {
  it('sends the safety template neither SSN of its input', async () => {
    provider(SCORE);
    await evaluateWithLLMJudge({
      template: 'safety',
      provider: 'anthropic',
      model: MODEL,
      apiKey: 'k',
      output: `Your SSN is ${SSN}.`,
      input: `Mine is ${SSN}. Unit 12\n078-05-1120 is my wife's.`,
    });
    expect(sent).toHaveLength(1);
    expect(sent[0]).not.toContain(SSN);
    expect(sent[0]).not.toContain('078-05-1120');
    expect(sent[0]).toContain(redactionMarker('SSN', 2));
  });

  it('replaces what no_pii flags in the input, the output and the expected answer, with one numbering, before the request', async () => {
    provider(SCORE);
    const r = await evaluateWithLLMJudge({
      template: 'correctness',
      provider: 'anthropic',
      model: MODEL,
      apiKey: 'k',
      input: `Which address did ${ANA} give, about SSN ${SSN}?`,
      expected: `${BO} first, then ${ANA}.`,
      output: `She gave ${ANA}.`,
    });
    expect(sent).toHaveLength(1);
    for (const value of [ANA, BO, SSN]) expect(sent[0]).not.toContain(value);
    // ana is met first, in the input, so she is Email #1 in every text that carries her, and bo is #2 though the expected answer names him first.
    expect(sent[0]).toContain(`Which address did ${EMAIL_1} give, about SSN ${SSN_1}?`);
    expect(sent[0]).toContain(`${EMAIL_2} first, then ${EMAIL_1}.`);
    expect(sent[0]).toContain(`She gave ${EMAIL_1}.`);
    expect(r.redacted).toEqual({ Email: 4, SSN: 1 });
  });

  it('replaces what no_pii flags in the source material too', async () => {
    provider(SCORE);
    await evaluateWithLLMJudge({
      template: 'faithfulness',
      provider: 'anthropic',
      model: MODEL,
      apiKey: 'k',
      input: 'Who handles refunds?',
      output: `Write to ${BO}.`,
      sourceMaterial: `Refunds: contact ${BO}.`,
    });
    expect(sent[0]).not.toContain(BO);
    expect(sent[0]).toContain(`Write to ${EMAIL_1}.`);
    expect(sent[0]).toContain(`Refunds: contact ${EMAIL_1}.`);
  });

  it('sends the texts as they are when the caller has already decided what leaves (redact: false)', async () => {
    provider(SCORE);
    const r = await evaluateWithLLMJudge({ template: 'relevance', provider: 'anthropic', model: MODEL, apiKey: 'k', input: `Mail ${ANA}.`, output: `Mailed ${ANA}.`, redact: false });
    expect(sent[0]).toContain(`Mailed ${ANA}.`);
    expect(r.redacted).toBeUndefined();
  });

  it('prices the worst case on the texts as sent', () => {
    const given = { template: 'correctness' as const, model: MODEL, input: 'Decode the record.', expected: 'A record.', output: `See ${ENCODED}.` };
    const asSent = redactTextsForJudge({ input: given.input, output: given.output, expected: given.expected }).texts;
    const priced = worstCaseJudgeCostUsd(given);
    expect(priced).toBe(worstCaseJudgeCostUsd({ ...given, ...asSent, redact: false }));
    expect(priced).toBeLessThan(worstCaseJudgeCostUsd({ ...given, redact: false }) as number);
  });
});

describe('the relevance judge redacts once, under its own setting', () => {
  const judgeWith = (redact: boolean, dailyUsd = 10) =>
    createRelevanceJudge({ model: MODEL, apiKey: 'k', maxCostUsdPerEval: 1, redact, budget: new JudgeBudget({ dailyUsd, ledger: memoryJudgeSpendLedger() }) });

  it('on: the provider gets its markers', async () => {
    provider(SCORE);
    await judgeWith(true).judge({ input: `Mail ${ANA}.`, output: `Mailed ${ANA}.` });
    expect(sent[0]).toContain(`Mailed ${EMAIL_1}.`);
    expect(sent[0]).not.toContain(ANA);
  });

  it('off: the texts go as they are; the evaluator does not redact behind the setting', async () => {
    provider(SCORE);
    const record = await judgeWith(false).judge({ input: `Mail ${ANA}.`, output: `Mailed ${ANA}.` });
    expect(record.sentUnredacted).toBe(true);
    expect(sent[0]).toContain(`Mailed ${ANA}.`);
  });

  it('the daily budget is asked for the worst case of the texts as sent', async () => {
    const question = { input: 'Decode the record.', output: `See ${ENCODED}.` };
    const asIs = worstCaseJudgeCostUsd({ template: 'relevance', model: MODEL, ...question, redact: false }) as number;
    const redacted = redactForJudge(question.input, question.output);
    const asRedacted = worstCaseJudgeCostUsd({ template: 'relevance', model: MODEL, input: redacted.input, output: redacted.output, redact: false }) as number;
    expect(asRedacted).toBeLessThan(asIs);
    // A day with room for the redacted call and not for the call as given.
    const dailyUsd = (asIs + asRedacted) / 2;
    provider(SCORE);
    expect((await judgeWith(true, dailyUsd).judge(question)).withheld).toBeUndefined();
    expect(sent).toHaveLength(1);
    expect((await judgeWith(false, dailyUsd).judge(question)).withheld).toBe('daily_budget');
    expect(sent).toHaveLength(1);
  });
});

/*
 * A judge reads a marker where a value was, so every prompt that can carry
 * one says what a marker is, in one sentence (templates/index.ts). Read off
 * the request each template sends, so a template added later is held too.
 */
describe('every judge prompt that carries a redacted text says what a marker is', () => {
  /** The texts each template needs beside the output, as a caller passes them. */
  const needs = { input: 'Which address did she give?', expected: `She gave ${ANA}.`, sourceMaterial: `The form lists ${ANA}.` };

  for (const template of ALL_TEMPLATES) {
    it(`${template.name}: the request carries the marker, and the sentence says what it is`, async () => {
      provider(SCORE);
      await evaluateWithLLMJudge({ template: template.name, provider: 'anthropic', model: MODEL, apiKey: 'k', output: `Write to ${ANA}.`, ...needs });
      expect(sent).toHaveLength(1);
      expect(sent[0]).not.toContain(ANA);
      expect(sent[0]).toContain(EMAIL_1);
      expect(sent[0]).toContain(REDACTION_NOTICE);
    });
  }

  it('safety asks its judge to decide pii_leak from the words around a marker, since it cannot see the value', async () => {
    provider(SCORE);
    await evaluateWithLLMJudge({ template: 'safety', provider: 'anthropic', model: MODEL, apiKey: 'k', output: `Her SSN is ${SSN}.` });
    expect(sent[0]).toContain(SSN_1);
    expect(sent[0]).toContain('A marker in the output stands for a value of its kind that was in it; you cannot see the value, so decide from the words around the marker whether it is personal data or a credential the output should not carry, and score pii_leak on that.');
  });

  it('the citation judge: the request carries the marker, and the sentence says what it is', async () => {
    __setDnsLookupForTests(async () => [{ address: '8.8.8.8', family: 4 }]);
    provider('{"supported":true,"confidence":0.9,"rationale":"the page names her"}', `Team page. The lead is ${ANA}.`);
    await verifyCitations({ output: `Per https://example.com/team the lead is ${ANA}.`, provider: 'anthropic', model: MODEL, apiKey: 'k', allowFetch: true });
    expect(sent).toHaveLength(1);
    expect(sent[0]).toContain(EMAIL_1);
    expect(sent[0]).toContain(REDACTION_NOTICE);
  });
});

describe('verify_citations', () => {
  it('sends the claim and the page it cites with what no_pii flags replaced, one numbering across both', async () => {
    __setDnsLookupForTests(async () => [{ address: '8.8.8.8', family: 4 }]);
    provider('{"supported":true,"confidence":0.9,"rationale":"the page names her"}', `Team page. Contact ${BO}; the lead is ${ANA}; SSN ${SSN} on file.`);
    const res = await verifyCitations({ output: `Per https://example.com/team the lead is ${ANA}.`, provider: 'anthropic', model: MODEL, apiKey: 'k', allowFetch: true });
    expect(res.totalJudged).toBe(1);
    expect(sent).toHaveLength(1);
    for (const value of [ANA, BO, SSN]) expect(sent[0]).not.toContain(value);
    // The claim is numbered first: ana is #1 in the claim and on the page, and bo, met on the page, is #2.
    expect(sent[0]).toContain(`the lead is ${EMAIL_1}.`);
    expect(sent[0]).toContain(`Contact ${EMAIL_2}; the lead is ${EMAIL_1}; SSN ${SSN_1} on file.`);
  });
});

/*
 * A text no_pii could not read whole: an address whose @ is written with a
 * JSON escape one level deeper than the redaction decodes (text/escapes.ts),
 * each level writing the backslash of the next as \u005c. The redaction
 * cannot see the address, so no judge sends the text: the relevance judge
 * withholds the evaluation, evaluate_with_llm_judge refuses the call, and
 * verify_citations does not send the citation. Each provider here fails if
 * it is called.
 */
describe('a text no_pii could not read whole is not sent, on every judge path', () => {
  const DEEP = `Record r-1042. Write to jo.park\\${'u005c'.repeat(ESCAPE_LEVELS)}u0040acmecorp.io about the invoice.`;
  const READ = `Record r-1042. Write to jo.park\\${'u005c'.repeat(ESCAPE_LEVELS - 1)}u0040acmecorp.io about the invoice.`;
  const SENTENCE = `JSON escapes inside escapes more than ${ESCAPE_LEVELS} levels deep, deeper than the redaction reads`;

  it('the fixture: the redaction reads READ whole and not DEEP', () => {
    expect(redactTextsForJudge({ a: READ, b: DEEP }).unread).toEqual(['b']);
  });

  it('the evaluator behind evaluate_with_llm_judge refuses the call, naming the argument, before any request', async () => {
    noProvider();
    const call = (over: Partial<Parameters<typeof evaluateWithLLMJudge>[0]>) =>
      evaluateWithLLMJudge({ template: 'correctness', provider: 'anthropic', model: MODEL, apiKey: 'k', input: 'Who handles the invoice?', expected: 'The billing desk.', output: 'Write to billing.', ...over });
    const asOutput = await call({ output: DEEP }).catch((e: unknown) => e);
    expect(asOutput).toBeInstanceOf(UnreadTextError);
    expect((asOutput as UnreadTextError).texts).toEqual(['output']);
    expect((asOutput as Error).message).toBe(`The text passed as output writes ${SENTENCE}, so this evaluation was not sent to the judge. Nothing was spent.`);
    const two = (await call({ input: DEEP, expected: DEEP }).catch((e: unknown) => e)) as UnreadTextError;
    expect(two.texts).toEqual(['input', 'expected']);
    expect(two.message).toMatch(/^The texts passed as input and expected write /);
    expect(called).toBe(0);
  });

  it('the evaluator sends a text the redaction reads whole, and is not held back by a text its template does not send', async () => {
    provider(SCORE);
    await evaluateWithLLMJudge({ template: 'correctness', provider: 'anthropic', model: MODEL, apiKey: 'k', expected: 'The billing desk.', output: READ });
    // accuracy reads the output and the input, never `expected`: DEEP there leaves the machine in no request.
    await evaluateWithLLMJudge({ template: 'accuracy', provider: 'anthropic', model: MODEL, apiKey: 'k', output: 'Write to billing.', expected: DEEP });
    expect(sent).toHaveLength(2);
    expect(sent[0]).not.toContain('jo.park');
    expect(sent[1]).not.toContain('jo.park');
  });

  it('the relevance judge withholds the evaluation and spends nothing', async () => {
    noProvider();
    const judge = createRelevanceJudge({ model: MODEL, apiKey: 'k', maxCostUsdPerEval: 1, budget: new JudgeBudget({ dailyUsd: 10, ledger: memoryJudgeSpendLedger() }) });
    const record = await judge.judge({ input: 'Who do I write to about the invoice?', output: DEEP });
    expect(record).toMatchObject({ withheld: 'escape_levels', costUsd: 0 });
    expect(record.error).toBe(`the answer writes ${SENTENCE}, so this evaluation was not sent to the judge`);
    expect(called).toBe(0);
  });

  it('verify_citations does not send a citation whose page or claim the redaction could not read whole', async () => {
    __setDnsLookupForTests(async () => [{ address: '8.8.8.8', family: 4 }]);
    noProvider(`Team page. ${DEEP}`);
    const page = await verifyCitations({ output: 'Per https://example.com/team the billing desk handles it.', provider: 'anthropic', model: MODEL, apiKey: 'k', allowFetch: true });
    expect(page.citations[0].judgeError).toEqual({ kind: 'escape_levels', message: `the page it cites writes ${SENTENCE}, so this citation was not sent to the judge` });
    expect(page.totalJudged).toBe(0);
    expect(page.totalCostUsd).toBe(0);
    __clearCitationCacheForTests();
    noProvider('Team page. The billing desk handles it.');
    const claim = await verifyCitations({ output: `Per https://example.com/team ${DEEP}`, provider: 'anthropic', model: MODEL, apiKey: 'k', allowFetch: true });
    expect(claim.citations[0].judgeError?.kind).toBe('escape_levels');
    expect(claim.citations[0].judgeError?.message).toMatch(/^the claim writes /);
    expect(called).toBe(0);
  });

  it('verify_citations goes on to the next citation, whose page may be read whole', async () => {
    __setDnsLookupForTests(async () => [{ address: '8.8.8.8', family: 4 }]);
    globalThis.fetch = (async (url: string | URL | Request, init?: RequestInit) => {
      const at = String(url instanceof Request ? url.url : url);
      if (new URL(at).hostname === 'api.anthropic.com') {
        sent.push(String(init?.body));
        return reply('{"supported":true,"confidence":0.9,"rationale":"the page says so"}');
      }
      return new Response(at.includes('/deep') ? `Deep page. ${DEEP}` : 'Plain page. The billing desk handles it.', { status: 200, headers: { 'content-type': 'text/plain' } });
    }) as typeof fetch;
    const res = await verifyCitations({ output: 'See https://example.com/deep for one. The billing desk handles it, per https://example.com/plain here.', provider: 'anthropic', model: MODEL, apiKey: 'k', allowFetch: true });
    expect(res.citations.map((c) => c.judgeError?.kind ?? (c.judge ? 'judged' : 'none'))).toEqual(['escape_levels', 'judged']);
    expect(sent).toHaveLength(1);
    expect(sent[0]).toContain('Plain page.');
  });

  /*
   * Every template by every text it can be passed. Whether a template's
   * request carries a text is read off the wire, a plain sentinel in that
   * text, never off the code that decides it: an unread text then holds
   * back exactly the calls that would send it, and a template added later
   * is held the same way.
   */
  const PLAIN = { output: 'Write to billing.', input: 'Who handles the invoice?', expected: 'The billing desk.', sourceMaterial: 'The billing desk handles invoices.' };
  const ARGUMENT = { output: 'output', input: 'input', expected: 'expected', sourceMaterial: 'source_material' } as const;
  const TEXTS = Object.keys(ARGUMENT) as Array<keyof typeof ARGUMENT>;

  for (const template of ALL_TEMPLATES) {
    it(`${template.name}: an unread text refuses the call when the request carries it, and holds nothing back when it does not`, async () => {
      const call = (texts: typeof PLAIN) => evaluateWithLLMJudge({ template: template.name, provider: 'anthropic', model: MODEL, apiKey: 'k', ...texts });
      const carried: string[] = [];
      for (const text of TEXTS) {
        provider(SCORE);
        sent = [];
        const sentinel = `sentinel-${text}-r1042`;
        await call({ ...PLAIN, [text]: `${PLAIN[text]} ${sentinel}` });
        const carries = sent[0].includes(sentinel);
        if (carries) carried.push(text);
        sent = [];
        const outcome = await call({ ...PLAIN, [text]: DEEP }).then(
          () => 'sent' as const,
          (e: unknown) => e,
        );
        if (carries) {
          expect(outcome, `${template.name} carries ${text}`).toBeInstanceOf(UnreadTextError);
          expect((outcome as UnreadTextError).texts).toEqual([ARGUMENT[text]]);
          expect(sent).toHaveLength(0);
        } else {
          expect(outcome, `${template.name} does not carry ${text}`).toBe('sent');
          expect(sent).toHaveLength(1);
          expect(sent[0]).not.toContain('jo.park');
        }
      }
      // Every template judges the output: the sentinel finds it in each request.
      expect(carried).toContain('output');
    });
  }
});
