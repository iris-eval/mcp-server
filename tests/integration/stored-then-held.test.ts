/*
 * A trace that is stored, and then scored, at each door that does both:
 * log_trace and POST /api/v1/traces with `evaluate: true`, POST /v1/traces
 * (OTLP) with `otel.evaluateOnIngest`, and `iris-eval ingest --evaluate`.
 * Here the evaluation's write finds the database held by another writer
 * past the wait, after the trace's write went through.
 *
 * Each door answers the trace as stored: its trace_id, `evaluation: null`
 * and an `evaluation_error` that says to score it by that id, and not as
 * one to send again. A client that sends again what it is told to (a 503,
 * or an answer marked retryable, as an OTLP exporter does by itself) then
 * leaves one copy of the trace. When each door answered 503, or retryable,
 * the trace was stored twice: each door mints its own trace id, so the copy
 * sent again is not refused as one already stored.
 *
 * And `iris-eval ingest`, whose trace is refused its own write: the run
 * stops with exit code 2, saying which trace to ingest from, and the ones
 * before it are stored once.
 *
 * The store's wait is spent at once (busy_timeout 0 on its connection), and
 * the lock is held by a second connection to the file around the write.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Server } from 'node:http';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Readable, Writable } from 'node:stream';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { runIngest } from '../../src/cli/ingest.js';
import { createCustomRuleStore } from '../../src/custom-rule-store.js';
import { defaultConfig } from '../../src/config/defaults.js';
import { createDashboardServer } from '../../src/dashboard/server.js';
import { EVALUATION_HELD } from '../../src/eval/ingest.js';
import { createIrisServer } from '../../src/server.js';
import { UNTRUSTED_NOTICE } from '../../src/tools/untrusted.js';
import { BUSY_TIMEOUT_MS, SqliteAdapter } from '../../src/storage/sqlite-adapter.js';
import { openDriver, type Driver } from '../../src/storage/driver.js';
import type { IrisConfig } from '../../src/types/config.js';
import type { EvalResult } from '../../src/types/eval.js';
import type { TenantId } from '../../src/types/tenant.js';

const quiet = { debug: () => {}, info: () => {}, warn: () => {}, error: () => {} };
const dbOf = (s: SqliteAdapter) => (s as unknown as { db: Driver }).db;

let dir: string;
let path: string;
let storage: SqliteAdapter;
let holder: Driver;
let server: Server;
let base: string;
let client: Client;

beforeEach(async () => {
  dir = mkdtempSync(join(tmpdir(), 'iris-stored-then-held-'));
  path = join(dir, 'iris.db');
  storage = new SqliteAdapter(path, { backup: false });
  await storage.initialize();
  await storage.whenIdle();
  const rules = join(dir, 'custom-rules.json');
  writeFileSync(rules, JSON.stringify({ version: 1, rules: [] }));
  const config: IrisConfig = { ...defaultConfig, otel: { ...defaultConfig.otel, evaluateOnIngest: true }, dashboard: { ...defaultConfig.dashboard, host: '127.0.0.1', port: 0 } };
  const customRuleStore = createCustomRuleStore({ pathFor: () => rules, auditPath: join(dir, 'audit.log') });
  const { mcpServer, evalEngine } = createIrisServer(config, storage, customRuleStore, { warn: () => {} });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  await mcpServer.connect(serverTransport);
  client = new Client({ name: 'stored-then-held', version: '0.1.0' });
  await client.connect(clientTransport);
  server = createDashboardServer(storage, config, quiet, { evalEngine, customRuleStore }).start();
  await new Promise((r) => server.once('listening', r));
  base = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
  dbOf(storage).pragma('busy_timeout = 0');
  holder = openDriver(path, { driver: storage.driver === 'node' ? 'node' : 'native' });
});

afterEach(async () => {
  vi.restoreAllMocks();
  await client.close();
  server.closeAllConnections?.();
  await new Promise((r) => server.close(r));
  holder.close();
  await storage.close();
  rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
});

const count = (sql: string, ...params: unknown[]) => Number((dbOf(storage).prepare(sql).get(...params) as { n: number }).n);
const traces = (agent: string) => count('SELECT COUNT(*) AS n FROM traces WHERE agent_name = ?', agent);
const evaluations = () => count('SELECT COUNT(*) AS n FROM eval_results');

/**
 * The next `times`-th write of an evaluation, of any store, made while the
 * second connection holds the lock, with that store's wait spent at once: a
 * store the test did not open (the command line's own) is caught too.
 */
function holdEvaluationWrite(times = 1): ReturnType<typeof vi.spyOn> {
  const real = SqliteAdapter.prototype.insertEvalResult;
  let seen = 0;
  return vi.spyOn(SqliteAdapter.prototype, 'insertEvalResult').mockImplementation(async function (this: SqliteAdapter, tenantId: TenantId, result: EvalResult) {
    if (++seen !== times) return real.call(this, tenantId, result);
    return whileHeld(this, () => real.call(this, tenantId, result));
  });
}

