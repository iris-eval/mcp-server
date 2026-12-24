/*
 * A storage adapter written against 0.24.0's IStorageAdapter still
 * typechecks, and so does code written then that reads one. The interface
 * is reachable by an embedder (package.json exports ./dist/*), so a trace
 * held back for nesting too deep to read back (src/storage/stored-depth.ts)
 * is reported in fields added beside the rows: TraceQueryResult.held_back
 * and TraceExportOptions.onHeldBack. No row type changed.
 *
 * The members that change touched are written below with the types 0.24.0
 * gave them, spelled out rather than imported. The interface's other
 * members did not change and are left out of the object. The check is
 * `npm run typecheck:tests`; the test also runs the code, against the
 * object and against the SQLite store.
 *
 * purgeEveryTenant, what --purge calls, was added beside purge(tenantId)
 * and is optional: an adapter written against 0.24.0 has none, and is
 * still an IStorageAdapter.
 */
import { afterEach, describe, expect, it } from 'vitest';
import type { IStorageAdapter, SearchedTrace, TraceQueryOptions, TraceRecord, TraceSearchInfo } from '../../../src/types/query.js';
import type { Trace } from '../../../src/types/trace.js';
import { LOCAL_TENANT, type TenantId } from '../../../src/types/tenant.js';
import { SqliteAdapter } from '../../../src/storage/sqlite-adapter.js';

/** 0.24.0's TraceQueryResult. */
interface QueryResultAsIn0240 {
  traces: SearchedTrace[];
  total: number;
  limit: number;
  offset: number;
  search?: TraceSearchInfo;
}

/** 0.24.0's TraceExportOptions. */
type ExportOptionsAsIn0240 = Omit<TraceQueryOptions, 'limit' | 'offset'>;

/** The members an adapter written against 0.24.0 has, as it typed them. */
interface WrittenAgainst0240 {
  getTrace(tenantId: TenantId, traceId: string): Promise<Trace | null>;
  queryTraces(tenantId: TenantId, options: TraceQueryOptions): Promise<QueryResultAsIn0240>;
  exportTraces(tenantId: TenantId, options: ExportOptionsAsIn0240, batchSize?: number): AsyncGenerator<TraceRecord[]>;
}

const stored: Trace = { trace_id: 'a'.repeat(32), agent_name: 'embedded-agent', output: 'The refund was applied.', timestamp: '2026-12-01T00:00:00.000Z' };

const written: WrittenAgainst0240 = {
  async getTrace(_tenantId, traceId) {
    return traceId === stored.trace_id ? stored : null;
  },
  async queryTraces(_tenantId, options) {
    return { traces: [stored], total: 1, limit: options.limit ?? 50, offset: options.offset ?? 0 };
  },
  async *exportTraces() {
    yield [{ trace: stored, spans: [], evals: [] }];
  },
};

// The adapter as an embedder hands it over. The members left out did not change, so they are not what this checks.
const adapter: IStorageAdapter = { ...({} as Omit<IStorageAdapter, keyof WrittenAgainst0240>), ...written };

/** Code written against 0.24.0 that reads a store: every trace id it is given, by each read. */
async function idsAsIn0240(storage: IStorageAdapter, tenantId: TenantId): Promise<string[]> {
  const ids: string[] = [];
  const one: Trace | null = await storage.getTrace(tenantId, stored.trace_id);
  if (one) ids.push(one.trace_id);
  const page: QueryResultAsIn0240 = await storage.queryTraces(tenantId, { limit: 10 });
  for (const t of page.traces) ids.push(t.trace_id);
  const options: ExportOptionsAsIn0240 = { sort_order: 'desc' };
  for await (const batch of storage.exportTraces(tenantId, options)) {
    const records: TraceRecord[] = batch;
    for (const record of records) ids.push(record.trace.trace_id);
  }
  return ids;
}

const cleanup: Array<() => Promise<void>> = [];
afterEach(async () => {
  for (const fn of cleanup.splice(0)) await fn();
});

describe('a storage adapter written against 0.24.0', () => {
  it('is an IStorageAdapter, and code written then reads it as before', async () => {
    expect(await idsAsIn0240(adapter, LOCAL_TENANT)).toEqual([stored.trace_id, stored.trace_id, stored.trace_id]);
  });

  it('needs no purgeEveryTenant, and the SQLite store has one beside its per-tenant purge', async () => {
    // Compiles while purgeEveryTenant is optional, and stops compiling once it is not.
    const without: Omit<IStorageAdapter, 'purgeEveryTenant'> = adapter;
    const stillAnAdapter: IStorageAdapter = without;
    expect(stillAnAdapter.purgeEveryTenant).toBeUndefined();

    const storage = new SqliteAdapter(':memory:');
    await storage.initialize();
    cleanup.push(() => storage.close());
    await storage.insertTrace(LOCAL_TENANT, stored);
    const purge: (tenantId: TenantId) => Promise<{ traces: number; evalResults: number }> = storage.purge.bind(storage);
    expect(await purge(LOCAL_TENANT)).toEqual({ traces: 1, evalResults: 0 });
    expect(typeof storage.purgeEveryTenant).toBe('function');
  });

  it('code written then reads the SQLite store as before', async () => {
    const storage = new SqliteAdapter(':memory:');
    await storage.initialize();
    cleanup.push(() => storage.close());
    await storage.insertTrace(LOCAL_TENANT, stored);
    expect(await idsAsIn0240(storage, LOCAL_TENANT)).toEqual([stored.trace_id, stored.trace_id, stored.trace_id]);
  });
});
