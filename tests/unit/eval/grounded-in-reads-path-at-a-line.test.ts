/*
 * grounded_in_reads reads a location cited at a line as the location, a
 * Windows drive path from its root, and a path written with percent escapes
 * through them: in the answer and in what the agent read alike.
 *
 * Held here:
 *   - `src/a.ts:42`, `:42:7`, `:42-50`, `#L42` and `#L42-L50` are the file
 *     `src/a.ts`: an invented one fails, named without its line, and a real
 *     one is found, wherever the reads show it, a grep's `path:line:text`
 *     among them;
 *   - a run that reads as a location whole is read whole, and one whose part
 *     before the reference is no location (`localhost:3000`, a time) is no
 *     location;
 *   - `C:\Users\dev\app\x.ts` is the path /Users/dev/app/x.ts on drive C:
 *     its trailing segments ground a citation, and the reads' ground it; a
 *     drive path in nothing read leaves the output not judged rather than
 *     reported, since an answer names a file by its drive path where the run
 *     wrote or read it outside the calls it carries;
 *   - `docs/my%20guide.md` is found where a listing shows `docs/my guide.md`
 *     or the folder's `my guide.md`, and `my%20guide.md` where it shows
 *     `my guide.md`; an escape that stands for no character of a name leaves
 *     the run no location;
 *   - none of these readings is plain (Token.plain), so the locations read
 *     as written are checked first;
 *   - the cost grows with the length, not with its square.
 */
import { describe, expect, it } from 'vitest';
import { groundedInReads, MAX_CLAIMS_CHECKED } from '../../../src/eval/rules/safety.js';
import { percentDecoded, scanTokens } from '../../../src/eval/text/identifiers.js';
import { cpuAtAQuarterAndWhole } from '../../helpers/cpu-time.js';
import { expectGrewEvenly } from '../../helpers/grew-evenly.js';
import type { EvalContext, RuleAnswer } from '../../../src/types/eval.js';
import type { ToolCallRecord } from '../../../src/types/trace.js';

const run = (output: string, toolCalls: ToolCallRecord[]): RuleAnswer => groundedInReads.evaluate({ input: 'Where is the bug?', output, toolCalls } as EvalContext);
const listing = (...shown: string[]): ToolCallRecord[] => [{ tool_name: 'bash', input: { command: 'ls -R' }, output: shown.join('\n') }];
const READS = listing('src/real/thing.ts', 'docs/guide.md');
function stat(answer: RuleAnswer, name: string): number | undefined {
  const found = (answer.evidence ?? []).find((e) => e.type === 'count' && e.stat === name);
  return found?.type === 'count' ? found.value : undefined;
}
const checked = (answer: RuleAnswer): number | undefined => stat(answer, 'checked_citations');
const escaped = (text: string): string => text.replace(/[.*+?^${}()|[\]\\/]/g, '\\$&');
/** It fails, naming `named` alone, after checking `count` locations. */
function expectInvented(answer: RuleAnswer, named: string, count = 1): void {
  expect(answer.passed).toBe(false);
  expect(answer.skipped).not.toBe(true);
  expect(answer.message).toMatch(new RegExp(`^Cited but never read: ${escaped(named)} \\S ${count} locations? checked against what the ask and the tool outputs contain$`));
  expect(stat(answer, 'ungrounded_citations')).toBe(1);
  expect(checked(answer)).toBe(count);
}
function expectFound(answer: RuleAnswer, count = 1): void {
  expect(answer).toMatchObject({ passed: true, score: 1 });
  expect(checked(answer)).toBe(count);
}

