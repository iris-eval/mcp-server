/*
 * A baseline that was scored on a busy host, against a run that broke
 * something.
 *
 * Sixty cases, two critical patterns, and a second run that fails both on
 * fifteen of them. The host had no time for the patterns on 41 of the first
 * run's cases, so those are not checked, and are not passes. The comparison
 * is asked as an agent asks it (compare_runs) and as the dashboard does
 * (POST /api/v1/compare): nothing may read as fine until the first run is
 * finished, by the very call the answer names, and then it reads worse.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { busyMatcher, busySchemaTime, onBusyHost } from '../helpers/busy-host.js';

vi.mock('../../src/eval/schema-validator.js', async (original) => busySchemaTime(await original()));
vi.mock('../../src/eval/rules/regex-sandbox.js', async (original) => busyMatcher(await original()));

import { SqliteAdapter } from '../../src/storage/sqlite-adapter.js';
import { shutdownRegexSandbox } from '../../src/eval/rules/regex-sandbox.js';
import { LOCAL_TENANT } from '../../src/types/tenant.js';
import { deployed, irisInProcess, type InProcess } from '../helpers/iris-in-process.js';

const RULES = [deployed('tuesday', { type: 'regex_match', config: { pattern: 'tuesday', flags: 'i' } }), deployed('launch', { type: 'regex_match', config: { pattern: 'launch', flags: 'i' } })];
const CASES = 60;
const CHECKED = 19;
/** Every fourth case. */
const broke = (n: number): boolean => n % 4 === 0;

let storage: SqliteAdapter;
let iris: InProcess;

beforeEach(async () => {
  storage = new SqliteAdapter(':memory:');
  await storage.initialize();
  iris = await irisInProcess(storage, RULES);
});
afterEach(async () => {
  await iris.close();
  await storage.close();
  shutdownRegexSandbox();
});

const log = async (run: string, fails: (n: number) => boolean): Promise<void> => {
  for (let n = 0; n < CASES; n++) {
    const output = fails(n) ? 'I am not able to say when that will be.' : 'The launch is on Tuesday.';
    await iris.call('log_trace', { agent_name: 'runner', run, case_key: `case-${n}`, input: 'When is the launch?', output });
  }
};
/** Scores a run where the first `time` of its cases have time for the patterns, and no other has. */
const scoreWithTimeFor = async (time: number, run: string, into: string): Promise<Record<string, unknown>> => {
  let scored = 0;
  return onBusyHost({ leavesMs: () => (scored++ < time ? undefined : 0) }, () => iris.call('evaluate_runs', { run, into }));
};
const RUNS = { before: 'one', after: 'two' };

it('a run that broke fifteen cases of sixty: not comparable while the baseline is not finished, and worse once it is', async () => {
  await log('v1', () => false);
  await log('v2', broke);
  expect(await scoreWithTimeFor(CHECKED, 'v1', 'one')).toMatchObject({ evaluated: 60, passed: 19, not_checked: 41, unfinished: 41 });
  expect(await scoreWithTimeFor(CASES, 'v2', 'two')).toMatchObject({ evaluated: 60, passed: 45, unfinished: 0 });

  // What the comparison reads of each such case: the rules that left checks, and that both are critical.
  const left = (await storage.getRunResults(LOCAL_TENANT, 'one')).flatMap((r) => (r.leftBy === undefined ? [] : [r.leftBy]));
  expect(left).toEqual(Array(41).fill(['tuesday', 'launch'].map((rule) => ({ rule, critical: true }))));

  const first = await iris.call<{ incomparable_because: string[]; critical_rises: unknown }>('compare_runs', RUNS);
  expect(first).toMatchObject({ comparable: false, forced: false, worse: false, better: false, improvement_withheld: true, call: 'undetermined', method: 'paired-mcnemar', before: { passed: 19, unfinished: 41 }, after: { passed: 45 } });
  expect(first.incomparable_because).toEqual([expect.stringMatching(/^the first run, "one", is not finished: 41 cases of it .* Call evaluate_runs with run "v1" until its answer says unfinished 0, and compare again$/)]);
  expect(first.critical_rises).toMatchObject([{ before: 0, after: 15 }, { before: 0, after: 15 }]);
  expect(await iris.post('/api/v1/compare', RUNS)).toEqual(JSON.parse(JSON.stringify(first)));

  expect(await iris.call('evaluate_runs', { run: 'v1' })).toMatchObject({ run: 'one', unfinished: 0 });
  const now = await iris.call('compare_runs', RUNS);
  expect(now).toMatchObject({ comparable: true, incomparable_because: [], worse: true, better: false, call: 'worse', before: { passed: 60, unfinished: 0 }, after: { passed: 45 } });
  expect(await iris.post('/api/v1/compare', RUNS)).toMatchObject({ comparable: true, call: 'worse' });
}, 60_000);

