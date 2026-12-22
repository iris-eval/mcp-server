/*
 * A search over what the runs of a store say while everything moves.
 *
 * finishing-search.test.ts holds what finishing does to one verdict, under one
 * set of rules. Here two runs of an agent are logged, each case tried once,
 * twice or three times, through the doors that score a trace, the command line
 * among them, on a host too busy for most of the checks. Between the calls a
 * rule is deployed or taken away, a setting is changed and changed back, a
 * rule comes to have twenty labels, and Iris is upgraded, by a patch and by a
 * minor version. The same is done in the same order over a second store on a
 * quiet host. What holds, whatever the order:
 *
 *   - a run that evaluate_runs scores into holds, once the call is done, a
 *     current verdict on every trace of the source that has an output and had
 *     none; and unless the caller named the run, only verdicts reached alike;
 *   - a repeat of a call that left nothing writes nothing, and names that run;
 *   - whatever was held up before, the same try stands for each case of each
 *     run as on the quiet host;
 *   - nothing that moves changes whether two runs are comparable, or the word;
 *   - whatever counts verdicts counts each once, in however many steps it was
 *     finished;
 *   - the calls that a `comparable: false` names, followed to the end, reach
 *     two runs that compare, with nothing left to finish, unless one is a run
 *     that the caller named and had written into under two sets of rules.
 *
 * What is current is worked out here from the stored rows, and not asked of
 * the code that is held. MOVING_RUNS asks for more than the few here, and
 * MOVING_SEED for others.
 */
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, afterEach, describe, expect, it, vi } from 'vitest';
import { busyMatcher, busySchemaTime, onBusyHost, type BusyHost } from '../helpers/busy-host.js';

const iris = vi.hoisted(() => ({ version: undefined as string | undefined }));
vi.mock('../../src/config/defaults.js', async (original) => {
  const actual = await original<typeof import('../../src/config/defaults.js')>();
  return Object.defineProperty({ ...actual }, 'PKG_VERSION', { enumerable: true, get: () => iris.version ?? actual.PKG_VERSION });
});
vi.mock('../../src/eval/schema-validator.js', async (original) => busySchemaTime(await original()));
vi.mock('../../src/eval/rules/regex-sandbox.js', async (original) => busyMatcher(await original()));

import { SqliteAdapter } from '../../src/storage/sqlite-adapter.js';
import { shutdownRegexSandbox } from '../../src/eval/rules/regex-sandbox.js';
import { mulberry32 } from '../../src/eval/stats.js';
import type { EvalResult } from '../../src/types/eval.js';
import { LOCAL_TENANT } from '../../src/types/tenant.js';
import { countsOf, scoredOnce } from '../helpers/counted-once.js';
import { deployed, ingestInProcess, irisInProcess, type InProcess } from '../helpers/iris-in-process.js';

const RUNS = Number(process.env.MOVING_RUNS ?? 12);
const SEED = Number(process.env.MOVING_SEED ?? 1);
const CASES = 6;
const STEPS = 12;
const LABELLED = 'no_stub_output';

type Random = () => number;
const oneOf = <T>(random: Random, of: readonly T[]): T => of[Math.floor(random() * of.length)]!;
const chance = (random: Random, p: number): boolean => random() < p;

const RULES = [
  deployed('launch', { type: 'regex_match', config: { pattern: 'launch', flags: 'i' } }),
  deployed('tuesday', { type: 'regex_match', config: { pattern: 'tuesday', flags: 'i' } }),
];
const MORE = deployed('no-shouting', { type: 'regex_no_match', config: { pattern: '!!' } }, { severity: 'medium' });
const LOOKUP = { name: 'lookup', inputSchema: { type: 'object', properties: { q: { type: 'string', maxLength: 40, pattern: '^[a-z ]*$' } }, required: ['q'] } };
const ANSWERS = ['The launch is on Tuesday.', 'The launch is on Tuesday.', 'The launch is on Tuesday, sorry!!', 'I am not able to say when that will be.', 'TODO: write the summary.'];
const INPUT = 'When is the launch?';

/** What moves, and how it stands. */
interface Standing {
  more: boolean;
  threshold: number;
  labels: boolean;
  version: string;
}
const AT_FIRST: Standing = { more: false, threshold: 0.7, labels: false, version: '0.24.0' };
const MOVES: Record<string, (s: Standing) => Standing> = {
  'a rule is deployed, or taken away': (s) => ({ ...s, more: !s.more }),
  'a setting is changed, or put back': (s) => ({ ...s, threshold: s.threshold === 0.7 ? 0.6 : 0.7 }),
  'a rule comes to have twenty labels': (s) => ({ ...s, labels: true }),
  'an upgrade by a patch': (s) => ({ ...s, version: s.version.replace(/\d+$/, (p) => String(Number(p) + 1)) }),
  'an upgrade by a minor version': (s) => ({ ...s, version: `0.${Number(s.version.split('.')[1]) + 1}.0` }),
};

