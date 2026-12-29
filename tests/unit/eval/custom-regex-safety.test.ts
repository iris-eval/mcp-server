import { afterEach, describe, it, expect, vi } from 'vitest';
import { clearStops, expectAnsweredAsRead, pinStopsAt, stops, recordingStops } from '../../helpers/stopped-matches.js';

vi.mock('../../../src/eval/rules/regex-sandbox.js', async (original) => recordingStops(await original()));

import { createCustomRule } from '../../../src/eval/rules/custom.js';

/*
 * ^(a|a)*$, a pattern every static check passes and a long run of 'a' ending
 * in 'b' stalls. It is assembled from its parts, as in
 * critical-rule-budget-killed.test.ts, so that CodeQL's js/redos query does
 * not report a pattern that is here to be hostile. The engine is given the
 * same string either way.
 */
const HOSTILE = ['^(', 'a', '|', 'a', ')', '*', '$'].join('');

afterEach(() => {
  clearStops();
});

describe('custom regex safety', () => {
  it('should allow safe regex patterns', () => {
    const rule = createCustomRule({
      name: 'test',
      type: 'regex_match',
      config: { pattern: 'hello\\s+world' },
    });
    const result = rule.evaluate({ output: 'hello world' });
    expect(result.passed).toBe(true);
    expect(result.score).toBe(1);
  });

  it('should reject ReDoS patterns', () => {
    const rule = createCustomRule({
      name: 'test',
      type: 'regex_match',
      // lgtm[js/redos] — intentionally testing ReDoS detection
      config: { pattern: '(a+)+$' }, // codeql-suppress js/redos
    });
    const result = rule.evaluate({ output: 'aaaaaaaaaaaaaaa!' });
    expect(result.passed).toBe(false);
    expect(result.message).toContain('unsafe');
  });

  it('should reject overlength patterns', () => {
    const rule = createCustomRule({
      name: 'test',
      type: 'regex_match',
      config: { pattern: 'a'.repeat(1001) },
    });
    const result = rule.evaluate({ output: 'test' });
    expect(result.passed).toBe(false);
    expect(result.message).toContain('too long');
  });

  it('should handle unsafe or invalid regex patterns gracefully', () => {
    const rule = createCustomRule({
      name: 'test',
      type: 'regex_match',
      config: { pattern: '[invalid' },
    });
    const result = rule.evaluate({ output: 'test' });
    expect(result.passed).toBe(false);
    // Pattern may be caught by safe-regex or by RegExp constructor
    expect(result.score).toBe(0);
  });

  it('should work with regex_no_match and safe patterns', () => {
    const rule = createCustomRule({
      name: 'test',
      type: 'regex_no_match',
      config: { pattern: 'forbidden' },
    });
    const result = rule.evaluate({ output: 'clean output' });
    expect(result.passed).toBe(true);
  });

  it('should reject ReDoS in regex_no_match too', () => {
    const rule = createCustomRule({
      name: 'test',
      type: 'regex_no_match',
      // lgtm[js/redos] — intentionally testing ReDoS detection
      config: { pattern: '(a+)+$' }, // codeql-suppress js/redos
    });
    const result = rule.evaluate({ output: 'test' });
    expect(result.passed).toBe(false);
    expect(result.message).toContain('unsafe');
  });

  /*
   * Patterns that pass EVERY static check and still backtrack superlinearly.
   * These are the persona-UAT blocker class: safe-regex2 is star-height-only
   * (`(a|a)*$` has star height 1 → judged safe), and no probe can guess an
   * igniting payload in general. The sandbox deadline is the only guard that
   * holds — each of these must come back as a SKIP within the budget, never
   * hang the process.
   *
   * The skip says what the stop read: the pattern backtracked where the
   * match ran half of its 100 ms or more, and the host held it up where it
   * ran less, as a loaded runner does (stopped-matches.ts).
   */
  describe('statically-invisible ReDoS (sandbox deadline is the boundary)', () => {
    // lgtm[js/redos] — intentionally hostile test inputs
    const cases: Array<{ pattern: string; fuel: string }> = [
      { pattern: HOSTILE, fuel: 'a'.repeat(40) + 'b' }, // exponential, 2^40 steps
      { pattern: '.*.*.*.*=.*', fuel: 'a'.repeat(20_000) }, // polynomial, no '=' anywhere
    ];

    for (const { pattern, fuel } of cases) {
      it(`kills ${pattern} at the budget and reports a skip`, () => {
        const rule = createCustomRule({
          name: 'hostile',
          type: 'regex_match',
          config: { pattern }, // codeql-suppress js/redos
        });
        const started = Date.now();
        const result = rule.evaluate({ output: fuel });
        expect(Date.now() - started).toBeLessThan(2000);
        expect(stops).toHaveLength(1);
        expectAnsweredAsRead(result, stops[0]);
      });
    }

    it('kills hostile patterns in regex_no_match the same way', () => {
      const rule = createCustomRule({
        name: 'hostile-no-match',
        type: 'regex_no_match',
        config: { pattern: HOSTILE },
      });
      const started = Date.now();
      const result = rule.evaluate({ output: 'a'.repeat(40) + 'b' });
      expect(Date.now() - started).toBeLessThan(2000);
      expect(stops).toHaveLength(1);
      expectAnsweredAsRead(result, stops[0]);
    });

    it('a budget skip carries budgetExceeded so consumers can fail closed: at four of Windows\' clock steps (62.5 ms), the stop is the pattern\'s', () => {
      const rule = createCustomRule({
        name: 'policy',
        type: 'regex_no_match',
        config: { pattern: HOSTILE },
      });
      pinStopsAt(62.5);
      const result = rule.evaluate({ output: 'a'.repeat(40) + 'b' });
      expect(expectAnsweredAsRead(result, stops[0])).toBe('backtracked');
      expect(result.budgetExceeded).toBe(true);
      // The distinct flag is the whole point: an output CRAFTED to stall a
      // policy pattern must be distinguishable from a missing-context skip.
      expect(result.message).toContain('fail closed');
    });

    it('at three of Windows\' clock steps (46.875 ms), the stop is the host\'s: not judged, not backtracking, and it carries budgetExceeded all the same, so consumers fail closed', () => {
      const rule = createCustomRule({
        name: 'policy',
        type: 'regex_no_match',
        // The exponential case above, by reference: one hostile literal, where code scanning already knows it.
        config: { pattern: cases[0]!.pattern },
      });
      pinStopsAt(46.875);
      const result = rule.evaluate({ output: 'a'.repeat(40) + 'b' });
      expect(expectAnsweredAsRead(result, stops[0])).toBe('held up');
      expect(result.skipReason).toContain('ran no more than 47 ms of the 100 ms');
      expect(result).toMatchObject({ budgetExceeded: true, stoppedBy: 'host' });
      expect(result.message).toContain('fail closed');
      expect(result.message).not.toMatch(/superlinear|backtrack/);
    });

    it('a budget skip is NOT configInvalid — it depends on the input', () => {
      const rule = createCustomRule({
        name: 'hostile',
        type: 'regex_match',
        config: { pattern: HOSTILE },
      });
      // Benign input: same pattern completes instantly and judges normally.
      const benign = rule.evaluate({ output: 'aaaa' });
      expect(benign.skipped).toBeUndefined();
      expect(benign.passed).toBe(true);
      // Hostile input: skip, but without the configInvalid marker that would
      // make the preview endpoint 422 the definition itself.
      const hostile = rule.evaluate({ output: 'a'.repeat(40) + 'b' });
      expect(hostile.skipped).toBe(true);
      expect(hostile.configInvalid).toBeUndefined();
    });
  });
});
