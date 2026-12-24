/*
 * What a pattern's probe counts against its 50 ms budget: the CPU time its
 * matches ran, as the sandbox reads it, added up as read. A match of
 * microseconds is not counted as a whole millisecond, and a match stopped at
 * its deadline is the pattern's only when the most it can have run takes the
 * probe past the budget; short of that the host held the worker up, the
 * pattern is not probed, and the read, deploy or request it was for waits on
 * the host no longer. On a clock that reads CPU time in steps, as Windows'
 * does, the probe allows for the spread of its readings. The sandbox is
 * stood in for, so that each match runs exactly as long as a test says, at
 * once; its clock is read finer than a step unless a test says otherwise.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

/** How each match the probe asks for answers, when a test sets it; otherwise the real sandbox runs it. */
const sandbox = vi.hoisted(() => ({ answer: undefined as undefined | { kind: 'match'; cpuMs: number; ranMs?: number } | { kind: 'timeout'; cpuMs: number }, asked: 0 }));

vi.mock('../../../src/eval/rules/regex-sandbox.js', async (importOriginal) => {
  const real = await importOriginal<typeof import('../../../src/eval/rules/regex-sandbox.js')>();
  return {
    ...real,
    sandboxedRegexTest: (...args: Parameters<typeof real.sandboxedRegexTest>): ReturnType<typeof real.sandboxedRegexTest> => {
      const answer = sandbox.answer;
      if (answer === undefined) return real.sandboxedRegexTest(...args);
      sandbox.asked += 1;
      // Held up for its whole time, or run to its end: the probe reads only what the match is said to have run, and took, where a test says.
      return answer.kind === 'timeout' ? { kind: 'timeout', cpuMs: answer.cpuMs } : { kind: 'match', matched: false, ranMs: answer.ranMs ?? answer.cpuMs, cpuMs: answer.cpuMs };
    },
  };
});

import { allowedClockStepMs, NO_TIME_TO_PROBE, PROBE_NOT_RUN, probePattern, regexBacktrackingBudgetExceeded } from '../../../src/eval/rules/regex-budget.js';
import { __setSandboxCpuClockForTests, cpuClockStepMs, shutdownRegexSandbox } from '../../../src/eval/rules/regex-sandbox.js';
import { StartWaits } from '../../../src/eval/start-waits.js';

/** Twenty matches: four sizes, and five alphabets for a pattern with letters in it. */
const honest = '^[a-z]+$';

beforeEach(() => {
  __setSandboxCpuClockForTests(0);
});

afterEach(() => {
  sandbox.answer = undefined;
  sandbox.asked = 0;
  __setSandboxCpuClockForTests();
  shutdownRegexSandbox();
});

/** Each match of the probe reads the next of `readings`, and none after them; as leftMs, asked once before each match. */
function reading(readings: number[]): () => number {
  let match = 0;
  return () => {
    sandbox.answer = { kind: 'match', cpuMs: readings[match++] ?? 0 };
    return 1_000;
  };
}