/** One store with its server, and which case and try each of its traces is. */
class World {
  readonly home = mkdtempSync(join(tmpdir(), 'iris-moving-'));
  readonly storage = new SqliteAdapter(join(this.home, 'iris.db'));
  server!: InProcess;
  readonly tries = new Map<string, string>();
  private labelled = false;

  async open(s: Standing): Promise<void> {
    await this.storage.initialize();
    await this.move(s);
  }

  /** As they stand now, the server started again over the same files. */
  async move(s: Standing): Promise<void> {
    iris.version = s.version;
    await this.server?.close();
    this.server = await irisInProcess(this.storage, s.more ? [...RULES, MORE] : RULES, this.settings(s), this.home);
    if (s.labels && !this.labelled) {
      this.labelled = true;
      for (let n = 0; n < 20; n++) await this.storage.insertVerdictLabel(LOCAL_TENANT, { id: `label-${n}`, evalId: `labelled-${n}`, ruleName: LABELLED, note: null, label: n < 2 ? 'right' : 'wrong' });
    }
  }

  readonly settings = (s: Standing) => ({ defaultThreshold: s.threshold });

  /** Every stored verdict on the trace, with whether it is one reached under this. */
  async verdictsOn(trace: string): Promise<Array<EvalResult & { current: boolean }>> {
    const now = await this.server.engine.judgesUnder();
    const minor = (v: string): string => v.split('.').slice(0, 2).join('.');
    return (await this.storage.getEvalsByTraceId(LOCAL_TENANT, trace)).map((v) => ({
      ...v,
      current: v.provenance!.rulesetHash === now.rulesetHash && v.provenance!.configHash === now.configHash && minor(v.provenance!.irisVersion) === minor(now.engineVersion),
    }));
  }

  async tracesOf(run: string): Promise<Array<{ id: string; output: boolean }>> {
    return (await this.storage.queryTraces(LOCAL_TENANT, { limit: 500 })).traces.filter((t) => t.run_id === run).map((t) => ({ id: t.trace_id, output: Boolean(t.output) }));
  }

  /** The try each case of each run is read by, in a comparison. */
  async standing(): Promise<Record<string, string[]>> {
    const out: Record<string, string[]> = {};
    for (const { runId } of await this.storage.listRuns(LOCAL_TENANT)) {
      const first = new Map<string, string>();
      for (const r of await this.storage.getRunResults(LOCAL_TENANT, runId)) if (!first.has(r.caseKey!)) first.set(r.caseKey!, this.tries.get(r.traceId!)!);
      out[runId] = [...first.values()].sort();
    }
    return out;
  }

