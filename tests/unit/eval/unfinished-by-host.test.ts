/*
 * What emptied the two seconds of a trace that had them to itself decides
 * what a repeat can do for it (eval/unfinished.ts). Its matches did, and
 * answered: they are not run again, and the others have their time. The host
 * did, by not starting one of them: it is left however often that happens.
 *
 * The sandbox here answers by the pattern. Each does what it says to the
 * caller's own clock and waits, as the real one does: a match that ran
 * answers with the time it ran, and one that waited holds the caller for it.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { EvalEngine } from '../../../src/eval/engine.js';
import { createCustomRule } from '../../../src/eval/rules/index.js';
import type { StartWaits } from '../../../src/eval/start-waits.js';
import { START_WAIT_MS } from '../../../src/eval/start-waits.js';
import { schemaTimeForRequest } from '../../../src/eval/schema-validator.js';
import type { EvalContext, EvalResult, EvalRuleResult } from '../../../src/types/eval.js';

type Does = { ran: number } | 'stopped' | { waited: number; then: 'given up' | 'throws' | { ran: number } };
const sandbox = vi.hoisted(() => ({ does: new Map<string, unknown>() }));
vi.mock('../../../src/eval/rules/regex-sandbox.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../../src/eval/rules/regex-sandbox.js')>();
  return {
    ...actual,
    regexSandboxRunning: () => true,
    sandboxedRegexTest: (pattern: string, flags: string, text: string, ms?: number, waits?: StartWaits) => {
      const does = sandbox.does.get(pattern) as Does | undefined;
      if (does === undefined) return actual.sandboxedRegexTest(pattern, flags, text, ms, waits);
      const match = (ran: number) => ({ kind: 'match' as const, matched: true, ranMs: ran, cpuMs: ran });
      if (does === 'stopped') return { kind: 'timeout' as const, cpuMs: ms ?? actual.REGEX_MATCH_BUDGET_MS };
      if ('ran' in does) return match(does.ran);
      if (waits!.spent) return { kind: 'not_started' as const };
      clock.now += does.waited;
      waits!.waited(does.waited, does.then !== 'given up');
      if (does.then === 'given up') {
        waits!.gaveUp();
        return { kind: 'not_started' as const };
      }
      return does.then === 'throws' ? { kind: 'error' as const, ranMs: 0.1 } : match(does.then.ran);
    },
  };
});

const clock = { now: 0 };
beforeEach(() => {
  clock.now = performance.now();
  vi.spyOn(performance, 'now').mockImplementation(() => clock.now);
});
afterEach(() => {
  vi.restoreAllMocks();
  sandbox.does.clear();
});

/** The rows of an evaluation, the first of its request, of one rule for each entry, in order. */
async function rowsOf(does: Record<string, Does>, context: Partial<EvalContext> = {}): Promise<EvalRuleResult[]> {
  for (const [pattern, what] of Object.entries(does)) sandbox.does.set(pattern, what);
  const rules = Object.keys(does).map((name) => ({ name, type: 'regex_match' as const, config: { pattern: name } }));
  const { rule_results: rows } = await new EvalEngine().evaluate('custom', { output: 'an answer', ...context }, rules);
  return rows.filter((r) => r.ruleName in does);
}
const marks = (rows: EvalRuleResult[]): Array<EvalRuleResult['unfinished']> => rows.map((r) => r.unfinished);
const left = { undone: 1, whole: false, final: false };

/*
 * A trace whose own matches take all that a request may wait would hold up
 * every trace behind it, at every call, so evaluate_runs tries it last. What
 * says so is on the verdict, and is only what an evaluation could tell: one
 * that began with all the waits, on a host that started matches at all.
 */
