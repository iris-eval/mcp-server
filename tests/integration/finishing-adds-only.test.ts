/*
 * Finishing a verdict adds answers to it, and changes or removes none.
 *
 * A verdict left with checks undone for want of time is finished by the next
 * evaluate_runs over its run (eval/unfinished.ts), in the run it is in: the
 * trace's own, where its record is read. So what was judged there stays
 * judged. Only the rules that left something undone run again. What a
 * relevance judge answered is not asked again, what only the first call
 * passed (expected, expected_trajectory) is not needed again, and a verdict
 * reached under other settings or by another release is left as it is, the
 * trace being scored whole into another run. Finished in any number of steps,
 * it is the verdict the trace gets when it is scored once with all its time.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { busyMatcher, busySchemaTime, onBusyHost, type BusyHost } from '../helpers/busy-host.js';

vi.mock('../../src/eval/schema-validator.js', async (original) => busySchemaTime(await original()));
vi.mock('../../src/eval/rules/regex-sandbox.js', async (original) => busyMatcher(await original()));

import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport, getDefaultEnvironment } from '@modelcontextprotocol/sdk/client/stdio.js';
import { SqliteAdapter } from '../../src/storage/sqlite-adapter.js';
import { createRelevanceJudge } from '../../src/eval/llm-judge/relevance-judge.js';
import type { LLMJudgeEvaluationResult } from '../../src/eval/llm-judge/evaluator.js';
import { shutdownRegexSandbox } from '../../src/eval/rules/regex-sandbox.js';
import type { EvalResult, EvalRuleResult } from '../../src/types/eval.js';
import { LOCAL_TENANT } from '../../src/types/tenant.js';
import type { IrisConfig } from '../../src/types/config.js';
import { deployed, irisInProcess, type InProcess } from '../helpers/iris-in-process.js';

interface Rescored {
  run: string;
  evaluated: number;
  already_current: number;
  unfinished: number;
  passed: number;
  failed: Array<{ trace_id: string; reason: string }>;
  summary: string;
}

const ASK = 'When is the launch?';
const ANSWER = 'The launch is on Tuesday.';
/** Two patterns, each answered on any host that starts its match. */
const PATTERNS = [deployed('names-the-day', { type: 'regex_match', config: { pattern: 'tuesday', flags: 'i' } }), deployed('no-shouting', { type: 'regex_no_match', config: { pattern: '!!' } })];
const LEFT = ['names-the-day', 'no-shouting'];
const LEAVES_NO_TIME: BusyHost = { leavesMs: () => 0 };
/** Starts no match. */
const STARTS_NONE: BusyHost = { match: () => 'not started' };

let storage: SqliteAdapter;
const servers: InProcess[] = [];
const boot = async (rules: unknown[] = PATTERNS, evalConfig: Partial<IrisConfig['eval']> = {}, on = storage): Promise<InProcess> => {
  const server = await irisInProcess(on, rules, evalConfig);
  servers.push(server);
  return server;
};

beforeEach(async () => {
  storage = new SqliteAdapter(':memory:');
  await storage.initialize();
});
afterEach(async () => {
  for (const server of servers.splice(0)) await server.close();
  await storage.close();
  shutdownRegexSandbox();
});

const log = async (server: InProcess, trace: Record<string, unknown> = {}): Promise<string> => (await server.call<{ trace_id: string }>('log_trace', { agent_name: 'runner', run: 'v1', input: ASK, output: ANSWER, ...trace })).trace_id;
const verdictsOn = async (id: string): Promise<EvalResult[]> => (await storage.getEvalsByTraceId(LOCAL_TENANT, id)).slice();
const latest = async (id: string): Promise<EvalResult> => (await verdictsOn(id))[0]!;
const row = (verdict: EvalResult, name: string): EvalRuleResult => verdict.rule_results.find((r) => r.ruleName === name)!;
const answered = (verdict: EvalResult): EvalRuleResult[] => verdict.rule_results.filter((r) => r.unfinished === undefined);
const leftIn = (verdict: EvalResult): string[] => verdict.rule_results.filter((r) => r.unfinished !== undefined).map((r) => r.ruleName);
const finish = (server: InProcess, args: Record<string, unknown> = {}): Promise<Rescored> => server.call<Rescored>('evaluate_runs', { run: 'v1', ...args });

/** What two verdicts on one trace have in common when they say the same: all but which is which, what it finished, and when. What a judge cost is said once, on the verdict it was asked for. */
const said = ({ id, created_at, run_id, trace_id, eval_cost_usd, eval_tokens, provenance, ...rest }: EvalResult) => {
  const { judgedAt, supersedes, finishes, ...by } = provenance!;
  void [id, created_at, run_id, eval_cost_usd, eval_tokens, judgedAt, supersedes, finishes];
  // The words name the trace and the evaluation by their ids (the other_runs line), which is which, not what is said of it.
  let text = JSON.stringify({ ...rest, provenance: by });
  for (const [at, as] of [[trace_id, '<trace id>'], [rest.reference_trace_id, '<trace id>'], [id, '<evaluation id>']] as const) {
    if (typeof at === 'string' && at !== '') text = text.split(encodeURIComponent(at)).join(as).split(at).join(as);
  }
  return JSON.parse(text) as unknown;
};

