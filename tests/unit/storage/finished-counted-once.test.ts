/*
 * A verdict finished in steps is counted once, by every number there is that
 * counts, groups or averages verdicts (storage/finished-verdicts.ts).
 *
 * Stores are made up: traces of two agents and three runs in two tenants, over
 * forty days, each with a verdict that has every check or was left without
 * one, finished in none to three steps, on the same day or weeks later; and
 * some scored again for another reason, before or after. Every number is then
 * asked of the store and of one that holds only the last step of each, at the
 * date of the first: what the same traces scored once with all the time they
 * needed would have left. It is asked again after each thing that can happen
 * to a store: more is written, by this process or by another; a trace is
 * deleted; the retention sweep runs; a purge renumbers the rows.
 */
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { nodeSqliteAvailable } from '../../../src/storage/driver.js';
import { SqliteAdapter } from '../../../src/storage/sqlite-adapter.js';
import { mulberry32 } from '../../../src/eval/stats.js';
import type { EvalResult, EvalRuleResult, Provenance } from '../../../src/types/eval.js';
import { asTenantId, LOCAL_TENANT, type TenantId } from '../../../src/types/tenant.js';
import { STEP_ID } from '../../../src/utils/ids.js';
import { countsOf, scoredOnce } from '../../helpers/counted-once.js';

const OTHER = asTenantId('other');
const DAY = 86_400_000;
const DRIVERS = ['native', ...(nodeSqliteAvailable() ? ['node'] : [])] as Array<'native' | 'node'>;

const dirs: string[] = [];
const stores: SqliteAdapter[] = [];
afterEach(async () => {
  for (const s of stores.splice(0)) await s.close();
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
});
async function open(path = ':memory:', driver: 'native' | 'node' = 'native'): Promise<SqliteAdapter> {
  const store = new SqliteAdapter(path, { driver, searchIndex: 'off' });
  await store.initialize();
  stores.push(store);
  return store;
}
function file(): string {
  const dir = mkdtempSync(join(tmpdir(), 'iris-counted-once-'));
  dirs.push(dir);
  return join(dir, 'iris.db');
}

type Verdict = EvalResult & { trace_id: string };
type Said = 'pass' | 'fail' | 'left';
let made = 0;
/** One dated `ms`, whose second check says this; a check left undone decides the verdict, so without it that is not checked. */
const verdictOf = (trace: string, ms: number, shape: Said, more: { run_id?: string; score?: number; provenance?: Partial<Provenance> } = {}): Verdict => {
  const created_at = new Date(ms).toISOString();
  const rule_results = [
    { ruleName: 'word', passed: true, score: 1, message: 'yes', critical: true },
    { ruleName: 'shape', passed: shape !== 'fail', score: shape === 'fail' ? 0 : 1, message: shape === 'fail' ? 'day is missing' : 'yes', critical: true, category: 'safety', ...(shape === 'left' ? { skipped: true, skipReason: 'no time', unfinished: { undone: 1, whole: false, final: false } } : {}) },
  ] as unknown as EvalRuleResult[];
  return {
    id: `${more.provenance?.finishes === undefined ? '' : STEP_ID}${String(((made += 1) * 7_919) % 99_991).padStart(6, '0')}-${made}`,
    trace_id: trace,
    eval_type: 'all',
    output_text: 'an answer',
    passed: shape === 'pass',
    score: more.score ?? (shape === 'fail' ? 0.5 : 1),
    rule_results,
    rules_evaluated: shape === 'left' ? 1 : 2,
    rules_skipped: shape === 'left' ? 1 : 0,
    ...(shape === 'left' ? { verdict: { state: 'unknown' } } : {}),
    created_at,
    ...(more.run_id === undefined ? {} : { run_id: more.run_id }),
    provenance: { rulesetHash: 'rules', configHash: 'settings', irisVersion: '0.24.0', thresholds: { default: 0.7 }, judgedAt: created_at, ...more.provenance } as unknown as Provenance,
  } as unknown as Verdict;
};
/** What the engine writes for one more step (engine.ts, finish). */
const stepAfter = (stored: Verdict, ms: number, shape: Said): Verdict =>
  verdictOf(stored.trace_id, ms, shape, { ...(stored.run_id === undefined ? {} : { run_id: stored.run_id }), provenance: { supersedes: stored.id, finishes: stored.provenance!.finishes ?? { evalId: stored.id, createdAt: stored.created_at! } } });