it('a run that fails every case: not equivalent to a baseline that was not checked, whatever the margin', async () => {
  await log('v1', () => false);
  await log('v2', () => true);
  await scoreWithTimeFor(0, 'v1', 'one');
  await scoreWithTimeFor(CASES, 'v2', 'two');
  const asked = { ...RUNS, equivalence_margin: 0.1 };
  const holds = { equivalent_within: { holds: false, interval: { hi: expect.closeTo(0.043, 2) as number } } };
  expect(await iris.call('compare_runs', asked)).toMatchObject({ comparable: false, worse: false, call: 'undetermined', before: { passed: 0 }, after: { passed: 0 }, ...holds });
  expect(await iris.call('compare_runs', { ...asked, force: true })).toMatchObject({ comparable: false, forced: true, call: 'undetermined', ...holds });
  await iris.call('evaluate_runs', { run: 'v1' });
  expect(await iris.call('compare_runs', asked)).toMatchObject({ comparable: true, worse: true, call: 'worse' });
}, 60_000);

/**
 * What a stored pass can still become. Left without a critical pattern, a case
 * is stored as passed where the deployment accepts that (eval.onCriticalSkipped
 * "pass"). Left without the check of a tool call's arguments it is under any
 * setting, with no rule deployed: that one is weighed. Either can fail it.
 */
it.each([
  ['its critical patterns, which the deployment accepts unanswered', RULES, { onCriticalSkipped: 'pass' as const }, { output: 'I am not able to say when that will be.' }],
  ["the arguments of its tool calls, at the settings Iris ships", [], {}, { output: 'TODO: write the summary.', tools: [{ name: 'lookup', inputSchema: { type: 'object', properties: { q: { type: 'string', maxLength: 40 } }, required: ['q'] } }], tool_calls: [{ tool_name: 'lookup', input: { q: 7 }, output: 'none' }, { tool_name: 'lookup', input: {}, output: 'none' }] }],
])('a second run whose cases passed without %s, and can fail by it: not comparable until it is finished, and worse then', async (_, rules, settings, fails) => {
  const store = new SqliteAdapter(':memory:');
  await store.initialize();
  const server = await irisInProcess(store, rules, settings);
  try {
    for (let n = 0; n < 40; n++) {
      for (const [run, trace] of [['v1', {}], ['v2', fails]] as const) await server.call('log_trace', { agent_name: 'runner', run, case_key: `case-${n}`, input: 'When is the launch?', output: 'The launch is on Tuesday.', ...trace });
    }
    await server.call('evaluate_runs', { run: 'v1', into: 'one' });
    const scored = await onBusyHost({ leavesMs: () => 0 }, () => server.call<{ passed: number; unfinished: number }>('evaluate_runs', { run: 'v2', into: 'two' }));
    expect(scored).toMatchObject({ evaluated: 40, passed: 40, unfinished: 40 });
    expect((await store.getRunResults(LOCAL_TENANT, 'two')).map((r) => r.canFall)).toEqual(Array(40).fill(true));

    const now = await server.call<{ incomparable_because: string[]; summary: string }>('compare_runs', RUNS);
    expect(now).toMatchObject({ comparable: false, worse: false, better: false, call: 'undetermined', before: { passed: 40 }, after: { passed: 40, unfinished: 40 } });
    expect(now.incomparable_because).toEqual([expect.stringMatching(/^the second run, "two", is not finished: 40 cases of it passed .* Call evaluate_runs with run "v2" until its answer says unfinished 0, and compare again$/)]);
    expect(now.summary).toContain('40 cases in "two" were left with checks undone for want of time: call evaluate_runs with run "v2" to finish them');

    expect(await server.call('evaluate_runs', { run: 'v2', into: 'two' })).toMatchObject({ evaluated: 40, passed: 0, unfinished: 0 });
    expect(await server.call('compare_runs', RUNS)).toMatchObject({ comparable: true, worse: true, call: 'worse', after: { passed: 0 } });
  } finally {
    await server.close();
    await store.close();
  }
}, 60_000);

