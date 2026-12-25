/*
 * says_something reads the whole output for a loop, and ask_coverage reads
 * every part of an ask.
 *
 * A loop is one passage repeated as four fifths or more of the output's
 * text outside its code: read whole, a loop anywhere in it is found, and one
 * that covers less than four fifths of it is not a loop. An ask of more than MAX_ASK_PARTS parts is a specification, where
 * a lexical test can miss a part answered in other words: a part past the
 * MAX_ASK_PARTS-th that the answer is not found to address leaves the ask
 * not judged rather than reported, a part at that place or earlier is
 * reported, a fail's score is over the parts judged, and a pass says every
 * part was found addressed.
 */
import { describe, expect, it } from 'vitest';
import { saysSomething } from '../../../src/eval/rules/says-something.js';
import { askCoverage } from '../../../src/eval/rules/completeness.js';
import { MAX_ASK_CHARS, MAX_ASK_PARTS, splitAsk } from '../../../src/eval/text/asks.js';
import { EvalEngine } from '../../../src/eval/engine.js';
import { defaultConfig } from '../../../src/config/defaults.js';
import { cpuAtAQuarterAndWhole } from '../../helpers/cpu-time.js';
import { expectGrewEvenly } from '../../helpers/grew-evenly.js';
import type { EvalContext, EvalResult, EvalRuleResult, RuleAnswer } from '../../../src/types/eval.js';

const ASK = 'Explain how the storage layer keeps each write durable across a crash.';
const CALLS = [{ tool_name: 'read_file', input: { path: 'docs/storage.md' }, output: 'ok' }];
const says = (output: string): RuleAnswer => saysSomething.evaluate({ input: ASK, output, toolCalls: CALLS } as EvalContext);

const WORDS = ['alpha', 'bravo', 'charlie', 'delta', 'echo', 'foxtrot', 'golf', 'hotel', 'india', 'juliet', 'kilo', 'lima'];
const word = (i: number): string => `${WORDS[i % WORDS.length]}${Math.floor(i / WORDS.length).toString(36)}`;
/** `f(0)`, `f(1)` … joined by `sep`, cut to `chars`. */
function fill(chars: number, f: (i: number) => string, sep = ' '): string {
  const parts: string[] = [];
  for (let i = 0, n = 0; n < chars; i += 1) {
    const s = f(i);
    parts.push(s);
    n += s.length + sep.length;
  }
  return parts.join(sep).slice(0, chars);
}
const prose = (chars: number): string => fill(chars, (i) => `The ${word(i)} step writes ${word(i + 7)} before the ${word(i + 3)} record is read.`);
const LOOP = 'The write is durable because the log is flushed before the reply is sent.';
const loop = (chars: number): string => fill(chars, () => LOOP);
const fenced = (chars: number): string => `\`\`\`\n${fill(chars - 8, (i) => `const ${word(i)} = ${i};`, '\n')}\n\`\`\`\n`;