describe('the budget of a pattern probe is the CPU time its matches ran, added up as read', () => {
  it('twenty matches of 2.4 ms, 48 ms in all, are inside the 50 ms budget', () => {
    sandbox.answer = { kind: 'match', cpuMs: 2.4 };
    expect(regexBacktrackingBudgetExceeded(honest)).toBeNull();
    expect(sandbox.asked).toBe(20);
  });

  it('twenty matches of 2.6 ms, 52 ms in all, are past it, and the pattern is refused as superlinear', () => {
    sandbox.answer = { kind: 'match', cpuMs: 2.6 };
    expect(regexBacktrackingBudgetExceeded(honest)).toMatch(/superlinear backtracking \(still running after 52ms/);
  });

  it('twenty matches of a few microseconds pass, however many there are', () => {
    sandbox.answer = { kind: 'match', cpuMs: 0.004 };
    expect(regexBacktrackingBudgetExceeded(honest)).toBeNull();
  });
});

describe('a match stopped at its deadline', () => {
  it('that can have run no more than the budget was held up by the host: not probed, charged what it can have run, and the waits of its work are spent', () => {
    sandbox.answer = { kind: 'timeout', cpuMs: 50 };
    const waits = new StartWaits();
    const charged: number[] = [];
    expect(probePattern(honest, '', () => 1_000, waits, (ms) => charged.push(ms))).toBe(PROBE_NOT_RUN);
    // The rest of its second was the host's, as a wait for the worker is.
    expect(charged).toEqual([50]);
    // One stop, and no match after it: the rest of the work says the host was too busy.
    expect(sandbox.asked).toBe(1);
    expect(waits.spent).toBe(true);
  });

  it('that can have run past the budget is the pattern’s: refused as superlinear, and charged all it was given', () => {
    sandbox.answer = { kind: 'timeout', cpuMs: 51 };
    const waits = new StartWaits();
    const charged: number[] = [];
    expect(probePattern(honest, '', () => 1_000, waits, (ms) => charged.push(ms))).toMatch(/superlinear backtracking \(still running after 51ms on a 16-character input/);
    expect(charged).toEqual([1_000]);
    expect(waits.spent).toBe(false);
  });

  it('given less than it takes to be sure, says nothing of the pattern, and is charged all it was given', () => {
    sandbox.answer = { kind: 'timeout', cpuMs: 10 };
    const waits = new StartWaits();
    const charged: number[] = [];
    expect(probePattern(honest, '', () => 400, waits, (ms) => charged.push(ms))).toBe(NO_TIME_TO_PROBE);
    expect(charged).toEqual([400]);
    expect(waits.spent).toBe(false);
  });

  it('after matches that ran, is the pattern’s when what they ran and what it can have run come past the budget together', () => {
    let asked = 0;
    sandbox.answer = { kind: 'match', cpuMs: 10 };
    const waits = new StartWaits();
    const verdict = probePattern(honest, '', () => {
      // The fifth match is stopped, having run at most 11 ms: 40 and 11 are past the budget.
      if (++asked === 5) sandbox.answer = { kind: 'timeout', cpuMs: 11 };
      return 1_000;
    }, waits);
    expect(verdict).toMatch(/still running after 51ms/);
  });
});

describe('on a clock that reads CPU time in steps of 16 ms, as Windows does', () => {
  beforeEach(() => {
    __setSandboxCpuClockForTests(16);
  });

  it('nine matches that read a step each, 144 ms, are what that clock can read of matches of microseconds: passed', () => {
    expect(probePattern(honest, '', reading(Array(9).fill(16)), new StartWaits())).toBeNull();
  });

  it('ten, 160 ms, are past what it can read of them, and the pattern is refused as superlinear', () => {
    expect(probePattern(honest, '', reading(Array(10).fill(16)), new StartWaits())).toMatch(/superlinear backtracking \(still running after 160ms on a 32-character input/);
  });

  it('ten that read a step among ten that read none are refused as ten alone are: what is allowed is for the readings, not the matches', () => {
    expect(probePattern(honest, '', reading([...Array(10).fill(0), ...Array(10).fill(16)]), new StartWaits())).toMatch(/still running after 160ms on a 128-character input/);
  });

  it('one match that reads 83 ms is past the budget and a step: refused', () => {
    expect(probePattern(honest, '', reading([83]), new StartWaits())).toMatch(/still running after 83ms on a 16-character input/);
  });

  it('a match whose reading is past its wall time is read as read: a sample, which cut to the wall time would read low', () => {
    sandbox.answer = { kind: 'match', cpuMs: 16, ranMs: 2 };
    expect(regexBacktrackingBudgetExceeded(honest)).toMatch(/superlinear backtracking \(still running after 160ms on a 32-character input/);
  });

  it('a match stopped at its deadline, read at 51 ms, is inside what one reading can be off by: the host held it up', () => {
    sandbox.answer = { kind: 'timeout', cpuMs: 51 };
    const waits = new StartWaits();
    expect(probePattern(honest, '', () => 1_000, waits)).toBe(PROBE_NOT_RUN);
    expect(waits.spent).toBe(true);
  });
});

describe('the clock step a probe allows for', () => {
  it('is none on a clock read finer than a step: a reading past its match’s wall time is that wall time, and the sum is held to 50 ms', () => {
    expect(allowedClockStepMs()).toBe(0);
    sandbox.answer = { kind: 'match', cpuMs: 16, ranMs: 2 };
    // Twenty readings of 16 ms on matches of 2 ms are 40 ms.
    expect(regexBacktrackingBudgetExceeded(honest)).toBeNull();
  });

  it('is none on a clock of 1 ms steps, as CI’s Linux runners read: twenty of them are 20 ms, and 52 ms of readings are refused as on a finer clock', () => {
    __setSandboxCpuClockForTests(1);
    expect(allowedClockStepMs()).toBe(0);
    sandbox.answer = { kind: 'match', cpuMs: 2.6 };
    expect(regexBacktrackingBudgetExceeded(honest)).toMatch(/still running after 52ms/);
  });

  it('is a step of 2.5 ms, twenty of which come to the 50 ms', () => {
    __setSandboxCpuClockForTests(2.5);
    expect(allowedClockStepMs()).toBe(2.5);
  });

  it('is the step the sandbox’s worker measured, where no test sets one', () => {
    __setSandboxCpuClockForTests();
    sandbox.answer = undefined;
    // The real sandbox runs these matches, and its first worker measures the clock.
    expect(regexBacktrackingBudgetExceeded(honest)).toBeNull();
    const stepMs = cpuClockStepMs();
    expect(stepMs).toBeGreaterThan(0);
    expect(allowedClockStepMs()).toBe(stepMs * 20 >= 50 ? stepMs : 0);
  });
});
