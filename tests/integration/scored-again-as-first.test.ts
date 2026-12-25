/*
 * A trace scored again answers as its first scoring did, at every door that
 * reads a trace back, whatever field it was logged without.
 *
 * The store keeps a field a trace was logged without as NULL, and reads some
 * of them back as null (NULL_KEPT and READ_BACK_AS_NULL below, held against
 * the schema and the adapter). A trace is first scored from the request that
 * brought it in, where a field left out is undefined. Read back, it was
 * handed to the rules as null: on a trace logged without an input,
 * grounded_in_reads threw, and the verdict went from pass to not checked at
 * evaluate_runs and at the dashboard's re-evaluate; and the dashboard's rule
 * preview answered 500 for a rule once one trace logged without an output
 * was in its window.
 *
 * Held here, for each door and each field the store reads back as null:
 *   - the second scoring's verdict, score, evidence and every rule's row are
 *     the first's;
 *   - the rules were handed the same fields as the first time, and none of
 *     them, nor any field of a span, is null;
 *   - a trace logged without an output is refused or skipped at each door,
 *     as the first door refuses to score it.
 * And the doors themselves: every file of src that reads a stored trace and
 * scores is one of DOORS, or says why it is not one, so a new door fails
 * here until it has its rows.
 */
import { afterEach, describe, expect, it } from 'vitest';
import type { Server } from 'node:http';
import { mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, relative, resolve } from 'node:path';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { SqliteAdapter } from '../../src/storage/sqlite-adapter.js';
import { createIrisServer } from '../../src/server.js';
import { createDashboardServer } from '../../src/dashboard/server.js';
import { createCustomRuleStore } from '../../src/custom-rule-store.js';
import { defaultConfig } from '../../src/config/defaults.js';
import { createLogger } from '../../src/utils/logger.js';
import { LOCAL_TENANT } from '../../src/types/tenant.js';
import type { EvalEngine } from '../../src/eval/engine.js';
import type { EvalContext, EvalResult, EvalRule } from '../../src/types/eval.js';
import { textOf, type ToolResult } from '../helpers/mcp-results.js';

/** The columns the store writes as NULL when a trace or a span leaves them out (sqlite-adapter.ts, insertTraces). */
const NULL_KEPT = {
  traces: ['framework', 'input', 'output', 'tool_calls', 'latency_ms', 'token_usage', 'cost_usd', 'metadata', 'tools', 'tools_hash', 'run_id', 'case_key', 'source', 'session_id', 'cost_source', 'cost_estimate', 'capture'],
  spans: ['parent_span_id', 'status_message', 'end_time', 'attributes', 'events'],
};
/** Of those, the ones read back as null rather than left out (rowToTrace, rowToSpan): the fields the rows below are for. */
const READ_BACK_AS_NULL = {
  trace: ['framework', 'input', 'output', 'latency_ms', 'cost_usd'],
  span: ['parent_span_id', 'status_message', 'end_time'],
};

const ASK = 'Where do the settings live?';
const ANSWER = 'The settings live in config/app.yaml, as the listing showed.';
const LISTING = 'config/app.yaml\nconfig/db.yaml';
const AT = (s: number): string => new Date(Date.UTC(2026, 11, 1, 10, 0, s)).toISOString();

/** A trace with every field the store can read back as null, its calls as tool_calls. */
const WITH_CALLS: Record<string, unknown> = {
  agent_name: 'scored-again',
  framework: 'custom',
  input: ASK,
  output: ANSWER,
  latency_ms: 1200,
  cost_usd: 0.0042,
  run: 'nightly',
  tool_calls: [{ tool_name: 'list_dir', input: { path: 'config' }, output: LISTING }],
};
/** The same, its calls as spans: each span holds every field the store can read back as null. */
const WITH_SPANS: Record<string, unknown> = {
  ...WITH_CALLS,
  tool_calls: undefined,
  spans: [
    { span_id: 'a0000000000000a0', name: 'agent', kind: 'INTERNAL', status_code: 'OK', status_message: 'done', start_time: AT(0), end_time: AT(9) },
    { span_id: 'a0000000000000a1', parent_span_id: 'a0000000000000a0', name: 'tool.list_dir', kind: 'TOOL', status_code: 'OK', status_message: 'listed', start_time: AT(1), end_time: AT(2), attributes: { 'tool.input': '{"path":"config"}', 'tool.output': LISTING } },
    { span_id: 'a0000000000000a2', parent_span_id: 'a0000000000000a0', name: 'tool.read_file', kind: 'TOOL', status_code: 'ERROR', status_message: 'permission denied', start_time: AT(3), end_time: AT(4), attributes: { 'tool.input': '{"path":"config/secrets.env"}' } },
  ],
};

