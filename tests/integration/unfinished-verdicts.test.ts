/*
 * A verdict left without some of its checks for want of time can be finished
 * (eval/unfinished.ts). What one request may spend on schemas and patterns,
 * and what it may wait for a busy host, is held to a total, so a request over
 * several traces can store verdicts not checked under the ruleset in force.
 * The next evaluate_runs over the run makes the checks that were left and no
 * other, each in the run its verdict was written into, whichever door scored
 * it, and a comparison then reads the finished run. A trace that had the whole
 * time to itself and still ran out of it is final, so repeating the call ends.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { clearStops, pinStopsAt, recordingStops, stops } from '../helpers/stopped-matches.js';

vi.mock('../../src/eval/rules/regex-sandbox.js', async (original) => recordingStops(await original()));

import type { Server } from 'node:http';
import { randomBytes } from 'node:crypto';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { LATEST_PROTOCOL_VERSION } from '@modelcontextprotocol/sdk/types.js';
import { SqliteAdapter } from '../../src/storage/sqlite-adapter.js';
import { createIrisServer } from '../../src/server.js';
import { createHttpTransport } from '../../src/transport/http.js';
import { createDashboardServer } from '../../src/dashboard/server.js';
import { createCustomRuleStore } from '../../src/custom-rule-store.js';
import { keepInStep } from '../../src/eval/shared-state.js';
import { resetSchemaCache } from '../../src/eval/schema-validator.js';
import { __setSandboxStartDelayForTests, REGEX_MATCH_BUDGET_MS, sandboxedRegexTest, shutdownRegexSandbox } from '../../src/eval/rules/regex-sandbox.js';
import { defaultConfig } from '../../src/config/defaults.js';
import { LOCAL_TENANT } from '../../src/types/tenant.js';
import type { IrisConfig } from '../../src/types/config.js';

/** Just short of the five seconds one request waits in all: one match starts, and no other. */
const LATE_MS = 4_300;
/** Twelve of these fit in it. */
const SLOW_MS = 400;
const quiet = { debug: () => {}, info: () => {}, warn: () => {}, error: () => {} };
const config: IrisConfig = { ...defaultConfig, transport: { ...defaultConfig.transport, type: 'http', host: '127.0.0.1', port: 0 }, dashboard: { ...defaultConfig.dashboard, port: 0 } };

const at = new Date().toISOString();
const ruleOf = (name: string, definition: Record<string, unknown>) => ({ id: `rule-${name}`, name, description: '', evalType: 'custom', severity: 'high', definition: { name, ...definition }, enabled: true, createdAt: at, updatedAt: at, version: 1 });
const regexRule = (name: string, pattern = name) => ruleOf(name, { type: 'regex_match', config: { pattern } });
const WORDS = ['launch', 'tuesday', 'the', 'is'];
const ANSWER = 'the launch is on tuesday';
const ASK = 'When is the launch?';

type Row = { ruleName: string; passed: boolean; skipped?: boolean; skipReason?: string; message?: string; unfinished?: { undone: number; whole: boolean; final: boolean } };
type Answer = { isError?: boolean; content: Array<{ text?: string }>; structuredContent?: Record<string, unknown> };
interface Rescored extends Record<string, unknown> {
  run: string;
  traces: number;
  evaluated: number;
  already_current: number;
  unfinished: number;
  passed: number;
  not_checked: number;
  summary: string;
}
interface Compared extends Record<string, unknown> {
  comparable: boolean;
  worse: boolean;
  call: string;
  before: { n: number; passed: number; not_checked: number; superseded: number; unfinished: number };
  after: { n: number; passed: number; not_checked: number; superseded: number; unfinished: number };
  summary: string;
}

let dir: string;
let storage: SqliteAdapter;
const cleanup: Array<() => Promise<void> | void> = [];

beforeEach(async () => {
  dir = mkdtempSync(join(tmpdir(), 'iris-unfinished-'));
  storage = new SqliteAdapter(':memory:');
  await storage.initialize();
  resetSchemaCache();
  // The matcher is running before a test starts: starting it is not what these measure.
  sandboxedRegexTest('a', '', 'a');
});

afterEach(async () => {
  __setSandboxStartDelayForTests(0);
  for (const fn of cleanup.splice(0).reverse()) await fn();
  shutdownRegexSandbox();
  clearStops();
  await storage.close();
  rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
});

const close = (server: Server): Promise<void> =>
  new Promise((resolve) => {
    server.closeAllConnections?.();
    server.close(() => resolve());
  });