/** Every number of each tenant is the one of the store that has each verdict once. */
async function countedOnce(store: SqliteAdapter, when: string): Promise<void> {
  for (const tenant of [LOCAL_TENANT, OTHER]) {
    const once = await scoredOnce(store, tenant);
    expect(await countsOf(store, tenant), `${when}, ${tenant}`).toEqual(await countsOf(once, tenant));
    await once.close();
  }
}

/** So many more traces with their verdicts, written in the order of their dates, as a store comes to hold them. */
async function write(store: SqliteAdapter, random: () => number, traces: number, now: number): Promise<number> {
  const rows: Array<[TenantId, Verdict]> = [];
  const oneOf = <T>(of: readonly T[]): T => of[Math.floor(random() * of.length)]!;
  let steps = 0;
  for (let n = 0; n < traces; n++) {
    const tenant = oneOf([LOCAL_TENANT, LOCAL_TENANT, OTHER]);
    const trace_id = `${tenant}-${(made += 1)}`;
    // To the hour, so that verdicts share a date.
    const first = now - 40 * DAY + Math.floor(random() * 40 * 24) * 3_600_000;
    const run = oneOf(['v1', 'v2', undefined]);
    await store.insertTrace(tenant, { trace_id, agent_name: oneOf(['reader', 'writer']), output: 'an answer', timestamp: new Date(first).toISOString(), ...(run === undefined ? {} : { run_id: run }) });
    const into = random() < 0.3 ? { run_id: 'again' } : {};
    if (random() < 0.3) rows.push([tenant, verdictOf(trace_id, first - 3_600_000, oneOf(['pass', 'fail', 'left'] as const))]);
    const count = oneOf([0, 0, 1, 1, 2, 3]);
    let stands = verdictOf(trace_id, first, count === 0 ? oneOf(['pass', 'fail'] as const) : 'left', into);
    rows.push([tenant, stands]);
    for (let step = 1; step <= count; step++) {
      const from = Date.parse(stands.created_at!);
      stands = stepAfter(stands, from + 1 + Math.floor(random() * (now - from - 1)), step < count || random() < 0.2 ? 'left' : oneOf(['pass', 'fail'] as const));
      rows.push([tenant, stands]);
      steps += 1;
    }
    if (random() < 0.2) rows.push([tenant, verdictOf(trace_id, Date.parse(stands.created_at!) + 1, oneOf(['pass', 'fail'] as const), { ...into, provenance: { supersedes: stands.id } })]);
  }
  for (const [tenant, verdict] of rows.sort((a, b) => (a[1].created_at! < b[1].created_at! ? -1 : 1))) await store.insertEvalResult(tenant, verdict);
  return steps;
}

