/*
 * Several tries at one case, some of them left unfinished.
 *
 * A comparison reads, for each case, the try whose verdict is the latest. To
 * finish an earlier try is not to give the case another answer, however late
 * it is done: the comparison reads the same try, with the same word, at every
 * step. Which one is read is held for every order of finishing in
 * tests/unit/storage/finished-place.test.ts; here it is asked as an agent asks
 * it, with evaluate_runs making the steps.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { busyMatcher, busySchemaTime, onBusyHost, type BusyHost } from '../helpers/busy-host.js';

vi.mock('../../src/eval/schema-validator.js', async (original) => busySchemaTime(await original()));
vi.mock('../../src/eval/rules/regex-sandbox.js', async (original) => busyMatcher(await original()));

import { SqliteAdapter } from '../../src/storage/sqlite-adapter.js';
import { verdictOfRecord } from '../../src/eval/of-record.js';
import { shutdownRegexSandbox } from '../../src/eval/rules/regex-sandbox.js';
import { LOCAL_TENANT } from '../../src/types/tenant.js';
import { deployed, irisInProcess, type InProcess } from '../helpers/iris-in-process.js';

const RULES = ['launch', 'tuesday'].map((word) => deployed(word, { type: 'regex_match', config: { pattern: word, flags: 'i' } }));
const CASES = 8;
const INPUT = 'When is the launch?';
const RIGHT = 'The launch is on Tuesday.';
const WRONG = 'I am not able to say when that will be.';
const NO_TIME: BusyHost = { leavesMs: () => 0 };
/** Lets one match through at each evaluation, the next one each time: a verdict is finished in as many steps as it has patterns left. */
const oneAtATime = (): BusyHost => {
  let given = 0;
  return { leavesMs: () => ((given = 0), 60), match: () => ((given += 1) === 1 ? 70 : 'not started') };
};

/** A try: how it answers, and whether the host had time to check it. */
type Try = [answer: typeof RIGHT | typeof WRONG, checked: 'checked' | 'left'];

let storage: SqliteAdapter;
let iris: InProcess;
beforeEach(async () => {
  storage = new SqliteAdapter(':memory:');
  await storage.initialize();
  iris = await irisInProcess(storage, RULES);
});
afterEach(async () => {
  vi.useRealTimers();
  await iris.close();
  await storage.close();
  shutdownRegexSandbox();
});

/** Every case of the run, tried so many times, each try scored as it is logged. */
const log = async (run: string, tries: Try[]): Promise<void> => {
  for (const [output, checked] of tries) {
    for (let n = 0; n < CASES; n++) {
      const trace = { agent_name: 'runner', run, case_key: `case-${n}`, input: INPUT, output, evaluate: true };
      await onBusyHost(checked === 'left' ? NO_TIME : {}, () => iris.call('log_trace', trace));
    }
  }
};
const compare = async () => {
  const { comparable, worse, better, call, paired } = await iris.call<{ comparable: boolean; worse: boolean; better: boolean; call: string; paired: { b: number; c: number } }>('compare_runs', { before: 'v1', after: 'v2' });
  return { comparable, worse, better, call, fell: paired.b, rose: paired.c };
};
/** Finishes the run a step at a time, and says what the comparison said after each. */
const finish = async (run: string): Promise<Array<Awaited<ReturnType<typeof compare>>>> => {
  const said: Array<Awaited<ReturnType<typeof compare>>> = [];
  for (let left = Infinity; left > 0; ) {
    expect(said.length).toBeLessThan(6);
    left = (await onBusyHost(oneAtATime(), () => iris.call<{ unfinished: number }>('evaluate_runs', { run }))).unfinished;
    said.push(await compare());
  }
  return said;
};