describe('grounded_in_reads reads a location cited at a line as the location', () => {
  it.each(['src/made/up.ts:42', 'src/made/up.ts:42:7', 'src/made/up.ts:42-50', 'src/made/up.ts#L42', 'src/made/up.ts#L42-L50', 'src/made/up.ts#l42', 'src/made/up.ts:42:export'])(
    'an invented %s fails, named without its line',
    (cited) => {
      expectInvented(run(`The bug is in ${cited}.`, READS), 'src/made/up.ts');
    },
  );

  it('an invented filename at a line fails, and so does a backslashed path', () => {
    expectInvented(run('The bug is in madeup.ts:42', READS), 'madeup.ts');
    expectInvented(run('The bug is in src\\made\\up.ts:42:7', READS), 'src\\made\\up.ts');
  });

  it.each(['src/real/thing.ts:42', 'src/real/thing.ts:42:7', 'src/real/thing.ts#L42-L50', 'thing.ts:9', '`src/real/thing.ts:42`'])('a real %s is found', (cited) => {
    expectFound(run(`See ${cited}.`, READS));
  });

  it("a grep's path:line:text grounds the path it names, and so does its path:line", () => {
    const grep = [{ tool_name: 'bash', input: { command: 'grep -rn MAX src' }, output: 'src/config/limits.ts:42:export const MAX = 5;\nsrc/config/other.ts:7:  MAX,' }];
    expectFound(run('The limit is set in src/config/limits.ts and used in src/config/other.ts.', grep), 2);
    expectFound(run('It is set at src/config/limits.ts:42.', grep));
    expectInvented(run('It is set in src/config/invented.ts.', grep), 'src/config/invented.ts');
  });

  it('a run that reads as a location whole is read whole', () => {
    expectInvented(run('It is in ab.ts:12.md', READS), 'ab.ts:12.md');
    expect(scanTokens('ab.ts:12.md')[0]).toMatchObject({ cls: 'filename', text: 'ab.ts:12.md', plain: true });
  });

  it('a read that ends in a run read whole ends in the whole run: `localhost:3000` begins no `localhost.md`', () => {
    expectInvented(run('See localhost.md', [{ tool_name: 'bash', input: { command: 'npm start' }, output: 'listening on localhost:3000' }]), 'localhost.md');
  });

  it.each(['It listens on localhost:3000', 'It ran at 12:30:45', 'It is at localhost:3000/api/x.ts', 'The ratio is 3:1', 'Use std::vector<int> here', 'The key is a:1'])(
    'no location in "%s"',
    (output) => {
      expectFound(run(output, READS), 0);
    },
  );
});

describe('grounded_in_reads reads a Windows drive path from its root', () => {
  const DRIVE = listing('C:\\Users\\dev\\app\\src\\real\\win.ts');

  it.each(['C:\\Users\\dev\\app\\made\\up.ts', 'C:/Users/dev/app/made/up.ts', 'd:\\made\\up.ts', 'C:\\Users\\dev\\app\\made\\up.ts:12'])('%s in nothing read is not judged, and is not reported', (cited) => {
    const answer = run(`It is in ${cited}`, DRIVE);
    expect(answer).toMatchObject({ passed: false, score: 0, skipped: true, skipClass: 'defeated', evidenceIncomplete: true });
    expect(answer.skipReason).toBe('1 cited drive path is in nothing read, and a drive path may name a file the run wrote or read outside the calls it carries: 0 of 1 checked were found, and a location not checked or not reported may be invented');
  });

  it('an invented relative location beside a drive path in nothing read fails, named', () => {
    expectInvented(run('It is in C:\\Users\\dev\\app\\made\\up.ts and in src/made/up.ts', DRIVE), 'src/made/up.ts', 2);
  });

  it.each(['C:\\Users\\dev\\app\\src\\real\\win.ts', 'src\\real\\win.ts', 'src/real/win.ts', 'C:\\Users\\dev\\app\\src\\real\\win.ts:12', 'D:\\other\\src\\real\\win.ts'])(
    'a path the drive path shows is found: %s',
    (cited) => {
      expectFound(run(`It is in ${cited}`, DRIVE));
    },
  );

  it('reads it as an absolute path, the drive kept in the location as written', () => {
    expect(scanTokens('C:\\Users\\dev\\x.ts')[0]).toMatchObject({ cls: 'path', exact: 'c:/users/dev/x.ts', segments: ['users', 'dev', 'x.ts'], plain: false });
  });
});