  async close(): Promise<void> {
    await this.server.close();
    await this.storage.close();
    rmSync(this.home, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  }
}

type Scored = { run: string; evaluated: number; unfinished: number; failed: Array<{ trace_id: string; reason: string }>; summary: string };
type Compared = { comparable: boolean; worse: boolean; better: boolean; call: string; incomparable_because: string[]; summary: string; before: { run_id: string; unfinished: number }; after: { run_id: string; unfinished: number } };

const counts: Record<string, number> = {};
const count = (what: string, n = 1): void => void (counts[what] = (counts[what] ?? 0) + n);
afterEach(() => {
  iris.version = undefined;
  vi.useRealTimers();
  vi.restoreAllMocks();
});
afterAll(() => {
  shutdownRegexSandbox();
  if (process.env.MOVING_RUNS !== undefined) process.stdout.write(`${JSON.stringify(counts, null, 2)}\n`);
});

/** Calls evaluate_runs, and holds what a call has to leave behind it. */
async function score(world: World, args: { run: string; into?: string }): Promise<Scored> {
  const traces = await world.tracesOf(args.run);
  const had = new Set<string>();
  for (const { id } of traces) if ((await world.verdictsOn(id)).some((v) => v.current)) had.add(id);
  const existed = new Map((await world.storage.listRuns(LOCAL_TENANT)).map((r) => [r.runId, r.evaluated]));
  const answer = await world.server.call<Scored>('evaluate_runs', args);
  const refused = new Set(answer.failed.filter((f) => f.reason.includes('already holds a verdict on it')).map((f) => f.trace_id));
  const wanted = traces.filter(({ id, output }) => output && !had.has(id) && !refused.has(id));
  const holds = new Map((await world.storage.getRunResults(LOCAL_TENANT, answer.run)).map((r) => [r.traceId, r]));
  for (const { id } of wanted) {
    expect([...holds.keys()], `${world.tries.get(id)}, scored by ${JSON.stringify(args)}`).toContain(id);
    expect((await world.verdictsOn(id)).find((v) => v.id === holds.get(id)!.evalId)!.current).toBe(true);
    count('traces scored whole');
  }
  if (wanted.length > 0 && !existed.get(answer.run)) count('runs opened');
  if (answer.run.startsWith(`${args.run}+reeval-`)) {
    for (const of of ['rulesetHash', 'configHash'] as const) expect(new Set([...holds.values()].map((r) => r[of])).size, `${answer.run}: ${of}`).toBe(1);
    expect(new Set([...holds.values()].map((r) => r.engineVersion!.split('.')[1])).size).toBe(1);
  }
  if (refused.size > 0) {
    count('traces refused', refused.size);
    expect(answer.summary).toContain('name another run with `into`, or leave `into` out');
    if (wanted.length === 0) expect(answer.summary).not.toContain("scored whole under today's");
  }
  if (answer.unfinished === 0) {
    const rows = async (): Promise<number> => (await world.storage.queryEvalResults(LOCAL_TENANT, { limit: 1 })).total;
    const before = await rows();
    const again = await world.server.call<Scored>('evaluate_runs', args);
    expect(again).toMatchObject({ run: answer.run, evaluated: 0, unfinished: 0 });
    expect(await rows()).toBe(before);
    count('repeats that wrote nothing');
  }
  return answer;
}

/** Whatever counts verdicts counts each once, in however many steps it was finished. */
async function countOnce(world: World, when: string): Promise<void> {
  const once = await scoredOnce(world.storage, LOCAL_TENANT);
  expect(await countsOf(world.storage, LOCAL_TENANT), when).toEqual(await countsOf(once, LOCAL_TENANT));
  await once.close();
  count('stores counted once');
}

/** Follows the calls a comparison names, to the end. */
async function follow(world: World, asked: { before: string; after: string }): Promise<void> {
  let said = await world.server.call<Compared>('compare_runs', asked);
  for (let round = 0; ; round++) {
    const says = said.comparable ? '' : [...said.incomparable_because, said.summary].find((s) => /call evaluate_runs with run/i.test(s) && !s.includes('are in force again')) ?? '';
    if (says === '') break;
    expect(round, says).toBeLessThan(3);
    count('comparisons whose calls were followed');
    const [calls, then] = says.slice(says.search(/call evaluate_runs with run/i)).split('Then compare ');
    const names = new Map<string, string>();
    for (const [, run] of calls!.split('until its answer')[0]!.matchAll(/run "([^"]+)"/g)) {
      for (let left = 1; left > 0; ) {
        const answer = await score(world, { run: run! });
        names.set(run!, answer.run);
        left = answer.unfinished;
      }
    }
    if (then !== undefined) {
      const which = '(?:"([^"]+)"|the run it names for "([^"]+)")';
      const [, a, ofA, b, ofB] = new RegExp(`^${which} with ${which}`).exec(then)!;
      asked = { before: a ?? names.get(ofA!)!, after: b ?? names.get(ofB!)! };
    }
    said = await world.server.call<Compared>('compare_runs', asked);
    // A run the caller put verdicts from two sets of rules into, with `into`, is no measurement, and no call makes it one.
    if (!said.comparable && [asked.before, asked.after].includes('mine') && said.incomparable_because.some((why) => why.startsWith('run "mine" contains more than one'))) return count('that ended in a run the caller mixed');
    if (says.includes('Then compare') || said.comparable) {
      expect(said, `${says}\n=> ${said.summary}`).toMatchObject({ comparable: true, before: { unfinished: 0 }, after: { unfinished: 0 } });
      count('that reached two runs that compare');
    }
  }
}

