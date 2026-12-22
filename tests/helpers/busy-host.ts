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
 */
import { StartWaits } from '../../src/eval/start-waits.js';

export interface BusyHost {
  /** How much time the evaluation has as it starts, of what its request has left; undefined for all that it really has. */
  leavesMs?: () => number | undefined;
  /** What becomes of a match: how long it ran, that it was started after a wait of so many ms, or that it was not. Undefined for what really does. No wait takes the test's time. */
  match?: (pattern: string) => 'not started' | 'stopped' | number | { startsAfterMs: number } | undefined;
}

let host: BusyHost = {};

/** Does `work` on such a host. */
export async function onBusyHost<T>(busy: BusyHost, work: () => Promise<T>): Promise<T> {
  host = busy;
  try {
    return await work();
  } finally {
    host = {};
  }
}

type SchemaValidator = typeof import('../../src/eval/schema-validator.js');
type RegexSandbox = typeof import('../../src/eval/rules/regex-sandbox.js');

export function busySchemaTime(actual: SchemaValidator): SchemaValidator {
  return {
    ...actual,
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
      if (does === 'stopped') return { kind: 'timeout' };
      if (typeof does === 'object') waits.waited(does.startsAfterMs, true);
      const result = actual.sandboxedRegexTest(pattern, flags, input, budgetMs, typeof does === 'object' ? new StartWaits() : waits);
      return does === undefined || typeof does === 'object' || result.kind !== 'match' ? result : { ...result, durationMs: does, ranMs: does };
    },
  };
}
