/*
 * To finish a verdict is not to give another answer.
 *
 * Which verdict stands is told by date: the latest on a trace, and of the
 * traces of a run that ask one case the one whose verdict is latest. One that
 * finishes another is written later, days later perhaps, with more of the same
 * verdict's checks made (eval/unfinished.ts). So it is read in the place of
 * the first one it finished, which it names (Provenance.finishes), and its own
 * date orders only the steps that finished it.
 *
 * Three traces that ask one case, each with a verdict; every choice of which
 * verdicts share a date and which were left unfinished; and every order in
 * which those can be finished, in one step or in two, up to five in all.
 * After every step each reader that tells which verdict stands is asked, and
 * answers as it did before the first: the same trace for the case, and for
 * each trace the verdict that has the most checks.
 */
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { SqliteAdapter } from '../../../src/storage/sqlite-adapter.js';
import { verdictOfRecord } from '../../../src/eval/of-record.js';
import type { EvalResult, EvalRuleResult, Provenance } from '../../../src/types/eval.js';
import { LOCAL_TENANT } from '../../../src/types/tenant.js';
import { STEP_ID } from '../../../src/utils/ids.js';

let store: SqliteAdapter;
beforeEach(async () => {
  store = new SqliteAdapter(':memory:');
  await store.initialize();
});
afterEach(() => store.close());

const UNDER = { rulesetHash: 'rules', configHash: 'settings', engineVersion: '0.24.0' };
const at = (ms: number): string => new Date(Date.UTC(2026, 0, 1) + ms).toISOString();
let made = 0;
/** Ids that sort in no order the test knows, as a verdict's do. */
const newId = (): string => `${((made += 1) * 7_919) % 9_973}-${made}`.padStart(12, '0');

/** A verdict with `undone` checks left, that failed: 0 for one that has them all, whose score says which step it is. */
const verdictOf = (traceId: string, createdAt: string, undone: number, more: { run_id?: string; score?: number; provenance?: Partial<Provenance> } = {}): EvalResult & { trace_id: string } => ({
  id: newId(),
  trace_id: traceId,
  eval_type: 'all',
  output_text: 'an answer',
  passed: false,
  score: more.score ?? 0,
  rule_results: [
    { ruleName: 'word', passed: false, score: 0, message: 'no' },
    ...(undone > 0 ? [{ ruleName: 'shape', passed: false, score: 0, message: 'no time', skipped: true, skipReason: 'no time', unfinished: { undone, whole: false, final: false } }] : []),
  ] as EvalRuleResult[],
  rules_evaluated: 1,
  rules_skipped: 0,
  created_at: createdAt,
  ...(more.run_id === undefined ? {} : { run_id: more.run_id }),
  provenance: { rulesetHash: UNDER.rulesetHash, configHash: UNDER.configHash, irisVersion: UNDER.engineVersion, thresholds: { default: 0.7 }, judgedAt: createdAt, ...more.provenance } as unknown as Provenance,
});
/** What the engine writes for one more step (engine.ts, finish), dated by the tool (evaluate-runs.ts). */
/** The next step of a verdict, with an id of the kind the engine gives one (utils/ids.ts). */
const nextOf = (stored: EvalResult & { trace_id: string }, undone: number, createdAt: string, score: number): EvalResult & { trace_id: string } => ({
  ...verdictOf(stored.trace_id, createdAt, undone, {
    score,
    ...(stored.run_id === undefined ? {} : { run_id: stored.run_id }),
    provenance: { supersedes: stored.id, finishes: stored.provenance!.finishes ?? { evalId: stored.id, createdAt: stored.created_at! } },
  }),
  id: `${STEP_ID}${newId()}`,
});

const orders = function* (steps: number[]): Generator<number[]> {
  if (steps.length === 0) yield [];
  for (const next of new Set(steps)) for (const rest of orders(steps.filter((_, n) => n !== steps.indexOf(next)))) yield [next, ...rest];
};

/** Every choice of `count` of these. */
const each = <T>(of: readonly T[], count: number): T[][] => (count === 0 ? [[]] : each(of, count - 1).flatMap((rest) => of.map((one) => [...rest, one])));

