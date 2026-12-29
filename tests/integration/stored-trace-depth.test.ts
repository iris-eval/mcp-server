/*
 * A stored trace nested deeper than the store reads back (src/storage/stored-depth.ts).
 *
 * Before 0.22.0 no door limited how deep a trace nests, and an embedder's
 * own insertTrace still had none, so a stored row can nest deeper than
 * JSON.stringify writes out on the thread that reads it later: on CI's
 * Windows runner a test's thread wrote out 1,730 levels with Node 22 (run
 * 51375629526). Each path that writes a stored trace out is asked here for
 * rows put into the table as text, the way such a row is left: one 30,000
 * levels deep, one at the limit, which every path returns, and one just past
 * it. A list returns every other trace and names the one it held back; a read
 * of that one trace answers why, by name.
 */
import { afterEach, describe, expect, it } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Server } from 'node:http';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { ErrorCode, McpError } from '@modelcontextprotocol/sdk/types.js';
import { SqliteAdapter } from '../../src/storage/sqlite-adapter.js';
import { STORED_DEPTH_LIMIT, StoredValueTooDeepError } from '../../src/storage/stored-depth.js';
import { createDashboardServer } from '../../src/dashboard/server.js';
import { createIrisServer } from '../../src/server.js';
import { createCustomRuleStore } from '../../src/custom-rule-store.js';
import { defaultConfig } from '../../src/config/defaults.js';
import { EvalEngine } from '../../src/eval/engine.js';
import { LOCAL_TENANT } from '../../src/types/tenant.js';
import type { Trace } from '../../src/types/trace.js';
import { MAX_EVALUATED_DEPTH, nestingDepth } from '../../src/utils/element-count.js';
import { fenceValue, newFence } from '../../src/tools/untrusted.js';

const cleanup: Array<() => Promise<void> | void> = [];
afterEach(async () => {
  for (const fn of cleanup.splice(0).reverse()) await fn();
});

const LIMIT = STORED_DEPTH_LIMIT;
/** Past every JSON.stringify ceiling measured, on every runner and thread. */
const FAR = 30_000;
/** JSON text `levels` objects deep, each under the key "a" of the one above, around a string. */
const nestedText = (levels: number): string => `${'{"a":'.repeat(levels)}"refund note"${'}'.repeat(levels)}`;
const nested = (levels: number): unknown => JSON.parse(nestedText(levels));

const ID = {
  ordinary: 'a'.repeat(32),
  atLimit: 'b'.repeat(32),
  pastLimit: 'c'.repeat(32),
  far: 'd'.repeat(32),
  /** Its own columns are ordinary; one of its spans is nested FAR deep. */
  farSpan: 'e'.repeat(32),
};
/** What a list returns, newest first, and what it holds back. */
const RETURNED = [ID.ordinary, ID.atLimit, ID.farSpan];
const HELD = [ID.pastLimit, ID.far];
const TOO_DEEP = `nested more than ${LIMIT} levels deep, deeper than the store reads a trace back`;

const BASE = Date.now() - 60_000;
const at = (n: number): string => new Date(BASE + n * 1_000).toISOString();
const trace = (trace_id: string, n: number, extra: Partial<Trace> = {}): Trace => ({
  trace_id,
  agent_name: 'old-agent',
  output: 'The refund was applied.',
  metadata: { note: 'shallow' },
  run_id: 'before-the-limit',
  timestamp: at(n),
  ...extra,
});

type Raw = { prepare(sql: string): { run(...a: unknown[]): unknown; get(...a: unknown[]): unknown } };
const rawOf = (storage: SqliteAdapter): Raw => (storage as unknown as { db: Raw }).db;

