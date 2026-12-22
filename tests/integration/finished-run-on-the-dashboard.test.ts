/*
 * A run finished in several calls, as the dashboard counts it.
 *
 * Two runs of sixty traces that answer alike. The first was scored ten days
 * ago; the second by evaluate_runs on a host where each match starts 125 ms
 * late, call after call until its answer says `unfinished: 0`. Each call
 * stores a verdict for every trace it takes further, and the dashboard counts
 * each trace's once: nothing fell from one week to the next, and what every
 * page shows is what it shows of the same run scored in one call on a quiet
 * host.
 */
import { afterEach, expect, it, vi } from 'vitest';
import { busyMatcher, busySchemaTime, onBusyHost, type BusyHost } from '../helpers/busy-host.js';

vi.mock('../../src/eval/schema-validator.js', async (original) => busySchemaTime(await original()));
vi.mock('../../src/eval/rules/regex-sandbox.js', async (original) => busyMatcher(await original()));

import { shutdownRegexSandbox } from '../../src/eval/rules/regex-sandbox.js';
import { SqliteAdapter } from '../../src/storage/sqlite-adapter.js';
import { LOCAL_TENANT } from '../../src/types/tenant.js';
import { STEP_ID } from '../../src/utils/ids.js';
import { deployed, irisInProcess } from '../helpers/iris-in-process.js';

const RULES = [deployed('tuesday', { type: 'regex_match', config: { pattern: 'tuesday', flags: 'i' } }), deployed('launch', { type: 'regex_match', config: { pattern: 'launch', flags: 'i' } })];
const TRACES = 60;
const DAY = 86_400_000;
/** When both are asked: half past noon today, so that no hour or day of the pages ends between the two, whatever the hour this runs at. */
const AT = Math.floor(Date.now() / DAY) * DAY + DAY / 2 + 1_800_000;
/** What the pages of the dashboard ask for the last seven days. */
const DOORS = ['/summary?hours=168', '/eval-stats?period=7d', '/eval-stats/trend?period=7d', '/eval-stats/drift?period=7d', '/eval-stats/rules?period=7d', '/eval-stats/failures?period=7d', '/issues', '/labels/stats', '/failures', '/moments', '/runs', ...['failures_by_rule', 'cost_by_agent', 'regression_alarms', 'unjudged_questions', 'flaky_cases'].map((view) => `/views/${view}?period=7d`)];

afterEach(() => {
  vi.useRealTimers();
  shutdownRegexSandbox();
});

/** What each door answers of the two runs, without its dates and ids, nor the rank that moves with the hour, and how many calls the second took to finish on this host. */
async function asked(host: BusyHost): Promise<{ calls: number; stored: number; doors: Record<string, Record<string, unknown>> }> {
  vi.useFakeTimers({ toFake: ['Date'], now: AT, shouldAdvanceTime: true });
  const storage = new SqliteAdapter(':memory:');
  await storage.initialize();
  const iris = await irisInProcess(storage, RULES);
  try {
    for (const [run, days] of [['v1', 10], ['v2', 1]] as const) {
      const from = Date.now() - days * DAY;
      for (let n = 0; n < TRACES; n++) await iris.call('log_trace', { agent_name: 'runner', run, case_key: `case-${n}`, input: 'When is the launch?', output: n < 6 ? 'TODO: say when the launch on Tuesday is.' : 'The launch is on Tuesday.', timestamp: new Date(from + n * 1_000).toISOString() });
    }
    await iris.call('evaluate_runs', { run: 'v1' });
    const { db } = storage as unknown as { db: { prepare: (sql: string) => { run: (...params: unknown[]) => unknown } } };
    db.prepare('UPDATE eval_results SET created_at = ?').run(new Date(Date.now() - 10 * DAY).toISOString());
    let calls = 0;
    for (let unfinished = 1; unfinished > 0; calls++) ({ unfinished } = await onBusyHost(host, () => iris.call<{ unfinished: number }>('evaluate_runs', { run: 'v2' })));

    // The first verdict of a trace has an id of one kind and each that finished it has the other, which is what the counts find them by.
    const { results } = await storage.queryEvalResults(LOCAL_TENANT, { limit: 1_000 });
    expect(results.map((e) => e.id.startsWith(STEP_ID))).toEqual(results.map((e) => e.provenance?.finishes !== undefined));

    const doors: Record<string, Record<string, unknown>> = {};
    for (const door of DOORS) doors[door] = JSON.parse(JSON.stringify(await iris.get(`/api/v1${door}`)).replace(/\d{4}-\d\d-\d\dT[\d:.]+Z/g, 'a date').replace(/"(step-)?[\da-f-]{32,36}"/g, '"an id"').replace(/"rankScore":[\d.]+/g, '"rankScore":0')) as Record<string, unknown>;
    return { calls, stored: results.length, doors };
  } finally {
    await iris.close();
    await storage.close();
    vi.useRealTimers();
  }
}

it('nothing fell between a run and one that answers alike, finished in several calls: each page shows what it shows of one scored in one', async () => {
  const quiet = await asked({});
  expect([quiet.calls, quiet.stored]).toEqual([1, 2 * TRACES]);
  const busy = await asked({ match: () => ({ startsAfterMs: 125 }) });
  expect(busy.calls).toBeGreaterThan(1);
  expect(busy.stored).toBeGreaterThan(2 * TRACES);

  const all = { passed: TRACES - 6, evaluated: TRACES, notChecked: 0 };
  expect(busy.doors['/eval-stats/drift?period=7d']).toMatchObject({ prior: all, current: all, difference: { delta: 0, significant: false } });
  expect(busy.doors).toEqual(quiet.doors);
}, 120_000);
