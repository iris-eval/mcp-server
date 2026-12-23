/*
 * A host too busy for the checks of an evaluation, said and not waited for.
 *
 * What an evaluation has for its schemas and patterns is what the request it
 * is part of has left, and a match it asks for may never be started, or be
 * stopped. The real ones take seconds of a machine's time to bring about, and
 * a search over thousands of evaluations has none of those to spend. So this
 * stands in at the two places all of them come through, whichever door the
 * evaluation came by: what the evaluation is given to spend
 * (schemaTimeForEvaluation) and the matcher (sandboxedRegexTest). A test that
 * uses it mocks both modules:
 *
 *   vi.mock('../../src/eval/schema-validator.js', async (original) => busySchemaTime(await original()));
 *   vi.mock('../../src/eval/rules/regex-sandbox.js', async (original) => busyMatcher(await original()));
 *
 * And a host with time to spare, whose checks finish however slow the
 * machine: the one a test holds the others up to. A test that uses one mocks
 * the module of the time allowances as well:
 *
 *   vi.mock('../../src/eval/deadline.js', async (original) => unhurried(await original()));
 */
import { StartWaits } from '../../src/eval/start-waits.js';

export interface BusyHost {
  /** How much time the evaluation has as it starts, of what its request has left; undefined for all that it really has. */
  leavesMs?: () => number | undefined;
  /** What becomes of a match: how long it ran, that it was started after a wait of so many ms, or that it was not. Undefined for what really does. No wait takes the test's time. */
  match?: (pattern: string) => 'not started' | 'stopped' | number | { startsAfterMs: number } | undefined;
  /**
   * Its checks' limits, as so many times the real ones: each allowance for
   * schemas and patterns that an evaluation or a request is given
   * (deadline.ts, TimeAllowance), each turn a check is stopped at
   * (finishesWithin), and the budget of each match; and the whole time an
   * evaluation is judged to have had (unfinished.ts, hasTheWholeTime) is the
   * longer one. The real ones are sized for a server's work, and a machine
   * slow enough spends them on honest checks, which are then left undone as
   * if the trace had asked too much. Undefined for the real ones.
   */
  timeToSpare?: number;
}

let host: BusyHost = {};

/** Does `work` on such a host. */
export async function onBusyHost<T>(busy: BusyHost, work: () => Promise<T>): Promise<T> {
  if (busy.timeToSpare !== undefined && !spareTimeMocked) throw new Error("a host with time to spare needs deadline.js mocked: vi.mock('../../src/eval/deadline.js', async (original) => unhurried(await original()))");
  host = busy;
  try {
    return await work();
  } finally {
    host = {};
  }
}

type SchemaValidator = typeof import('../../src/eval/schema-validator.js');
type RegexSandbox = typeof import('../../src/eval/rules/regex-sandbox.js');
type Deadline = typeof import('../../src/eval/deadline.js');

/** Whether deadline.js is mocked with unhurried, without which a host's time to spare would be the real time. */
let spareTimeMocked = false;

/** The allowances and turns of the checks, each made as many times as long as the host's time to spare says (BusyHost.timeToSpare). */
export function unhurried(actual: Deadline): Deadline {
  const times = (): number => host.timeToSpare ?? 1;
  class TimeAllowance extends actual.TimeAllowance {
    constructor(ms: number, of?: InstanceType<Deadline['TimeAllowance']>, terms?: { uncountedMs?: number; whose?: string }) {
      super(ms * times(), of, terms);
    }
  }
  spareTimeMocked = true;
  return { ...actual, TimeAllowance, finishesWithin: (ms, work) => actual.finishesWithin(ms * times(), work) };
}

export function busySchemaTime(actual: SchemaValidator): SchemaValidator {
  return {
    ...actual,
    // What an evaluation is judged to have had the whole of (unfinished.ts, hasTheWholeTime): on a host with time to spare, its whole time. The module types it as its one value.
    get RUN_CHECKING_BUDGET_MS(): SchemaValidator['RUN_CHECKING_BUDGET_MS'] {
      return (actual.RUN_CHECKING_BUDGET_MS * (host.timeToSpare ?? 1)) as SchemaValidator['RUN_CHECKING_BUDGET_MS'];
    },
    schemaTimeForEvaluation: (request) => {
      const left = host.leavesMs?.();
      if (left === undefined) return actual.schemaTimeForEvaluation(request);
      const spent = actual.schemaTimeForRequest(request);
      spent.charge(actual.RUN_CHECKING_BUDGET_MS - left);
      const own = actual.schemaTimeForEvaluation(spent);
      // The first of it is not counted against the request, and is there however little that has left (UNCOUNTED_PER_EVALUATION_MS).
      own.charge(Math.max(0, own.leftMs - left));
      return own;
    },
  };
}

export function busyMatcher(actual: RegexSandbox): RegexSandbox {
  return {
    ...actual,
    sandboxedRegexTest: (pattern, flags, input, budgetMs, waits = new StartWaits()) => {
      if (waits.spent) return { kind: 'not_started' };
      const does = host.match?.(pattern);
      if (does === 'not started' || (typeof does === 'object' && does.startsAfterMs > waits.leftMs)) {
        waits.gaveUp();
        return { kind: 'not_started' };
      }
      // Stopped at its deadline, having run on a CPU all the time it was given.
      if (does === 'stopped') return { kind: 'timeout', cpuMs: budgetMs ?? actual.REGEX_MATCH_BUDGET_MS };
      if (typeof does === 'object') waits.waited(does.startsAfterMs, true);
      const budget = host.timeToSpare === undefined ? budgetMs : (budgetMs ?? actual.REGEX_MATCH_BUDGET_MS) * host.timeToSpare;
      const result = actual.sandboxedRegexTest(pattern, flags, input, budget, typeof does === 'object' ? new StartWaits() : waits);
      return does === undefined || typeof does === 'object' || result.kind !== 'match' ? result : { ...result, ranMs: does, cpuMs: does };
    },
  };
}