describe('runs scored, moved under and compared at random', () => {
  it.each(Array.from({ length: RUNS }, (_, n) => SEED * 100_000 + n))('hold what a run has to hold (seed %i)', async (seed) => {
    const random = mulberry32(seed);
    vi.spyOn(Math, 'random').mockImplementation(mulberry32(seed + 1));
    let clock = Date.UTC(2026, 5, 1);
    vi.useFakeTimers({ toFake: ['Date'], now: clock });
    const tick = (): void => void vi.setSystemTime((clock += 60_000));
    let stands = AT_FIRST;
    iris.version = stands.version;
    const [late, quiet] = [new World(), new World()];
    const worlds = [late, quiet];
    for (const w of worlds) await w.open(stands);
    /** Most checks have no time on this host, and at times all have. */
    const busy = (): BusyHost => {
      const p = oneOf(random, [0, 0.5, 0.9]);
      return { leavesMs: () => (chance(random, p) ? oneOf(random, [0, 60]) : undefined), match: () => (chance(random, p / 3) ? 'not started' : undefined) };
    };
    const said = async (): Promise<string> => {
      const runs = (await late.storage.listRuns(LOCAL_TENANT)).filter((r) => r.evaluated > 0).map((r) => r.runId).sort().slice(0, 5);
      const out: unknown[] = [];
      for (const before of runs) for (const after of runs) if (before !== after) {
        const c = await late.server.call<Compared>('compare_runs', { before, after });
        out.push([before, after, c.comparable, c.worse, c.better, c.call]);
      }
      count('comparisons held while something moved', out.length);
      return JSON.stringify(out);
    };
    const DOORS: Record<string, (w: World, traces: Array<Record<string, unknown>>) => Promise<string[]>> = {
      'log_trace with evaluate': async (w, traces) => {
        const ids: string[] = [];
        for (const t of traces) (ids.push((await w.server.call<{ trace_id: string }>('log_trace', { ...t, evaluate: true })).trace_id), tick());
        return ids;
      },
      'log_trace, to be scored later': async (w, traces) => {
        const ids: string[] = [];
        for (const t of traces) ids.push((await w.server.call<{ trace_id: string }>('log_trace', t)).trace_id);
        return ids;
      },
      'evaluate_output of the stored trace': async (w, traces) => {
        const ids = await DOORS['log_trace, to be scored later']!(w, traces);
        for (const id of ids) (await w.server.call('evaluate_output', { trace_id: id }), tick());
        return ids;
      },
      'iris-eval ingest': (w, traces) => (traces.length === 0 ? Promise.resolve([]) : ingestInProcess(w.home, traces, { evalConfig: w.settings(stands), stored: tick })),
    };
    let logged = 0;
    /** A try at each case of the run, or at some of them, through one door. */
    const log = async (run: string, some = 1): Promise<void> => {
      const nth = (logged += 1);
      const door = oneOf(random, Object.keys(DOORS));
      const traces = Array.from({ length: CASES }, (_, n) => n).filter(() => chance(random, some)).map((n) => ({
        case: n,
        trace: {
          agent_name: 'runner', run, case_key: `case-${n}`, input: INPUT, output: oneOf(random, ANSWERS), timestamp: new Date(Date.UTC(2026, 4, 1) + (nth * 100 + n) * 1_000).toISOString(),
          ...(chance(random, 0.4) ? { tools: [LOOKUP], tool_calls: [{ tool_name: 'lookup', input: { q: oneOf(random, ['launch', 7]) }, output: 'Tuesday' }] } : {}),
        },
      }));
      if (door.startsWith('log_trace, to') && chance(random, 0.3)) delete (traces[0]?.trace as Record<string, unknown> | undefined)?.output;
      const from = clock;
      for (const w of worlds) {
        // On the clock the other has.
        vi.setSystemTime((clock = from));
        const ids = await onBusyHost(w === late ? busy() : {}, () => DOORS[door]!(w, traces.map((t) => t.trace)));
        for (const [i, id] of ids.entries()) w.tries.set(id, `${run} case ${traces[i]!.case} try ${nth}`);
      }
      count(`logged through ${door}`, traces.length);
      tick();
    };
    try {
      for (const run of ['v1', 'v2']) for (let n = 0; n < oneOf(random, [1, 1, 2, 3]); n++) await log(run);
      for (let step = 0; step < STEPS; step++) {
        const what = random();
        if (what < 0.35) {
          const move = oneOf(random, Object.keys(MOVES));
          const before = await said();
          const from = clock;
          stands = MOVES[move]!(stands);
          for (const w of worlds) (vi.setSystemTime((clock = from)), await w.move(stands));
          expect(await said(), move).toBe(before);
          count(move);
        } else if (what < 0.45) await log(oneOf(random, ['v1', 'v2']), 0.4);
        else if (what < 0.55) {
          // The trace somebody looks at, scored again.
          const [trace] = (await late.tracesOf('v1')).filter((t) => t.output);
          const at = trace && late.tries.get(trace.id);
          const host = busy();
          for (const w of worlds) {
            const id = [...w.tries].find(([, name]) => name === at)?.[0];
            if (id !== undefined) await onBusyHost(w === late ? host : {}, () => w.server.call('evaluate_output', { trace_id: id }));
          }
          count('scored again by hand');
        } else {
          const args = { run: oneOf(random, ['v1', 'v2']), ...(chance(random, 0.15) ? { into: 'mine' } : {}) };
          const from = clock;
          const host = busy();
          for (const w of worlds) (vi.setSystemTime((clock = from)), await onBusyHost(w === late ? host : {}, () => score(w, args)));
          count('calls of evaluate_runs');
        }
        tick();
        expect(await late.standing(), `after step ${step + 1}`).toEqual(await quiet.standing());
        count('times the same tries stood');
        if (chance(random, 0.25)) await countOnce(late, `after step ${step + 1}`);
      }
      await follow(late, { before: 'v1', after: 'v2' });
      await countOnce(late, 'at the end');
    } finally {
      for (const w of worlds) await w.close();
    }
  }, 120_000);
});