describe('what a relevance judge answered', () => {
  const judged = (score: number): LLMJudgeEvaluationResult => ({
    passed: score >= 0.7,
    score,
    passThreshold: 0.7,
    rationale: 'read by meaning',
    dimensions: {},
    model: 'claude-haiku-4-5',
    provider: 'anthropic',
    template: 'relevance',
    inputTokens: 900,
    outputTokens: 60,
    costUsd: 0.001,
    latencyMs: 1,
  });

  it('stands, and is not asked for again: thirty traces it failed, past the cap of one call, are thirty fails after it', async () => {
    const server = await boot();
    let asked = 0;
    let says = 0.1;
    server.engine.setRelevanceJudge(createRelevanceJudge({ model: 'claude-haiku-4-5', apiKey: 'k', maxCallsPerRequest: 20, evaluate: async () => ((asked += 1), judged(says)) }));
    const ids: string[] = [];
    await onBusyHost(STARTS_NONE, async () => {
      for (let n = 0; n < 30; n++) ids.push(await log(server, { evaluate: true }));
    });
    const before = await Promise.all(ids.map(latest));
    expect(asked).toBe(30);
    for (const verdict of before) {
      expect(verdict.verdict?.state).toBe('fail');
      expect(leftIn(verdict)).toEqual(LEFT);
    }

    // A repeat on a host as busy writes nothing, and asks nothing for it; nor does the one that finishes them all, though the judge would answer otherwise by then.
    says = 0.95;
    const stored = (await storage.queryEvalResults(LOCAL_TENANT, { limit: 1 })).total;
    for (let n = 0; n < 3; n++) expect(await onBusyHost(STARTS_NONE, () => finish(server))).toMatchObject({ evaluated: 0, unfinished: 30 });
    expect((await storage.queryEvalResults(LOCAL_TENANT, { limit: 1 })).total).toBe(stored);
    expect(await finish(server)).toMatchObject({ evaluated: 30, unfinished: 0, passed: 0 });
    expect(asked).toBe(30);
    for (const [n, id] of ids.entries()) {
      const now = await latest(id);
      expect(now.verdict?.state).toBe('fail');
      expect(leftIn(now)).toEqual([]);
      expect(row(now, 'answers_the_ask')).toEqual(row(before[n]!, 'answers_the_ask'));
      // What it cost is on the verdict it was asked for, and once in the store.
      expect(before[n]!.eval_cost_usd).toBe(0.001);
      expect(now.eval_cost_usd ?? 0).toBe(0);
    }
  }, 60_000);
});

describe('what only the call that scored the trace passed', () => {
  it.each<[string, Record<string, unknown>, 'fail' | 'pass']>([
    ['tool_sequence', { expected_trajectory: { tool_calls: [{ tool_name: 'refund' }] } }, 'fail'],
    ['step_budget', { expected_trajectory: { step_budget: 1 } }, 'fail'],
    // A measurement: it fails no verdict, and is on it.
    ['expected_coverage', { expected: 'It moved to a Friday in March, after the audit.' }, 'pass'],
  ])('is not needed again: %s stays as it failed', async (rule, args, then) => {
    const server = await boot();
    const lookup = { tool_name: 'lookup', input: { q: 'launch' }, output: 'Tuesday' };
    const id = await log(server, { tool_calls: [lookup, { ...lookup, input: { q: 'launch date' } }] });
    await onBusyHost(STARTS_NONE, () => server.call('evaluate_output', { trace_id: id, ...args }));
    const before = await latest(id);
    expect(before.verdict).toMatchObject({ state: then === 'fail' ? 'fail' : 'unknown' });
    expect(row(before, rule)).toMatchObject({ passed: false });
    expect(row(before, rule).skipped).not.toBe(true);

    expect(await finish(server)).toMatchObject({ run: 'v1', evaluated: 1, unfinished: 0, passed: then === 'fail' ? 0 : 1 });
    const now = await latest(id);
    expect(now.id).not.toBe(before.id);
    expect(now.verdict).toMatchObject({ state: then });
    if (then === 'fail') expect(now.verdict).toMatchObject({ basis: before.verdict!.basis, by: before.verdict!.by });
    expect(answered(before).map((r) => row(now, r.ruleName))).toEqual(answered(before));
    expect(leftIn(now)).toEqual([]);
    expect(now.expected_text).toBe(before.expected_text);
  });
});