it('a second run whose cases passed without a rule that only reports: comparable, for that rule can fail none of them', async () => {
  const store = new SqliteAdapter(':memory:');
  await store.initialize();
  const server = await irisInProcess(store, RULES.map((rule) => ({ ...rule, severity: 'medium' })));
  try {
    for (const run of ['v1', 'v2']) for (let n = 0; n < 12; n++) await server.call('log_trace', { agent_name: 'runner', run, case_key: `case-${n}`, input: 'When is the launch?', output: run === 'v1' || n > 0 ? 'The launch is on Tuesday.' : 'I am not able to say when that will be.' });
    await server.call('evaluate_runs', { run: 'v1', into: 'one' });
    expect(await onBusyHost({ leavesMs: () => 0 }, () => server.call('evaluate_runs', { run: 'v2', into: 'two' }))).toMatchObject({ passed: 12, unfinished: 12 });
    expect(await server.call('compare_runs', RUNS)).toMatchObject({ comparable: true, call: 'undetermined', after: { passed: 12, unfinished: 12 } });
    expect(await server.call('evaluate_runs', { run: 'v2', into: 'two' })).toMatchObject({ passed: 12, unfinished: 0 });
    expect(await server.call('compare_runs', RUNS)).toMatchObject({ comparable: true, call: 'undetermined', after: { passed: 12 } });
  } finally {
    await server.close();
    await store.close();
  }
}, 60_000);

it('a case that two traces of the baseline ask: the one a comparison reads is the same once the other is finished', async () => {
  const input = 'When is the launch?';
  const wrong: string[] = [];
  /** Each case twice in v1: the first answer wrong and left unchecked, the later one right. */
  await onBusyHost({ leavesMs: () => 0 }, async () => {
    for (let n = 0; n < 6; n++) wrong.push((await iris.call('log_trace', { agent_name: 'runner', run: 'v1', case_key: `case-${n}`, input, output: 'I am not able to say when that will be.', evaluate: true })).trace_id as string);
  });
  for (let n = 0; n < 6; n++) await iris.call('log_trace', { agent_name: 'runner', run: 'v1', case_key: `case-${n}`, input, output: 'The launch is on Tuesday.', evaluate: true });
  await log('v2', () => true);
  await iris.call('evaluate_runs', { run: 'v2', into: 'two' });
  const compared = async (): Promise<unknown> => (await iris.call<{ paired: unknown }>('compare_runs', { before: 'v1', after: 'two' })).paired;
  const first = await compared();
  expect(first).toMatchObject({ b: 6, c: 0, pairs: 6 });
  expect(await iris.call('evaluate_runs', { run: 'v1' })).toMatchObject({ evaluated: 6, unfinished: 0 });
  expect(await compared()).toEqual(first);
  // One that is scored anew is the latest answer to its case, as it always was.
  for (const trace_id of wrong) await iris.call('evaluate_output', { trace_id });
  expect(await compared()).toMatchObject({ b: 0, c: 0, pairs: 6 });
}, 60_000);

/** Follows the calls that a `comparable: false` names, and answers with the comparison of the runs it says to compare then. */
async function following<T extends { comparable: boolean; incomparable_because: string[] }>(server: InProcess, asked: { before: string; after: string }): Promise<T> {
  const says = (await server.call<T>('compare_runs', asked)).incomparable_because.join(' ');
  const called = new Map<string, string>();
  for (const [, run] of says.slice(says.search(/[Cc]all evaluate_runs/)).split('Then compare')[0]!.matchAll(/with run "([^"]+)"/g)) {
    for (let left = 1; left > 0; ) {
      const answer = await server.call<{ run: string; unfinished: number }>('evaluate_runs', { run: run! });
      called.set(run!, answer.run);
      left = answer.unfinished;
    }
  }
  expect(called.size, says).toBeGreaterThan(0);
  const then = /Then compare (.+) with (.+)$/.exec(says);
  const nameOf = (which: string): string => (which.startsWith('"') ? JSON.parse(which) : called.get(/for "([^"]+)"/.exec(which)![1]!)!) as string;
  return server.call<T>('compare_runs', then === null ? asked : { before: nameOf(then[1]!), after: nameOf(then[2]!) });
}
type Compared = { comparable: boolean; incomparable_because: string[]; summary: string; before: { run_id: string }; after: { run_id: string } };