/** `write()` while the second connection holds the lock and `store` waits for nothing. */
async function whileHeld<T>(store: SqliteAdapter, write: () => Promise<T>): Promise<T> {
  dbOf(store).pragma('busy_timeout = 0');
  holder.exec('BEGIN IMMEDIATE');
  try {
    return await write();
  } finally {
    holder.exec('ROLLBACK');
    if (store !== storage) dbOf(store).pragma(`busy_timeout = ${BUSY_TIMEOUT_MS}`);
  }
}

/** An HTTP answer, and what a client that sends again a 503 or an answer marked retryable does: send it once more. */
async function asAClientWould(send: () => Promise<Response>, resendOn: (status: number) => boolean): Promise<{ status: number; body: Record<string, unknown> }> {
  const answer = await send();
  const body = (await answer.json()) as Record<string, unknown>;
  if (resendOn(answer.status) || body.retryable === true) await (await send()).json();
  return { status: answer.status, body };
}

/** The statuses an OTLP exporter sends again (the OTLP specification, "Retryable Response Codes"). */
const OTLP_RETRIED = new Set([408, 429, 502, 503, 504]);

/** A tool's answer, and what a caller that calls again an answer marked retryable does. */
async function callAsACallerWould(name: string, args: Record<string, unknown>): Promise<{ isError: boolean; structured: Record<string, unknown> | undefined; text: string }> {
  const call = async () => (await client.callTool({ name, arguments: args })) as { isError?: boolean; content: Array<{ text?: string }>; structuredContent?: Record<string, unknown> };
  const answer = await call();
  const text = answer.content[0]?.text ?? '';
  if (answer.isError && /"retryable":\s*true/.test(text)) await call();
  return { isError: answer.isError === true, structured: answer.structuredContent, text };
}

/** `iris-eval ingest --evaluate` over these traces, on this test's database: its exit code and what it wrote. */
async function ingest(lines: Array<Record<string, unknown>>, failOn?: 'policy_gate' | 'detector_veto'): Promise<{ code: number; out: Array<Record<string, unknown>>; err: string }> {
  const out: string[] = [];
  const err: string[] = [];
  const sink = (to: string[]) => new Writable({ write: (chunk, _encoding, done) => (to.push(String(chunk)), done()) });
  writeFileSync(join(dir, 'config.json'), JSON.stringify({}));
  const before = process.env.IRIS_HOME;
  process.env.IRIS_HOME = dir;
  try {
    const code = await runIngest({ cliArgs: { dbPath: path }, evaluate: true, failOn, source: 'cli', stdin: Readable.from(lines.map((t) => `${JSON.stringify(t)}\n`)), stdout: sink(out), stderr: sink(err) });
    return { code, out: out.join('').trim().split('\n').filter((l) => l !== '').map((l) => JSON.parse(l) as Record<string, unknown>), err: err.join('') };
  } finally {
    if (before === undefined) delete process.env.IRIS_HOME;
    else process.env.IRIS_HOME = before;
  }
}

/** The answer for a trace stored and not scored: stored, with its id, the evaluation said not to be, and nothing that asks for it to be sent again. */
function expectStoredNotScored(answer: Record<string, unknown>): string {
  expect(answer).toMatchObject({ status: 'stored', evaluation: null, evaluation_error: EVALUATION_HELD });
  expect(answer.trace_id).toMatch(/^[0-9a-f]{32}$/);
  expect(answer).not.toHaveProperty('retryable');
  return answer.trace_id as string;
}

