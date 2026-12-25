/*
 * A store on Node's built-in node:sqlite, in a process of its own, for a
 * test that needs a second process on one file: an operation per IPC
 * message, answered with its result or its error, and the store's log
 * lines on request. Opens nothing but the file the first message names.
 *
 * `start` can name another driver and the adapter's fts5 override (a
 * store told its SQLite has no FTS5, where the test's SQLite has it), and
 * a pause before each of the store's background write steps
 * (`stepDelayMs`), so a test can act between two steps.
 *
 *   fork('no-fts5-store.ts', { execArgv: ['--import', 'tsx'] })
 */
import { SqliteAdapter } from '../../src/storage/sqlite-adapter.js';
import { LOCAL_TENANT } from '../../src/types/tenant.js';
import type { Span, Trace } from '../../src/types/trace.js';

type Message = {
  id: number;
  op: 'start' | 'insertTrace' | 'insertSpan' | 'updateMetadata' | 'deleteTrace' | 'sweep' | 'purge' | 'purgeEveryTenant' | 'search' | 'idle' | 'log' | 'close';
  path?: string;
  driver?: 'node' | 'native';
  fts5?: boolean;
  stepDelayMs?: number;
  trace?: Trace;
  span?: Span;
  traceId?: string;
  metadata?: Record<string, unknown>;
  search?: string;
  days?: number;
};

let store: SqliteAdapter | undefined;
const log: Array<[string, string]> = [];

async function run(m: Message): Promise<unknown> {
  if (m.op === 'start') {
    store = new SqliteAdapter(m.path as string, { driver: m.driver ?? 'node', ...(m.fts5 === undefined ? {} : { fts5: m.fts5 }), backup: false, searchWorker: false, log: (level, line) => log.push([level, line]) });
    if (m.stepDelayMs) {
      const paced = store as unknown as { beforeWriteStep: () => Promise<void> };
      const step = paced.beforeWriteStep.bind(store);
      paced.beforeWriteStep = async () => {
        await new Promise((r) => setTimeout(r, m.stepDelayMs));
        return step();
      };
    }
    await store.initialize();
    return store.whenSearchIndexReady();
  }
  const s = store as SqliteAdapter;
  if (m.op === 'insertTrace') return s.insertTrace(LOCAL_TENANT, m.trace as Trace);
  if (m.op === 'insertSpan') return s.insertSpan(LOCAL_TENANT, m.span as Span);
  if (m.op === 'updateMetadata') return s.updateTraceMetadata(LOCAL_TENANT, m.traceId as string, m.metadata ?? {});
  if (m.op === 'deleteTrace') return s.deleteTrace(LOCAL_TENANT, m.traceId as string);
  if (m.op === 'sweep') return s.deleteTracesOlderThan(LOCAL_TENANT, m.days ?? 0);
  if (m.op === 'purge') return s.purge(LOCAL_TENANT);
  if (m.op === 'purgeEveryTenant') return s.purgeEveryTenant();
  if (m.op === 'search') {
    const found = await s.queryTraces(LOCAL_TENANT, { search: m.search as string, limit: 1_000 });
    return { traces: found.traces.map((t) => t.trace_id), index: found.search?.index };
  }
  if (m.op === 'idle') return s.whenIdle();
  if (m.op === 'log') return log;
  await s.close();
  store = undefined;
  return null;
}

process.on('message', (m: Message) => {
  run(m).then(
    (result) => process.send?.({ id: m.id, ok: true, result: result ?? null }),
    (err: unknown) => process.send?.({ id: m.id, ok: false, error: err instanceof Error ? err.message : String(err) }),
  ).finally(() => {
    if (m.op === 'close') process.disconnect?.();
  });
});