/** Five traces stored as usual, then the deep ones' columns put in as text, as an earlier version left them. */
async function store(): Promise<SqliteAdapter> {
  const storage = new SqliteAdapter(':memory:');
  await storage.initialize();
  cleanup.push(() => storage.close());
  // Newest first: ordinary, past-limit, at-limit, far, far-span, so a trace held back sits between two that are returned.
  await storage.insertTrace(LOCAL_TENANT, trace(ID.ordinary, 5));
  await storage.insertTrace(LOCAL_TENANT, trace(ID.pastLimit, 4));
  await storage.insertTrace(LOCAL_TENANT, trace(ID.atLimit, 3));
  await storage.insertTrace(LOCAL_TENANT, trace(ID.far, 2));
  await storage.insertTrace(
    LOCAL_TENANT,
    trace(ID.farSpan, 1, { spans: [{ span_id: 'f'.repeat(16), trace_id: ID.farSpan, name: 'apply_patch', kind: 'TOOL', status_code: 'OK', start_time: at(1), attributes: { 'tool.name': 'apply_patch' } }] }),
  );
  const db = rawOf(storage);
  const put = db.prepare('UPDATE traces SET metadata = ? WHERE trace_id = ?');
  put.run(nestedText(LIMIT), ID.atLimit);
  put.run(nestedText(LIMIT + 1), ID.pastLimit);
  put.run(nestedText(FAR), ID.far);
  db.prepare('UPDATE spans SET attributes = ? WHERE trace_id = ?').run(`{"tool.input":${nestedText(FAR - 1)}}`, ID.farSpan);
  await storage.whenSearchIndexReady();
  return storage;
}

const storedMetadata = (storage: SqliteAdapter, id: string): string => (rawOf(storage).prepare('SELECT metadata FROM traces WHERE trace_id = ?').get(id) as { metadata: string }).metadata;

async function mcp(storage: SqliteAdapter): Promise<Client> {
  const dir = mkdtempSync(join(tmpdir(), 'iris-stored-depth-'));
  const rules = createCustomRuleStore({ pathFor: () => join(dir, 'rules.json'), auditPath: join(dir, 'audit.log') });
  const { mcpServer } = createIrisServer(defaultConfig, storage, rules, { warn: () => {} });
  const [clientSide, serverSide] = InMemoryTransport.createLinkedPair();
  await mcpServer.connect(serverSide);
  const client = new Client({ name: 'stored-trace-depth', version: '0.1.0' });
  await client.connect(clientSide);
  // Listed first, as a client does: from here the SDK checks each result's structured content against the tool's output schema.
  await client.listTools();
  cleanup.push(async () => {
    await client.close();
    rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
  });
  return client;
}

type ToolResult = { isError?: boolean; content: Array<{ type: string; text?: string }>; structuredContent?: Record<string, unknown> };
const bodyOf = (r: ToolResult): Record<string, any> => JSON.parse(r.content.find((c) => c.type === 'text')?.text ?? '{}') as Record<string, any>;

async function dashboard(storage: SqliteAdapter): Promise<string> {
  const quiet = { debug() {}, info() {}, warn() {}, error() {} };
  const dir = mkdtempSync(join(tmpdir(), 'iris-stored-depth-'));
  const customRuleStore = createCustomRuleStore({ pathFor: () => join(dir, 'rules.json'), auditPath: join(dir, 'audit.log') });
  const config = { ...defaultConfig, dashboard: { ...defaultConfig.dashboard, port: 0 } };
  const server: Server = createDashboardServer(storage, config, quiet, { evalEngine: new EvalEngine(), customRuleStore }).start();
  await new Promise((done) => server.once('listening', done));
  cleanup.push(async () => {
    server.closeAllConnections?.();
    await new Promise<void>((done) => server.close(() => done()));
    rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
  });
  return `http://127.0.0.1:${(server.address() as { port: number }).port}/api/v1`;
}

/** A list's answer: the ids it returned in order, the ids it held back, and the at-limit trace's metadata as it came. */
function listed(body: Record<string, any>): { returned: string[]; held: string[]; reasons: string[]; atLimit: unknown } {
  const traces = body.traces as Array<{ trace_id: string; metadata?: unknown }>;
  const held = (body.held_back ?? []) as Array<{ trace_id: string; agent_name: string; timestamp: string; reason: string }>;
  return { returned: traces.map((t) => t.trace_id), held: held.map((h) => h.trace_id), reasons: held.map((h) => h.reason), atLimit: traces.find((t) => t.trace_id === ID.atLimit)?.metadata };
}

