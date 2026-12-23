/*
 * The host with time to spare (tests/helpers/busy-host.ts, timeToSpare),
 * which a test that holds other hosts up to a quiet one relies on:
 * finishing-search's quiet host is one, so that a slow machine does not
 * leave undone the checks that host is taken to have made.
 */
import { describe, expect, it, vi } from 'vitest';
import { busyMatcher, busySchemaTime, onBusyHost, unhurried } from '../helpers/busy-host.js';

vi.mock('../../src/eval/deadline.js', async (original) => unhurried(await original()));
vi.mock('../../src/eval/schema-validator.js', async (original) => busySchemaTime(await original()));

import { TimeAllowance, finishesWithin } from '../../src/eval/deadline.js';
import { schemaTimeForRequest } from '../../src/eval/schema-validator.js';
import { hasTheWholeTime } from '../../src/eval/unfinished.js';

type RegexSandbox = typeof import('../../src/eval/rules/regex-sandbox.js');

/** Work that holds the thread for `ms` of wall time, as a check does. */
const holds = (ms: number) => (): void => {
  const end = performance.now() + ms;
  while (performance.now() < end);
};

describe('a host with time to spare', () => {
  it('has each allowance made on it so many times as long, and the real one elsewhere', async () => {
    expect(new TimeAllowance(1_500).leftMs).toBe(1_500);
    expect(await onBusyHost({}, async () => new TimeAllowance(1_500).leftMs)).toBe(1_500);
    expect(await onBusyHost({ timeToSpare: 10 }, async () => new TimeAllowance(1_500).leftMs)).toBe(15_000);
    // One that is part of another still has no more than that one has left.
    const request = new TimeAllowance(2_000);
    expect(await onBusyHost({ timeToSpare: 10 }, async () => new TimeAllowance(1_500, request).leftMs)).toBe(2_000);
  });

  it('judges an evaluation to have had the whole time by its longer whole time', async () => {
    const real = schemaTimeForRequest();
    expect(hasTheWholeTime(real)).toBe(true);
    real.charge(1);
    expect(hasTheWholeTime(real)).toBe(false);
    await onBusyHost({ timeToSpare: 10 }, async () => {
      const spare = schemaTimeForRequest();
      expect(spare.leftMs).toBe(20_000);
      expect(hasTheWholeTime(spare)).toBe(true);
      // Some of it spent: still more than the real whole time, and not the whole of its own.
      spare.charge(2_000);
      expect(hasTheWholeTime(spare)).toBe(false);
    });
  });

  it('stops a check at so many times its turn', async () => {
    expect(finishesWithin(20, holds(60))).toBe(false);
    expect(await onBusyHost({ timeToSpare: 50 }, async () => finishesWithin(20, holds(60)))).toBe(true);
  });

  it('gives each match so many times its budget, the default one included', async () => {
    const budgets: Array<number | undefined> = [];
    const matcher = busyMatcher({
      REGEX_MATCH_BUDGET_MS: 100,
      sandboxedRegexTest: (_pattern: string, _flags: string, _input: string, budgetMs?: number) => {
        budgets.push(budgetMs);
        return { kind: 'match', matched: true, durationMs: 1, ranMs: 1 };
      },
    } as unknown as RegexSandbox);
    await onBusyHost({}, async () => matcher.sandboxedRegexTest('a', '', 'a', 40));
    await onBusyHost({ timeToSpare: 10 }, async () => matcher.sandboxedRegexTest('a', '', 'a', 40));
    await onBusyHost({ timeToSpare: 10 }, async () => matcher.sandboxedRegexTest('a', '', 'a'));
    expect(budgets).toEqual([40, 400, 1_000]);
  });

  it('is refused where deadline.js is not mocked, rather than left with the real time', async () => {
    vi.resetModules();
    const fresh = await import('../helpers/busy-host.js');
    await expect(fresh.onBusyHost({ timeToSpare: 10 }, async () => undefined)).rejects.toThrow(/deadline\.js mocked/);
  });
});