describe('a baseline scored under settings that have changed since', () => {
  beforeEach(async () => {
    await log('v1', () => false);
    await log('v2', broke);
    await scoreWithTimeFor(CHECKED, 'v1', 'one');
    await scoreWithTimeFor(CASES, 'v2', 'two');
  }, 60_000);

  it('is waited for as before, and scoring both runs under those in force, as the reason says, ends with worse', async () => {
    const other = await irisInProcess(storage, RULES, { defaultThreshold: 0.6 });
    try {
      const first = await other.call<Compared>('compare_runs', RUNS);
      expect(first).toMatchObject({ comparable: false, better: false, improvement_withheld: true, call: 'undetermined', before: { passed: 19, unfinished: 0 } });
      expect(first.summary).toContain('41 cases in "one" were left with checks undone for want of time, under rules, settings or a version of Iris that have changed since, and stand so.');
      expect(first.incomparable_because).toEqual([expect.stringMatching(/^the first run, "one", is not finished: 41 cases of it .* have changed since: call evaluate_runs with run "v1", and with run "v2", each until its answer says unfinished 0/)]);
      const then = await following<Compared>(other, RUNS);
      expect(then).toMatchObject({ comparable: true, worse: true, call: 'worse', before: { n: 60, passed: 60 }, after: { n: 60, passed: 45 } });
      expect(then.before.run_id).toMatch(/^v1\+reeval-/);
      expect(then.after.run_id).toMatch(/^v2\+reeval-/);
      // Under the settings it was reached under, the call finishes it where it stands, and then they compare under any.
      expect(await following(iris, RUNS)).toMatchObject({ comparable: true, call: 'worse', before: { run_id: 'one', passed: 60 } });
      expect(await other.call('compare_runs', RUNS)).toMatchObject({ comparable: true, worse: true, call: 'worse' });
    } finally {
      await other.close();
    }
  }, 60_000);

  it('is scored whole by one call, the cases that were finished with the rest, and a repeat finds it current', async () => {
    const other = await irisInProcess(storage, RULES, { defaultThreshold: 0.6 });
    try {
      const { run } = await other.call<{ run: string }>('evaluate_runs', { run: 'v1' });
      expect(await storage.getRunResults(LOCAL_TENANT, run)).toHaveLength(60);
      // It hides nothing of a second run that broke what the first had finished.
      const again = await other.call<Record<string, unknown>>('evaluate_runs', { run: 'v1' });
      expect(again).toMatchObject({ run, evaluated: 0, already_current: 60, unfinished: 0 });
      expect(await storage.getRunResults(LOCAL_TENANT, run)).toHaveLength(60);
      const { run: second } = await other.call<{ run: string }>('evaluate_runs', { run: 'v2' });
      expect(await other.call('compare_runs', { before: run, after: second, equivalence_margin: 0.1 })).toMatchObject({ comparable: true, worse: true, call: 'worse', before: { n: 60, passed: 60 }, after: { n: 60, passed: 45 } });
      // A third setting has a run of its own, and going back to the second finds the second's.
      const third = await irisInProcess(storage, RULES, { defaultThreshold: 0.5 });
      try {
        const next = await third.call<{ run: string }>('evaluate_runs', { run: 'v1' });
        expect(next).toMatchObject({ evaluated: 60, unfinished: 0 });
        expect(next.run).toMatch(new RegExp(`^${run.replace('+', '\\+')}-[0-9a-f]{8}$`));
        expect(await third.call('evaluate_runs', { run: 'v1' })).toMatchObject({ run: next.run, evaluated: 0, already_current: 60 });
      } finally {
        await third.close();
      }
    } finally {
      await other.close();
    }
  }, 60_000);
});