describe('the store writes no value nested deeper than it reads back', () => {
  it('reads back twice the deepest value a door lets in: 1,024 levels', () => {
    // 512 is the most security.maxInputDepth can be set to; 1,024 is well under the lowest write-out ceiling measured, 1,730 levels.
    expect(MAX_EVALUATED_DEPTH).toBe(512);
    expect(STORED_DEPTH_LIMIT).toBe(1_024);
  });

  it('the fence on stored text walks a value of any depth and fences the text at the bottom', () => {
    const fence = newFence();
    const fenced = fenceValue(fence, 'metadata', nested(FAR));
    expect(nestingDepth(fenced, Infinity)).toBe(FAR);
    let leaf: unknown = fenced;
    for (let level = 0; level < FAR; level += 1) leaf = (leaf as { a: unknown }).a;
    expect(fence.used).toBe(true);
    expect(leaf).not.toBe('refund note');
    expect(leaf).toContain('refund note');
  });

  it("refuses an embedder's trace nested past the limit, by name, and stores nothing of it", async () => {
    const storage = new SqliteAdapter(':memory:');
    await storage.initialize();
    cleanup.push(() => storage.close());
    for (const levels of [FAR, LIMIT + 1]) {
      const refused = await storage.insertTrace(LOCAL_TENANT, trace(`deep-${levels}`, 1, { metadata: { note: nested(levels - 1) } })).then(
        () => undefined,
        (err: unknown) => err,
      );
      expect(refused, `${levels} levels`).toBeInstanceOf(StoredValueTooDeepError);
      expect((refused as StoredValueTooDeepError).message).toBe(
        `Trace deep-${levels} nests more than ${LIMIT} levels deep, the deepest the store keeps, so nothing was stored for it. Send the nested value flatter, or as text.`,
      );
      expect((refused as StoredValueTooDeepError).status).toBe(422);
    }
    // A span nested past it refuses the whole trace: the trace's own row is not kept either.
    const span = { span_id: '1'.repeat(16), trace_id: 'deep-span', name: 'apply_patch', kind: 'TOOL' as const, status_code: 'OK' as const, start_time: at(1), attributes: { 'tool.input': nested(FAR) } };
    await expect(storage.insertTrace(LOCAL_TENANT, trace('deep-span', 1, { spans: [span] }))).rejects.toBeInstanceOf(StoredValueTooDeepError);
    expect((await storage.queryTraces(LOCAL_TENANT, {})).total).toBe(0);

    // At the limit it is stored, and read back whole.
    await storage.insertTrace(LOCAL_TENANT, trace('at-the-limit', 1, { metadata: { note: nested(LIMIT - 1) } }));
    const back = await storage.getTrace(LOCAL_TENANT, 'at-the-limit');
    expect(nestingDepth(back?.metadata, Infinity)).toBe(LIMIT);
  });

  it('updateTraceMetadata refuses stored metadata nested past the limit and writes nothing; at the limit it writes', async () => {
    const storage = await store();
    const patch = { trace_context: { traceparent: '00-0af7651916cd43dd8448eb211c80319c-b7ad6b7169203331-01' } };
    for (const id of [ID.far, ID.pastLimit]) {
      const before = storedMetadata(storage, id);
      const refused = await storage.updateTraceMetadata(LOCAL_TENANT, id, patch).then(
        () => undefined,
        (err: unknown) => err,
      );
      expect(refused, id).toBeInstanceOf(StoredValueTooDeepError);
      expect((refused as Error).message).toContain(TOO_DEEP);
      expect(storedMetadata(storage, id), id).toBe(before);
    }
    expect(await storage.updateTraceMetadata(LOCAL_TENANT, ID.atLimit, patch)).toBe(true);
    const written = JSON.parse(storedMetadata(storage, ID.atLimit)) as Record<string, unknown>;
    expect(written.trace_context).toEqual(patch.trace_context);
    expect(nestingDepth(written, Infinity)).toBe(LIMIT);
  });

  it('exportTraces yields the traces it reads back, as before, and reports each one held back to onHeldBack in its place', async () => {
    const storage = await store();
    const seen: string[] = [];
    for await (const batch of storage.exportTraces(LOCAL_TENANT, { onHeldBack: (held) => seen.push(`held back ${held.trace_id} (${held.agent_name})`) }, 2)) {
      for (const record of batch) seen.push(record.trace.trace_id);
    }
    expect(seen).toEqual([ID.ordinary, `held back ${ID.pastLimit} (old-agent)`, ID.atLimit, `held back ${ID.far} (old-agent)`, `held back ${ID.farSpan} (old-agent)`]);

    // Without onHeldBack, the same batches: the traces held back are left out.
    const ids: string[] = [];
    for await (const batch of storage.exportTraces(LOCAL_TENANT, {})) for (const record of batch) ids.push(record.trace.trace_id);
    expect(ids).toEqual([ID.ordinary, ID.atLimit]);
  });
});

