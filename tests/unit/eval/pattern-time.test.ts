/*
 * What a rule's pattern takes is paid from the time an evaluation may spend
 * on schemas and patterns (custom.ts, runSandboxed): the match's own time in
 * the worker, never the wait for the worker; a match is given what is left;
 * one stopped short of the full budget says the time was spent, and is no
 * breach; and a stopped worker is started again only on the request's own
 * time.
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import { clearStops, expectAnsweredAsRead, recordingStops, stops } from '../../helpers/stopped-matches.js';

vi.mock('../../../src/eval/rules/regex-sandbox.js', async (original) => recordingStops(await original()));

import { __setSandboxStartDelayForTests, regexSandboxRunning, sandboxedRegexTest, shutdownRegexSandbox, REGEX_MATCH_BUDGET_MS } from '../../../src/eval/rules/regex-sandbox.js';
import { createCustomRule } from '../../../src/eval/rules/custom.js';
import { TimeAllowance } from '../../../src/eval/deadline.js';
import { RUN_CHECKING_BUDGET_MS, schemaTimeForEvaluation, schemaTimeForRequest, UNCOUNTED_PER_EVALUATION_MS } from '../../../src/eval/schema-validator.js';
import type { EvalContext, RuleAnswer } from '../../../src/types/eval.js';
import { NEVER_STARTED_MS } from '../../helpers/start-delays.js';

const REQUEST_SPENT = 'the time one request may spend on schemas and patterns, shared by everything it checks, was spent';
const EVALUATION_SPENT = 'the time one evaluation may spend on schemas and patterns was spent';
const NOT_JUDGED = 'The rule did not judge this output; a gate that must fail closed should treat budgetExceeded skips as failures.';
/** Three repeats of one character before one that never comes: cubic on a run of x's. */
const SLOW = '^x*x*x*y$';
/** Seconds of matching under SLOW. */
const LONG = 'x'.repeat(2_000);
const HONEST = '\\bTuesday\\b';
const ON_TUESDAY = 'The launch is on Tuesday.';

type Skipped = RuleAnswer & { skipReason?: string; budgetExceeded?: boolean; stoppedBy?: string };
function judge(pattern: string, output: string, schemaTime?: TimeAllowance, regexBudget = { breaches: 0 }): Skipped {
  return createCustomRule({ name: 'shape', type: 'regex_match', config: { pattern } }).evaluate({ output, regexBudget, ...(schemaTime ? { schemaTime } : {}) } as EvalContext) as Skipped;
}

afterEach(() => {
  __setSandboxStartDelayForTests(0);
  shutdownRegexSandbox();
  clearStops();
});