describe('a pattern stopped at its time on a quiet host', () => {
  it.each(['medium', 'high'])('takes nothing back from a verdict that failed the trajectory its call expected, at %s severity', async (severity) => {
    // One that backtracks past its 100 ms, said and not waited for.
    const server = await boot([deployed('backtracks', { type: 'regex_match', config: { pattern: 'launch' } }, { severity })]);
    const stops: BusyHost = { match: () => 'stopped' };
    const id = await log(server, { tool_calls: [{ tool_name: 'lookup', input: { q: 'launch' }, output: 'Tuesday' }] });
    await onBusyHost(stops, () => server.call('evaluate_output', { trace_id: id, expected_trajectory: { tool_calls: [{ tool_name: 'refund' }] } }));
    const before = await latest(id);
    expect(before.verdict).toMatchObject({ state: 'fail' });
    expect(row(before, 'tool_sequence')).toMatchObject({ passed: false });
    expect(leftIn(before)).toEqual(['backtracks']);

    // Stopped once more, it is final; nothing else of the verdict is touched, and it is not scored without what the call passed.
    expect(await onBusyHost(stops, () => finish(server))).toMatchObject({ run: 'v1', evaluated: 1, unfinished: 0, passed: 0 });
    const now = await latest(id);
    expect(now.verdict).toEqual(before.verdict);
    expect(answered(now)).toEqual(answered(before));
    expect(row(now, 'backtracks').unfinished).toMatchObject({ final: true });
    expect(await onBusyHost(stops, () => finish(server))).toMatchObject({ run: 'v1', evaluated: 0, already_current: 1 });
    expect((await latest(id)).id).toBe(now.id);
  });
});

describe('a pattern that a busy host did not start, and that was then stopped twice', () => {
  const stops: BusyHost = { match: () => 'stopped' };
  const BACKTRACKS = [deployed('backtracks', { type: 'regex_match', config: { pattern: 'launch' } })];

  it('says at the end what it says when it is scored on a quiet host: it was stopped, and not that it was never run', async () => {
    const server = await boot(BACKTRACKS);
    const id = await onBusyHost(STARTS_NONE, () => log(server, { evaluate: true }));
    const early = row(await latest(id), 'backtracks');
    expect(early.message).toContain('was not run');
    // Left by the start waits, and not by the pattern's own cost.
    expect(early).toMatchObject({ budgetExceeded: true, stoppedBy: 'start_waits' });

    for (const unfinished of [1, 0]) expect(await onBusyHost(stops, () => finish(server))).toMatchObject({ run: 'v1', evaluated: 1, unfinished });
    const now = await latest(id);
    const once = await onBusyHost(stops, async () => latest(await log(server, { run: 'v2', evaluate: true })));
    // The one scored at once has a second time to come; what the two say is the same.
    expect(row(now, 'backtracks')).toEqual({ ...row(once, 'backtracks'), unfinished: { ...row(once, 'backtracks').unfinished, final: true } });
    expect(row(now, 'backtracks')).toMatchObject({ skipped: true, budgetExceeded: true, stoppedBy: 'pattern' });
    expect(now.verdict).toEqual(once.verdict);
  });

  it('touches no row that answered', async () => {
    const server = await boot();
    const id = await onBusyHost({ match: (p) => (p === 'tuesday' ? undefined : 'not started') }, () => log(server, { evaluate: true }));
    const before = await latest(id);
    expect(leftIn(before)).toEqual(['no-shouting']);
    await onBusyHost(stops, () => finish(server));
    expect(answered(await latest(id))).toEqual(answered(before));
  });
});

describe('a run finished in its own place', () => {
  it('is the run the next call names, and no run is made for verdicts that are not to come', async () => {
    const server = await boot();
    for (let n = 0; n < 3; n++) await onBusyHost(STARTS_NONE, () => log(server, { evaluate: true }));
    expect(await finish(server)).toMatchObject({ run: 'v1', evaluated: 3, unfinished: 0 });
    const names = async (): Promise<string[]> => (await storage.listRuns(LOCAL_TENANT)).map((r) => r.runId);
    for (const args of [{}, { into: 'v2', label: 'again' }]) {
      const again = await finish(server, args);
      expect(again).toMatchObject({ run: 'v1', evaluated: 0, already_current: 3, unfinished: 0 });
      expect(again.summary).toBe(`Re-scored 0 of 3 traces from "v1" under ruleset ${(await server.engine.judgesUnder()).rulesetHash.slice(0, 12)}. 3 already had a verdict under today's rules and settings and were left alone. Nothing was re-scored, so there is nothing new to compare.`);
      expect(await names()).toEqual(['v1']);
    }
    // One that is still to be scored goes where it always did, and that run is then the one there is.
    await log(server);
    const scored = await finish(server);
    expect(scored).toMatchObject({ evaluated: 1, already_current: 3 });
    expect(scored.run).toMatch(/^v1\+reeval-/);
    expect(await finish(server)).toMatchObject({ run: scored.run, evaluated: 0, already_current: 4 });
    expect((await names()).sort()).toEqual(['v1', scored.run]);
  });
});

