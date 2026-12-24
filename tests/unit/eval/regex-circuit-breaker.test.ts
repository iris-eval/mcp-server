import { describe, it, expect, afterAll, afterEach, vi } from 'vitest';
import { clearStops, expectAnsweredAsRead, heldUp, NOT_RUN_AFTER_A_HELD_STOP, pinStopsAt, recordingStops, stops } from '../../helpers/stopped-matches.js';

vi.mock('../../../src/eval/rules/regex-sandbox.js', async (original) => recordingStops(await original()));

import { EvalEngine } from '../../../src/eval/engine.js';
import { shutdownRegexSandbox } from '../../../src/eval/rules/regex-sandbox.js';
import type { CustomRuleDefinition } from '../../../src/types/eval.js';

/*
 * One hostile output must not stall a request once per regex rule it
 * carries. The breaker lives in the engine-scoped context: after 3 sandbox
 * budget breaches in a single evaluation, remaining regex rules skip
 * WITHOUT running (still flagged budgetExceeded). Pre-breaker measurement:
 * ~186ms per hostile rule, linear — 9.3s for one 50-rule request.
 */

const HOSTILE_FUEL = 'a'.repeat(40) + 'b';

function hostileRule(name: string): CustomRuleDefinition {
  // lgtm[js/redos] — intentionally hostile test input
  return { name, type: 'regex_match', config: { pattern: '^(a|a)*$' } }; // codeql-suppress js/redos
}

afterAll(() => {
  shutdownRegexSandbox();
});

afterEach(() => {
  clearStops();
});

describe('per-evaluation regex circuit breaker', () => {
  it('opens after 3 budget breaches; later regex rules skip without running', async () => {
    const engine = new EvalEngine(0.7);
    const rules = Array.from({ length: 6 }, (_, i) => hostileRule(`hostile-${i}`));

    const result = await engine.evaluate('custom', { output: HOSTILE_FUEL }, rules);

    /*
     * 3 real breaches + 3 short-circuits, proven by counting rather than by
     * the clock. This used to also hold the evaluation under 2.5 s of wall
     * time (3 × ~190 ms breaches); on a loaded machine the respawns alone can
     * take longer, and the counts below already show that only 3 patterns
     * ran: the other 3 say the breaker opened.
     */

    const skipped = result.rule_results.filter((r) => r.skipped);
    expect(skipped).toHaveLength(6);
    /*
     * Each pattern stopped is answered as its stop read (stopped-matches.ts).
     * Where all of the first three backtracked, the breaker opened on them.
     * Where the host held one up, as a loaded runner can, it was no breach,
     * and the patterns after it in the request were not run: a host that
     * holds the matches up costs a request one stopped match, as the
     * breaker holds backtracking to three.
     */
    const held = stops.findIndex(heldUp);
    const ran = held === -1 || held >= 3 ? 3 : held + 1;
    expect(stops).toHaveLength(ran);
    stops.forEach((stop, i) => expectAnsweredAsRead(skipped[i], stop));
    const rest = skipped.slice(ran);
    if (ran === 3 && !heldUp(stops[2]!)) {
      for (const r of rest) expect(r.budgetExceeded).toBe(true);
      // The short-circuited tail says the breaker opened, not that the
      // pattern itself was measured.
      expect(rest.every((r) => r.message.includes('circuit breaker'))).toBe(true);
    } else {
      for (const r of rest) expect(r).toMatchObject({ skipped: true, skipReason: NOT_RUN_AFTER_A_HELD_STOP });
      for (const r of rest) expect(r.budgetExceeded).toBeUndefined();
    }
  });

  it('two breaches and then a stop the host held up: no third breach, and the patterns after it are not run', async () => {
    const engine = new EvalEngine(0.7);
    const rules = Array.from({ length: 6 }, (_, i) => hostileRule(`hostile-${i}`));
    // Four of Windows' clock steps twice, then three: the readings a backtracking pattern meets on a loaded 2-core runner.
    pinStopsAt([62.5, 62.5, 46.875]);

    const result = await engine.evaluate('custom', { output: HOSTILE_FUEL }, rules);

    expect(stops.map((stop) => stop.cpuMs)).toEqual([62.5, 62.5, 46.875]);
    const [first, second, third, ...rest] = result.rule_results;
    expect(expectAnsweredAsRead(first, stops[0])).toBe('backtracked');
    expect(expectAnsweredAsRead(second, stops[1])).toBe('backtracked');
    expect(expectAnsweredAsRead(third, stops[2])).toBe('held up');
    expect(rest).toHaveLength(3);
    for (const r of rest) expect(r).toMatchObject({ skipped: true, skipReason: NOT_RUN_AFTER_A_HELD_STOP });
    expect(rest.some((r) => r.message.includes('circuit breaker'))).toBe(false);
  });

  it('the breaker is per-evaluation: a fresh evaluate() starts closed', async () => {
    const engine = new EvalEngine(0.7);
    await engine.evaluate('custom', { output: HOSTILE_FUEL }, [
      hostileRule('a'),
      hostileRule('b'),
      hostileRule('c'),
      hostileRule('d'),
    ]);
    // Next evaluation: a benign regex rule must run normally, not hit an
    // inherited open breaker.
    const benign = await engine.evaluate('custom', { output: 'hello world' }, [
      { name: 'ok', type: 'regex_match', config: { pattern: 'hello' } },
    ]);
    expect(benign.rule_results[0].skipped).toBeUndefined();
    expect(benign.rule_results[0].passed).toBe(true);
  });

  it('the rule that skipped carries the real reason, not "(missing context)"', async () => {
    const engine = new EvalEngine(0.7);
    // Mix: one hostile rule (budget skip) + one benign rule that evaluates,
    // so we exercise the MIXED path, not the all-skipped path.
    const result = await engine.evaluate('custom', { output: HOSTILE_FUEL }, [
      hostileRule('stalled-policy'),
      { name: 'has-an-a', type: 'regex_match', config: { pattern: 'a' } },
    ]);
    const stalled = result.rule_results.find((r) => r.ruleName === 'stalled-policy');
    expect(stops).toHaveLength(1);
    // At the matching budget where it backtracked, or the host too busy where it held the match up: neither is missing context.
    expectAnsweredAsRead(stalled, stops[0]);
    expect(stalled?.skipReason).not.toContain('missing context');
  });
});