/** One server over the test's store and `rules`: its tools over an in-memory transport, a batch over POST /mcp, and the dashboard's doors, all with one engine. */
async function boot(rules: unknown[]) {
  const path = join(dir, 'custom-rules.json');
  writeFileSync(path, JSON.stringify({ version: 1, rules }));
  const store = createCustomRuleStore({ pathFor: () => path, auditPath: join(dir, 'audit.log') });
  const { mcpServer, newMcpServer, evalEngine } = createIrisServer(config, storage, store, { warn: () => {} });
  keepInStep(evalEngine, store, storage, LOCAL_TENANT, 0)();
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  await mcpServer.connect(serverTransport);
  const client = new Client({ name: 'unfinished-verdicts', version: '0.1.0' });
  await client.connect(clientTransport);
  cleanup.push(() => client.close());
  const call = async <T = Record<string, unknown>>(name: string, args: Record<string, unknown>): Promise<T> => {
    const answer = (await client.callTool({ name, arguments: args }, undefined, { timeout: 300_000 })) as Answer;
    if (answer.isError || answer.structuredContent === undefined) throw new Error(`${name}: ${answer.content[0]?.text}`);
    return answer.structuredContent as T;
  };
  return {
    call,
    store,
    rescore: (args: Record<string, unknown>) => call<Rescored>('evaluate_runs', args),
    compare: (before: string, after: string) => call<Compared>('compare_runs', { before, after }),
    /** The calls, sent as one JSON-RPC batch in one POST /mcp. */
    batch: async (calls: Array<{ name: string; arguments: unknown }>): Promise<void> => {
      const http = await createHttpTransport(newMcpServer, config, quiet as never);
      cleanup.push(async () => {
        await http.closeSessions();
        await close(http.httpServer);
      });
      const url = `http://127.0.0.1:${(http.httpServer.address() as { port: number }).port}/mcp`;
      const post = (payload: unknown, headers: Record<string, string> = {}): Promise<Response> =>
        fetch(url, { method: 'POST', headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream', ...headers }, body: JSON.stringify(payload) });
      const opened = await post({ jsonrpc: '2.0', id: 0, method: 'initialize', params: { protocolVersion: LATEST_PROTOCOL_VERSION, capabilities: {}, clientInfo: { name: 'batch', version: '1' } } });
      await opened.text();
      const session = { 'mcp-session-id': opened.headers.get('mcp-session-id') ?? '', 'mcp-protocol-version': LATEST_PROTOCOL_VERSION };
      await post({ jsonrpc: '2.0', method: 'notifications/initialized' }, session);
      const res = await post(calls.map((params, n) => ({ jsonrpc: '2.0', id: n + 1, method: 'tools/call', params })), session);
      expect(res.status).toBe(200);
      expect(await res.text()).not.toContain('"isError":true');
    },
    /** A POST to a door of the dashboard's server. */
    post: async (pathname: string, body: unknown): Promise<Record<string, unknown>> => {
      const server = createDashboardServer(storage, config, quiet as never, { evalEngine, customRuleStore: store }).start();
      await new Promise((r) => server.once('listening', r));
      cleanup.push(() => close(server));
      const res = await fetch(`http://127.0.0.1:${(server.address() as { port: number }).port}${pathname}`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
      expect(res.status).toBeLessThan(300);
      return (await res.json()) as Record<string, unknown>;
    },
  };
}
type Booted = Awaited<ReturnType<typeof boot>>;

async function onHost<T>(startsAfterMs: number, work: () => Promise<T>): Promise<T> {
  __setSandboxStartDelayForTests(startsAfterMs);
  try {
    return await work();
  } finally {
    __setSandboxStartDelayForTests(0);
  }
}

const traceOf = (run: string, n: number, extra: Record<string, unknown> = {}) => ({ agent_name: 'runner', input: ASK, output: ANSWER, run, case_key: `case-${n}`, timestamp: new Date(Date.UTC(2026, 0, 1) + n * 1_000).toISOString(), ...extra });
async function logRun(server: Booted, run: string, traces: Array<Record<string, unknown>>): Promise<string[]> {
  const ids: string[] = [];
  for (const [n, extra] of traces.entries()) ids.push(String((await server.call('log_trace', traceOf(run, n, extra))).trace_id));
  return ids;
}
const times = (n: number): Array<Record<string, unknown>> => Array.from({ length: n }, () => ({}));

/** Every verdict stored on a trace, newest first. */
const verdictsOn = async (traceId: string): Promise<Array<{ id: string; rule_results: Row[] }>> =>
  (await storage.getEvalsByTraceId(LOCAL_TENANT, traceId)) as unknown as Array<{ id: string; rule_results: Row[] }>;
const verdicts = async (): Promise<number> => (await storage.queryEvalResults(LOCAL_TENANT, { limit: 1 })).total;
/** The trace's latest verdict has every one of these rules answered. */
const judged = (rows: Row[], of: readonly string[]): boolean => of.every((name) => rows.some((r) => r.ruleName === name && r.skipped !== true && r.passed));

/** Repeats the call until it says nothing is left, or `most` calls. */
async function finish(server: Booted, args: Record<string, unknown>, most: number): Promise<Rescored[]> {
  const answers: Rescored[] = [];
  while (answers.length < most) {
    answers.push(await server.rescore(args));
    if (answers.at(-1)!.unfinished === 0) break;
  }
  return answers;
}

describe('a run scored while the host was too busy to start its matches in time', () => {
  it('is finished by repeating the call, on the same slow host, and then compares as the answers do', async () => {
    const server = await boot(WORDS.map((w) => regexRule(w)));
    await logRun(server, 'v1', times(5));
    const ids = await logRun(server, 'v2', times(5));
    await server.rescore({ run: 'v1', into: 'one' });

    const first = await onHost(SLOW_MS, () => server.rescore({ run: 'v2', into: 'two' }));
    const done = new Map<string, string>();
    for (const id of ids) {
      const [latest] = await verdictsOn(id);
      if (judged(latest!.rule_results, WORDS)) done.set(id, latest!.id);
    }
    // Some of the traces were scored in full, and not the others.
    expect(done.size).toBeGreaterThan(0);
    expect(done.size).toBeLessThan(5);
    const left = await server.compare('one', 'two');

    const repeats = await onHost(SLOW_MS, () => finish(server, { run: 'v2', into: 'two' }, 4));
    for (const id of ids) expect(judged((await verdictsOn(id))[0]!.rule_results, WORDS)).toBe(true);

    expect(first).toMatchObject({ run: 'two', traces: 5, evaluated: 5, already_current: 0, unfinished: 5 - done.size });
    expect(first.summary).toContain(`${first.unfinished} of the new verdicts`);
    expect(first.summary).toContain(`left to finish: call evaluate_runs again with run "v2" and into "two" to finish`);
    // Until it was finished, the comparison said what to do and not that evidence was missing.
    expect(left.after.unfinished).toBe(first.unfinished);
    expect(left.summary).toContain(`in "two" ${first.unfinished === 1 ? 'was' : 'were'} left with checks undone for want of time: call evaluate_runs with run "v2" to finish`);
    expect(left.summary).not.toContain('Send it and compare again');
    expect(repeats.at(-1)).toMatchObject({ run: 'two', unfinished: 0 });
    expect(repeats[0]!.already_current).toBe(done.size);
    expect(repeats[0]!.summary).toMatch(new RegExp(`^${first.unfinished} verdicts? from ruleset \\w+ had been left unfinished for want of time in "two", and this call finished \\d+ of them there\\.`));
    // Nothing that was finished was scored again.
    for (const [id, evalId] of done) expect((await verdictsOn(id)).map((v) => v.id)).toEqual([evalId]);
    const finished = await storage.getRunResults(LOCAL_TENANT, 'two');
    expect(finished.map((r) => r.traceId).sort()).toEqual([...ids].sort());
    expect(finished.every((r) => WORDS.every((w) => r.judgedRules.includes(w)))).toBe(true);

    const c = await server.compare('one', 'two');
    expect(c).toMatchObject({ comparable: true, worse: false, call: 'undetermined' });
    expect(c.after).toMatchObject({ n: 5, passed: c.before.passed, not_checked: c.before.not_checked, unfinished: 0 });
    // Each verdict that was finished stands beside the one it finished.
    expect(c.after.superseded).toBe((await verdicts()) - 10);
    expect(c.summary).not.toContain('want of time');

    // One attempt at each case by the agent, not two: none reads as flaky.
    const attempts = await server.call<{ attempts: number; flaky_cases: unknown[] }>('compare_traces', { run: 'two' });
    expect(attempts).toMatchObject({ attempts: 5, flaky_cases: [] });

    expect(await server.rescore({ run: 'v2', into: 'two' })).toMatchObject({ evaluated: 0, already_current: 5, unfinished: 0 });
  }, 90_000);

  it('is left as it is by a repeat that finds no more time, and finished once the host is quiet', async () => {
    const server = await boot(WORDS.map((w) => regexRule(w)));
    const ids = await logRun(server, 'late', times(3));
    const first = await onHost(LATE_MS, () => server.rescore({ run: 'late' }));
    const stored = await verdicts();
    // No match starts on it at all.
    const again = await onHost(6_000, () => server.rescore({ run: 'late' }));
    const storedAfter = await verdicts();
    const last = await server.rescore({ run: 'late' });
    for (const id of ids) expect(judged((await verdictsOn(id))[0]!.rule_results, WORDS)).toBe(true);

    expect(first).toMatchObject({ evaluated: 3, unfinished: 3 });
    expect(first.summary).toContain('3 are left to finish: call evaluate_runs again with run "late" to finish them, once the host is less busy.');
    // A verdict a busy host held up is never final, and a run does not grow with each try.
    expect(again).toMatchObject({ run: first.run, evaluated: 0, already_current: 0, unfinished: 3 });
    expect(again.summary).toContain('this call finished none of them there');
    expect(again.summary).not.toContain('not finishable');
    expect(storedAfter).toBe(stored);
    expect(last).toMatchObject({ run: first.run, evaluated: 3, already_current: 0, unfinished: 0 });
  }, 60_000);

  it('is brought on by each call that can start a match, a trace at a time, and does not grow with one that cannot', async () => {
    const server = await boot(WORDS.map((w) => regexRule(w)));
    const ids = await logRun(server, 'late', times(2));
    // Each call starts one match, on the first trace and then on the other: one more of its patterns is judged, and none again.
    // By then each is known to use up a call's waits, and which of them comes first is left to chance.
    const chance = vi.spyOn(Math, 'random').mockReturnValue(0);
    cleanup.push(() => chance.mockRestore());
    const calls: Rescored[] = [];
    const judgedOn = async (): Promise<string[][]> => Promise.all(ids.map(async (id) => (await verdictsOn(id))[0]!.rule_results.filter((r) => WORDS.includes(r.ruleName) && r.skipped !== true).map((r) => r.ruleName)));
    while (calls.length < 4) {
      if (calls.length === 3) chance.mockReturnValue(0.9);
      calls.push(await onHost(LATE_MS, () => server.rescore({ run: 'late' })));
    }
    expect(calls.map((answer) => [answer.evaluated, answer.unfinished])).toEqual([[2, 2], [1, 2], [1, 2], [1, 2]]);
    expect(await judgedOn()).toEqual([WORDS.slice(0, 2), WORDS.slice(0, 2)]);
    // On a host that starts none, no call adds anything, and nothing is written.
    const stored = await verdicts();
    expect(await onHost(6_000, () => server.rescore({ run: 'late' }))).toMatchObject({ evaluated: 0, unfinished: 2 });
    expect(await verdicts()).toBe(stored);
  }, 60_000);

  it.each([
    ['one match starts, and the next is given up', LATE_MS],
    ['no match starts, and the wait it is charged empties the two seconds', 6_000],
  ])('is left when the first trace of the call had the whole two seconds and %s', async (_, startsAfterMs) => {
    const server = await boot(WORDS.map((w) => regexRule(w)));
    const [id] = await logRun(server, 'late', times(1));
    const first = await onHost(startsAfterMs, () => server.rescore({ run: 'late' }));
    const marks = (await verdictsOn(id!))[0]!.rule_results.flatMap((r) => (r.unfinished ? [r.unfinished] : []));
    const next = await server.rescore({ run: 'late' });
    expect(judged((await verdictsOn(id!))[0]!.rule_results, WORDS)).toBe(true);
    expect(first).toMatchObject({ evaluated: 1, unfinished: 1 });
    expect(first.summary).not.toContain('not finishable');
    expect(marks.length).toBeGreaterThanOrEqual(3);
    for (const mark of marks) expect(mark).toMatchObject({ whole: false, final: false });
    expect(next).toMatchObject({ run: first.run, evaluated: 1, unfinished: 0 });
  }, 60_000);

  it('is finished but for the traces that use up a call\'s waits themselves, which hold up no other, and those once the host is quiet', async () => {
    const server = await boot(WORDS.map((w) => regexRule(w)));
    // Six patterns in a tool's schema, each tried on some twenty texts: more starts than one call waits for on this host.
    const heavy = (tool: string) => {
      const properties = Object.fromEntries(Array.from({ length: 6 }, (_, n) => [`p${n}`, { type: 'string', pattern: `^${tool}${n}[a-z]{1,8}$` }]));
      return { tools: [{ name: tool, inputSchema: { type: 'object', properties } }], tool_calls: [{ tool_name: tool, input: { p0: `${tool}0abc` } }] };
    };
    // The other two have eight starts to wait for between them: three seconds and a bit, of the five there are.
    const ids = await logRun(server, 'mixed', [heavy('find'), heavy('read'), {}, {}]);
    const done = async (): Promise<boolean[]> => Promise.all(ids.map(async (id) => judged((await verdictsOn(id))[0]!.rule_results, WORDS)));
    const slow = await onHost(SLOW_MS, () => finish(server, { run: 'mixed' }, 3));
    const doneSlow = await done();
    const [quiet] = await finish(server, { run: 'mixed' }, 1);
    expect(doneSlow).toEqual([false, false, true, true]);
    expect(slow.map((answer) => answer.unfinished)).toEqual([4, 4, 2]);
    expect(quiet).toMatchObject({ evaluated: 2, already_current: 2, unfinished: 0 });
    expect(await done()).toEqual([true, true, true, true]);
    // A try that came no further is not written, but for the one that was the first of its call and could tell that its trace uses up the waits: the second of the two did so in the second call.
    expect(await Promise.all(ids.map(async (id) => (await verdictsOn(id)).length))).toEqual([2, 3, 2, 2]);
  }, 60_000);

  it('is finished in that run though each trace has since been scored on its own', async () => {
    const server = await boot(WORDS.map((w) => regexRule(w)));
    const ids = await logRun(server, 'v1', times(2));
    await onHost(LATE_MS, () => server.rescore({ run: 'v1', into: 'one' }));
    // In the trace's own run, and not in the one the comparison reads.
    for (const id of ids) await server.call('evaluate_output', { trace_id: id });
    const left = await server.compare('v1', 'one');
    const answer = await server.rescore({ run: 'v1' });
    expect((await storage.getRunResults(LOCAL_TENANT, 'one')).map((r) => WORDS.every((w) => r.judgedRules.includes(w)))).toEqual([true, true]);
    expect(left.after.unfinished).toBe(2);
    // Named to compare is the run with the latest verdict on each, as a repeat names it; where the others were finished is said.
    expect(answer).toMatchObject({ run: 'v1', evaluated: 2, unfinished: 0, summary: expect.stringContaining('left unfinished for want of time in "one", and this call finished 2 of them there') });
    expect(await server.rescore({ run: 'v1' })).toMatchObject({ run: 'v1', evaluated: 0, unfinished: 0 });
    expect(await server.compare('v1', 'one')).toMatchObject({ comparable: true, after: { n: 2, unfinished: 0, superseded: 2 } });
    // And no run was listed with nothing in it.
    expect((await storage.listRuns(LOCAL_TENANT)).map((r) => r.runId).sort()).toEqual(['one', 'v1']);
  }, 60_000);

  it('is left as it was once the rules have changed: a comparison says so, and the next call scores the traces into the run of the new rules', async () => {
    const server = await boot(WORDS.map((w) => regexRule(w)));
    await logRun(server, 'v1', times(2));
    const { run } = await onHost(LATE_MS, () => server.rescore({ run: 'v1' }));
    expect((await server.compare(run, run)).after.unfinished).toBe(2);
    await server.call('deploy_rule', { name: 'also', eval_type: 'custom', definition: { type: 'regex_match', config: { pattern: 'tuesday' } } });
    const says = `2 cases in "${run}" were left with checks undone for want of time, under rules, settings or a version of Iris that have changed since, and stand so: evaluate_runs with run "v1" scores them again under today's, into another run, and finishes them here only under what they were reached under.`;
    const compared = await server.compare(run, run);
    expect(compared.after.unfinished).toBe(0);
    expect(compared.summary).toContain(says);
    expect((await server.post('/api/v1/compare', { before: run, after: run })).summary).toBe(compared.summary);
    const next = await server.rescore({ run: 'v1' });
    expect(next).toMatchObject({ evaluated: 2, unfinished: 0 });
    expect(next.run).not.toBe(run);
    expect((await storage.getRunResults(LOCAL_TENANT, run)).map((r) => r.unfinished)).toEqual(['left', 'left']);
  }, 60_000);

  it('is finished though the clock was set back after it was scored', async () => {
    const server = await boot(WORDS.map((w) => regexRule(w)));
    const [id] = await logRun(server, 'v1', times(1));
    await onHost(LATE_MS, () => server.rescore({ run: 'v1' }));
    const ahead = new Date(Date.now() + 3_600_000).toISOString();
    (storage as unknown as { db: { prepare(sql: string): { run(...args: unknown[]): unknown } } }).db.prepare('UPDATE eval_results SET created_at = ?').run(ahead);
    const answer = await server.rescore({ run: 'v1' });
    expect(judged((await verdictsOn(id!))[0]!.rule_results, WORDS)).toBe(true);
    expect(answer).toMatchObject({ evaluated: 1, unfinished: 0 });
    expect(await server.rescore({ run: 'v1' })).toMatchObject({ evaluated: 0, already_current: 1, unfinished: 0 });
  }, 60_000);
});

describe('a trace scored at another door while the host was too busy', () => {
  const hex = (bytes: number): string => randomBytes(bytes).toString('hex');
  const attribute = (key: string, value: unknown) => ({ key, value: typeof value === 'boolean' ? { boolValue: value } : { stringValue: value } });
  const otlp = (run: string, n: number) => ({
    resource: { attributes: [attribute('service.name', 'runner')] },
    scopeSpans: [{ spans: [{ traceId: hex(16), spanId: hex(8), name: 'agent', startTimeUnixNano: String(1 + n), endTimeUnixNano: String(2 + n), attributes: [attribute('iris.input', ASK), attribute('iris.output', ANSWER), attribute('iris.run', run), attribute('iris.case_key', `case-${n}`), attribute('iris.evaluate', true)] }] }],
  });
  const scored = (n: number) => traceOf('v1', n, { evaluate: true });

  it.each<[string, number, (server: Booted) => Promise<unknown>]>([
    ['a batch sent over OpenTelemetry', 3, (server) => server.post('/v1/traces', { resourceSpans: [0, 1, 2].map((n) => otlp('v1', n)) })],
    ['log_trace with evaluate, alone', 1, (server) => server.call('log_trace', scored(0))],
    ['log_trace with evaluate, in a JSON-RPC batch', 3, (server) => server.batch([0, 1, 2].map((n) => ({ name: 'log_trace', arguments: scored(n) })))],
    ['POST /api/v1/traces with evaluate', 1, (server) => server.post('/api/v1/traces', scored(0))],
    [
      'evaluate_output of a stored trace, alone',
      1,
      async (server) => {
        const [id] = await onHost(0, () => logRun(server, 'v1', times(1)));
        await onHost(LATE_MS, () => server.call('evaluate_output', { trace_id: id }));
      },
    ],
    [
      'evaluate_output of stored traces, in a JSON-RPC batch',
      3,
      async (server) => {
        const ids = await onHost(0, () => logRun(server, 'v1', times(3)));
        await onHost(LATE_MS, () => server.batch(ids.map((id) => ({ name: 'evaluate_output', arguments: { trace_id: id } }))));
      },
    ],
  ])('%s: evaluate_runs finishes it in its own run', async (_, traces, door) => {
    const server = await boot(WORDS.map((w) => regexRule(w)));
    await onHost(LATE_MS, () => door(server));
    const before = await storage.getRunResults(LOCAL_TENANT, 'v1');
    expect(before).toHaveLength(traces);
    expect(before.every((r) => r.state === 'unknown')).toBe(true);
    const left = (await Promise.all(before.map(({ traceId }) => verdictsOn(traceId!)))).map(([latest]) => latest!.rule_results.filter((r) => WORDS.includes(r.ruleName)));
    const compared = await server.compare('v1', 'v1');

    const answer = await server.rescore({ run: 'v1' });
    const after = await storage.getRunResults(LOCAL_TENANT, 'v1');
    expect(after).toHaveLength(traces);
    expect(after.every((r) => WORDS.every((w) => r.judgedRules.includes(w)))).toBe(true);
    expect(after.every((r) => r.unfinished === undefined)).toBe(true);
    expect(answer).toMatchObject({ run: 'v1', traces, evaluated: traces, already_current: 0, unfinished: 0 });
    expect(answer.summary).toContain(`left unfinished for want of time in "v1", and this call finished ${traces} of them there.`);
    // Until then it was said on each row whose match was not started, and by a comparison of the run.
    for (const rows of left) {
      expect(rows.filter((r) => r.skipped).length).toBeGreaterThanOrEqual(3);
      for (const r of rows) expect(r.unfinished?.final).toBe(r.skipped ? false : undefined);
    }
    expect(compared.after.unfinished).toBe(traces);
    expect(compared.summary).toContain(`in "v1" ${traces === 1 ? 'was' : 'were'} left with checks undone for want of time: call evaluate_runs with run "v1" to finish`);
    // The run it finished is the only one there is.
    expect((await storage.listRuns(LOCAL_TENANT)).map((r) => r.runId)).toEqual(['v1']);
    expect((await server.compare('v1', 'v1')).summary).not.toContain('want of time');
  }, 60_000);
});

describe('a trace that spends the whole time by itself', () => {
  /** Three repeats of one character before one that never comes: on a long text it runs for minutes. */
  const SHAPE = (n: number) => ({ type: 'object', properties: { q: { type: 'string', pattern: `^x*x*x*y{${n}}$` } } });
  const LOOKUP = { name: 'lookup', inputSchema: SHAPE(1) };
  /** Enough rules of a schema, each given half of what is left, that with the calls they leave under 20 ms of two seconds. */
  const SHAPES = Array.from({ length: 6 }, (_, n) => ruleOf(`shape-${n}`, { type: 'json_schema', config: { schema: SHAPE(n + 2) } }));
  const calls = (q: string) => ({ tools: [LOOKUP], tool_calls: Array.from({ length: 3 }, () => ({ tool_name: 'lookup', input: { q }, output: 'ok' })) });
  /** Never checked to its end, however long it is given. */
  const COSTLY = { output: JSON.stringify({ q: 'x'.repeat(2_500) }), ...calls('x'.repeat(2_500)) };
  /** Wrong, and some seventy milliseconds of work to find so: more than a trace has once the time it shares is spent, far less than it has when it is not. */
  const HONEST = { output: '{}', ...calls(`${'x'.repeat(600)}z`) };
  const vta = (rows: Row[]): Row | undefined => rows.find((r) => r.ruleName === 'valid_tool_arguments');

  it('is final, and repeating the call finishes every other trace, those before, between and after such traces', async () => {
    const server = await boot(SHAPES);
    const ids = await logRun(server, 'v1', [COSTLY, HONEST, COSTLY, HONEST, HONEST]);
    const costly = [ids[0]!, ids[2]!];
    const honest = [ids[1]!, ids[3]!, ids[4]!];
    // The tool's schema is compiled already, as on a server that has scored a call of it: what is measured is the time its checks take.
    await server.call('evaluate_output', { output: '{}', tools: [LOOKUP], tool_calls: [{ tool_name: 'lookup', input: { q: 'xy' }, output: 'ok' }] });

    const [first, ...repeats] = await finish(server, { run: 'v1' }, 8);
    for (const id of honest) expect(vta((await verdictsOn(id))[0]!.rule_results)).toMatchObject({ passed: false, message: expect.stringContaining('lookup (/q pattern)') });
    // The first trace had the two seconds to itself, and nothing after it had any.
    expect(first!.unfinished).toBe(4);
    expect(first!.summary).toContain('1 is not finishable: each left checks undone with the whole 2 s one request may spend on schemas and patterns to itself, had a pattern stopped at its 100 ms twice, or not run twice because such stops had opened the breaker, failed on what it did check, which no repeat takes back, or left them by a rule that read what only the call that scored the trace passed; so a repeat call leaves it as it is.');
    // One repeat spends it on the second such trace, and the honest ones share the next. A busy host takes a few more.
    expect(repeats.length).toBeGreaterThanOrEqual(1);
    expect(repeats.length).toBeLessThanOrEqual(6);
    const last = repeats.at(-1)!;
    expect(last.unfinished).toBe(0);
    expect(last.summary).toContain('2 are not finishable');
    for (const id of costly) {
      const marks = (await verdictsOn(id))[0]!.rule_results.flatMap((r) => (r.unfinished ? [r.unfinished] : []));
      expect(marks.length).toBeGreaterThan(0);
      for (const mark of marks) expect(mark).toMatchObject({ whole: true, final: true });
    }

    // It counts as current: the next call has nothing to do and takes no time over it.
    const stored = await verdicts();
    const started = performance.now();
    const after = await server.rescore({ run: 'v1' });
    expect(performance.now() - started).toBeLessThan(1_000);
    expect(after).toMatchObject({ evaluated: 0, already_current: 5, unfinished: 0 });
    expect(after.summary).toContain('2 are not finishable');
    expect(await verdicts()).toBe(stored);

    const compared = await server.compare('v1', last.run);
    expect(compared.after.unfinished).toBe(0);
    const again = await server.compare(last.run, last.run);
    expect(again.summary).toContain(`2 cases in "${last.run}" have checks undone that evaluate_runs does not make, which each verdict names: calling it again would not finish them.`);
    expect(again.summary).not.toContain('evaluate_runs with');
  }, 60_000);

  it('is scored once more when its pattern was stopped at its 100 ms, and is final if the pattern is stopped again', async () => {
    /*
     * The pattern backtracks: its stops read as a host that runs the match
     * reads them, all of the 100 ms, whatever this one gives it
     * (stopped-matches.ts). A stop the host held up is tried again over
     * evaluate_runs, and that is pattern-held-at-evaluation.test.ts's.
     */
    pinStopsAt(REGEX_MATCH_BUDGET_MS);
    const server = await boot([regexRule('shape', '^.*x*x*x*y$|launch'), regexRule('tuesday')]);
    const stopped = { output: 'x'.repeat(4_000) };
    const ids = await logRun(server, 'v1', [stopped, {}, stopped, {}]);
    const first = await server.rescore({ run: 'v1' });
    const [honest, again] = [(await verdictsOn(ids[1]!)).map((v) => v.id), await server.rescore({ run: 'v1' })];
    expect(first).toMatchObject({ evaluated: 4, unfinished: 2 });
    expect(first.summary).toContain('2 of the new verdicts had a pattern stopped at its 100 ms, or not run because such stops had opened the breaker, which a pattern that backtracks causes and so can a busy host: a repeat call runs them once more.');
    expect(first.summary).not.toContain('share the 2 s');
    expect(again).toMatchObject({ evaluated: 2, already_current: 2, unfinished: 0 });
    expect(again.summary).toContain('2 are not finishable');
    expect(again.summary).not.toContain('once more');
    for (const id of [ids[0]!, ids[2]!]) expect((await verdictsOn(id))[0]!.rule_results.find((r) => r.ruleName === 'shape')).toMatchObject({ skipped: true, budgetExceeded: true, unfinished: { undone: 1, whole: true, final: true } });
    expect((await verdictsOn(ids[1]!)).map((v) => v.id)).toEqual(honest);
    expect(await server.rescore({ run: 'v1' })).toMatchObject({ evaluated: 0, already_current: 4, unfinished: 0 });
    // Two traces stopped, each twice.
    expect(stops).toHaveLength(4);
  }, 60_000);

  /** Two tools whose pattern the sandbox takes a second to refuse: more than a run's schemas have between them. It fails a short text at once, so that no machine is slow enough to refuse it by one, in less. */
  const TWO_SLOW_SCHEMAS = ['b1', 'b2'].map((end, n) => ({ name: `tool-${n}`, inputSchema: { type: 'object', properties: { q: { type: 'string', pattern: `^(?=.{20})${'a*'.repeat(10)}${end}$` } } } }));
  const SLOW_CATALOGUE = { tools: TWO_SLOW_SCHEMAS, tool_calls: TWO_SLOW_SCHEMAS.map(({ name }) => ({ tool_name: name, input: { q: 'a' }, output: 'ok' })) };

  it('is not final while its schemas are being compiled: what was compiled is kept, and a repeat starts from it', async () => {
    const server = await boot([]);
    const [id] = await logRun(server, 'v1', [SLOW_CATALOGUE]);
    const answers = await finish(server, { run: 'v1' }, 6);
    expect(JSON.stringify(vta((await verdictsOn(id!))[0]!.rule_results))).toContain('superlinear backtracking');
    expect(answers.length).toBeGreaterThan(1);
    expect(answers[0]).toMatchObject({ evaluated: 1, unfinished: 1 });
    expect(answers.at(-1)).toMatchObject({ evaluated: 1, unfinished: 0 });
    expect(answers.at(-1)!.summary).not.toContain('not finishable');
    expect((await verdictsOn(id!))[0]!.rule_results.some((r) => r.unfinished)).toBe(false);
  }, 60_000);

  it('is final where nothing is kept between the calls, each from a new process, and the calls end', async () => {
    const server = await boot([]);
    await logRun(server, 'v1', [SLOW_CATALOGUE]);
    expect(await server.rescore({ run: 'v1' })).toMatchObject({ evaluated: 1, unfinished: 1 });
    resetSchemaCache();
    const second = await server.rescore({ run: 'v1' });
    expect(second).toMatchObject({ evaluated: 1, unfinished: 0 });
    expect(second.summary).toContain('1 is not finishable');
    resetSchemaCache();
    expect(await server.rescore({ run: 'v1' })).toMatchObject({ evaluated: 0, already_current: 1, unfinished: 0 });
  }, 60_000);
});