describe('every way of finishing three tries at one case', () => {
  /** Every way three dates can be shared by three verdicts, stored in the order the agent made them. */
  const DATES = [[0, 0, 0], [0, 0, 1], [0, 1, 1], [0, 1, 2]];
  /** None, one or two steps for each of the three, five at the most in all, and every order of them. */
  const STEPS = each([0, 1, 2], 3).filter((steps) => steps.some((count) => count < 2));
  const WAYS = 4 * (1 + 3 * 1 + 3 * 2 + 6 + 3 * 1 + 6 * 3 + 3 * 12 + 3 * 6 + 3 * 30);
  it.each<[string, (step: number, was: string) => string]>([
    ['each step dated when it is made, after all of them', (step) => at(1_000 + step)],
    ['the clock set back since: each step a millisecond after the one it finishes', (_, was) => new Date(Date.parse(was) + 1).toISOString()],
  ])('leaves the same one read, whichever they are and whatever the order (%s)', async (_, dated) => {
    let ways = 0;
    for (const [n, dates] of DATES.entries()) {
      for (const [m, steps] of STEPS.entries()) {
        // A store of their own for the orders of each: a run is read by walking every verdict there is, which would be most of this test's time.
        await store.close();
        store = new SqliteAdapter(':memory:');
        await store.initialize();
        for (const order of orders(steps.flatMap((count, trace) => Array<number>(count).fill(trace)))) {
          ways += 1;
          const run = `run-${n}-${m}-${ways}`;
          const traces = ['a', 'b', 'c'].map((it) => `${run}-${it}`);
          const stands: Array<EvalResult & { trace_id: string }> = [];
          for (const [i, trace_id] of traces.entries()) {
            await store.insertTrace(LOCAL_TENANT, { trace_id, agent_name: run, output: 'an answer', timestamp: at(i), run_id: run, case_key: run });
            stands.push(verdictOf(trace_id, at(dates[i]!), steps[i]!));
            await store.insertEvalResult(LOCAL_TENANT, stands[i]!);
          }
          const read = async () => {
            const results = await store.getRunResults(LOCAL_TENANT, run);
            const attempts = await store.getCaseResults(LOCAL_TENANT, { caseKey: run, run });
            return { inOrder: results.map((r) => r.traceId), attempts: attempts.map((a) => a.traceId), verdicts: new Map(results.map((r) => [r.traceId, r.evalId])), told: new Map(attempts.map((a) => [a.traceId, a.evalId])) };
          };
          const before = await read();
          expect(before.inOrder.slice().sort()).toEqual(traces);
          const left = [...steps];
          for (const [step, i] of order.entries()) {
            left[i]! -= 1;
            const now = nextOf(stands[i]!, left[i]!, dated(step, stands[i]!.created_at!), step + 1);
            expect(await store.insertEvalResultAfter(LOCAL_TENANT, now, stands[i]!.id)).toEqual({ written: true });
            stands[i] = now;
            const after = await read();
            const ids = new Map(traces.map((id, k) => [id, stands[k]!.id]));
            expect([after.inOrder, after.attempts], `${run}, step ${step} of ${order.join(' ')}`).toEqual([before.inOrder, before.attempts]);
            expect(after.verdicts).toEqual(ids);
            expect(after.told).toEqual(ids);
          }
          if (order.length === 0) continue;
          // One read of each of the others that ask which verdict of a trace stands.
          const state = await store.getRunTraceEvaluationState(LOCAL_TENANT, run, UNDER);
          expect(state.map((s) => [s.traceId, s.toScore, s.unfinished])).toEqual(traces.map((id) => [id, false, []]));
          const byTrace = await store.getEvalsByTraceIds(LOCAL_TENANT, traces);
          for (const [i, id] of traces.entries()) {
            expect(verdictOfRecord(byTrace.get(id)!)!.id).toBe(stands[i]!.id);
            expect(verdictOfRecord(await store.getEvalsByTraceId(LOCAL_TENANT, id))!.id).toBe(stands[i]!.id);
            const { score } = stands[i]!;
            const found = await store.queryTraces(LOCAL_TENANT, { filter: { agent_name: run, min_score: score, max_score: score } });
            expect(found.traces.map((t) => t.trace_id)).toContain(id);
          }
          const log = await store.getAgentFailureLog(LOCAL_TENANT, run);
          expect(log.map((entry) => [entry.traceId, entry.judged])).toEqual([...traces].reverse().map((id) => [id, ['word']]));
        }
      }
    }
    expect(ways).toBe(WAYS);
  }, 120_000);
});

