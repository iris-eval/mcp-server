/*
 * The order in which evaluate_runs tries the traces of a run.
 *
 * A request waits a few seconds in all for a busy host to start its matches
 * (eval/start-waits.ts). A tool's schema can need more starts than that, for
 * each of its patterns is tried on some twenty texts before the schema is
 * used, and none of what they answered is kept until all have. The trace that
 * brings one, first in the call, leaves the others none of the waits, on that
 * host at every call. So it is marked as one that uses them up, on what is
 * stored, and the next call tries it after the others, from another process
 * too, as each call of a client over stdio can be.
 *
 * The host here starts each match after so many milliseconds, said and not
 * waited for (busy-host.ts).
 */
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { busyMatcher, busySchemaTime, onBusyHost, type BusyHost } from '../helpers/busy-host.js';

vi.mock('../../src/eval/schema-validator.js', async (original) => busySchemaTime(await original()));
vi.mock('../../src/eval/rules/regex-sandbox.js', async (original) => busyMatcher(await original()));

import { SqliteAdapter } from '../../src/storage/sqlite-adapter.js';
import { resetSchemaCache } from '../../src/eval/schema-validator.js';
import { shutdownRegexSandbox } from '../../src/eval/rules/regex-sandbox.js';
import { LOCAL_TENANT } from '../../src/types/tenant.js';
import { deployed, irisInProcess, type InProcess } from '../helpers/iris-in-process.js';

const RULES = ['launch', 'tuesday'].map((word) => deployed(word, { type: 'regex_match', config: { pattern: word } }));
const STARTS_AFTER = (startsAfterMs: number): BusyHost => ({ match: () => ({ startsAfterMs }) });
const SLOW = STARTS_AFTER(400);

let storage: SqliteAdapter;
let chance: ReturnType<typeof vi.spyOn>;
beforeEach(async () => {
  storage = new SqliteAdapter(':memory:');
  await storage.initialize();
  chance = vi.spyOn(Math, 'random');
});
afterEach(async () => {
  chance.mockRestore();
  await storage.close();
  shutdownRegexSandbox();
});

/** Does `work` on a server that nothing was asked of before, with none of the schemas another compiled; and says which traces were scored or finished, in order, by the name each answer ends in. */
async function inNewProcess<T>(work: (server: InProcess) => Promise<T>, rules: unknown[] = RULES): Promise<{ answer: T; tried: string }> {
  resetSchemaCache();
  const server = await irisInProcess(storage, rules);
  const tried: string[] = [];
  const nameIn = ({ output }: { output: string }): string => output.split(' ').at(-1)!;
  const [finish, evaluateAll] = [server.engine.finish.bind(server.engine), server.engine.evaluateAll.bind(server.engine)];
  server.engine.finish = (stored, context) => (tried.push(nameIn(context)), finish(stored, context));
  server.engine.evaluateAll = (context, custom) => (tried.push(nameIn(context).toUpperCase()), evaluateAll(context, custom));
  try {
    return { answer: await work(server), tried: tried.join(' ') };
  } finally {
    await server.close();
  }
}
const rescore = (host: BusyHost, rules?: unknown[], run = 'v1') =>
  inNewProcess((server) => onBusyHost(host, () => server.call<{ run: string; evaluated: number; already_current: number; unfinished: number }>('evaluate_runs', { run })), rules);

let at = Date.UTC(2026, 0, 1);
/** A trace of the run whose answer passes both words and ends in its name; with `patterns` in the schema of a tool it called. */
const log = (server: InProcess, name: string, { patterns = 0, ...more }: Record<string, unknown> & { patterns?: number } = {}) => {
  const properties = Object.fromEntries(Array.from({ length: patterns }, (_, n) => [`p${n}`, { type: 'string', pattern: `^${name}${n}[a-z]{1,8}$` }]));
  const tools = patterns === 0 ? {} : { tools: [{ name: 'find', inputSchema: { type: 'object', properties } }], tool_calls: [{ tool_name: 'find', input: { p0: `${name}0abc` } }] };
  return server.call('log_trace', { agent_name: 'runner', run: 'v1', input: 'When is it?', output: `the launch is on tuesday, says ${name}`, timestamp: new Date((at += 1_000)).toISOString(), ...tools, ...more });
};
const verdictsPerTrace = async (): Promise<number[]> => {
  const { traces } = await storage.queryTraces(LOCAL_TENANT, { sort_by: 'timestamp', sort_order: 'asc' });
  return Promise.all(traces.map(async (t) => (await storage.getEvalsByTraceId(LOCAL_TENANT, t.trace_id)).length));
};

