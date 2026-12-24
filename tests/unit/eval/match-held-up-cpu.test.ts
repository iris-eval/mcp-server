/*
 * How a rule's match stopped at its 100 ms is read at evaluation: by the CPU
 * time the process ran across it, as the sandbox reads it. Under half of the
 * 100 ms, the host held the match up: not a breach, `stoppedBy: 'host'` beside
 * the `budgetExceeded` every stop at the deadline carries, the host too
 * busy, the start waits of the work spent and the thread's time charged as
 * it was held. From half, the pattern is reported as
 * backtracking, as every stop was before 0.25.0 (`stoppedBy: 'pattern'`). A
 * match stopped short of the 100 ms, for want of time, says so whatever it
 * ran, and carries `budgetExceeded` with the time named. The sandbox is stood
 * in for, so that each stop reads exactly what a test says.
 */
import { afterEach, describe, expect, it, vi } from 'vitest';

/** What the next match's stop reads, when a test sets it; otherwise the real sandbox runs it. */
const sandbox = vi.hoisted(() => ({ stopAt: undefined as undefined | number, given: [] as number[] }));

vi.mock('../../../src/eval/rules/regex-sandbox.js', async (importOriginal) => {
  const real = await importOriginal<typeof import('../../../src/eval/rules/regex-sandbox.js')>();
  return {
    ...real,
    sandboxedRegexTest: (...args: Parameters<typeof real.sandboxedRegexTest>): ReturnType<typeof real.sandboxedRegexTest> => {
      if (sandbox.stopAt === undefined) return real.sandboxedRegexTest(...args);
      sandbox.given.push(args[3] ?? real.REGEX_MATCH_BUDGET_MS);
      return { kind: 'timeout', cpuMs: sandbox.stopAt };
    },
  };
});

import { createCustomRule } from '../../../src/eval/rules/custom.js';
import { REGEX_MATCH_BUDGET_MS, shutdownRegexSandbox } from '../../../src/eval/rules/regex-sandbox.js';
import { TimeAllowance } from '../../../src/eval/deadline.js';
import { schemaTimeForEvaluation, schemaTimeForRequest } from '../../../src/eval/schema-validator.js';

const rule = createCustomRule({ name: 'lower', type: 'regex_match', config: { pattern: '^[a-z]+$' } });

function stopped(cpuMs: number, time = schemaTimeForEvaluation(schemaTimeForRequest())) {
  const budget = { breaches: 0, undone: 0 };
  sandbox.stopAt = cpuMs;
  const answer = rule.evaluate({ output: 'hello', schemaTime: time, regexBudget: budget });
  return { answer, budget, time };
}

afterEach(() => {
  sandbox.stopAt = undefined;
  sandbox.given.length = 0;
  shutdownRegexSandbox();
});

describe('a match stopped at its 100 ms, read by the CPU time it ran', () => {
  it.each([0, 15.625, 31.25, 46.875, 49.9])('at %s ms of CPU, the host held it up: not a breach, the waits spent, the thread charged as it was held', (cpuMs) => {
    const { answer, budget, time } = stopped(cpuMs);
    expect(sandbox.given).toEqual([REGEX_MATCH_BUDGET_MS]);
    expect(answer).toMatchObject({ skipped: true, skipClass: 'defeated', budgetExceeded: true, stoppedBy: 'host' });
    expect(answer.skipReason).toBe(
      `Regex evaluation stopped: the host was too busy to run the match, which ran no more than ${Math.ceil(cpuMs)} ms of the ${REGEX_MATCH_BUDGET_MS} ms it may take, so the pattern was not judged. The rule did not judge this output; a gate that must fail closed should treat budgetExceeded skips as failures.`,
    );
    expect(budget).toEqual({ breaches: 0, undone: 0 });
    expect(time.undone).toBe(1);
    expect(time.startWaits.spent).toBe(true);
    expect(time.takenMs).toBe(REGEX_MATCH_BUDGET_MS);
  });

  it.each([50, 62.5, 93.75, REGEX_MATCH_BUDGET_MS])('at %s ms of CPU, the pattern is reported as backtracking, a breach, as before', (cpuMs) => {
    const { answer, budget, time } = stopped(cpuMs);
    expect(answer).toMatchObject({ skipped: true, skipClass: 'defeated', budgetExceeded: true, stoppedBy: 'pattern' });
    expect(answer.skipReason).toMatch(/superlinear backtracking\) and was killed in its sandbox worker/);
    expect(budget).toEqual({ breaches: 1, undone: 1 });
    expect(time.undone).toBe(0);
    expect(time.startWaits.spent).toBe(false);
    expect(time.takenMs).toBe(REGEX_MATCH_BUDGET_MS);
  });
});

describe('a match stopped short of its 100 ms, for want of the time there was', () => {
  it('says the time was spent, whatever it ran, and leaves the waits as they were', () => {
    const { answer, budget, time } = stopped(0, new TimeAllowance(40));
    expect(sandbox.given).toEqual([40]);
    expect(answer.skipReason).toBe(
      'Regex evaluation stopped after the 40 ms that were left: the time one evaluation may spend on schemas and patterns was spent. The rule did not judge this output; a gate that must fail closed should treat budgetExceeded skips as failures.',
    );
    expect(answer).toMatchObject({ skipped: true, skipClass: 'defeated', budgetExceeded: true, stoppedBy: 'evaluation_time' });
    expect(budget).toEqual({ breaches: 0, undone: 0 });
    expect(time.startWaits.spent).toBe(false);
  });
});