describe('a trace that has a verdict in two runs', () => {
  it.each([
    ['later than the one that is finished', 1],
    ['of the same date', 0],
  ])('keeps the one of the other run as its latest, %s, once the first is finished', async (_, later) => {
    for (let n = 0; n < 8; n++) {
      const id = `t-${later}-${n}`;
      await store.insertTrace(LOCAL_TENANT, { trace_id: id, agent_name: 'runner', output: 'an answer', timestamp: at(0), run_id: `own-${id}` });
      const first = verdictOf(id, at(5), 2, { score: 0.1 });
      const other = verdictOf(id, at(5 + later), 0, { score: 0.9, run_id: `other-${id}`, provenance: { rulesetHash: 'later rules' } });
      await store.insertEvalResult(LOCAL_TENANT, first);
      await store.insertEvalResult(LOCAL_TENANT, other);
      const read = async () => {
        const state = (await store.getRunTraceEvaluationState(LOCAL_TENANT, `own-${id}`, UNDER))[0]!;
        const scored = async (score: number): Promise<boolean> => (await store.queryTraces(LOCAL_TENANT, { filter: { min_score: score, max_score: score }, limit: 100 })).traces.some((t) => t.trace_id === id);
        return {
          latestIn: state.latestIn,
          toScore: state.toScore,
          ofRecord: verdictOfRecord(await store.getEvalsByTraceId(LOCAL_TENANT, id))!.id === other.id,
          many: verdictOfRecord((await store.getEvalsByTraceIds(LOCAL_TENANT, [id])).get(id)!)!.id === other.id,
          // The one of the other run, or whichever of the first's there is by then.
          others: await scored(0.9),
        };
      };
      const before = await read();
      if (later > 0) expect(before).toEqual({ latestIn: `other-${id}`, toScore: true, ofRecord: true, many: true, others: true });
      const step = nextOf(first, 1, at(100), 0.2);
      const last = nextOf(step, 0, at(200), 0.3);
      for (const [now, was] of [[step, first], [last, step]] as const) {
        expect(await store.insertEvalResultAfter(LOCAL_TENANT, now, was.id)).toEqual({ written: true });
        expect(await read()).toEqual(before);
      }
      expect((await store.getRunResults(LOCAL_TENANT, `own-${id}`)).map((r) => r.evalId)).toEqual([last.id]);
      expect((await store.getVerdictsWrittenInto(LOCAL_TENANT, `other-${id}`)).get(id)!.evalId).toBe(other.id);
    }
  });

  it('and in a run a re-evaluation wrote, the finished one stands among those written into it', async () => {
    await store.insertTrace(LOCAL_TENANT, { trace_id: 't', agent_name: 'runner', output: 'an answer', timestamp: at(0), run_id: 'own' });
    const [first, second] = [verdictOf('t', at(1), 1, { run_id: 'other' }), verdictOf('t', at(5), 0, { run_id: 'other' })];
    await store.insertEvalResult(LOCAL_TENANT, first);
    const step = nextOf(first, 0, at(100), 1);
    await store.insertEvalResult(LOCAL_TENANT, step);
    const written = async () => (await store.getVerdictsWrittenInto(LOCAL_TENANT, 'other')).get('t')!.evalId;
    expect(await written()).toBe(step.id);
    // One written over it since, by a call that began before: dated between the two, and an answer of its own.
    await store.insertEvalResult(LOCAL_TENANT, second);
    expect(await written()).toBe(second.id);
    expect((await store.getRunResults(LOCAL_TENANT, 'other')).map((r) => r.evalId)).toEqual([second.id]);
  });
});

it('one step of a verdict that another has been written over since is the latest for no reader', async () => {
  await store.insertTrace(LOCAL_TENANT, { trace_id: 't', agent_name: 'runner', output: 'an answer', timestamp: at(0), run_id: 'own' });
  const first = verdictOf('t', at(1), 2, { score: 0.1 });
  const step = nextOf(first, 1, at(100), 0.2);
  // Of a call that began before the step and ended after it: an answer of its own, dated between the two, of another rule and with a check left.
  const own = verdictOf('t', at(5), 1, { score: 0.9 });
  own.rule_results[0]!.ruleName = 'another';
  for (const verdict of [first, step, own]) await store.insertEvalResult(LOCAL_TENANT, verdict);

  const [state] = await store.getRunTraceEvaluationState(LOCAL_TENANT, 'own', UNDER);
  expect(state!.unfinished.map((u) => u.evalId)).toEqual([own.id]);
  expect((await store.getAgentFailureLog(LOCAL_TENANT, 'runner')).map((entry) => entry.judged)).toEqual([['another']]);
  // A next step is written after the one that stands, and after no other.
  expect(await store.insertEvalResultAfter(LOCAL_TENANT, nextOf(step, 0, at(200), 0.3), step.id)).toEqual({ written: false, latest: own.id });
  expect(await store.insertEvalResultAfter(LOCAL_TENANT, nextOf(own, 0, at(200), 0.8), own.id)).toEqual({ written: true });
});

it('a finished verdict stays in its place once the one it finished has been deleted for its age', async () => {
  for (const id of ['first', 'last']) await store.insertTrace(LOCAL_TENANT, { trace_id: id, agent_name: 'runner', output: 'an answer', timestamp: at(0), run_id: 'own', case_key: 'one' });
  const [first, last] = [verdictOf('first', at(1), 1), verdictOf('last', at(2), 0)];
  const step = nextOf(first, 0, at(100), 1);
  // The unfinished one is not there any more.
  for (const verdict of [last, step]) await store.insertEvalResult(LOCAL_TENANT, verdict);
  expect((await store.getRunResults(LOCAL_TENANT, 'own')).map((r) => r.traceId)).toEqual(['last', 'first']);
});

it('a listing by date, and an export of evaluations, give each its own date', async () => {
  await store.insertTrace(LOCAL_TENANT, { trace_id: 't', agent_name: 'runner', output: 'an answer', timestamp: at(0), run_id: 'own' });
  const first = verdictOf('t', at(1), 1);
  const step = nextOf(first, 0, at(100), 1);
  for (const verdict of [first, step]) await store.insertEvalResult(LOCAL_TENANT, verdict);
  expect((await store.queryEvalResults(LOCAL_TENANT, {})).results.map((r) => [r.id, r.created_at])).toEqual([[step.id, at(100)], [first.id, at(1)]]);
});