describe('every number that counts verdicts', () => {
  it.each(DRIVERS.flatMap((driver) => Array.from({ length: 6 }, (_, seed) => [driver, seed + 1] as const)))('counts one that was finished in steps once, whatever happens to the store (%s, seed %i)', async (driver, seed) => {
    const random = mulberry32(seed);
    const now = Date.now() - 60_000;
    const path = file();
    const store = await open(path, driver);
    await countedOnce(store, 'an empty store');
    expect(await write(store, random, 40, now)).toBeGreaterThan(10);
    await countedOnce(store, 'the first rows');
    await write(store, random, 10, now);
    await countedOnce(store, 'more rows');
    // Another process writes to the file, and this one has looked at it before.
    const another = await open(path, driver);
    await write(another, random, 10, now);
    await countedOnce(store, 'rows of another process');
    await countedOnce(another, 'the other process');
    for (const { trace_id } of (await store.queryTraces(LOCAL_TENANT, { limit: 5 })).traces) await store.deleteTrace(LOCAL_TENANT, trace_id);
    await countedOnce(store, 'traces deleted');
    await write(store, random, 5, now);
    await store.deleteEvalResultsOlderThan(LOCAL_TENANT, 20);
    await countedOnce(store, 'the oldest swept');
    await (await open(path, driver)).deleteEvalResultsOlderThan(OTHER, 20);
    await countedOnce(store, 'and the other tenant’s, by another process');
    // The last rows go and others take their numbers.
    const { db } = store as unknown as { db: { exec: (sql: string) => void } };
    db.exec('DELETE FROM eval_results WHERE rowid > (SELECT MAX(rowid) FROM eval_results) - 12');
    await write(store, random, 12, now);
    await countedOnce(store, 'rows in the place of others');
    db.exec('VACUUM');
    await write(store, random, 3, now);
    await countedOnce(store, 'rows renumbered');
    await countedOnce(await open(path, driver), 'a process that starts now');
    await store.purge(LOCAL_TENANT);
    await write(store, random, 12, now);
    await countedOnce(store, 'after a purge');
  }, 60_000);

  it('at the date of the first step, which a period is asked by', async () => {
    const store = await open();
    const now = Date.now() - 60_000;
    await store.insertTrace(LOCAL_TENANT, { trace_id: 't', agent_name: 'reader', output: 'an answer', timestamp: new Date(now - 10 * DAY).toISOString(), run_id: 'v1' });
    const first = verdictOf('t', now - 10 * DAY, 'left');
    await store.insertEvalResult(LOCAL_TENANT, first);
    expect(await store.getEvalStats(LOCAL_TENANT, '14d')).toMatchObject({ totalEvals: 1, passRate: 0 });
    const second = stepAfter(first, now - 2, 'left');
    const third = stepAfter(second, now, 'pass');
    for (const step of [second, third]) await store.insertEvalResult(LOCAL_TENANT, step);

    expect(await store.getEvalStats(LOCAL_TENANT, '7d')).toMatchObject({ totalEvals: 0 });
    expect(await store.getEvalStats(LOCAL_TENANT, '14d')).toMatchObject({ totalEvals: 1, passRate: 1 });
    expect((await store.getEvalStatsTrend(LOCAL_TENANT, '14d')).map((b) => [b.timestamp.slice(0, 10), b.evalCount, b.passed, b.notChecked])).toEqual([[first.created_at!.slice(0, 10), 1, 1, 0]]);
    const windows = await Promise.all([store.getDriftWindow(LOCAL_TENANT, new Date(now - 14 * DAY).toISOString(), new Date(now - 7 * DAY).toISOString()), store.getDriftWindow(LOCAL_TENANT, new Date(now - 7 * DAY).toISOString(), null)]);
    expect(windows.map((w) => [w.passed, w.evaluated, w.notChecked])).toEqual([[1, 1, 0], [0, 0, 0]]);
    // All three are there where history is shown, each at its own date.
    expect((await store.getEvalsByTraceId(LOCAL_TENANT, 't')).map((e) => [e.id, e.created_at])).toEqual([third, second, first].map((e) => [e.id, e.created_at]));
    expect((await store.queryEvalResults(LOCAL_TENANT, {})).total).toBe(3);
  });

  it('and one scored again for another reason counts each time, as it did', async () => {
    const store = await open();
    const now = Date.now() - 60_000;
    await store.insertTrace(LOCAL_TENANT, { trace_id: 't', agent_name: 'reader', output: 'an answer', timestamp: new Date(now).toISOString() });
    const first = verdictOf('t', now, 'left');
    const again = verdictOf('t', now + 1, 'pass', { provenance: { supersedes: first.id } });
    for (const v of [first, again]) await store.insertEvalResult(LOCAL_TENANT, v);
    expect(await store.getDriftWindow(LOCAL_TENANT, new Date(now - 1).toISOString(), null)).toMatchObject({ evaluated: 2, passed: 1, notChecked: 1 });
  });
});

describe('a store with many finished ones, looked at for the first time', () => {
  it('counts a step written while it is looked at', async () => {
    const path = file();
    const store = await open(path);
    const now = Date.now() - 60_000;
    const TRACES = 211;
    let last: Verdict | undefined;
    for (let n = 0; n < TRACES; n++) {
      await store.insertTrace(LOCAL_TENANT, { trace_id: `t-${n}`, agent_name: 'reader', output: 'an answer', timestamp: new Date(now + n).toISOString() });
      last = verdictOf(`t-${n}`, now + n, 'left');
      await store.insertEvalResult(LOCAL_TENANT, last);
      if (n < TRACES - 1) await store.insertEvalResult(LOCAL_TENANT, stepAfter(last, now + 1_000 + n, 'pass'));
    }
    const fresh = await open(path);
    // Two hundred are read at a time, with a rest between, and this one is written in it.
    const asked = fresh.getEvalStats(LOCAL_TENANT, 'all');
    await store.insertEvalResult(LOCAL_TENANT, stepAfter(last!, now + 5_000, 'pass'));
    expect(await asked).toMatchObject({ totalEvals: TRACES, passRate: 1 });
  }, 30_000);
});