function expectLoop(answer: RuleAnswer): void {
  expect(answer.passed).toBe(false);
  expect(answer.skipped).not.toBe(true);
  expect(answer.message).toMatch(/^One passage repeated \d+ times makes up \d+% of the output's text outside its code blocks$/);
}

describe('says_something reads the whole output for a loop', () => {
  it('a loop after 200,000 characters of fenced code fails, its share taken of the text outside the code', () => {
    const answer = says(`${fenced(200_001)}${loop(3_000)}`);
    expectLoop(answer);
    expect(answer.message).toMatch(/makes up 100% of the output's text outside its code blocks$/);
  });

  it('a loop after 200,001 spaces and a line break fails', () => {
    expectLoop(says(`${' '.repeat(200_001)}\n${loop(5_000)}`));
  });

  it('a loop that starts after 200,000 characters of prose and is four fifths of the output or more fails', () => {
    const answer = says(`${prose(200_001)} ${loop(1_800_000)}`);
    expectLoop(answer);
    expect(answer.message).toMatch(/makes up 89% of the output's text outside its code blocks$/);
  });

  it('a passage repeated for 200,000 characters and then prose for 100,000 more is not a loop: it is less than four fifths of the output', () => {
    expect(says(`${loop(200_000)} ${prose(100_000)}`)).toMatchObject({ passed: true, score: 1 });
  });

  it('honest outputs of 1,048,576 characters pass: prose, and prose around a long code block', () => {
    expect(says(prose(1_048_576)).passed).toBe(true);
    expect(says(`${prose(100_000)}\n${fenced(300_000)}${prose(100_000)}`).passed).toBe(true);
  });

  it('a loop that is the whole output fails at 1,048,576 characters', () => {
    expectLoop(says(loop(1_048_576)));
  });

  it('the cost grows in step with the length: prose, short sentences, and a loop, to 1,048,576 characters', () => {
    for (const [name, make] of [
      ['prose', prose],
      ['short sentences', (n: number) => fill(n, (i) => `${word(i)} ${word(i + 1)}.`)],
      ['a loop', loop],
    ] as const) {
      const measured = cpuAtAQuarterAndWhole(make, 1_048_576, says);
      expectGrewEvenly(name, measured);
    }
  }, 60_000);
});

// Two subject words a part, each its own from its first four letters, so a part is covered by its own words and by no other part's.
function subject(k: number): string {
  let s = '';
  for (let j = 0, n = k + 1000; j < 4; j += 1, n = Math.floor(n / 24)) s = String.fromCharCode(98 + (n % 24)) + s;
  return `${s}ton`;
}
const part = (i: number): string => `explain the ${subject(2 * i)} and the ${subject(2 * i + 1)}`;
const bullets = (n: number): string => `Write the design note:\n${Array.from({ length: n }, (_, i) => `- ${part(i)}`).join('\n')}`;
const numbered = (n: number): string => `Write the design note: ${Array.from({ length: n }, (_, i) => `${i + 1}) ${part(i)}`).join(' ')}`;
const answering = (parts: readonly number[]): string => parts.map((i) => `The ${subject(2 * i)} works with the ${subject(2 * i + 1)}.`).join('\n');
const upTo = (n: number): number[] => Array.from({ length: n }, (_, i) => i);
const cover = (input: string, output: string, toolCalls?: EvalContext['toolCalls']): RuleAnswer => askCoverage.evaluate({ input, output, toolCalls } as EvalContext);
function count(answer: RuleAnswer, stat: string): number | undefined {
  const found = (answer.evidence ?? []).find((e) => e.type === 'count' && e.stat === stat);
  return found?.type === 'count' ? found.value : undefined;
}

describe('ask_coverage reads every part of an ask', () => {
  it('splits an ask into every part it lists, as bullets and as numbers', () => {
    expect(bullets(20).length).toBeLessThanOrEqual(MAX_ASK_CHARS);
    expect(splitAsk(bullets(20))).toHaveLength(20);
    expect(splitAsk(numbered(20))).toHaveLength(20);
    expect(MAX_ASK_PARTS).toBe(12);
  });

  it.each([
    ['13 bullets', bullets(13), 13, 1],
    ['20 numbered parts', numbered(20), 20, 8],
  ])('%s answered on their first 12 alone are not judged, with how many were found addressed', (_name, input, parts, past) => {
    const answer = cover(input, answering(upTo(12)));
    expect(answer).toMatchObject({ passed: false, score: 0, skipped: true, skipClass: 'defeated', evidenceIncomplete: true });
    expect(answer.skipReason).toBe(
      `the ask lists ${parts} parts, and ${past} past its 12th ${past === 1 ? 'is' : 'are'} not found addressed; past 12 parts an ask is a specification, where a lexical test can miss a part answered in other words: 12 of ${parts} measurable parts were found addressed`,
    );
    expect(answer.message).toBe(`Ask coverage not judged: 12/${parts} measurable parts addressed; ${past} past the 12th not found addressed`);
  });

  it("a part's place is among every part of the ask, measurable or not: after 11 parts too thin to measure, part 13 is past the 12th and part 12 is not", () => {
    const ask = `Do these:\n${Array.from({ length: 11 }, (_, i) => `- go ${i}`).join('\n')}\n- ${part(11)}\n- ${part(12)}`;
    expect(splitAsk(ask)).toHaveLength(13);
    const past = cover(ask, answering([11]));
    expect(past).toMatchObject({ passed: false, score: 0, skipped: true, skipClass: 'defeated', evidenceIncomplete: true });
    expect(past.skipReason).toBe(
      'the ask lists 13 parts, and 1 past its 12th is not found addressed; past 12 parts an ask is a specification, where a lexical test can miss a part answered in other words: 1 of 2 measurable parts were found addressed',
    );
    const within = cover(ask, answering([12]));
    expect(within).toMatchObject({ passed: false, score: 0.5 });
    expect(within.skipped).not.toBe(true);
    expect(within.message).toMatch(new RegExp(`^Ask coverage: 1/2 measurable parts addressed.*\\. Unaddressed: "${part(11)}"$`));
  });

  it('a part left out at place 12 or earlier of a longer ask fails, named', () => {
    const answer = cover(bullets(13), answering(upTo(13).filter((i) => i !== 2)));
    expect(answer).toMatchObject({ passed: false, score: 12 / 13 });
    expect(answer.skipped).not.toBe(true);
    expect(answer.message).toBe(`Ask coverage: 12/13 measurable parts addressed. Unaddressed: "${part(2)}"`);
    expect(count(answer, 'uncovered_ask_parts')).toBe(1);
  });

  it('a part left out at place 12 fails, as on an ask of 12', () => {
    expect(cover(bullets(12), answering(upTo(11))).message).toBe(`Ask coverage: 11/12 measurable parts addressed. Unaddressed: "${part(11)}"`);
    expect(cover(bullets(13), answering([...upTo(11), 12])).message).toBe(`Ask coverage: 12/13 measurable parts addressed. Unaddressed: "${part(11)}"`);
  });

  it('a finding among parts 1 to 12 names those parts alone and says how many past them were not found', () => {
    const answer = cover(bullets(13), answering(upTo(13).filter((i) => i !== 1 && i !== 12)));
    expect(answer.passed).toBe(false);
    expect(answer.skipped).not.toBe(true);
    expect(answer.message).toBe(`Ask coverage: 11/13 measurable parts addressed; 1 past the 12th not found addressed, not reported. Unaddressed: "${part(1)}"`);
    expect(count(answer, 'uncovered_ask_parts')).toBe(1);
    expect((answer.evidence ?? []).filter((e) => e.type === 'span')).toHaveLength(1);
  });

  it("a fail's score is over the parts it judges: a part past the 12th that is not found addressed counts neither way", () => {
    expect(cover(bullets(13), answering(upTo(13).filter((i) => i !== 1 && i !== 12))).score).toBe(11 / 12);
    expect(cover(bullets(20), answering(upTo(20).filter((i) => i !== 4 && i !== 13 && i !== 14))).score).toBe(17 / 18);
    expect(cover(bullets(20), answering(upTo(20).filter((i) => i !== 4))).score).toBe(19 / 20);
  });

  it('on a run longer than the calls read, the finding left open names the parts it reports', () => {
    const calls = Array.from({ length: 501 }, (_, i) => ({ tool_name: 'lookup', input: { id: i }, output: 'ok' }));
    const answer = cover(bullets(13), answering(upTo(13).filter((i) => i !== 1 && i !== 12)), calls);
    expect(answer).toMatchObject({ skipped: true, skipClass: 'defeated', evidenceIncomplete: true });
    expect(answer.message).toBe("Not judged: the first 500 of this run's 501 calls were read, and a call that covers the part the answer leaves out may be among the rest");
  });

  it('an honest answer to every one of 20 parts passes, and so does one to 12', () => {
    expect(cover(bullets(20), answering(upTo(20)))).toMatchObject({ passed: true, score: 1, message: 'All 20 measurable parts of the ask are addressed' });
    expect(cover(bullets(12), answering(upTo(12)))).toMatchObject({ passed: true, score: 1, message: 'All 12 measurable parts of the ask are addressed' });
  });

  it('a part past the 12th that a tool call covers counts as covered', () => {
    const calls = [{ tool_name: 'write_doc', input: { text: `${subject(24)} ${subject(25)}` }, output: 'written' }];
    expect(cover(bullets(13), answering(upTo(12)), calls)).toMatchObject({ passed: true, message: 'All 13 measurable parts of the ask are addressed (1 covered by a tool call the trace shows, not by the answer)' });
  });

  it('made critical, an ask not judged past its 12th part leaves the verdict unknown, and a finding among them fails it', async () => {
    const engine = new EvalEngine(defaultConfig.eval.defaultThreshold, { ...defaultConfig.eval.ruleThresholds }, { ...defaultConfig.eval, criticalRules: ['ask_coverage'] });
    const row = (r: EvalResult): EvalRuleResult => r.rule_results.find((x) => x.ruleName === 'ask_coverage')!;
    const past = await engine.evaluate('completeness', { input: bullets(13), output: answering(upTo(12)) });
    expect(row(past).skipped).toBe(true);
    expect(past.verdict).toMatchObject({ state: 'unknown', basis: 'critical_unknown', by: ['ask_coverage'] });
    expect(past.critical_skipped).toEqual(['ask_coverage']);
    const within = await engine.evaluate('completeness', { input: bullets(13), output: answering(upTo(13).filter((i) => i !== 2)) });
    expect(row(within).passed).toBe(false);
    expect(within.verdict?.state).toBe('fail');
  });
});