describe('grounded_in_reads reads a path through its percent escapes of a space or of a character a name holds', () => {
  it('an invented one fails, named as written', () => {
    expectInvented(run('It is in docs/my%20made%20up.md', listing('docs/my guide.md')), 'docs/my%20made%20up.md');
  });

  it.each([
    ['a listing that writes it with its space', listing('docs/my guide.md')],
    ["a listing of the folder, the name's words apart", listing('my guide.md', 'other.md')],
    ['a listing that writes it with the escape', listing('docs/my%20guide.md')],
  ])('a real one is found by %s', (_name, reads) => {
    expectFound(run('See docs/my%20guide.md', reads));
  });

  it('a word of one letter in a name is not looked for, since no read holds one', () => {
    expectFound(run('See docs/plan%20a%20draft.md', listing('docs/plan a draft.md')));
  });

  it('a filename written with escapes is found where a listing shows its words, and an invented one fails', () => {
    expectFound(run('See my%20guide.md', listing('my guide.md')));
    expectInvented(run('See my%20made%20up.md', listing('my guide.md')), 'my%20made%20up.md');
  });

  it("a filename written with escapes, where a listing shows it only inside a path with a space, is not found: the listing's `docs/my guide.md` reads as `docs/my` and `guide.md`", () => {
    expectInvented(run('See my%20guide.md', listing('docs/my guide.md')), 'my%20guide.md');
  });

  it('an escape for a character a name holds reads as that character', () => {
    expectFound(run('See docs/my%2Dguide.md', listing('docs/my-guide.md')));
    expectFound(run('See docs/My%20Guide.md', listing('docs/my guide.md')));
  });

  it('a run whose escape stands for no character of a name is no location', () => {
    for (const output of ['See docs/a%zz.md', 'See docs/a%3Cb%3E.md', 'See docs/a%2Fb.md', 'See docs/a%2.md']) {
      expectFound(run(output, READS), 0);
    }
  });

  it('percentDecoded reads the escapes a name holds, and nothing else', () => {
    expect(percentDecoded('my%20guide.md')).toBe('my guide.md');
    expect(percentDecoded('a%2db%5Fc%2E%7e%2B%40')).toBe('a-b_c.~+@');
    expect(percentDecoded('a%2Fb')).toBe('a/b');
    expect(percentDecoded('plain.md')).toBe('plain.md');
    for (const bad of ['a%', 'a%2', 'a%zz', 'a%3C', 'a%0A', 'a%C3%A9']) expect(percentDecoded(bad), bad).toBeNull();
  });
});

describe('the locations these readings take are not plain, so the ones read as written are checked first', () => {
  it('a location cut from a line, read from a drive or through escapes is not plain; a filename with escapes, read as written, is', () => {
    expect(scanTokens('src/a.ts:42')[0]).toMatchObject({ text: 'src/a.ts', cls: 'path', plain: false });
    expect(scanTokens('C:\\a\\b.ts')[0]).toMatchObject({ cls: 'path', plain: false });
    expect(scanTokens('docs/my%20guide.md')[0]).toMatchObject({ cls: 'path', plain: false });
    expect(scanTokens('my%20guide.md')[0]).toMatchObject({ cls: 'filename', plain: true });
    expect(scanTokens('src/a.ts')[0]).toMatchObject({ cls: 'path', plain: true });
  });

  it(`an invented file cited after ${MAX_CLAIMS_CHECKED} real locations at a line fails, named`, () => {
    const files = Array.from({ length: MAX_CLAIMS_CHECKED }, (_, i) => `src/f${i}.ts`);
    const answer = run([...files.map((f, i) => `${f}:${i + 1}`), 'invented-page.md'].join('\n'), listing(...files));
    expect(answer.passed).toBe(false);
    expect(answer.message).toMatch(/^Cited but never read: invented-page\.md \S 5000 locations checked .*; it cites more, and the rest were not checked$/);
  });
});

describe('the cost of reading a location at a line grows with the length, not with its square', () => {
  const lines = (n: number, line: (i: number) => string): string => {
    const out: string[] = [];
    for (let i = 0, chars = 0; chars < n; i += 1) {
      const l = line(i);
      out.push(l);
      chars += l.length + 1;
    }
    return out.join('\n');
  };

  it('an answer and a grep of locations at a line, each one read', () => {
    const measured = cpuAtAQuarterAndWhole(
      (n) => lines(n, (i) => `src/a${i % 7}/f${i.toString(36)}.ts:${i}:${i % 80}`),
      200_000,
      (text) => run(text, [{ tool_name: 'bash', input: { command: 'grep -rn x src' }, output: text }]),
    );
    // More than 5,000 distinct, each one checked found: not judged, and no finding.
    expect(measured.whole.result).toMatchObject({ skipped: true, skipClass: 'defeated' });
    expectGrewEvenly('locations at a line', measured);
  }, 60_000);

  it('a run of digits and colons after a location, in the output and in the reads', () => {
    const measured = cpuAtAQuarterAndWhole(
      (n) => `src/a.ts${':1'.repeat(Math.floor(n / 2))} and docs/guide.md`,
      200_000,
      (text) => run(text, [{ tool_name: 'bash', input: { command: 'ls' }, output: text }]),
    );
    expect(measured.whole.result.passed).toBe(true);
    expectGrewEvenly('a long line reference', measured);
  }, 60_000);
});