describe('what reads so many of the newest', () => {
  it('has as many verdicts as it asks for, and no step in the place of one', async () => {
    const store = await open();
    const now = Date.now() - DAY;
    const last: string[] = [];
    // Thirty traces, a minute apart: each verdict fails, and each was finished in three steps today.
    for (let n = 0; n < 30; n++) {
      await store.insertTrace(LOCAL_TENANT, { trace_id: `t-${n}`, agent_name: 'reader', output: 'an answer', timestamp: new Date(now + n * 60_000).toISOString() });
      let stands = verdictOf(`t-${n}`, now + n * 60_000, 'left');
      await store.insertEvalResult(LOCAL_TENANT, stands);
      for (const step of [1, 2, 3]) await store.insertEvalResult(LOCAL_TENANT, (stands = stepAfter(stands, now + DAY / 2 + n * 10 + step, step < 3 ? 'left' : 'fail')));
      last.unshift(stands.id);
    }
    const traces = Array.from({ length: 12 }, (_, n) => `t-${29 - n}`);
    expect((await store.getAgentFailureLog(LOCAL_TENANT, 'reader', 12)).map((e) => [e.traceId, e.failed])).toEqual(traces.map((id) => [id, ['shape']]));
    expect((await store.getEvalStatsFailures(LOCAL_TENANT, '7d', 12)).map((f) => f.traceId)).toEqual(traces);
    expect(await store.ruleFireStats(LOCAL_TENANT, 12)).toEqual([{ ruleName: 'shape', judged: 12, fired: 12 }, { ruleName: 'word', judged: 12, fired: 0 }]);
    const { results, total } = await store.countedEvalResults(LOCAL_TENANT, null, 12);
    expect([total, results.map((r) => r.id)]).toEqual([30, last.slice(0, 12)]);
    expect(await store.listIssues(LOCAL_TENANT, 12)).toMatchObject([{ ruleName: 'shape', count: 12, exampleEvalIds: last.slice(0, 5) }]);
  });
});

describe('a label on a step', () => {
  it('is on the verdict, however far it is finished, and one written on a later step takes its place', async () => {
    const store = await open();
    const now = Date.now() - 60_000;
    await store.insertTrace(LOCAL_TENANT, { trace_id: 't', agent_name: 'reader', output: 'an answer', timestamp: new Date(now).toISOString() });
    const first = verdictOf('t', now, 'fail');
    first.rule_results.push({ ruleName: 'third', passed: true, score: 1, message: 'no time', skipped: true, skipReason: 'no time', unfinished: { undone: 1, whole: false, final: false } } as unknown as EvalRuleResult);
    await store.insertEvalResult(LOCAL_TENANT, first);
    const label = (id: string, evalId: string, label: 'right' | 'wrong') => store.insertVerdictLabel(LOCAL_TENANT, { id, evalId, ruleName: 'shape', label, note: null });
    await label('l1', first.id, 'wrong');
    const second = stepAfter(first, now + 1, 'fail');
    const third = stepAfter(second, now + 2, 'fail');
    for (const step of [second, third]) await store.insertEvalResult(LOCAL_TENANT, step);

    const said = async (): Promise<unknown> => [
      await Promise.all([first, second, third].map(async (step) => (await store.getLabelsForEval(LOCAL_TENANT, step.id)).map((l) => l.label))),
      (await store.listIssues(LOCAL_TENANT, 100)).map((i) => [i.count, i.labelled]),
      await store.labelTallies(LOCAL_TENANT),
    ];
    expect(await said()).toEqual([[['wrong'], ['wrong'], ['wrong']], [[1, { right: 0, wrong: 1 }]], [{ ruleName: 'shape', right: 0, wrong: 1 }]]);
    await label('l2', third.id, 'right');
    expect(await said()).toEqual([[['right'], ['right'], ['right']], [[1, { right: 1, wrong: 0 }]], [{ ruleName: 'shape', right: 1, wrong: 0 }]]);
  });
});