/** The object without `key`. */
const omit = (o: Record<string, unknown>, key: string): Record<string, unknown> => Object.fromEntries(Object.entries(o).filter(([k]) => k !== key));

/** The trace logged without `field`: on the trace, or on every span. */
function without(field: string): Record<string, unknown> {
  if (READ_BACK_AS_NULL.span.includes(field)) return { ...WITH_SPANS, spans: (WITH_SPANS.spans as Array<Record<string, unknown>>).map((span) => omit(span, field)) };
  return omit(WITH_CALLS, field);
}

/** A rule of the embedder's own that keeps each call it is handed: what the rules read, as they read it. */
const RECORDS = 'records_what_it_reads';
const recorder = (seen: EvalContext[]): EvalRule => ({
  name: RECORDS,
  description: 'Keeps the call each evaluation hands its rules',
  evalType: 'safety',
  weight: 1,
  evaluate(context) {
    seen.push({ ...context });
    return { ruleName: RECORDS, passed: true, score: 1, message: 'Recorded what it was handed' };
  },
});
/** A rule registered after the first scoring, so the run is not current and evaluate_runs scores it again. It judges nothing. */
const BUMP = 'changes_the_ruleset';
const bump: EvalRule = {
  name: BUMP,
  description: 'Changes the ruleset and judges nothing',
  evalType: 'safety',
  weight: 1,
  evaluate: () => ({ ruleName: BUMP, passed: false, score: 0, message: 'Nothing to judge', skipped: true, skipClass: 'not_applicable', skipReason: 'it judges nothing' }),
};
/** A deployed rule that reads the calls, so the rule preview reads them too, spans included. */
const NO_DELETES = { type: 'action_policy', config: { deny: [{ tool: 'delete_*' }] } };

interface Harness {
  client: Client;
  storage: SqliteAdapter;
  engine: EvalEngine;
  base: string;
  /** Each call the rules were handed, in order. */
  seen: EvalContext[];
}

const cleanup: Array<() => Promise<void>> = [];
afterEach(async () => {
  for (const fn of cleanup.splice(0).reverse()) await fn();
});