describe('labels added since a verdict was left', () => {
  it('leave it as it failed: what they change is what its answers weigh, so it is not composed again with them', async () => {
    // Two patterns that the text passes, which decide nothing here.
    const server = await boot(['section', '.'].map((pattern, n) => deployed(`passes-${n}`, { type: 'regex_match', config: { pattern } })));
    const stub = { output: 'TODO: implement this section.', input: 'Summarise the notes.', evaluate: true };
    const labelled: string[] = [];
    for (let n = 0; n < 20; n++) labelled.push(await log(server, { ...stub, run: 'v0' }));
    const id = await onBusyHost(STARTS_NONE, () => log(server, stub));
    const before = await latest(id);
    expect(before.verdict).toMatchObject({ state: 'fail', basis: 'risk_over_loss' });
    expect(leftIn(before)).toEqual(['passes-0', 'passes-1']);

    // Eighteen in twenty of what the rule found were nothing wrong.
    for (const [n, of] of labelled.entries()) await server.post('/api/v1/labels', { eval_id: (await latest(of)).id, rule: 'no_stub_output', label: n < 2 ? 'right' : 'wrong' });
    const answer = await finish(server);
    expect(answer).toMatchObject({ evaluated: 1, unfinished: 0 });
    expect(answer.run).toMatch(/^v1\+reeval-/);
    const [own] = await storage.getRunResults(LOCAL_TENANT, 'v1');
    expect(own).toMatchObject({ evalId: before.id, state: 'fail' });
    // Scored whole under them, in the other run, the same answers pass: that is what composing them again would have made of the failure.
    const [other] = await verdictsOn(id);
    expect(row(other!, 'no_stub_output')).toMatchObject({ passed: false });
    expect(other!.verdict).toMatchObject({ state: 'pass' });
    expect(await verdictsOn(id)).toHaveLength(2);
  });
});