describe('the time a rule\'s pattern takes', () => {
  it('is the match\'s own time in the worker, not the wait for the worker to be scheduled', () => {
    sandboxedRegexTest('a', '', 'a');
    __setSandboxStartDelayForTests(1_000);
    const time = new TimeAllowance(500);
    const answer = judge(HONEST, ON_TUESDAY, time);
    // Charged the 1,000 ms it waited to start, the match would have none of its 500 ms left. What it is charged is its own wall time in the worker: a fraction of a millisecond on a quiet machine and more on a busy one, where a host that holds the thread for the whole 100 ms a match may take stops it, and the rule is answered as the stop read, charged the 100 ms. Either way most of the 500 is left.
    if (stops.length === 0) expect(answer).toMatchObject({ passed: true });
    else expectAnsweredAsRead(answer, stops[0]);
    expect(time.leftMs).toBeGreaterThan(0);
    __setSandboxStartDelayForTests(0);
    // A match that runs a while is charged what it ran, to the microsecond, and no more than the wall. A host that holds it for the whole 100 ms a match may take stops it, and it is charged the 100 ms: there the test shows what a stop can, a charge above 0.05 ms and no more than the wall.
    const charged = new TimeAllowance(2_000);
    const before = stops.length;
    const started = performance.now();
    const slow = judge(SLOW, 'x'.repeat(150), charged);
    const took = performance.now() - started;
    if (stops.length === before) expect(slow).toMatchObject({ passed: false, message: 'Regex pattern did not match' });
    else expectAnsweredAsRead(slow, stops[before]);
    expect(2_000 - charged.leftMs).toBeGreaterThan(0.05);
    expect(2_000 - charged.leftMs).toBeLessThanOrEqual(took);
  });

  it('is given what is left, and a match stopped short of the budget says the time was spent: not a breach', () => {
    const time = new TimeAllowance(30);
    const breaches = { breaches: 0 };
    const r = judge(SLOW, LONG, time, breaches);
    expect(r).toMatchObject({ passed: false, skipped: true, skipClass: 'defeated', skipReason: `Regex evaluation stopped after the 30 ms that were left: ${EVALUATION_SPENT}. ${NOT_JUDGED}` });
    // A limit left it unjudged, the evaluation's time, and not its pattern's own cost.
    expect(r).toMatchObject({ budgetExceeded: true, stoppedBy: 'evaluation_time' });
    expect(breaches.breaches).toBe(0);
    expect(time.undone).toBe(1);
    expect(time.leftMs).toBe(0);
  });

  it('given the whole budget, a pattern still running at its end is a breach, as before, and is charged the budget', () => {
    const time = new TimeAllowance(RUN_CHECKING_BUDGET_MS);
    const breaches = { breaches: 0 };
    const r = judge(SLOW, LONG, time, breaches);
    expect(stops).toHaveLength(1);
    // Charged the budget either way: the thread was held for it.
    expect(time.leftMs).toBe(RUN_CHECKING_BUDGET_MS - REGEX_MATCH_BUDGET_MS);
    if (expectAnsweredAsRead(r, stops[0]) === 'backtracked') {
      expect(breaches.breaches).toBe(1);
      expect(time.undone).toBe(0);
    } else {
      // Where it ran less than half of its 100 ms, the host held it up: not a breach, and left undone.
      expect(breaches.breaches).toBe(0);
      expect(time.undone).toBe(1);
    }
  });

  it('with no allowance, a rule called on its own, a match has the whole budget', () => {
    expectAnsweredAsRead(judge(SLOW, LONG), stops[0]);
    expect(stops).toHaveLength(1);
    // A host that holds the honest match for the whole 100 ms stops it there. The stops recorded are those of matches given the whole budget, so that stop shows the match had all of it, as the stop before it does.
    const honest = judge(HONEST, ON_TUESDAY);
    if (stops.length === 1) expect(honest).toMatchObject({ passed: true });
    else expectAnsweredAsRead(honest, stops[1]);
  });

  it('with no time left the pattern is not run, and the reason names whose time it was', () => {
    // The worker is running, so nothing but the time keeps the pattern from it.
    sandboxedRegexTest('a', '', 'a');
    const evaluation = new TimeAllowance(10);
    evaluation.charge(10);
    expect(judge(HONEST, ON_TUESDAY, evaluation)).toMatchObject({
      passed: false,
      skipped: true,
      skipClass: 'defeated',
      skipReason: `Regex evaluation skipped: ${EVALUATION_SPENT}, so the pattern was not run. ${NOT_JUDGED}`,
      budgetExceeded: true,
      stoppedBy: 'evaluation_time',
    });
    expect(evaluation.undone).toBe(1);

    const request = schemaTimeForRequest();
    request.charge(RUN_CHECKING_BUDGET_MS);
    const inIt = schemaTimeForEvaluation(request);
    inIt.charge(UNCOUNTED_PER_EVALUATION_MS);
    expect(judge(HONEST, ON_TUESDAY, inIt)).toMatchObject({ skipReason: `Regex evaluation skipped: ${REQUEST_SPENT}, so the pattern was not run. ${NOT_JUDGED}`, budgetExceeded: true, stoppedBy: 'request_time' });
    expect(request.undone).toBe(1);
    // Not run, so not stopped either.
    expect(regexSandboxRunning()).toBe(true);
  });

  it('past the request\'s time, an evaluation still matches in its own first milliseconds, and the worker a match stopped is not started again on them', () => {
    const request = schemaTimeForRequest();
    request.charge(RUN_CHECKING_BUDGET_MS);
    sandboxedRegexTest('a', '', 'a');
    const first = schemaTimeForEvaluation(request);
    expect(first.countedLeftMs).toBe(0);
    const honest = judge(HONEST, ON_TUESDAY, first);
    // The evaluation's own milliseconds are wall time, and the honest match is charged what it took of them. A host that holds it past them stops it there, and it is the match stopped. Otherwise a pattern that backtracks is stopped on the next evaluation's, which what the honest match took does not reach.
    const stopped = honest.passed === true ? judge(SLOW, LONG, schemaTimeForEvaluation(request)) : honest;
    expect(stopped.skipReason).toMatch(new RegExp(`^Regex evaluation stopped after the \\d+ ms that were left: ${REQUEST_SPENT}\\. `));
    expect(stopped).toMatchObject({ budgetExceeded: true, stoppedBy: 'request_time' });
    expect(regexSandboxRunning()).toBe(false);

    const next = schemaTimeForEvaluation(request);
    expect(next.leftMs).toBe(UNCOUNTED_PER_EVALUATION_MS);
    expect(judge(HONEST, ON_TUESDAY, next)).toMatchObject({
      skipReason: `Regex evaluation skipped: ${REQUEST_SPENT}, and starting the matcher, which is not running, is paid from that time, so the pattern was not run. ${NOT_JUDGED}`,
      budgetExceeded: true,
      stoppedBy: 'request_time',
    });
    expect(regexSandboxRunning()).toBe(false);
    expect(request.undone).toBe(2);

    // A request with time of its own starts it again. A host that holds the match for the whole 100 ms a match may take stops it, and the answer is read as the stop read: a stop at the 100 ms is a match the started worker ran.
    const fresh = schemaTimeForEvaluation(schemaTimeForRequest());
    expect(fresh.countedLeftMs).toBe(RUN_CHECKING_BUDGET_MS);
    const stoppedBefore = stops.length;
    const again = judge(HONEST, ON_TUESDAY, fresh);
    if (stops.length === stoppedBefore) {
      expect(again).toMatchObject({ passed: true });
      expect(regexSandboxRunning()).toBe(true);
    } else expectAnsweredAsRead(again, stops[stoppedBefore]);
  });

  it('a match the sandbox could not run is charged its wait, so the patterns after it are not run on that time', () => {
    sandboxedRegexTest('a', '', 'a');
    // The worker not starting the match in five seconds: the sandbox gives up on it and stops the worker.
    __setSandboxStartDelayForTests(NEVER_STARTED_MS);
    const time = new TimeAllowance(RUN_CHECKING_BUDGET_MS);
    const started = performance.now();
    expect(judge(HONEST, ON_TUESDAY, time)).toMatchObject({ skipReason: `Regex evaluation skipped: the host was too busy to start a match, so the pattern was not run. ${NOT_JUDGED}`, budgetExceeded: true, stoppedBy: 'start_waits' });
    expect(time.undone).toBe(1);
    expect(time.leftMs).toBeLessThan(1);
    // The next is not run, and the worker is not started for it: one wait, not one for each rule.
    const next = judge(HONEST, ON_TUESDAY, time);
    expect(next.skipped).toBe(true);
    expect(next).toMatchObject({ skipReason: `Regex evaluation skipped: ${EVALUATION_SPENT}, so the pattern was not run. ${NOT_JUDGED}`, budgetExceeded: true, stoppedBy: 'evaluation_time' });
    expect(regexSandboxRunning()).toBe(false);
    expect(performance.now() - started).toBeLessThan(10_000);
  }, 30_000);
});
