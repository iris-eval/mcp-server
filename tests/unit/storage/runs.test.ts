import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { SqliteAdapter } from '../../../src/storage/sqlite-adapter.js';
import { LOCAL_TENANT } from '../../../src/types/tenant.js';
import type { Trace } from '../../../src/types/trace.js';

/*
 * The runs registry, and the one property that matters about it: every
 * countable fact is counted from the rows, never stored beside them. A run
 * whose trace count came out of a column would go wrong the first time a
 * trace was deleted, and nobody would find out from the number itself.
 */

let dir: string;
let store: SqliteAdapter;

const trace = (id: string, over: Partial<Trace> = {}): Trace => ({
  trace_id: id,
  agent_name: 'runner',
  input: `question ${id}`,
  output: `answer ${id}`,
  timestamp: '2026-09-01T10:00:00Z',
  ...over,
});

beforeEach(async () => {
  dir = mkdtempSync(join(tmpdir(), 'iris-runs-'));
  store = new SqliteAdapter(join(dir, 'test.db'));
  await store.initialize();
});

afterEach(async () => {
  await store.close();
  rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
});

describe('the runs registry', () => {
  it('lists a run that exists only because a trace carried the id', async () => {
    // Nothing registered it. A caller who passes `run` on log_trace and
    // nothing else must still find their run — otherwise the listing shows
    // an empty page to the person who just created the data.
    await store.insertTrace(LOCAL_TENANT, trace('t1', { run_id: 'nightly-1' }));
    await store.insertTrace(LOCAL_TENANT, trace('t2', { run_id: 'nightly-1' }));

    const runs = await store.listRuns(LOCAL_TENANT);
    expect(runs.map((r) => r.runId)).toEqual(['nightly-1']);
    expect(runs[0].traces).toBe(2);
    expect(runs[0].evaluated).toBe(0);
    expect(runs[0].label).toBeNull();
  });

  it('keeps the label and the re-evaluation link, which cannot be derived', async () => {
    await store.insertTrace(LOCAL_TENANT, trace('t1', { run_id: 'before' }));
    await store.upsertRun(LOCAL_TENANT, { runId: 'after', label: 'rules v2', reevaluationOf: 'before' });

    const after = await store.getRun(LOCAL_TENANT, 'after');
    expect(after?.label).toBe('rules v2');
    expect(after?.reevaluationOf).toBe('before');
    // Registered with no rows yet: listed, not hidden. A re-evaluation that
    // produced nothing is a result worth seeing.
    expect(after?.traces).toBe(0);
  });

  it('an upsert never nulls a fact it was not given', async () => {
    await store.upsertRun(LOCAL_TENANT, { runId: 'r', label: 'first', reevaluationOf: 'base' });
    await store.upsertRun(LOCAL_TENANT, { runId: 'r', agentName: 'runner' });

    const r = await store.getRun(LOCAL_TENANT, 'r');
    expect(r?.label).toBe('first');
    expect(r?.reevaluationOf).toBe('base');
  });

  it('a run started at its first trace, whenever its label was written or its baseline pinned', async () => {
    await store.insertTrace(LOCAL_TENANT, trace('t1', { run_id: 'old', timestamp: '2026-09-01T10:00:00Z' }));
    await store.insertTrace(LOCAL_TENANT, trace('t2', { run_id: 'old', timestamp: '2026-09-01T11:00:00Z' }));
    await store.insertTrace(LOCAL_TENANT, trace('t3', { run_id: 'new', timestamp: '2026-09-02T10:00:00Z' }));
    await store.setRunBaseline(LOCAL_TENANT, 'old', true);

    const runs = await store.listRuns(LOCAL_TENANT);
    expect(runs.map((r) => [r.runId, r.startedAt])).toEqual([
      ['new', '2026-09-02T10:00:00Z'],
      ['old', '2026-09-01T10:00:00Z'],
    ]);
  });

  it('a run with no traces of its own started when it was registered, written as every other time is', async () => {
    await store.upsertRun(LOCAL_TENANT, { runId: 're-evaluated', reevaluationOf: 'old' });
    const startedAt = (await store.getRun(LOCAL_TENANT, 're-evaluated'))!.startedAt!;
    expect(startedAt).toMatch(/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z$/);
    expect(Math.abs(Date.now() - new Date(startedAt).getTime())).toBeLessThan(60_000);
  });

  it('returns null for a run nothing mentions', async () => {
    expect(await store.getRun(LOCAL_TENANT, 'never-existed')).toBeNull();
  });

  it('reports which traces still need evaluating under a ruleset', async () => {
    await store.insertTrace(LOCAL_TENANT, trace('t1', { run_id: 'r' }));
    await store.insertTrace(LOCAL_TENANT, trace('t2', { run_id: 'r' }));

    const before = await store.getRunTraceEvaluationState(LOCAL_TENANT, 'r', { rulesetHash: 'hash-v2', configHash: 'c', engineVersion: '0.23.0' });
    expect(before).toEqual(['t1', 't2'].map((traceId) => ({ traceId, toScore: true, unfinished: [], standing: [], unfinishable: false })));
  });

  it('reports which verdicts of a ruleset were left unfinished, run by run, and none for a row stored before the mark', async () => {
    const mark = (over: Partial<{ undone: number; whole: boolean; final: boolean }> = {}) => ({ undone: 2, whole: false, final: false, ...over });
    let n = 0;
    const verdict = (traceId: string, runId: string | undefined, unfinished?: ReturnType<typeof mark>, ruleset = 'v2', { config = 'c', release = '0.23.0' } = {}): Promise<void> =>
      store.insertEvalResult(LOCAL_TENANT, {
        id: `e${++n}`,
        trace_id: traceId,
        run_id: runId,
        eval_type: 'all',
        output_text: 'x',
        score: 0,
        passed: false,
        // Text that reads like the mark is not one: a quote inside a string is stored escaped.
        rule_results: [{ ruleName: 'shape', passed: false, score: 0, message: '"unfinished":{"undone":1,"whole":false,"final":false}', skipped: true, skipReason: 'the host was too busy to start a match', ...(unfinished ? { unfinished } : {}) }],
        rules_evaluated: 0,
        rules_skipped: 1,
        insufficient_data: true,
        created_at: new Date(Date.UTC(2026, 8, 1) + n * 1_000).toISOString(),
        provenance: { irisVersion: release, rulesetHash: ruleset, configHash: config, thresholds: { default: 0.7 }, judgedAt: '2026-09-01T00:00:00Z' },
      } as never);
    for (const id of ['old', 'left', 'final', 'answered', 'two-runs', 'other-rules', 'other-settings', 'other-release', 'scored-since', 'back-again', 'whole-then', 'final-then', 'patch']) await store.insertTrace(LOCAL_TENANT, trace(id, { run_id: 'r' }));
    await verdict('old', undefined);
    await verdict('left', undefined, mark({ undone: 5, whole: true }));
    await verdict('final', 'r+', mark({ whole: true, final: true }));
    await verdict('answered', 'r+', mark());
    await verdict('answered', 'r+');
    // Finished in its own run since, and not in the run that re-scored it.
    await verdict('two-runs', 'r+', mark());
    await verdict('two-runs', undefined);
    await verdict('other-rules', 'r+', mark(), 'v1');
    // By the same rules under other settings, or in another minor version: nothing is added to them, and the trace is scored whole unless it has been since.
    await verdict('other-settings', undefined, mark(), 'v2', { config: 'c0' });
    await verdict('other-release', 'r+', mark(), 'v2', { release: '0.22.0' });
    await verdict('scored-since', undefined, mark(), 'v2', { config: 'c0' });
    await verdict('scored-since', 'r+');
    await verdict('back-again', undefined, mark());
    await verdict('back-again', 'r+', mark(), 'v2', { config: 'c0' });
    // Every check made, under other settings: scored again all the same. By another patch: current, and one that was left is finished.
    await verdict('whole-then', undefined, undefined, 'v2', { config: 'c0' });
    await verdict('final-then', undefined, mark({ final: true }), 'v2', { config: 'c0' });
    await verdict('final-then', 'r+');
    await verdict('patch', undefined, mark(), 'v2', { release: '0.23.4' });

    const state = new Map((await store.getRunTraceEvaluationState(LOCAL_TENANT, 'r', { rulesetHash: 'v2', configHash: 'c', engineVersion: '0.23.0' })).map(({ traceId, ...rest }) => [traceId, rest]));
    const done = { toScore: false, unfinished: [], standing: [], unfinishable: false };
    expect(state.get('old')).toEqual({ ...done, latestIn: null });
    expect(state.get('left')).toEqual({ ...done, unfinished: [{ evalId: 'e2', runId: null, createdAt: expect.any(String), undone: 5, whole: true, final: false }], latestIn: null });
    expect(state.get('final')).toEqual({ ...done, unfinishable: true, latestIn: 'r+' });
    expect(state.get('answered')).toEqual({ ...done, latestIn: 'r+' });
    expect(state.get('two-runs')).toMatchObject({ ...done, unfinished: [{ evalId: 'e6', runId: 'r+' }] });
    expect(state.get('other-rules')).toEqual({ ...done, toScore: true, latestIn: 'r+' });
    expect(state.get('other-settings')).toEqual({ ...done, toScore: true, standing: [{ evalId: 'e9', runId: null }], latestIn: null });
    expect(state.get('other-release')).toEqual({ ...done, toScore: true, standing: [{ evalId: 'e10', runId: 'r+' }], latestIn: 'r+' });
    expect(state.get('scored-since')).toEqual({ ...done, standing: [{ evalId: 'e11', runId: null }], latestIn: 'r+' });
    // Its latest is not current, so it is scored whole; and the current one it has is finished where it stands.
    expect(state.get('back-again')).toMatchObject({ toScore: true, unfinished: [{ evalId: 'e13', runId: null }], standing: [{ evalId: 'e14', runId: 'r+' }] });
    expect(state.get('whole-then')).toEqual({ ...done, toScore: true, latestIn: null });
    // What no repeat finishes is said of a current verdict, and this one has every check.
    expect(state.get('final-then')).toEqual({ ...done, latestIn: 'r+' });
    expect(state.get('patch')).toMatchObject({ ...done, unfinished: [{ evalId: 'e18', runId: null }] });
    // And a comparison reads the same of each run's rows, with the run each trace was logged into.
    const rows = new Map((await store.getRunResults(LOCAL_TENANT, 'r+')).map((r) => [r.traceId, [r.unfinished, r.traceRunId]]));
    for (const [id, is] of [['final', 'final'], ['answered', undefined], ['two-runs', 'left'], ['other-rules', 'left']] as const) expect(rows.get(id)).toEqual([is, 'r']);
    // What the run holds of each trace, and not what the trace's own run does.
    const held = await store.getVerdictsWrittenInto(LOCAL_TENANT, 'r+');
    expect([...held].map(([id, v]) => [id, v.evalId]).sort()).toEqual([['answered', 'e5'], ['back-again', 'e14'], ['final', 'e3'], ['final-then', 'e17'], ['other-release', 'e10'], ['other-rules', 'e8'], ['scored-since', 'e12'], ['two-runs', 'e6']]);
    expect(held.get('other-release')!.under).toEqual({ rulesetHash: 'v2', configHash: 'c', engineVersion: '0.22.0' });
    expect(await store.getVerdictsWrittenInto(LOCAL_TENANT, 'r')).toEqual(new Map());
  });

  it('stores a verdict only after the one it was made to follow, in the run it belongs to', async () => {
    await store.insertTrace(LOCAL_TENANT, trace('t', { run_id: 'r' }));
    const told: string[] = [];
    store.onEvalResultInserted((_, result) => told.push(result.id));
    const verdict = (id: string, day: number, run_id?: string) => ({ id, trace_id: 't', ...(run_id ? { run_id } : {}), eval_type: 'all' as const, output_text: 'x', score: 1, passed: true, rule_results: [], created_at: new Date(Date.UTC(2026, 8, day)).toISOString() });
    expect(await store.insertEvalResultAfter(LOCAL_TENANT, verdict('a', 1), 'gone')).toEqual({ written: false, latest: null });
    expect(await store.insertEvalResultAfter(LOCAL_TENANT, verdict('a', 1), null)).toEqual({ written: true });
    // Another run's is not this one's.
    expect(await store.insertEvalResultAfter(LOCAL_TENANT, verdict('b', 2, 'r+'), null)).toEqual({ written: true });
    expect(await store.insertEvalResultAfter(LOCAL_TENANT, verdict('c', 3), 'a')).toEqual({ written: true });
    // The trace's own run, named or not, is one place.
    expect(await store.insertEvalResultAfter(LOCAL_TENANT, verdict('d', 4, 'r'), 'a')).toEqual({ written: false, latest: 'c' });
    expect(await store.insertEvalResultAfter(LOCAL_TENANT, verdict('d', 4), null)).toEqual({ written: false, latest: 'c' });
    expect((await store.getEvalsByTraceId(LOCAL_TENANT, 't')).map((e) => e.id)).toEqual(['c', 'b', 'a']);
    expect(told).toEqual(['a', 'b', 'c']);
  });

  it('scopes every read to the tenant', async () => {
    await store.insertTrace(LOCAL_TENANT, trace('t1', { run_id: 'mine' }));
    const runs = await store.listRuns(LOCAL_TENANT);
    expect(runs).toHaveLength(1);
  });
});