it('a trace that uses up the waits of its call is tried after the others by the next one, in another process, and holds up none of them', async () => {
  await inNewProcess(async (server) => {
    await log(server, 'heavy', { patterns: 6 });
    for (const name of ['one', 'two', 'three']) await log(server, name);
  });
  const first = await rescore(SLOW);
  expect(first).toMatchObject({ tried: 'HEAVY ONE TWO THREE', answer: { evaluated: 4, unfinished: 4 } });
  // Two matches for each of the three, 2.4 s of the five.
  expect(await rescore(SLOW)).toMatchObject({ tried: 'one two three heavy', answer: { evaluated: 3, unfinished: 1 } });
  // Alone, it comes no further on that host, and nothing is written for the tries.
  for (let n = 0; n < 2; n++) expect(await rescore(SLOW)).toMatchObject({ tried: 'heavy', answer: { evaluated: 0, already_current: 3, unfinished: 1 } });
  expect(await verdictsPerTrace()).toEqual([1, 2, 2, 2]);
  expect(await rescore({})).toMatchObject({ tried: 'heavy', answer: { evaluated: 1, already_current: 3, unfinished: 0 } });
  expect(await rescore({})).toMatchObject({ tried: '', answer: { evaluated: 0, already_current: 4, unfinished: 0 } });
}, 60_000);

it('of several such traces any may come first, so one the host can finish now is not kept from it by one that it cannot', async () => {
  await inNewProcess(async (server) => {
    for (const name of ['heavy', 'heavier']) await log(server, name, { patterns: 6 });
    // One pattern in its schema: some twenty starts, and two for the words.
    await log(server, 'lighter', { patterns: 1 });
  });
  // Each comes first in turn, is found to use up the waits, and goes behind those not known to.
  chance.mockReturnValue(0);
  const order: string[] = [];
  for (let n = 0; n < 3; n++) order.push((await rescore(SLOW)).tried);
  expect(order).toEqual(['HEAVY HEAVIER LIGHTER', 'heavier lighter heavy', 'lighter heavy heavier']);
  // The host is twice as fast by now: time for the third, where it has the waits of a call to itself, and for no other.
  const faster = STARTS_AFTER(200);
  for (const [at, tried, unfinished] of [[0, 'heavy heavier lighter', 3], [0.34, 'heavier lighter heavy', 3], [0.99, 'lighter heavy heavier', 2]] as const) {
    chance.mockReturnValue(at);
    expect(await rescore(faster)).toMatchObject({ tried, answer: { unfinished } });
  }
}, 60_000);

it.each([
  ['uses up the waits', SLOW],
  ['had all its time, and had a pattern stopped', { match: () => 'stopped' as const }],
])('those scored whole keep the order they are stored in, which says which answer to a case is the last: a first try that %s', async (_, host) => {
  const [now, then] = [RULES, [...RULES, deployed('other', { type: 'regex_match', config: { pattern: 'says' } })]];
  await inNewProcess(async (server) => {
    // One case, asked twice. The first try is scored as it is logged, by today's rules on a slow host, and is left with a verdict to finish.
    await onBusyHost(host, () => log(server, 'first', { patterns: 6, evaluate: true, case_key: 'case' }));
    await log(server, 'last', { case_key: 'case' });
  }, now);
  // Then under other rules, and under today's again: both are to be scored whole, and the first try has a verdict to finish.
  await rescore({}, then);
  const again = await rescore({}, now);
  expect(again.tried).toBe('first FIRST LAST');
  const [stands] = await storage.getRunResults(LOCAL_TENANT, again.answer.run);
  expect((await storage.getTrace(LOCAL_TENANT, stands!.traceId!))!.output).toContain('last');
}, 60_000);