describe('over MCP', () => {
  it('get_traces returns every other trace and names the ones held back', async () => {
    const client = await mcp(await store());
    const result = (await client.callTool({ name: 'get_traces', arguments: {} })) as ToolResult;
    expect(result.isError ?? false, JSON.stringify(result).slice(0, 400)).toBe(false);
    const body = bodyOf(result);
    const page = listed(body);
    expect(page.returned).toEqual(RETURNED);
    expect(page.held).toEqual(HELD);
    for (const reason of page.reasons) expect(reason).toContain(TOO_DEEP);
    // The reason is a sentence Iris says as the list is read, and the id it names is a plain name: it reads as it was said, with no tag around it.
    expect(page.reasons).toEqual(
      HELD.map(
        (id) =>
          `Trace ${id} holds a value nested more than ${LIMIT} levels deep, deeper than the store reads a trace back, so it was not read. Every other trace reads as before. It can be deleted, and logged again with the nested value flatter, or as text.`,
      ),
    );
    expect(body.total).toBe(5);
    expect(nestingDepth(page.atLimit, Infinity)).toBe(LIMIT);
    expect(listed(result.structuredContent!).held).toEqual(HELD);
  });

  it('a search returns every other match, with its snippet, and names the ones held back', async () => {
    const client = await mcp(await store());
    const result = (await client.callTool({ name: 'get_traces', arguments: { q: 'refund' } })) as ToolResult;
    expect(result.isError ?? false, JSON.stringify(result).slice(0, 400)).toBe(false);
    const body = bodyOf(result);
    const page = listed(body);
    expect(new Set(page.returned)).toEqual(new Set(RETURNED));
    expect(new Set(page.held)).toEqual(new Set(HELD));
    for (const t of body.traces as Array<{ trace_id: string; match?: { snippet?: string } }>) expect(t.match?.snippet, t.trace_id).toContain('refund');
  });

  it('iris://traces/{trace_id} answers a trace held back with why, without the address where it is longer than a name, and the one at the limit whole', async () => {
    const storage = await store();
    const client = await mcp(storage);
    for (const id of [...HELD, ID.farSpan]) {
      const refused = await client.readResource({ uri: `iris://traces/${id}` }).then(
        () => undefined,
        (err: unknown) => err,
      );
      expect(refused, id).toBeInstanceOf(McpError);
      expect((refused as McpError).code, id).toBe(ErrorCode.InvalidParams);
      expect((refused as McpError).message, id).toContain(`Trace ${id} holds a value ${TOO_DEEP}`);
      expect((refused as McpError).data, id).toEqual({ uri: `iris://traces/${id}`, limit: LIMIT });
    }
    // A trace whose id is longer than a plain name: the refusal tells it as "at that address", and carries no copy of the address.
    const long = 'd'.repeat(70);
    await storage.insertTrace(LOCAL_TENANT, trace(long, 0));
    rawOf(storage).prepare('UPDATE traces SET metadata = ? WHERE trace_id = ?').run(nestedText(LIMIT + 1), long);
    const unnamed = await client.readResource({ uri: `iris://traces/${long}` }).then(
      () => undefined,
      (err: unknown) => err,
    );
    expect(unnamed).toBeInstanceOf(McpError);
    expect((unnamed as McpError).code).toBe(ErrorCode.InvalidParams);
    expect((unnamed as McpError).message).toContain(`Trace at that address holds a value ${TOO_DEEP}`);
    expect((unnamed as McpError).message).not.toContain(long);
    expect((unnamed as McpError).data).toEqual({ limit: LIMIT });
    const whole = await client.readResource({ uri: `iris://traces/${ID.atLimit}` });
    const read = JSON.parse((whole.contents[0] as { text: string }).text) as { trace: { metadata: unknown } };
    expect(nestingDepth(read.trace.metadata, Infinity)).toBe(LIMIT);
    expect((await client.readResource({ uri: `iris://traces/${ID.ordinary}` })).contents).toHaveLength(1);
  });

  it('evaluate_output on a trace held back answers why, naming trace_id; delete_trace removes it', async () => {
    const client = await mcp(await store());
    const result = (await client.callTool({ name: 'evaluate_output', arguments: { trace_id: ID.far } })) as ToolResult;
    expect(result.isError).toBe(true);
    const { error } = bodyOf(result) as { error: { code: string; field: string; message: string; recovery: string[] } };
    expect(error.code).toBe('IRIS_INVALID_ARGUMENT');
    expect(error.field).toBe('trace_id');
    expect(error.message).toContain(TOO_DEEP);
    expect(error.recovery.join(' ')).toContain('delete_trace');

    expect(bodyOf((await client.callTool({ name: 'delete_trace', arguments: { trace_id: ID.far } })) as ToolResult)).toEqual({ deleted: true, trace_id: ID.far });
    const after = bodyOf((await client.callTool({ name: 'get_traces', arguments: {} })) as ToolResult);
    expect(listed(after).held).toEqual([ID.pastLimit]);
    expect(after.total).toBe(4);
  });

  it('evaluate_runs scores the rest of a run and names each trace it could not read', async () => {
    const client = await mcp(await store());
    const result = (await client.callTool({ name: 'evaluate_runs', arguments: { run: 'before-the-limit' } })) as ToolResult;
    expect(result.isError ?? false, JSON.stringify(result).slice(0, 400)).toBe(false);
    const body = bodyOf(result) as { traces: number; evaluated: number; failed: Array<{ trace_id: string; reason: string }> };
    expect(body.traces).toBe(5);
    expect(body.evaluated).toBe(1);
    const reason = `the trace holds a value nested more than ${LIMIT} levels deep, too deep to read back, so no rule read it`;
    expect(body.failed).toEqual(
      expect.arrayContaining([
        { trace_id: ID.pastLimit, reason },
        { trace_id: ID.far, reason },
        { trace_id: ID.farSpan, reason },
        // Read back, and refused by the engine as it was before: deeper than an evaluation reads.
        { trace_id: ID.atLimit, reason: 'the trace nests more than 512 levels deep, so no rule read it' },
      ]),
    );
    expect(body.failed).toHaveLength(4);
  });
});