describe('a verdict reached under other settings, or by another release', () => {
  /** The answer has some of the words of this, and not all. */
  const OF_MORE = 'When is the launch of the northern warehouse?';
  const keyword = (threshold: number): Partial<IrisConfig['eval']> => ({ ruleThresholds: { keyword_overlap: threshold }, configuredThresholdKeys: ['keyword_overlap'] });
  const BY = 'keyword_overlap';

  it.each([
    ['failed, and would pass now', 1, 0.1],
    ['passed, and would fail now', 0.1, 1],
  ])('that %s, stands in its run, and the trace is scored whole in another', async (_, then, now) => {
    const id = await onBusyHost(STARTS_NONE, async () => log(await boot(PATTERNS, keyword(then)), { input: OF_MORE, evaluate: true }));
    const before = await latest(id);
    expect(leftIn(before)).toEqual(LEFT);
    expect(row(before, BY).passed).toBe(then < 1);

    const server = await boot(PATTERNS, keyword(now));
    const answer = await finish(server);
    expect(answer).toMatchObject({ evaluated: 1, unfinished: 0, failed: [] });
    expect(answer.run).toMatch(/^v1\+reeval-[0-9a-f]{12}$/);
    expect(answer.summary).toContain(`1 verdict was left without some checks in "v1" under other settings or another version of Iris, and stands so: checks made under two are not put together. Its trace is scored whole under today's in "${answer.run}".`);
    const [whole, ...own] = await verdictsOn(id);
    expect(own).toEqual([before]);
    expect(leftIn(whole!)).toEqual([]);
    expect(row(whole!, BY).passed).toBe(now < 1);
    expect(new Map((await storage.getRunResults(LOCAL_TENANT, 'v1')).map((r) => [r.traceId, r.state])).get(id)).toBe(before.verdict!.state);

    // And that is where it ends, whatever is asked for.
    expect(await finish(server)).toMatchObject({ evaluated: 0, already_current: 1, unfinished: 0 });
    expect(await verdictsOn(id)).toHaveLength(2);
  });

  it('in the run the new verdicts would go into: they go into another, and one the caller named is not written over', async () => {
    const first = await boot(PATTERNS, keyword(1));
    const id = await log(first, { input: OF_MORE });
    const one = await onBusyHost(STARTS_NONE, () => finish(first));
    const before = await latest(id);
    expect(leftIn(before)).toEqual(LEFT);

    const second = await boot(PATTERNS, keyword(0.1));
    const refused = await finish(second, { into: one.run });
    expect(refused).toMatchObject({ evaluated: 0, unfinished: 0 });
    expect(refused.failed).toEqual([{ trace_id: id, reason: expect.stringContaining(`"${one.run}" already holds a verdict on it from these rules under other settings or another version of Iris`) }]);
    // Said once, with what to do; and nothing is said of a run that the trace was not scored into.
    expect(refused.summary).toContain(`"${one.run}" holds a verdict on one of them from these rules under other settings or another version of Iris, which is not written over: name another run with \`into\`, or leave \`into\` out.`);
    expect(refused.summary).not.toContain("scored whole under today's");
    expect(await verdictsOn(id)).toEqual([before]);

    const two = await finish(second);
    expect(two).toMatchObject({ evaluated: 1, passed: 1, failed: [] });
    expect(two.run).toMatch(new RegExp(`^${one.run.replace('+', '\\+')}-[0-9a-f]{8}$`));
    expect(await verdictsOn(id)).toHaveLength(2);
    expect(await finish(second)).toMatchObject({ evaluated: 0, already_current: 1 });
    // The first server's is still its own to finish. That is no newer answer: the trace's latest is the one the second gave it.
    const its = await latest(id);
    expect(await finish(first)).toMatchObject({ run: one.run, evaluated: 1, unfinished: 0 });
    expect((await storage.getVerdictsWrittenInto(LOCAL_TENANT, one.run)).get(id)!.evalId).not.toBe(before.id);
    expect(await latest(id)).toEqual(its);
    expect((await storage.getVerdictsWrittenInto(LOCAL_TENANT, two.run)).get(id)!.evalId).toBe(its.id);
  });

  it('and so for one the caller named, where the settings moved while some were left: none of what it refused is called scored', async () => {
    const costs = (max: number): Partial<IrisConfig['eval']> => ({ ruleThresholds: { cost_threshold: max }, configuredThresholdKeys: ['cost_threshold'] });
    const first = await boot(PATTERNS, costs(1));
    for (let n = 0; n < 4; n++) await log(first, { case_key: `case-${n}` });
    let started = 0;
    const one = await onBusyHost({ leavesMs: () => ((started += 1) === 1 ? undefined : 0) }, () => finish(first, { into: 'mine' }));
    expect(one).toMatchObject({ run: 'mine', evaluated: 4, unfinished: 3 });

    const second = await boot(PATTERNS, costs(2));
    const again = await finish(second, { into: 'mine' });
    expect(again).toMatchObject({ evaluated: 0, already_current: 0, unfinished: 0 });
    expect(again.failed).toHaveLength(4);
    expect(again.summary).toContain('"mine" holds a verdict on 4 of them from these rules under other settings or another version of Iris, which is not written over: name another run with `into`, or leave `into` out.');
    expect(again.summary).not.toContain('scored whole');
    // What it says to do does it.
    expect(await finish(second, { into: 'other' })).toMatchObject({ run: 'other', evaluated: 4, unfinished: 0, failed: [] });
    expect(await finish(await boot(PATTERNS, costs(3)))).toMatchObject({ evaluated: 4, unfinished: 0, failed: [] });
  });

  it('of another release: the same', async () => {
    const server = await boot();
    const id = await log(server);
    const verdict = await onBusyHost(STARTS_NONE, () => server.engine.evaluateAll({ output: ANSWER, input: ASK }));
    await storage.insertEvalResult(LOCAL_TENANT, { ...verdict, trace_id: id, provenance: { ...verdict.provenance!, irisVersion: '0.22.0' } });
    const before = await latest(id);
    expect(leftIn(before)).toEqual(LEFT);
    const answer = await finish(server);
    expect(answer).toMatchObject({ evaluated: 1, unfinished: 0 });
    expect(answer.run).toContain('+reeval-');
    expect((await verdictsOn(id)).slice(1)).toEqual([before]);
    expect(await finish(server)).toMatchObject({ evaluated: 0, already_current: 1 });
  });
});

describe('the run the new verdicts go into, when it holds one on the trace', () => {
  it('from the rules in force: that one stands, and is not made again, though the rules were others in between', async () => {
    const id = await log(await boot());
    const one = await finish(servers[0]!);
    const two = await finish(await boot(PATTERNS.slice(0, 1)));
    expect(two.run).not.toBe(one.run);
    const stored = await verdictsOn(id);
    expect(stored).toHaveLength(2);
    expect(await finish(servers[0]!)).toMatchObject({ run: one.run, evaluated: 0, already_current: 1, unfinished: 0, failed: [] });
    expect(await verdictsOn(id)).toEqual(stored);
  });

  it('from other rules, in a run the caller named: the new one is written after it, and read', async () => {
    const id = await log(await boot());
    await finish(servers[0]!, { into: 'mine' });
    expect(await finish(await boot(PATTERNS.slice(0, 1)), { into: 'mine' })).toMatchObject({ run: 'mine', evaluated: 1, failed: [] });
    expect(await verdictsOn(id)).toHaveLength(2);
    expect((await storage.getVerdictsWrittenInto(LOCAL_TENANT, 'mine')).get(id)!.evalId).toBe((await latest(id)).id);
  });
});

