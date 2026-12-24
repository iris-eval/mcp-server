/*
 * A busy host can take the sandbox's worker off its core for the whole 100 ms
 * a match may take, and an honest pattern is then stopped as one that
 * backtracks is. Where the process ran next to nothing across the stop, the
 * rule says the host held it up (pattern-held-at-evaluation.test.ts); where
 * it ran the whole 100 ms, as its other threads can, the clock cannot tell
 * the two. Running it again does (eval/unfinished.ts), so evaluate_runs
 * scores the trace once more, after the traces that were left for want of
 * the time the request shares.
 *
 * And a host that starts a match too late can empty the time a trace has for
 * its checks, or what its other matches left of it. That is not the trace's
 * doing, and the next call judges it. So it does a trace whose matches took
 * all of that time themselves: those that answered are not run again.
 *
 * The sandbox stands in for such a host: `answers` says what it does of the
 * next matches on each output, in order, and every other match runs as it does.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import type { StartWaits } from '../../src/eval/start-waits.js';

/** Stopped at its time; given up unstarted, after holding the caller for `waited`; or run to its end, for `ran`. */
type Does = 'stops it' | { waited: number } | { ran: number };
const host = vi.hoisted(() => ({ answers: new Map<string, Does[]>(), asked: [] as string[] }));
vi.mock('../../src/eval/rules/regex-sandbox.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../src/eval/rules/regex-sandbox.js')>();
  return {
    ...actual,
    sandboxedRegexTest: (pattern: string, flags: string, text: string, ms?: number, waits?: StartWaits) => {
      if (text.includes('launch')) host.asked.push(text);
      const does = host.answers.get(text)?.shift();
      if (does === 'stops it') return { kind: 'timeout' as const, cpuMs: ms ?? actual.REGEX_MATCH_BUDGET_MS };
      if (does !== undefined && 'waited' in does) {
        Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, does.waited);
        waits?.gaveUp();
        return { kind: 'not_started' as const };
      }
      if (does !== undefined) return { kind: 'match' as const, matched: true, ranMs: does.ran, cpuMs: does.ran };
      return actual.sandboxedRegexTest(pattern, flags, text, ms, waits);
    },
  };
});

const { SqliteAdapter } = await import('../../src/storage/sqlite-adapter.js');
const { createIrisServer } = await import('../../src/server.js');
const { createCustomRuleStore } = await import('../../src/custom-rule-store.js');
const { keepInStep } = await import('../../src/eval/shared-state.js');
const { shutdownRegexSandbox } = await import('../../src/eval/rules/regex-sandbox.js');
const { defaultConfig } = await import('../../src/config/defaults.js');
const { LOCAL_TENANT } = await import('../../src/types/tenant.js');

let dir: string;
let storage: InstanceType<typeof SqliteAdapter>;
let client: Client;
const call = async (name: string, args: Record<string, unknown>): Promise<Record<string, any>> => {
  const answer = (await client.callTool({ name, arguments: args })) as { isError?: boolean; content: Array<{ text?: string }>; structuredContent?: Record<string, any> };
  if (answer.isError || !answer.structuredContent) throw new Error(answer.content[0]?.text);
  return answer.structuredContent;
};
const answerTo = (run: string, n: number): string => `the launch ${n} of ${run} is on tuesday`;

beforeEach(async () => {
  host.answers.clear();
  host.asked.length = 0;
  dir = mkdtempSync(join(tmpdir(), 'iris-stopped-'));
  storage = new SqliteAdapter(':memory:');
  await storage.initialize();
  const at = new Date().toISOString();
  const path = join(dir, 'custom-rules.json');
  writeFileSync(path, JSON.stringify({ version: 1, rules: [{ id: 'rule-launch', name: 'launch', description: '', evalType: 'custom', severity: 'high', definition: { name: 'launch', type: 'regex_match', config: { pattern: 'launch' } }, enabled: true, createdAt: at, updatedAt: at, version: 1 }] }));
  const store = createCustomRuleStore({ pathFor: () => path, auditPath: join(dir, 'audit.log') });
  const { mcpServer, evalEngine } = createIrisServer(defaultConfig, storage, store);
  keepInStep(evalEngine, store, storage, LOCAL_TENANT, 0)();
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  await mcpServer.connect(serverTransport);
  client = new Client({ name: 'stopped', version: '0.1.0' });
  await client.connect(clientTransport);
  for (const run of ['v1', 'v2']) {
    for (let n = 0; n < 8; n++) await call('log_trace', { agent_name: 'runner', input: `When is launch ${n}?`, output: answerTo(run, n), run, case_key: `case-${n}`, timestamp: new Date(Date.UTC(2026, 0, 1) + n * 1_000).toISOString() });
  }
  await call('evaluate_runs', { run: 'v1', into: 'one' });
});

afterEach(async () => {
  shutdownRegexSandbox();
  await client.close();
  await storage.close();
  rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
});