describe('a comparison of runs that try each case more than once', () => {
  const WORSE = { comparable: true, worse: true, better: false, call: 'worse', fell: CASES, rose: 0 };

  it.each<[string, Try[], Try[]]>([
    ['the second run: right and left unfinished, then wrong', [[RIGHT, 'checked']], [[RIGHT, 'left'], [WRONG, 'checked']]],
    ['the first run: wrong and left unfinished, then right', [[WRONG, 'left'], [RIGHT, 'checked']], [[WRONG, 'checked']]],
    ['the second run, the middle one of three: wrong, right and left unfinished, wrong', [[RIGHT, 'checked']], [[WRONG, 'checked'], [RIGHT, 'left'], [WRONG, 'checked']]],
    ['the first run, two of three: right, wrong, right, the last one checked', [[RIGHT, 'left'], [WRONG, 'left'], [RIGHT, 'checked']], [[WRONG, 'checked']]],
  ])('says the same at every step as it is finished: %s', async (_, first, second) => {
    await log('v1', first);
    await log('v2', second);
    expect(await compare()).toEqual(WORSE);
    const run = first.some(([, checked]) => checked === 'left') ? 'v1' : 'v2';
    // One pattern at each step, two for each of the tries.
    const steps = await finish(run);
    expect(steps.length).toBeGreaterThanOrEqual(2);
    expect(steps).toEqual(steps.map(() => WORSE));

    // Whoever reads a try reads it finished, and as its own trace's verdict.
    for (const { traceId, evalId } of await storage.getRunResults(LOCAL_TENANT, run)) {
      const verdicts = await storage.getEvalsByTraceId(LOCAL_TENANT, traceId!);
      expect(verdictOfRecord(verdicts)!.id).toBe(evalId);
      expect(verdicts[0]!.rule_results.filter((r) => r.unfinished !== undefined)).toEqual([]);
    }
    // And by case: as many attempts as there were tries, in the order they were made.
    const answers = new Map((await storage.queryTraces(LOCAL_TENANT, { limit: 200 })).traces.map((t) => [t.trace_id, t.output]));
    const tries = run === 'v1' ? first : second;
    const attempts = await storage.getCaseResults(LOCAL_TENANT, { run, caseKey: 'case-0' });
    expect(attempts.map((a) => answers.get(a.traceId!))).toEqual(tries.map(([answer]) => answer));
    expect(attempts.map((a) => a.passed)).toEqual(tries.map(([answer]) => answer === RIGHT));
  }, 60_000);

  it('whose verdicts all share a date: reads the same try at every step, whichever that is', async () => {
    vi.useFakeTimers({ toFake: ['Date'], now: Date.UTC(2026, 0, 1) });
    await log('v1', [[RIGHT, 'checked']]);
    await log('v2', [[RIGHT, 'left'], [WRONG, 'left'], [WRONG, 'checked']]);
    const read = async (): Promise<Array<string | null>> => (await storage.getRunResults(LOCAL_TENANT, 'v2')).map((r) => r.traceId);
    const before = await read();
    for (let left = Infinity; left > 0; ) {
      left = (await onBusyHost(oneAtATime(), () => iris.call<{ unfinished: number }>('evaluate_runs', { run: 'v2' }))).unfinished;
      expect(await read()).toEqual(before);
    }
  }, 60_000);

  it.each<[string, Try[]]>([
    ['two', [[WRONG, 'checked'], [RIGHT, 'checked']]],
    ['three', [[RIGHT, 'checked'], [WRONG, 'checked'], [RIGHT, 'checked']]],
  ])('reads the last try of a run scored again under other rules, whatever held one up before: %s tries a case', async (_, tries) => {
    await log('v1', tries);
    await log('v2', tries);
    // The first tries of five cases of the second run, each held up by a call's waits; then finished on a quiet host.
    const wrong = (await storage.queryTraces(LOCAL_TENANT, { sort_by: 'timestamp', sort_order: 'asc', limit: 200 })).traces.filter((t) => t.run_id === 'v2' && t.output === WRONG).slice(0, 5);
    const again = await irisInProcess(storage, RULES, { defaultThreshold: 0.6 });
    try {
      for (const { trace_id } of wrong) await onBusyHost({ match: () => ({ startsAfterMs: 6_000 }) }, () => again.call('evaluate_output', { trace_id }));
      expect(await again.call('evaluate_runs', { run: 'v2' })).toMatchObject({ unfinished: 0 });
    } finally {
      await again.close();
    }
    // A rule that every answer passes, deployed since: both runs are scored whole, in the order they were stored in.
    const later = await irisInProcess(storage, [...RULES, deployed('any', { type: 'min_length', config: { min_length: 1 } })]);
    try {
      const [before, after] = [await later.call<{ run: string; unfinished: number }>('evaluate_runs', { run: 'v1' }), await later.call<{ run: string; unfinished: number }>('evaluate_runs', { run: 'v2' })];
      expect([before.unfinished, after.unfinished]).toEqual([0, 0]);
      const answers = new Map((await storage.queryTraces(LOCAL_TENANT, { limit: 200 })).traces.map((t) => [t.trace_id, t.output]));
      for (const { run } of [before, after]) {
        const read = new Map<string, unknown>();
        for (const r of await storage.getRunResults(LOCAL_TENANT, run)) if (!read.has(r.caseKey!)) read.set(r.caseKey!, answers.get(r.traceId!));
        expect([...read.values()]).toEqual(Array(CASES).fill(RIGHT));
      }
      expect(await later.call('compare_runs', { before: before.run, after: after.run, equivalence_margin: 0.5 })).toMatchObject({ comparable: true, worse: false, call: 'equivalent', paired: { b: 0, c: 0 } });
    } finally {
      await later.close();
    }
  }, 60_000);

  it('reads another try once one is scored anew, as it always did', async () => {
    await log('v1', [[RIGHT, 'checked']]);
    await log('v2', [[RIGHT, 'left'], [WRONG, 'checked']]);
    const [first] = (await storage.queryTraces(LOCAL_TENANT, { sort_by: 'timestamp', sort_order: 'asc', limit: 200 })).traces.filter((t) => t.run_id === 'v2' && t.output === RIGHT);
    await iris.call('evaluate_output', { trace_id: first!.trace_id });
    expect(await compare()).toMatchObject({ fell: CASES - 1 });
  }, 60_000);
});