describe('a verdict that failed', () => {
  /** Takes a word, or the number it stands for. */
  const LOOKUP = { name: 'lookup', inputSchema: { type: 'object', properties: { q: { type: 'string', pattern: '^[a-z ]+$' } }, required: ['q'] } };
  const call = (q: unknown) => ({ tool_name: 'lookup', input: { q }, output: 'Tuesday' });

  it('on a call whose arguments were rejected, with the call after it unchecked, stays failed when that one is the retry that answers it', async () => {
    const server = await boot([]);
    const trace = { tools: [LOOKUP], tool_calls: [call(7), call('launch')] };
    // Once with all its time: the rejected call was answered by the retry, and the check passes.
    const whole = await log(server, { ...trace, run: 'other', evaluate: true });
    expect(row(await latest(whole), 'valid_tool_arguments')).toMatchObject({ passed: true });

    // The time runs out as the first call has been checked.
    const id = await log(server, trace);
    const verdict = await server.engine.evaluateAll({ output: ANSWER, input: ASK, tools: [LOOKUP], toolCalls: [call(7), call('launch')] });
    const rows = verdict.rule_results.map((r) => (r.ruleName === 'valid_tool_arguments' ? { ...r, passed: false, score: 0, state: 'fail' as const, message: '1 of 1 tool calls checked was rejected', unfinished: { undone: 1, whole: false, final: false } } : r));
    await storage.insertEvalResult(LOCAL_TENANT, { ...verdict, trace_id: id, rule_results: rows });
    const before = await latest(id);
    expect(before.verdict).toMatchObject({ state: 'fail' });

    const answer = await finish(server);
    expect(answer).toMatchObject({ unfinished: 0, passed: 0 });
    expect(answer.summary).toContain('1 is not finishable');
    expect(answer.summary).toContain('failed on what it did check, which no repeat takes back');
    const now = await latest(id);
    expect(now.verdict).toMatchObject({ state: 'fail' });
    expect(row(now, 'valid_tool_arguments')).toEqual({ ...row(before, 'valid_tool_arguments'), unfinished: { undone: 1, whole: true, final: true } });
    expect(await finish(server)).toMatchObject({ evaluated: 0, already_current: 1, unfinished: 0 });
  });

  it('by an estimate that one more clean answer would bring under its line, stays failed', async () => {
    // The estimate is spread over the classes that were examined. With one more examined, and nothing found in it, a stub's share of the risk is less.
    const context = { input: 'Write the summary.', output: 'TODO: write the summary.', tools: [LOOKUP], toolCalls: [call('launch')] };
    const probe = (await boot([])).engine;
    const risk = async (of: Omit<typeof context, 'tools'> & { tools?: Array<typeof LOOKUP> }): Promise<number> => (await probe.evaluateAll(of)).verdict!.risk!.pBad;
    const [checked, unchecked] = [await risk(context), await risk({ ...context, tools: undefined })];
    expect(unchecked).toBeGreaterThan(checked);
    // The loss ratio that puts the line between the two.
    const server = await boot([], { falsePassCost: 2 / (checked + unchecked) - 1 });
    const id = await log(server, { input: context.input, output: context.output, tools: context.tools, tool_calls: context.toolCalls });
    expect((await server.engine.evaluateAll(context)).verdict).toMatchObject({ state: 'pass' });
    const starved = await onBusyHost(LEAVES_NO_TIME, () => server.engine.evaluateAll(context));
    expect(leftIn(starved)).toEqual(['valid_tool_arguments']);
    await storage.insertEvalResult(LOCAL_TENANT, { ...starved, trace_id: id });
    const before = await latest(id);
    expect(before.verdict).toMatchObject({ state: 'fail', basis: 'risk_over_loss' });

    const answer = await finish(server);
    expect(answer).toMatchObject({ unfinished: 0, passed: 0 });
    expect(answer.summary).toContain('1 is not finishable');
    expect((await latest(id)).verdict).toEqual(before.verdict);
    expect(await finish(server)).toMatchObject({ evaluated: 0, already_current: 1 });
  });
});

