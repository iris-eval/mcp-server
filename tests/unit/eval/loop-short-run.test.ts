/*
 * A run too short to hold a repeated sequence has nothing interned.
 *
 * no_tool_loop looks for a sequence of two or more calls repeated more than
 * twice, so a run of fewer than six calls has no period to search. Its call
 * keys are turned into numbers (internKeys) only for that search, and for a
 * run of one to five calls they are not: the search ends before it begins.
 * The only way to see that is to count the calls to internKeys, so this
 * file replaces it with a counting copy.
 */
import { describe, expect, it, vi } from 'vitest';

const interned = vi.hoisted(() => ({ calls: 0 }));
vi.mock('../../../src/eval/rules/trajectory.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../../src/eval/rules/trajectory.js')>();
  return {
    ...actual,
    internKeys: (keys: readonly string[]): Int32Array => {
      interned.calls += 1;
      return actual.internKeys(keys);
    },
  };
});

import { noToolLoop } from '../../../src/eval/rules/cost.js';
import type { EvalContext } from '../../../src/types/eval.js';

const run = (n: number): EvalContext => ({ output: 'done', toolCalls: Array.from({ length: n }, (_, i) => ({ tool_name: 'read_file', input: { path: `src/f${i % 2}.ts` } })) }) as EvalContext;

describe('no_tool_loop — a run too short to hold a repeated sequence', () => {
  it('a run of one to five calls has nothing interned, and a run of six has its calls interned once', () => {
    for (let n = 1; n <= 5; n += 1) {
      interned.calls = 0;
      expect(noToolLoop.evaluate(run(n)).passed, `${n} calls`).toBe(true);
      expect(interned.calls, `${n} calls`).toBe(0);
    }
    interned.calls = 0;
    // Six calls alternating between two files: two calls in turn three times, the shortest run that can fail by a repeated sequence.
    const six = noToolLoop.evaluate(run(6));
    expect(six.passed).toBe(false);
    expect(six.message).toContain('alternate for 3 repetitions');
    expect(interned.calls).toBe(1);
  });
});
