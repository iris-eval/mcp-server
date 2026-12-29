/*
 * What the dashboard says of two runs that were left without some checks.
 *
 * The one screen with words for it is Runs, in the comparison of two runs:
 * NOT FINISHED, where a call finishes one and what it answers can change the
 * finding, and NOT SETTLED, where the second run reads better and that rests
 * on checks no call makes. Here is a store with a pair of runs for each, and
 * one pair whose settings have changed since they were scored, so that the
 * call to make scores them again into others. What the screen tells its reader
 * to do is then done, and has to end in two runs that compare.
 *
 * To look at them in a browser, name an empty directory, and the store is left
 * there as it is before anything of that is done:
 *
 *   IRIS_LOOK=<directory> npx vitest run tests/integration/unfinished-runs-on-the-dashboard.test.ts
 *   npm run build
 *   IRIS_HOME=<directory> node dist/index.js --dashboard
 *
 * and on Runs, compare "left-1, scored" with "left-2, scored", then the
 * "changed-" pair, then the "stopped-" pair.
 */
import { cpSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, expect, it, vi } from 'vitest';
import { busyMatcher, busySchemaTime, onBusyHost } from '../helpers/busy-host.js';

vi.mock('../../src/eval/schema-validator.js', async (original) => busySchemaTime(await original()));
vi.mock('../../src/eval/rules/regex-sandbox.js', async (original) => busyMatcher(await original()));

import { comparisonVerdict, VERDICT_TEXT } from '../../dashboard/src/components/runs/compareText.js';
import type { CompareRunsResult } from '../../dashboard/src/api/types.js';
import { shutdownRegexSandbox } from '../../src/eval/rules/regex-sandbox.js';
import { SqliteAdapter } from '../../src/storage/sqlite-adapter.js';
import { deployed, irisInProcess, type InProcess } from '../helpers/iris-in-process.js';

const RULES = [deployed('tuesday', { type: 'regex_match', config: { pattern: 'tuesday', flags: 'i' } }), deployed('launch', { type: 'regex_match', config: { pattern: 'launch', flags: 'i' } })];
const CASES = 40;

let home: string;
let storage: SqliteAdapter;
let iris: InProcess;

/** So many traces, one for each case, and the first `fails` of them with an answer that fails. */
const log = async (run: string, fails = 0): Promise<void> => {
  for (let n = 0; n < CASES; n++)
    await iris.call('log_trace', { agent_name: 'runner', run, case_key: `case-${n}`, input: 'When is the launch?', output: n < fails ? 'I am not able to say when that will be.' : 'The launch is on Tuesday.' });
};
/** Scores a run on a host with time for the patterns of the first `time` traces of it. */
const scoreWithTimeFor = async (time: number, run: string): Promise<void> => {
  let scored = 0;
  await onBusyHost({ leavesMs: () => (scored++ < time ? undefined : 0) }, () => iris.call('evaluate_runs', { run, into: `${run}, scored` }));
};
const compared = async (before: string, after: string): Promise<CompareRunsResult> => (await iris.post('/api/v1/compare', { before, after })) as unknown as CompareRunsResult;

beforeAll(async () => {
  home = mkdtempSync(join(tmpdir(), 'iris-look-'));
  storage = new SqliteAdapter(join(home, 'iris.db'));
  await storage.initialize();

  iris = await irisInProcess(storage, RULES, { falsePassCost: 4 }, home);
  await log('changed-1');
  await log('changed-2', 12);
  await scoreWithTimeFor(15, 'changed-1');
  await scoreWithTimeFor(CASES, 'changed-2');
  await iris.close();

  // From here on under the settings Iris ships, which are those the dashboard starts with.
  iris = await irisInProcess(storage, RULES, {}, home);
  await log('left-1');
  await log('left-2', 12);
  await scoreWithTimeFor(15, 'left-1');
  await scoreWithTimeFor(CASES, 'left-2');
  await log('stopped-1');
  await log('stopped-2');
  // The patterns of twelve of them are stopped each time they are run, until there is no call left to make.
  let matched = 0;
  for (let unfinished = 1; unfinished > 0; ) ({ unfinished } = await onBusyHost({ match: () => (matched++ >= 2 * (CASES - 12) ? 'stopped' : undefined) }, () => iris.call<{ unfinished: number }>('evaluate_runs', { run: 'stopped-1', into: 'stopped-1, scored' })));
  await iris.call('evaluate_runs', { run: 'stopped-2', into: 'stopped-2, scored' });

  if (process.env.IRIS_LOOK !== undefined) {
    // What is in the log is in the file once the store is closed.
    await iris.close();
    await storage.close();
    cpSync(home, process.env.IRIS_LOOK, { recursive: true });
    storage = new SqliteAdapter(join(home, 'iris.db'));
    await storage.initialize();
    iris = await irisInProcess(storage, RULES, {}, home);
  }
}, 120_000);
afterAll(async () => {
  await iris.close();
  await storage.close();
  shutdownRegexSandbox();
  rmSync(home, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
});

it('NOT FINISHED: the reason names the call, and after it the same two runs compare', async () => {
  const shown = await compared('left-1, scored', 'left-2, scored');
  expect(comparisonVerdict(shown)).toBe('unfinished');
  expect(shown.incomparable_because).toEqual([expect.stringMatching(/Call evaluate_runs with run "left-1" until its answer says unfinished 0, and compare again$/)]);
  // A run's name is its caller's text: one with a space in it comes back inside the answer's fence.
  expect(await iris.call('evaluate_runs', { run: 'left-1' })).toMatchObject({ run: expect.stringMatching(/^<untrusted_run id="([0-9a-f]+)">\nleft-1, scored\n<\/untrusted_run id="\1">$/), unfinished: 0 });
  expect(comparisonVerdict(await compared('left-1, scored', 'left-2, scored'))).toBe('worse');
}, 60_000);

it('NOT FINISHED, and the settings have changed since: the reason names the calls and the two runs to compare then', async () => {
  const shown = await compared('changed-1, scored', 'changed-2, scored');
  expect(comparisonVerdict(shown)).toBe('unfinished');
  expect(VERDICT_TEXT.unfinished).toContain('the two runs to compare then');
  const [reason] = shown.incomparable_because;
  const named = [...reason!.matchAll(/run "(changed-\d)"/g)].map(([, run]) => run!);
  expect(named).toEqual(['changed-1', 'changed-2']);
  const into: string[] = [];
  for (const run of named) {
    const answer = await iris.call<{ run: string; unfinished: number; already_current: number }>('evaluate_runs', { run });
    expect(answer).toMatchObject({ evaluated: CASES, already_current: 0, unfinished: 0 });
    into.push(answer.run);
  }
  expect(reason).toMatch(/Then compare /i);
  expect(comparisonVerdict(await compared(into[0]!, into[1]!))).toBe('worse');
}, 60_000);

it('NOT SETTLED: the second run reads better, and that rests on patterns that were stopped both times', async () => {
  const shown = await compared('stopped-1, scored', 'stopped-2, scored');
  expect(comparisonVerdict(shown)).toBe('unsettled');
  expect(shown).toMatchObject({ comparable: true, better: false, improvement_withheld: true });
  expect(shown.summary).toContain('12 cases in "stopped-1, scored" have checks undone that evaluate_runs does not make');
}, 60_000);