async function harness(): Promise<Harness> {
  const storage = new SqliteAdapter(':memory:');
  await storage.initialize();
  const config = structuredClone(defaultConfig);
  config.dashboard.port = 0;
  config.dashboard.host = '127.0.0.1';
  config.logging.level = 'error';
  const ruleDir = mkdtempSync(join(tmpdir(), 'iris-scored-again-'));
  const customRuleStore = createCustomRuleStore({ pathFor: () => join(ruleDir, 'custom-rules.json'), auditPath: join(ruleDir, 'audit.log') });
  const { mcpServer, evalEngine } = createIrisServer(config, storage, customRuleStore);
  const seen: EvalContext[] = [];
  evalEngine.registerRule('safety', recorder(seen));
  const [clientSide, serverSide] = InMemoryTransport.createLinkedPair();
  await mcpServer.connect(serverSide);
  const client = new Client({ name: 'scored-again-as-first', version: '0.1.0' });
  await client.connect(clientSide);
  const server: Server = createDashboardServer(storage, config, createLogger(config), { evalEngine, customRuleStore }).start();
  await new Promise<void>((done, fail) => {
    server.once('listening', done);
    server.once('error', fail);
  });
  cleanup.push(async () => {
    await client.close();
    server.closeAllConnections?.();
    await new Promise<void>((done) => server.close(() => done()));
    await storage.close();
    rmSync(ruleDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
  });
  const h = { client, storage, engine: evalEngine, base: `http://127.0.0.1:${(server.address() as { port: number }).port}`, seen };
  expect((await call(h, 'deploy_rule', { name: 'no-deletes', eval_type: 'custom', severity: 'high', definition: NO_DELETES })).isError).toBeFalsy();
  return h;
}

async function call(h: Pick<Harness, 'client'>, name: string, args: Record<string, unknown>): Promise<{ isError: boolean; body: Record<string, unknown>; text: string }> {
  const r: ToolResult = await h.client.callTool({ name, arguments: args });
  const text = textOf(r);
  return { isError: r.isError === true, text, body: ('structuredContent' in r && r.structuredContent ? r.structuredContent : JSON.parse(text)) as Record<string, unknown> };
}

async function post(url: string, body?: unknown): Promise<{ status: number; body: Record<string, unknown> }> {
  const res = await fetch(url, { method: 'POST', headers: { 'content-type': 'application/json' }, ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
  return { status: res.status, body: (await res.json()) as Record<string, unknown> };
}

/** The first scoring: log_trace with evaluate, from the request. */
async function logAndScore(h: Harness, trace: Record<string, unknown>): Promise<{ traceId: string; first: EvalResult; handed: EvalContext }> {
  const logged = await call(h, 'log_trace', { ...trace, evaluate: true });
  expect(logged.isError, logged.text).toBe(false);
  const traceId = logged.body.trace_id as string;
  const [first, ...more] = await h.storage.getEvalsByTraceId(LOCAL_TENANT, traceId);
  expect(more).toEqual([]);
  expect(h.seen).toHaveLength(1);
  return { traceId, first: first!, handed: h.seen[0]! };
}

/** What a scoring answered: the verdict, the score, the evidence, and each rule's row. */
const answerOf = (e: EvalResult) => ({
  state: e.verdict?.state,
  basis: e.verdict?.basis,
  passed: e.passed,
  score: e.score,
  carried: e.provenance?.evidence?.carried,
  rows: e.rule_results
    .filter((r) => r.ruleName !== BUMP)
    .map(({ ruleName, passed, score, skipped, skipClass, message, skipReason }) => ({ ruleName, passed, score, skipped, skipClass, message, skipReason })),
});

/** The fields of a call the rules read a trace's record from. */
const RECORD_FIELDS = ['input', 'output', 'expected', 'toolCalls', 'steps', 'tools', 'tokenUsage', 'costUsd', 'costSource', 'costEstimate', 'recordedBy', 'capture', 'metadata'] as const;
const recordOf = (c: EvalContext) => Object.fromEntries(RECORD_FIELDS.map((key) => [key, c[key]]));
/** Every field of the call, and of each of its spans, that is null. */
const nullsIn = (c: EvalContext): string[] => [
  ...Object.entries(c).filter(([, v]) => v === null).map(([key]) => key),
  ...(c.spans ?? []).flatMap((span, i) => Object.entries(span).filter(([, v]) => v === null).map(([key]) => `spans[${i}].${key}`)),
];

/** Each door that reads a trace back and scores it through the engine: the verdict it wrote. */
const ENGINE_DOORS: Record<string, (h: Harness, traceId: string, first: EvalResult) => Promise<EvalResult>> = {
  evaluate_runs: async (h, traceId, first) => {
    h.engine.registerRule('safety', bump);
    const out = await call(h, 'evaluate_runs', { run: 'nightly' });
    expect(out.body).toMatchObject({ evaluated: 1, failed: [] });
    const [second, ...more] = (await h.storage.getEvalsByTraceId(LOCAL_TENANT, traceId)).filter((e) => e.id !== first.id);
    expect(more).toEqual([]);
    return second!;
  },
  'evaluate_output with a trace_id': async (h, traceId) => {
    const out = await call(h, 'evaluate_output', { trace_id: traceId });
    expect(out.isError, out.text).toBe(false);
    return (await h.storage.getEvalById(LOCAL_TENANT, out.body.id as string))!;
  },
  "the dashboard's re-evaluate": async (h, _traceId, first) => {
    const res = await post(`${h.base}/api/v1/evaluations/${first.id}/reevaluate`);
    expect(res.status).toBe(201);
    expect(res.body.changed).toBe(false);
    return (await h.storage.getEvalById(LOCAL_TENANT, (res.body.evaluation as { id: string }).id))!;
  },
};
const PREVIEW = "the dashboard's rule preview";
/** Every door that reads a stored trace back and scores it, by the file it is in. */
const DOORS: Record<string, string> = {
  evaluate_runs: 'src/tools/evaluate-runs.ts',
  'evaluate_output with a trace_id': 'src/tools/evaluate-output.ts',
  "the dashboard's re-evaluate": 'src/dashboard/routes/labels.ts',
  [PREVIEW]: 'src/dashboard/routes/rules.ts',
};
/** Files that read a stored trace and score, and are not doors: what they score is not the trace they read. */
const NOT_DOORS: Record<string, string> = {
  'src/dashboard/routes/traces.ts': 'scores the trace it was sent (POST /api/v1/traces), and reads one back only to show it',
  'src/dashboard/seed-demo-data.ts': 'asks whether the demo store holds a trace yet, and scores the traces it builds',
  'src/self-test.ts': 'reads its probe trace back to check the store, and scores text of its own',
};
const FIELDS = [...READ_BACK_AS_NULL.trace.filter((f) => f !== 'output'), ...READ_BACK_AS_NULL.span];

describe('what the store reads back as null', () => {
  it('is the list the rows are for: the nullable columns, and those read back as null', async () => {
    const storage = new SqliteAdapter(':memory:');
    await storage.initialize();
    try {
      const db = (storage as unknown as { db: { prepare(sql: string): { all(): Array<{ name: string; notnull: number; pk: number }> } } }).db;
      const nullable = (table: string) => db.prepare(`PRAGMA table_info(${table})`).all().filter((c) => c.notnull === 0 && c.pk === 0).map((c) => c.name).sort();
      expect(nullable('traces')).toEqual([...NULL_KEPT.traces].sort());
      expect(nullable('spans')).toEqual([...NULL_KEPT.spans].sort());

      // A trace and a span with nothing but what they must have.
      await storage.insertTrace(LOCAL_TENANT, { trace_id: 'b'.repeat(32), agent_name: 'bare', timestamp: AT(0), created_at: AT(0), spans: [{ span_id: 'b000000000000000', trace_id: 'b'.repeat(32), name: 'bare', kind: 'TOOL', status_code: 'UNSET', start_time: AT(0) }] });
      const trace = (await storage.getTrace(LOCAL_TENANT, 'b'.repeat(32)))!;
      const [span] = await storage.getSpansByTraceId(LOCAL_TENANT, 'b'.repeat(32));
      const nullsOf = (o: object) => Object.entries(o).filter(([, v]) => v === null).map(([key]) => key).sort();
      expect(nullsOf(trace)).toEqual([...READ_BACK_AS_NULL.trace].sort());
      expect(nullsOf(span!)).toEqual([...READ_BACK_AS_NULL.span].sort());
    } finally {
      await storage.close();
    }
  });
});

describe('a trace scored again answers as its first scoring did', () => {
  for (const [door, scoreAgain] of Object.entries(ENGINE_DOORS)) {
    for (const field of FIELDS) {
      it(`${door}, on a trace logged without ${field}`, async () => {
        const h = await harness();
        const { traceId, first, handed } = await logAndScore(h, without(field));
        const stored = READ_BACK_AS_NULL.span.includes(field) ? (await h.storage.getSpansByTraceId(LOCAL_TENANT, traceId))[0]! : (await h.storage.getTrace(LOCAL_TENANT, traceId))!;
        // The store reads the field back as null: what this row is about.
        expect((stored as unknown as Record<string, unknown>)[field]).toBeNull();

        const second = await scoreAgain(h, traceId, first);
        expect(answerOf(second)).toEqual(answerOf(first));
        const again = h.seen.at(-1)!;
        expect(h.seen).toHaveLength(2);
        expect(nullsIn(again)).toEqual([]);
        expect(recordOf(again)).toEqual(recordOf(handed));
      });
    }
  }

  for (const field of FIELDS) {
    it(`${PREVIEW}, on a trace logged without ${field}`, async () => {
      const h = await harness();
      const { first } = await logAndScore(h, without(field));
      const row = first.rule_results.find((r) => r.ruleName === 'no-deletes')!;
      const res = await post(`${h.base}/api/v1/rules/custom/preview`, { definition: { name: 'no-deletes', ...NO_DELETES } });
      expect(res.status).toBe(200);
      expect(res.body).toMatchObject({ tracesEvaluated: 1, wouldPass: row.passed && !row.skipped ? 1 : 0, wouldFail: !row.passed && !row.skipped ? 1 : 0, wouldSkip: row.skipped ? 1 : 0 });
    });
  }
});

describe('a trace logged without an output', () => {
  /** Logged, and refused at the first door: there is nothing to score. */
  async function logged(h: Harness): Promise<string> {
    const refused = await call(h, 'log_trace', { ...without('output'), evaluate: true });
    expect(refused.isError).toBe(true);
    expect(refused.text).toContain('evaluate: true needs an output to score');
    const out = await call(h, 'log_trace', without('output'));
    const traceId = out.body.trace_id as string;
    expect((await h.storage.getTrace(LOCAL_TENANT, traceId))!.output).toBeNull();
    return traceId;
  }

  it('evaluate_runs lists it as one it could not score', async () => {
    const h = await harness();
    const traceId = await logged(h);
    const out = await call(h, 'evaluate_runs', { run: 'nightly' });
    expect(out.body).toMatchObject({ evaluated: 0, failed: [{ trace_id: traceId, reason: 'the trace recorded no output, so there is nothing to score' }] });
    expect(h.seen).toEqual([]);
  });

  it('evaluate_output with its trace_id refuses it', async () => {
    const h = await harness();
    const traceId = await logged(h);
    const out = await call(h, 'evaluate_output', { trace_id: traceId });
    expect(out.isError).toBe(true);
    expect(out.text).toContain('recorded no output');
    expect(h.seen).toEqual([]);
  });

  it("the dashboard's re-evaluate refuses it", async () => {
    const h = await harness();
    const traceId = await logged(h);
    // No door writes a verdict of record on a trace without an output: one is stored here, so the door has one to read the trace back from.
    const result: EvalResult = { id: 'eval_' + 'c'.repeat(32), trace_id: traceId, eval_type: 'all', output_text: '', score: 0, passed: false, rule_results: [], created_at: AT(5) };
    await h.storage.insertEvalResult(LOCAL_TENANT, result);
    const res = await post(`${h.base}/api/v1/evaluations/${result.id}/reevaluate`);
    expect(res.status).toBe(409);
    expect(res.body.error).toBe('The trace recorded no output, so there is nothing to score.');
    expect(h.seen).toEqual([]);
  });

  it(`${PREVIEW} counts it as one the rule would skip`, async () => {
    const h = await harness();
    await logged(h);
    await call(h, 'log_trace', WITH_CALLS);
    for (const definition of [NO_DELETES, { type: 'min_length', config: { min: 5 } }, { type: 'regex_no_match', config: { pattern: 'nul' } }]) {
      const res = await post(`${h.base}/api/v1/rules/custom/preview`, { definition: { name: 'previewed', ...definition } });
      expect(res.status, JSON.stringify(res.body)).toBe(200);
      expect(res.body).toMatchObject({ tracesEvaluated: 2, wouldPass: 1, wouldFail: 0, wouldSkip: 1 });
    }
  });
});

describe('the doors', () => {
  it('every file that reads a stored trace and scores is a door with rows here, or says why it is not one', () => {
    const root = resolve(import.meta.dirname, '../..');
    const files = (dir: string): string[] => readdirSync(dir, { withFileTypes: true }).flatMap((e) => (e.isDirectory() ? files(join(dir, e.name)) : e.name.endsWith('.ts') ? [join(dir, e.name)] : []));
    const readsAStoredTrace = /\b(getTrace|getTraceOrThrow|queryTraces|exportTraces|getSpansByTraceId)\(/;
    const scores = /\b(evaluateAll|evaluateStoredTrace|evaluateStoredTraceUnlessHeld|evaluateRuleAsRead)\(|\.(evaluate|finish)\(/;
    const found = files(join(root, 'src'))
      .filter((file) => !file.includes(`${join('src', 'storage')}`))
      .filter((file) => {
        const text = readFileSync(file, 'utf8');
        return readsAStoredTrace.test(text) && scores.test(text);
      })
      .map((file) => relative(root, file).split('\\').join('/'))
      .sort();
    expect(found).toEqual([...Object.values(DOORS), ...Object.keys(NOT_DOORS)].sort());
    expect(Object.keys(DOORS).sort()).toEqual([...Object.keys(ENGINE_DOORS), PREVIEW].sort());
  });
});