describe('a trace whose matches take all that a request waits for a busy host', () => {
  /** What each pattern does in turn, one list for each call; the engine, and a verdict on it for each call. */
  const calls = async (perCall: Array<Record<string, Does>>, startsWith: number[] = []): Promise<Array<{ heldUp: unknown[]; further: boolean }>> => {
    const engine = new EvalEngine();
    for (const pattern of Object.keys(perCall[0]!)) engine.registerRule('custom', createCustomRule({ name: pattern, type: 'regex_match', config: { pattern } }), pattern);
    const out: Array<{ heldUp: unknown[]; further: boolean }> = [];
    let verdict: EvalResult | undefined;
    for (const [n, does] of perCall.entries()) {
      for (const [pattern, what] of Object.entries(does)) sandbox.does.set(pattern, what);
      // What the traces before this one had waited in the same request.
      const requestSchemaTime = schemaTimeForRequest();
      requestSchemaTime.startWaits.waited(startsWith[n] ?? 0);
      const context: EvalContext = { output: 'an answer', requestSchemaTime };
      const outcome = verdict === undefined ? { verdict: await engine.evaluateAll(context), further: true } : await engine.finish(verdict, context);
      if (!('verdict' in outcome)) throw new Error(`stands: ${outcome.stands}`);
      verdict = outcome.verdict;
      out.push({ heldUp: verdict.rule_results.flatMap((r) => (r.unfinished === undefined ? [] : [r.unfinished.heldUp])), further: outcome.further });
    }
    return out;
  };
  const slow = { waited: 2_600, then: { ran: 1 } } satisfies Does;
  const never = { waited: START_WAIT_MS, then: 'given up' } satisfies Does;

  it('is marked so, and by its first evaluation', async () => {
    expect(await calls([{ one: slow, two: slow, three: slow }])).toEqual([{ heldUp: [true], further: true }]);
  });

  it('is not where the host started none, or where traces before it had waited', async () => {
    expect(await calls([{ one: never, two: never }])).toEqual([{ heldUp: [undefined, undefined], further: true }]);
    expect(await calls([{ one: slow, two: slow, three: slow }], [2_000])).toEqual([{ heldUp: [undefined], further: true }]);
  });

  it('is marked by the repeat that can first tell, and once: the next one has nothing to write', async () => {
    // Each call starts one match of the schema's twenty, and none of its answers is kept: no row of it comes further.
    const schema = '^probed$';
    const engine = new EvalEngine();
    engine.registerRule('custom', createCustomRule({ name: 'shape', type: 'json_schema', config: { schema: { type: 'string', pattern: schema } } }), 'shape');
    sandbox.does.set(schema, { waited: 1_100, then: { ran: 0.1 } } satisfies Does);
    const after = (waited: number): EvalContext => {
      const requestSchemaTime = schemaTimeForRequest();
      requestSchemaTime.startWaits.waited(waited);
      return { output: '"an answer"', requestSchemaTime };
    };
    let verdict = await engine.evaluateAll(after(1_000));
    const said: unknown[] = [verdict.rule_results.at(-1)!.unfinished];
    for (const waited of [0, 0, 1_000]) {
      const outcome = await engine.finish(verdict, after(waited));
      if (!('verdict' in outcome)) throw new Error('stands');
      verdict = outcome.verdict;
      said.push([outcome.further, verdict.rule_results.at(-1)!.unfinished]);
    }
    const held = { ...left, heldUp: true };
    expect(said).toEqual([left, [true, held], [false, held], [false, held]]);
  });

  it('stays marked while no evaluation can tell otherwise, and not once one with all the waits has some to spare', async () => {
    expect(
      await calls(
        [
          { one: slow, two: slow, three: never, four: never },
          // A host that starts none tells nothing of the trace.
          { three: never, four: never },
          // Nor do waits that others had part of, whatever is answered: what is left is still marked.
          { three: { waited: 4_500, then: { ran: 1 } }, four: never },
          // With all of them, and none waited for: what is left is so for another reason.
          { four: 'stopped' },
        ],
        [0, 0, 1_000, 0],
      ),
    ).toEqual([
      { heldUp: [true, true], further: true },
      { heldUp: [true, true], further: false },
      { heldUp: [true], further: true },
      { heldUp: [undefined], further: true },
    ]);
  });
});

describe('a trace that had the two seconds to itself, and they are spent', () => {
  it('by its matches alone, one of which may have waited for a host that then started it: left, for a repeat has the time of those that answered', async () => {
    for (const first of [{ ran: 1_200 }, { waited: 3_000, then: { ran: 1_200 } }] satisfies Does[]) {
      const rows = await rowsOf({ first, second: { ran: 900 }, third: { ran: 1 } });
      expect(rows[2]!.skipReason).toContain('spent');
      expect(marks(rows)).toEqual([undefined, undefined, { ...left, whole: true }]);
    }
  });

  it('by its matches and a wait together, where its matches would not have spent them: left', async () => {
    // Of the five seconds, 4,000 ms had gone on starts that came; the last was given up after the rest.
    const rows = await rowsOf({ first: { waited: 4_000, then: { ran: 1_200 } }, second: { waited: 1_000, then: 'given up' }, third: { ran: 1 } });
    expect(rows[2]!.skipReason).toContain('spent');
    expect(rows[2]!.skipReason).not.toContain('too busy');
    // Most of the waits went before a match that was started: the next call tries this one after the others (heldUp).
    expect(marks(rows)).toEqual([undefined, { ...left, heldUp: true }, { ...left, heldUp: true }]);
  });

  it('by a wait alone: left, however often it was tried', async () => {
    const engine = new EvalEngine();
    const context = { output: 'an answer' };
    for (const pattern of ['first', 'second']) {
      sandbox.does.set(pattern, { waited: START_WAIT_MS, then: 'given up' } satisfies Does);
      engine.registerRule('custom', createCustomRule({ name: pattern, type: 'regex_match', config: { pattern } }), pattern);
    }
    let verdict = await engine.evaluateAll(context);
    for (let n = 0; n < 3; n++) {
      expect(marks(verdict.rule_results.filter((r) => r.category === 'custom'))).toEqual([left, left]);
      const outcome = await engine.finish(verdict, context);
      expect(outcome).toMatchObject({ further: false });
      if ('verdict' in outcome) verdict = outcome.verdict;
    }
  });

  it('is not by a wait for a match that started and threw: no wait but that of a match given up is paid from them', async () => {
    const rows = await rowsOf({ first: { waited: 3_000, then: 'throws' }, second: { ran: 1 } });
    expect(rows[1]).toMatchObject({ passed: true });
    expect(marks(rows)).toEqual([undefined, undefined]);
  });

  it('is not by a wait for a trial match of a schema\'s pattern that started and threw', async () => {
    sandbox.does.set('^probed$', { waited: 3_000, then: 'throws' } satisfies Does);
    sandbox.does.set('second', { ran: 1 } satisfies Does);
    const { rule_results: rows } = await new EvalEngine().evaluate('custom', { output: '"an answer"' }, [
      { name: 'shape', type: 'json_schema', config: { schema: { type: 'string', pattern: '^probed$' } } },
      { name: 'second', type: 'regex_match', config: { pattern: 'second' } },
    ]);
    const second = rows.find((r) => r.ruleName === 'second')!;
    expect(rows.find((r) => r.ruleName === 'shape')).toMatchObject({ skipped: true });
    expect(second).toMatchObject({ passed: true });
    expect(second.unfinished).toBeUndefined();
  });
});