describe('over the dashboard API', () => {
  it('GET /traces returns every other trace and names the ones held back', async () => {
    const base = await dashboard(await store());
    const res = await fetch(`${base}/traces`);
    expect(res.status).toBe(200);
    const body = (await res.json()) as Record<string, any>;
    const page = listed(body);
    expect(page.returned).toEqual(RETURNED);
    expect(page.held).toEqual(HELD);
    for (const reason of page.reasons) expect(reason).toContain(TOO_DEEP);
    expect(body.total).toBe(5);
    expect(nestingDepth(page.atLimit, Infinity)).toBe(LIMIT);

    const searched = (await (await fetch(`${base}/traces?q=refund`)).json()) as Record<string, any>;
    expect(new Set(listed(searched).returned)).toEqual(new Set(RETURNED));
    expect(new Set(listed(searched).held)).toEqual(new Set(HELD));
  });

  it('GET /traces/:id answers 422 with why for a trace held back, and the one at the limit whole', async () => {
    const base = await dashboard(await store());
    for (const id of [...HELD, ID.farSpan]) {
      const res = await fetch(`${base}/traces/${id}`);
      expect(res.status, id).toBe(422);
      expect(((await res.json()) as { error: string }).error, id).toContain(`Trace ${id} holds a value ${TOO_DEEP}`);
    }
    const whole = await fetch(`${base}/traces/${ID.atLimit}`);
    expect(whole.status).toBe(200);
    expect(nestingDepth(((await whole.json()) as { trace: { metadata: unknown } }).trace.metadata, Infinity)).toBe(LIMIT);
    expect((await fetch(`${base}/traces/${ID.ordinary}`)).status).toBe(200);
  });

  it('GET /traces/export writes every other trace and a note in the place of each one held back, to the end', async () => {
    const base = await dashboard(await store());
    const jsonl = await fetch(`${base}/traces/export?format=jsonl`);
    expect(jsonl.status).toBe(200);
    const lines = (await jsonl.text()).trimEnd().split('\n').map((line) => JSON.parse(line) as Record<string, any>);
    expect(lines.map((r) => r.trace?.trace_id ?? r.held_back?.trace_id)).toEqual([ID.ordinary, ID.pastLimit, ID.atLimit, ID.far, ID.farSpan]);
    expect(lines.map((r) => ('held_back' in r ? 'held back' : 'written'))).toEqual(['written', 'held back', 'written', 'held back', 'held back']);
    for (const r of lines.filter((l) => 'held_back' in l)) {
      expect(r.held_back).toMatchObject({ agent_name: 'old-agent', reason: expect.stringContaining(TOO_DEEP) });
      expect(Object.keys(r)).toEqual(['held_back']);
    }
    expect(nestingDepth(lines[2].trace.metadata, Infinity)).toBe(LIMIT);

    const csv = await fetch(`${base}/traces/export?format=csv`);
    expect(csv.status).toBe(200);
    const rows = (await csv.text()).split('\r\n').filter((row) => row !== '');
    expect(rows).toHaveLength(6);
    const header = rows[0].replace(/^\uFEFF/, '').split(',');
    for (const id of [ID.pastLimit, ID.far, ID.farSpan]) {
      const row = rows.find((r) => r.startsWith(`${id},`));
      expect(row, id).toContain(TOO_DEEP);
      expect(row, id).toContain('old-agent');
    }
    expect(rows.find((r) => r.startsWith(`${ID.atLimit},`))).toContain('{""a"":{""a"":');
    expect(header[header.length - 2]).toBe('metadata');
  });

  it('the rule preview counts a trace held back as one the rule would not judge', async () => {
    const base = await dashboard(await store());
    const res = await fetch(`${base}/rules/custom/preview`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ definition: { type: 'contains_keywords', config: { keywords: ['refund'] } } }) });
    expect(res.status).toBe(200);
    // The two held back; the preview hands a rule no metadata and this rule no spans, so the other three are judged.
    const body = (await res.json()) as { wouldSkipBy: unknown };
    expect(body).toMatchObject({ tracesEvaluated: 5, tracesInWindow: 5, wouldPass: 3, wouldSkip: 2, wouldFail: 0, notJudged: 0 });
    // An evaluation of either is refused: the deployed rule could not judge them.
    expect(body.wouldSkipBy).toEqual({ defeated: 2 });
  });
});