describe('an honest pattern stopped at its 100 ms by a busy host', () => {
  it('is run once more by the next call, and the run compares as the answers do', async () => {
    for (let n = 0; n < 6; n++) host.answers.set(answerTo('v2', n), ['stops it']);
    const first = await call('evaluate_runs', { run: 'v2', into: 'two' });
    const left = await call('compare_runs', { before: 'one', after: 'two' });
    const again = await call('evaluate_runs', { run: 'v2', into: 'two' });
    const compared = await call('compare_runs', { before: 'one', after: 'two' });
    expect(compared).toMatchObject({ worse: false, after: { passed: 8, not_checked: 0, unfinished: 0, superseded: 6 } });
    expect(first).toMatchObject({ evaluated: 8, unfinished: 6 });
    expect(left).toMatchObject({ worse: true, after: { not_checked: 6, unfinished: 6 } });
    expect(left.summary).toContain('6 cases in "two" were left with checks undone for want of time: call evaluate_runs with run "v2" to finish them');
    expect(again).toMatchObject({ evaluated: 6, already_current: 2, unfinished: 0 });
    expect(again.summary).not.toContain('not finishable');
  });

  it('is run after the traces that were left for want of the time the call shares', async () => {
    host.answers.set(answerTo('v2', 0), ['stops it']);
    host.answers.set(answerTo('v2', 1), ['stops it']);
    host.answers.set(answerTo('v2', 6), [{ waited: 0 }]);
    expect(await call('evaluate_runs', { run: 'v2', into: 'two' })).toMatchObject({ unfinished: 4 });
    host.asked.length = 0;
    expect(await call('evaluate_runs', { run: 'v2', into: 'two' })).toMatchObject({ evaluated: 4, unfinished: 0 });
    // A pattern stopped at its time had it, and may take as much again: no trace is to wait behind it.
    expect(host.asked).toEqual([6, 7, 0, 1].map((n) => answerTo('v2', n)));
  });

  it('is final once it is stopped again, and not where the call before stopped another', async () => {
    await call('deploy_rule', { name: 'tuesday', severity: 'high', eval_type: 'custom', definition: { type: 'regex_match', config: { pattern: 'tuesday' } } });
    const one = 'the launch of v6 is on tuesday';
    await call('log_trace', { agent_name: 'runner', input: 'When is the launch?', output: one, run: 'v6', case_key: 'one' });
    const id = (await storage.getRunTraceEvaluationState(LOCAL_TENANT, 'v6', { rulesetHash: '', configHash: '', engineVersion: '' }))[0]!.traceId;
    const patterns = async () => (await storage.getEvalsByTraceId(LOCAL_TENANT, id))[0]!.rule_results.filter((r) => ['launch', 'tuesday'].includes(r.ruleName)).map((r) => (r.unfinished === undefined ? r.passed : r.unfinished.final ? 'final' : 'left'));
    const says: unknown[] = [];
    // The first pattern is stopped and the second had no time; then the first answers and the second is stopped, its first time; then it answers.
    for (const does of [['stops it', { waited: 0 }], [{ ran: 1 }, 'stops it'], [{ ran: 1 }]] satisfies Does[][]) {
      host.answers.set(one, does);
      const answer = await call('evaluate_runs', { run: 'v6', into: 'six' });
      says.push([await patterns(), answer.unfinished]);
    }
    expect(says).toEqual([[['left', 'left'], 1], [[true, 'left'], 1], [[true, true], 0]]);

    // Stopped both times, the same one.
    await call('log_trace', { agent_name: 'runner', input: 'When is the launch?', output: `${one}, again`, run: 'v7', case_key: 'one' });
    host.answers.set(`${one}, again`, ['stops it', { ran: 1 }, 'stops it']);
    expect(await call('evaluate_runs', { run: 'v7', into: 'seven' })).toMatchObject({ evaluated: 1, unfinished: 1 });
    const last = await call('evaluate_runs', { run: 'v7', into: 'seven' });
    expect(last).toMatchObject({ evaluated: 1, unfinished: 0 });
    expect(last.summary).toContain('had a pattern stopped at its 100 ms twice');
  });
});

describe('a trace that had the whole two seconds, all of them gone', () => {
  const only = 'the launch is on tuesday';
  const scored = async (does: Does[]): Promise<{ first: Record<string, any>; marks: unknown[]; next: Record<string, any>; passed: boolean | undefined }> => {
    for (const pattern of ['tuesday', 'the']) await call('deploy_rule', { name: pattern, severity: 'high', eval_type: 'custom', definition: { type: 'regex_match', config: { pattern } } });
    const { trace_id: id } = await call('log_trace', { agent_name: 'runner', input: 'When is the launch?', output: only, run: 'v3', case_key: 'only' });
    host.answers.set(only, does);
    const verdict = async () => (await storage.getEvalsByTraceId(LOCAL_TENANT, id))[0]!;
    const first = await call('evaluate_runs', { run: 'v3', into: 'three' });
    const marks = (await verdict()).rule_results.filter((row) => ['launch', 'tuesday', 'the'].includes(row.ruleName)).map((row) => row.unfinished);
    const next = await call('evaluate_runs', { run: 'v3', into: 'three' });
    return { first, marks, next, passed: (await verdict()).passed };
  };

  it('partly on its matches and the rest on one the host never started is left, and judged by the next call', async () => {
    const { first, marks, next, passed } = await scored([{ ran: 1_800 }, { waited: 300 }]);
    expect(first).toMatchObject({ evaluated: 1, unfinished: 1 });
    expect(first.summary).not.toContain('not finishable');
    const left = { undone: 1, whole: false, final: false };
    expect(marks).toEqual([undefined, left, left]);
    expect(next).toMatchObject({ evaluated: 1, already_current: 0, unfinished: 0 });
    expect(passed).toBe(true);
  });

  it('on its matches alone is judged by the next call too, which does not run them again', async () => {
    const { first, marks, next, passed } = await scored([{ ran: 1_200 }, { ran: 900 }, { ran: 1 }]);
    expect(first).toMatchObject({ evaluated: 1, unfinished: 1 });
    expect(marks).toEqual([undefined, undefined, { undone: 1, whole: true, final: false }]);
    expect(next).toMatchObject({ evaluated: 1, already_current: 0, unfinished: 0 });
    // One match for each of the three patterns, in two calls.
    expect(host.asked.filter((text) => text === only)).toHaveLength(3);
    expect(passed).toBe(true);
  });
});