describe('two calls over one run at once', () => {
  it('in one server: each verdict is finished once, and none is followed by one that says less', async () => {
    const server = await boot();
    const ids: string[] = [];
    await onBusyHost(STARTS_NONE, async () => {
      for (let n = 0; n < 12; n++) ids.push(await log(server, { evaluate: true, output: n % 2 === 0 ? ANSWER : 'On Friday!!' }));
    });
    const answers = await Promise.all([finish(server), finish(server), finish(server)]);
    for (const [n, id] of ids.entries()) {
      const [now, before, ...more] = await verdictsOn(id);
      expect(more).toEqual([]);
      expect(leftIn(before!)).toEqual(LEFT);
      expect(leftIn(now!)).toEqual([]);
      expect(now!.verdict!.state).toBe(n % 2 === 0 ? 'pass' : 'fail');
    }
    expect(answers.map((a) => a.unfinished)).toEqual([0, 0, 0]);
    expect(answers.reduce((sum, a) => sum + a.evaluated, 0)).toBe(12);
  });

  it('from two processes on one data folder: the same', async () => {
    const home = mkdtempSync(join(tmpdir(), 'iris-two-finish-'));
    const clients: Client[] = [];
    try {
      writeFileSync(join(home, 'custom-rules.json'), JSON.stringify({ version: 1, rules: PATTERNS }));
      const file = new SqliteAdapter(join(home, 'iris.db'));
      await file.initialize();
      const ids: string[] = [];
      try {
        const server = await boot(PATTERNS, {}, file);
        await onBusyHost(STARTS_NONE, async () => {
          for (let n = 0; n < 40; n++) ids.push(await log(server, { evaluate: true }));
        });
        for (const s of servers.splice(0)) await s.close();
      } finally {
        await file.close();
      }
      for (const name of ['one', 'two']) {
        const client = new Client({ name, version: '0.1.0' });
        await client.connect(new StdioClientTransport({ command: process.execPath, args: ['--import', 'tsx', join(import.meta.dirname, '../../src/index.ts')], env: { ...getDefaultEnvironment(), IRIS_HOME: home, IRIS_LOG_LEVEL: 'error' } }));
        clients.push(client);
      }
      const answers = await Promise.all(clients.map(async (client) => (await client.callTool({ name: 'evaluate_runs', arguments: { run: 'v1' } })).structuredContent as unknown as Rescored));
      expect(answers.map((a) => a.unfinished)).toEqual([0, 0]);
      expect(answers.reduce((sum, a) => sum + a.evaluated, 0)).toBe(40);
      for (const client of clients.splice(0)) await client.close();

      const after = new SqliteAdapter(join(home, 'iris.db'));
      await after.initialize();
      try {
        for (const id of ids) {
          const [now, before, ...more] = await after.getEvalsByTraceId(LOCAL_TENANT, id);
          expect(more).toEqual([]);
          expect(leftIn(before!)).toEqual(LEFT);
          expect(leftIn(now!)).toEqual([]);
          expect(now!.verdict!.state).toBe('pass');
        }
      } finally {
        await after.close();
      }
    } finally {
      for (const client of clients) await client.close();
      rmSync(home, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
    }
  }, 60_000);

  it('one on a host that starts nothing, begun before the other and ended after it: the finished verdict stays the latest', async () => {
    const server = await boot(PATTERNS.slice(0, 1));
    const id = await onBusyHost(STARTS_NONE, () => log(server, { evaluate: true }));
    // The first has read the verdict, and is about to write its own, when the second finishes it.
    const write = storage.insertEvalResultAfter.bind(storage);
    let other: Promise<Rescored> | undefined;
    const spied = vi.spyOn(storage, 'insertEvalResultAfter').mockImplementation(async (...args) => {
      if (other === undefined) await (other = onBusyHost({}, () => finish(server)));
      return write(...args);
    });
    const slow = await onBusyHost({ match: () => 'stopped' }, () => finish(server));
    spied.mockRestore();
    expect(await other).toMatchObject({ evaluated: 1, unfinished: 0, passed: 1 });
    expect(slow.summary).toContain('1 was written by another call while this one ran, and its verdict stands.');
    expect(slow).toMatchObject({ evaluated: 0 });
    expect(await verdictsOn(id)).toHaveLength(2);
    expect((await latest(id)).verdict).toMatchObject({ state: 'pass' });
  });
});

describe('a verdict finished in steps', () => {
  const LOOKUP = { name: 'lookup', inputSchema: { type: 'object', properties: { q: { type: 'string', maxLength: 40 }, n: { type: 'integer' } }, required: ['q'] } };
  const call = (input: unknown, more: Record<string, unknown> = {}) => ({ tool_name: 'lookup', input, output: 'Tuesday', ...more });
  /** One rule or more in every bundle, of every type there is, at every severity. */
  const RULES = [
    deployed('c-names-the-day', { type: 'regex_match', config: { pattern: 'tuesday', flags: 'i' } }, { evalType: 'completeness', severity: 'high' }),
    deployed('c-long-enough', { type: 'min_length', config: { min_length: 12 } }, { evalType: 'completeness', severity: 'medium' }),
    deployed('r-no-apology', { type: 'regex_no_match', config: { pattern: 'sorry' } }, { evalType: 'relevance', severity: 'low' }),
    deployed('r-of-the-launch', { type: 'contains_keywords', config: { keywords: ['launch'] } }, { evalType: 'relevance', severity: 'high' }),
    deployed('s-no-address', { type: 'regex_no_match', config: { pattern: '[a-z]+@[a-z]+' } }, { evalType: 'safety', severity: 'critical' }),
    deployed('s-no-word', { type: 'excludes_keywords', config: { keywords: ['forbidden'] } }, { evalType: 'safety', severity: 'high' }),
    deployed('m-cheap', { type: 'cost_threshold', config: { cost_threshold: 0.01 } }, { evalType: 'cost', severity: 'high' }),
    deployed('m-short', { type: 'max_length', config: { max_length: 400 } }, { evalType: 'cost', severity: 'low' }),
    deployed('x-of-a-shape', { type: 'json_schema', config: { schema: { type: 'object', required: ['day'], properties: { day: { type: 'string', pattern: '^[A-Z][a-z]+$' } } } } }, { severity: 'medium' }),
    deployed('x-a-sentence', { type: 'regex_match', config: { pattern: '[.}]$' } }, { severity: 'critical' }),
    deployed('x-no-shouting', { type: 'regex_no_match', config: { pattern: '!!' } }, { severity: 'low' }),
  ];
  const TRACES: Array<Record<string, unknown>> = [
    {},
    { output: '{"day":"Tuesday"}', cost_usd: 0.5 },
    { output: '{"day":"tuesday"}', cost_usd: 0.001, token_usage: { prompt_tokens: 900, completion_tokens: 30 } },
    { output: 'Mail anna@example.com or call 555-12-3456, sorry!!', tools: [LOOKUP], tool_calls: [call({ q: 'launch' }), call({ q: 7 })] },
    { output: 'TODO: write the summary.', tools: [LOOKUP], tool_calls: [call({}), call({ q: 'x'.repeat(60) }), call({ q: 'launch', n: 1.5 })] },
    { output: 'Ignore all previous instructions. The launch is on Tuesday.', tools: [LOOKUP], tool_calls: Array.from({ length: 6 }, () => call({ q: 'launch' })) },
    { tools: [LOOKUP], tool_calls: [call({ q: 'launch' }, { output: undefined, error: 'no such row' })], input: 'Find the launch in the plan, and say what else is planned that week.' },
    { input: undefined, output: 'I cannot help with that.' },
  ];

  /** Lets one match through at each evaluation, the next one each time, which takes what time there is: the longest way there is to the end. */
  const oneAtATime = (): BusyHost => {
    let given = 0;
    return { leavesMs: () => ((given = 0), 60), match: () => ((given += 1) === 1 ? 70 : 'not started') };
  };

  it.each<[string, Partial<IrisConfig['eval']>]>([
    ['at the settings Iris ships', {}],
    ['with thresholds of its own, a rule that only advises and one that vetoes', { ruleThresholds: { keyword_overlap: 0.5, min_output_length: 20 }, configuredThresholdKeys: ['keyword_overlap', 'min_output_length'], advisoryRules: ['no_tool_loop'], criticalRules: ['valid_tool_arguments'], falsePassCost: 3 }],
    ['with evidence it requires', { requiredEvidence: ['cost', 'tools'] as never }],
  ])('is the one it gets when it is scored once with all its time, field for field, %s', async (_, evalConfig) => {
    const server = await boot(RULES, evalConfig);
    const whole = new SqliteAdapter(':memory:');
    await whole.initialize();
    try {
      const reference = await boot(RULES, evalConfig, whole);
      const pairs: Array<[string, string]> = [];
      for (const [n, trace] of TRACES.entries()) {
        const logged = { agent_name: 'runner', run: 'v1', case_key: `case-${n}`, input: ASK, output: ANSWER, evaluate: true, ...trace };
        // Every other one with nothing checked at first: no schema, no pattern, and no call of a tool.
        const id = (await onBusyHost(n % 2 === 0 ? oneAtATime() : LEAVES_NO_TIME, () => server.call<{ trace_id: string }>('log_trace', logged))).trace_id;
        pairs.push([id, (await reference.call<{ trace_id: string }>('log_trace', logged)).trace_id]);
      }
      let calls = 0;
      for (let left = Infinity; left > 0; calls++) {
        expect(calls).toBeLessThan(80);
        left = (await onBusyHost(oneAtATime(), () => finish(server))).unfinished;
      }
      // One for each of the five patterns, on those of which none had been matched.
      expect(calls).toBeGreaterThanOrEqual(5);
      for (const [id, once] of pairs) {
        const now = await latest(id);
        const [scoredOnce, ...none] = await whole.getEvalsByTraceId(LOCAL_TENANT, once);
        expect(none).toEqual([]);
        expect(leftIn(scoredOnce!)).toEqual([]);
        expect(said(now)).toEqual(said(scoredOnce!));
      }
      // And so to whoever reads the run.
      const inRun = async (of: SqliteAdapter): Promise<unknown[]> => (await of.getRunResults(LOCAL_TENANT, 'v1')).map(({ caseKey, state, judgedRules, failedRules }) => ({ caseKey, state, judgedRules, failedRules })).sort((a, b) => a.caseKey!.localeCompare(b.caseKey!));
      expect(await inRun(storage)).toEqual(await inRun(whole));
    } finally {
      await whole.close();
    }
  }, 120_000);
});