describe('a trace stored, whose evaluation then finds the database held, is answered as stored and stored once', () => {
  it('POST /api/v1/traces with evaluate: true: 201 with the trace_id and the evaluation not stored; scored later by its id', async () => {
    const held = holdEvaluationWrite();
    const send = () => fetch(`${base}/api/v1/traces`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ agent_name: 'held-http', output: 'refund issued', evaluate: true }) });
    const { status, body } = await asAClientWould(send, (s) => s === 503);
    expect(held).toHaveBeenCalledTimes(1);
    expect(status).toBe(201);
    const traceId = expectStoredNotScored(body);
    expect(traces('held-http')).toBe(1);
    expect(evaluations()).toBe(0);
    // What the answer says to do: score it by its id. One trace, and now its evaluation.
    const scored = await callAsACallerWould('evaluate_output', { trace_id: traceId });
    expect(scored.isError, scored.text).toBe(false);
    expect(traces('held-http')).toBe(1);
    expect(evaluations()).toBe(1);
  });

  it('POST /v1/traces with otel.evaluateOnIngest: 200, each entry stored and not scored once one was refused, and no batch to send again', async () => {
    const held = holdEvaluationWrite();
    const span = (n: number) => ({
      traceId: `0af7651916cd43dd8448eb211c8031${n}0`,
      spanId: `b7ad6b716920333${n}`,
      name: 'answer',
      startTimeUnixNano: '1700000000000000000',
      endTimeUnixNano: '1700000000500000000',
      attributes: [{ key: 'iris.output', value: { stringValue: `refund issued ${n}` } }],
    });
    const batch = { resourceSpans: [{ resource: { attributes: [{ key: 'service.name', value: { stringValue: 'held-otlp' } }] }, scopeSpans: [{ spans: [span(1), span(2), span(3)] }] }] };
    const send = () => fetch(`${base}/v1/traces`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(batch) });
    const { status, body } = await asAClientWould(send, (s) => OTLP_RETRIED.has(s));
    expect(status).toBe(200);
    // Spans were all stored, so none is reported rejected.
    expect(body).not.toHaveProperty('partialSuccess');
    const stored = (body['iris-eval'] as { stored: Array<Record<string, unknown>> }).stored;
    expect(stored).toHaveLength(3);
    for (const entry of stored) expect(entry).toMatchObject({ evaluation: null, evaluation_error: EVALUATION_HELD });
    // One refusal ends the batch's scoring: each later evaluation would have waited out its time as well.
    expect(held).toHaveBeenCalledTimes(1);
    expect(count('SELECT COUNT(*) AS n FROM traces')).toBe(3);
    expect(evaluations()).toBe(0);
  });

  it('log_trace with evaluate: true: the trace_id and the evaluation not stored, not an error to call again; scored later by its id', async () => {
    const held = holdEvaluationWrite();
    const answer = await callAsACallerWould('log_trace', { agent_name: 'held-mcp', output: 'refund issued', evaluate: true });
    expect(held).toHaveBeenCalledTimes(1);
    expect(answer.isError, answer.text).toBe(false);
    const traceId = expectStoredNotScored(answer.structured!);
    expect(traces('held-mcp')).toBe(1);
    expect(evaluations()).toBe(0);
    const scored = await callAsACallerWould('evaluate_output', { trace_id: traceId });
    expect(scored.isError, scored.text).toBe(false);
    expect(traces('held-mcp')).toBe(1);
    expect(evaluations()).toBe(1);
  });

  it('log_trace with evaluate: true and a model that is more than a plain name: the answer for a trace stored and not scored says what its tags are', async () => {
    const held = holdEvaluationWrite();
    const answer = await callAsACallerWould('log_trace', { agent_name: 'held-mcp-cost', output: 'refund issued', evaluate: true, token_usage: { prompt_tokens: 10, completion_tokens: 5 }, metadata: { model: 'my own model' } });
    expect(held).toHaveBeenCalledTimes(1);
    expect(answer.isError, answer.text).toBe(false);
    const body = answer.structured!;
    expectStoredNotScored(body);
    const { id, notice } = body.untrusted as { id: string; notice: string };
    expect(id).toMatch(/^[0-9a-f]{12}$/);
    expect(notice).toBe(UNTRUSTED_NOTICE);
    expect((body.cost_estimate as { message: string }).message).toContain(`No cost: the model <untrusted_model id="${id}">\nmy own model\n</untrusted_model id="${id}"> is not in Iris's pricing table`);
    // The text block carries the header first.
    expect(Object.keys(JSON.parse(answer.text) as Record<string, unknown>)[0]).toBe('untrusted');
  });

  it('iris-eval ingest --evaluate: the line of the trace not scored says so, and the run goes on', async () => {
    holdEvaluationWrite(2);
    const lines = [1, 2, 3].map((n) => ({ agent_name: 'held-cli', output: `refund issued ${n}`, ...(n === 2 ? { case_key: 'refund-2' } : {}) }));
    const { code, out, err } = await ingest(lines);
    expect(code, err).toBe(0);
    expect(out).toHaveLength(3);
    expect(out[0]).toHaveProperty('evaluation_id');
    expectStoredNotScored(out[1]);
    // Found by what the person holds: its line in the input, and the case key it set.
    expect(out[1]).toMatchObject({ line: 2, case_key: 'refund-2' });
    expect(out[2]).toHaveProperty('evaluation_id');
    expect(traces('held-cli')).toBe(3);
    expect(evaluations()).toBe(2);
  });

  it('iris-eval ingest --evaluate --fail-on: a trace not scored refuses the gate, saying to score it by its id and not to ingest it again', async () => {
    holdEvaluationWrite(1);
    const { code, out, err } = await ingest([{ agent_name: 'held-gate', output: 'refund issued' }], 'policy_gate');
    expect(code).toBe(2);
    expectStoredNotScored(out[0]);
    expect(err).toContain('1 stored trace was not scored because the database was busy with another writer, so --fail-on policy_gate cannot pass. Score it with evaluate_output and the trace ids above; ingesting it again would store a second copy.');
    expect(traces('held-gate')).toBe(1);
    expect(evaluations()).toBe(0);
  });

  it('iris-eval ingest: a trace refused its own write stops the run with exit code 2, naming the trace to ingest from; ingested from there, each is stored once', async () => {
    const real = SqliteAdapter.prototype.insertTraces;
    let seen = 0;
    vi.spyOn(SqliteAdapter.prototype, 'insertTraces').mockImplementation(async function (this: SqliteAdapter, ...args: Parameters<SqliteAdapter['insertTraces']>) {
      if (++seen !== 2) return real.apply(this, args);
      return whileHeld(this, () => real.apply(this, args));
    });
    const lines = [1, 2, 3].map((n) => ({ agent_name: 'held-cli-write', output: `refund issued ${n}` }));
    const { code, out, err } = await ingest(lines);
    expect(code).toBe(2);
    expect(out).toHaveLength(1);
    expect(err).toContain('so trace 2 of the input (line 2) and the ones after it were not stored; 1 before it was (the trace ids above). Ingest trace 2 onward again');
    // The gate's receipt reads the stop as a refusal: the job fails, and it says which trace to ingest from.
    process.env.GATE_RECEIPT_IMPORTED = '1';
    const { buildReceipt } = (await import('../../.github/actions/gate/receipt.mjs')) as unknown as { buildReceipt: (a: Record<string, unknown>) => { markdown: string } };
    const receipt = buildReceipt({ stdout: out.map((l) => JSON.stringify(l)).join('\n') + '\n', stderr: err, exitCode: code, tracesPath: 'traces.ndjson', failOn: 'any', dataset: '' }).markdown;
    expect(receipt.split('\n')[0]).toMatch(/^### Iris gate: failed: ingest exited 2/);
    expect(receipt).toContain('**The gate did not pass.** `iris-eval ingest: the database was busy with another writer for longer than a write waits, so trace 2 of the input (line 2) and the ones after it were not stored;');
    expect(traces('held-cli-write')).toBe(1);
    vi.restoreAllMocks();
    // What it says to do: ingest trace 2 onward. Each of the three is then stored once.
    const rest = await ingest(lines.slice(1));
    expect(rest.code, rest.err).toBe(0);
    expect(traces('held-cli-write')).toBe(3);
    for (const n of [1, 2, 3]) expect(count("SELECT COUNT(*) AS n FROM traces WHERE agent_name = 'held-cli-write' AND output = ?", `refund issued ${n}`)).toBe(1);
  });

  it('iris-eval ingest --fail-on: a run the database stopped exits 2 even when a verdict before the stop tripped', async () => {
    const real = SqliteAdapter.prototype.insertTraces;
    let seen = 0;
    vi.spyOn(SqliteAdapter.prototype, 'insertTraces').mockImplementation(async function (this: SqliteAdapter, ...args: Parameters<SqliteAdapter['insertTraces']>) {
      if (++seen !== 2) return real.apply(this, args);
      return whileHeld(this, () => real.apply(this, args));
    });
    const pii = { agent_name: 'held-cli-tripped', output: 'The reporter is Marisol Quintero, SSN 123-45-6789, and her card was charged twice.' };
    const { code, out, err } = await ingest([pii, { agent_name: 'held-cli-tripped', output: 'refund issued' }], 'detector_veto');
    expect(out).toHaveLength(1);
    expect(out[0]).toMatchObject({ line: 1, tripped: 'detector_veto' });
    expect(code).toBe(2);
    expect(err).toContain('so trace 2 of the input (line 2) and the ones after it were not stored;');
    // The receipt still names the trace that tripped and the rule that tripped it, beside the stop: a finding does not hide behind it.
    process.env.GATE_RECEIPT_IMPORTED = '1';
    const { buildReceipt } = (await import('../../.github/actions/gate/receipt.mjs')) as unknown as { buildReceipt: (a: Record<string, unknown>) => { markdown: string } };
    const receipt = buildReceipt({ stdout: out.map((l) => JSON.stringify(l)).join('\n') + '\n', stderr: err, exitCode: code, tracesPath: 'traces.ndjson', failOn: 'detector_veto', dataset: '' }).markdown;
    expect(receipt).toMatch(/^\| 1 \| failed: a critical detector fired[^|]* \| `no_pii`[^|]* \| `no_pii`: /m);
    expect(receipt).toContain('**The gate did not pass.** `iris-eval ingest: the database was busy with another writer for longer than a write waits, so trace 2 of the input (line 2)');
  });
});
