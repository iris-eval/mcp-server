/*
 * Two processes on one file, one on better-sqlite3, whose SQLite has FTS5,
 * and one on Node's built-in node:sqlite (search-index.ts). node:sqlite has
 * FTS5 from Node 22.16.0; before that (22.13.0 in the CI search-index job)
 * it has none, and the index is one that process cannot keep.
 *
 * The process on node:sqlite is a child: one process runs one SQLite
 * library on a file (driver.ts refuses a second), and the cases here are
 * about what each process's own SQLite can run. Each case runs on both
 * kinds of node:sqlite: where it has no FTS5 it erases the index, and the
 * other process searches the traces by scan; where it has FTS5, both keep
 * the index and search it. A process that ends between two steps of the
 * erasure is run both ways: on node:sqlite, which has no FTS5 or is told it
 * has none (the adapter's fts5 override), and on better-sqlite3 told it has
 * no FTS5.
 */
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { fork, type ChildProcess } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { SqliteAdapter } from '../../../src/storage/sqlite-adapter.js';
import { openDriver, type Driver } from '../../../src/storage/driver.js';
import { LOCAL_TENANT } from '../../../src/types/tenant.js';
import { EMPTY_FTS5_DATA } from '../../../src/storage/search-index.js';
import type { Trace } from '../../../src/types/trace.js';
import { driverHasFts5 } from './fts5-here.js';

/** Whether node:sqlite has FTS5 on this Node (fts5-here.ts): from 22.16.0. better-sqlite3's bundled SQLite has it on every line. */
const NODE_FTS5 = driverHasFts5('node');
const MARK = 'zq7xwforfeitonly5512';
const MARKED = 'a'.repeat(32);
const OTHER = 'b'.repeat(32);
const SPANS = 'c'.repeat(32);
const now = () => new Date().toISOString();
/*
 * A minute old: a sweep with no window (`sweep`, 0 days) deletes a trace
 * whose timestamp is earlier than the sweep's own now, and a trace sent and
 * swept within one millisecond would otherwise be kept.
 */
const trace = (id: string, output: string, spans = false): Trace => ({
  trace_id: id,
  agent_name: 'forfeit-agent',
  output,
  timestamp: new Date(Date.now() - 60_000).toISOString(),
  ...(spans ? { spans: [{ span_id: `s-${id.slice(0, 8)}-${Date.now()}`, trace_id: id, name: 'tool', kind: 'TOOL', status_code: 'OK', start_time: now(), attributes: { result: output } }] } : {}),
});

/** A store in a child process (tests/fixtures/no-fts5-store.ts): one operation per call; a call the child cannot answer, because it ended, is refused. */
function forkStore(dir: string, path: string) {
  const child = fork(fileURLToPath(new URL('../../fixtures/no-fts5-store.ts', import.meta.url)), [], {
    execArgv: ['--import', 'tsx'],
    env: { ...process.env, IRIS_HOME: dir, IRIS_DB_PATH: path, IRIS_NO_AUTO_LAUNCH: '1', IRIS_SQLITE_DRIVER: 'node' },
  });
  let next = 0;
  const waiting = new Map<number, { resolve: (v: unknown) => void; reject: (e: Error) => void }>();
  child.on('message', (r: { id: number; ok: boolean; result?: unknown; error?: string }) => {
    const w = waiting.get(r.id);
    waiting.delete(r.id);
    if (r.ok) w?.resolve(r.result);
    else w?.reject(new Error(r.error));
  });
  const exited = new Promise<void>((resolve) =>
    child.on('exit', () => {
      for (const w of waiting.values()) w.reject(new Error('the child process ended'));
      waiting.clear();
      resolve();
    }),
  );
  const call = (m: Record<string, unknown>): Promise<unknown> =>
    new Promise((resolve, reject) => {
      const id = next++;
      waiting.set(id, { resolve, reject });
      child.send({ id, ...m });
    });
  return { child, call, exited };
}

/**
 * Whether a store's erasure is done, waited for up to `ms`. checkpoint() tries to empty the log for ERASE_WAIT_MS and,
 * while another process still holds it (its own checkpoint worker copying what that process just wrote), leaves the rest
 * to a retry every 20 ms (eraseFromFile). The README says the deleted text leaves the file as soon as that process lets
 * go: this waits for that before the files are read, where reading them at once found a word still in the log.
 */
async function erasureDone(store: SqliteAdapter, ms = 15_000): Promise<boolean> {
  const pending = () => (store as unknown as { eraseRetry?: unknown }).eraseRetry !== undefined;
  const until = Date.now() + ms;
  while (pending() && Date.now() < until) await new Promise((r) => setTimeout(r, 20));
  return !pending();
}

describe('better-sqlite3 and node:sqlite in two processes on one file', () => {
  let dir: string;
  let path: string;
  let keeper: SqliteAdapter | undefined;
  let child: ChildProcess | undefined;
  const keeperLog: Array<[string, string]> = [];

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'iris-forfeit-'));
    path = join(dir, 'iris.db');
    keeperLog.length = 0;
  });

  afterEach(async () => {
    await keeper?.close();
    keeper = undefined;
    if (child?.connected) await call({ op: 'close' }).catch(() => undefined);
    child?.kill();
    child = undefined;
    store = undefined;
    rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
  });

  /** The store on better-sqlite3, whose SQLite has FTS5, in this process. */
  async function startKeeper(): Promise<SqliteAdapter> {
    keeper = new SqliteAdapter(path, { driver: 'native', backup: false, log: (level, line) => keeperLog.push([level, line]) });
    await keeper.initialize();
    return keeper;
  }

  let store: ReturnType<typeof forkStore> | undefined;
  /** One operation of the store on node:sqlite, in the child. */
  const call = (m: Record<string, unknown>): Promise<unknown> => store!.call(m);
  async function startChild(options: Record<string, unknown> = {}): Promise<unknown> {
    store = forkStore(dir, path);
    child = store.child;
    return call({ op: 'start', path, ...options });
  }

  const onDisk = (needle: string) => [path, `${path}-wal`].filter((f) => existsSync(f) && readFileSync(f).includes(Buffer.from(needle, 'utf8')));
  const db = () => (keeper as unknown as { db: Driver }).db;
  /** Rows of the index's tables, besides the `_data` records FTS5 keeps in an empty table (EMPTY_FTS5_DATA), which hold no trace's text. */
  const EMPTY = `(${EMPTY_FTS5_DATA.map(([id, block]) => `(id = ${id} AND block = X'${Buffer.from(block).toString('hex')}')`).join(' OR ')})`;
  const indexRows = () =>
    (db().prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name LIKE 'trace_search%' AND name NOT LIKE '%_config' AND sql NOT LIKE 'CREATE VIRTUAL TABLE%'").all() as Array<{ name: string }>).reduce(
      (sum, { name }) => sum + Number((db().prepare(`SELECT COUNT(*) AS n FROM ${name}${name === 'trace_search_data' || name === 'trace_search_cjk_data' ? ` WHERE NOT ${EMPTY}` : ''}`).get() as { n: number }).n),
      0,
    );

  async function seeded(): Promise<SqliteAdapter> {
    const s = await startKeeper();
    await s.insertTrace(LOCAL_TENANT, trace(MARKED, `ticket ${MARK}`));
    await s.insertTrace(LOCAL_TENANT, trace(OTHER, 'the refund was approved'));
    expect((await s.queryTraces(LOCAL_TENANT, { search: MARK })).total).toBe(1);
    expect(await s.whenSearchIndexReady()).toBe('ready');
    return s;
  }

  it('node:sqlite starts while better-sqlite3 keeps the index: without FTS5 it erases it and both search by scan, with FTS5 both keep and search it; no word of a deleted trace is left on disk', { timeout: 60_000 }, async () => {
    const a = await seeded();
    expect(await startChild()).toBe(NODE_FTS5 ? 'ready' : 'unavailable');
    await call({ op: 'idle' });
    if (NODE_FTS5) {
      // Anti-theater: the index is kept, and the child finds the trace through it.
      expect(indexRows()).toBeGreaterThan(0);
      expect(await call({ op: 'search', search: MARK })).toEqual({ traces: [MARKED], index: 'fts5' });
    } else {
      // Anti-theater: the index is erased under the store that has not read the file since and still counts it as kept.
      expect(indexRows()).toBe(0);
      expect((a as unknown as { searchIndex: string }).searchIndex).toBe('ready');
      // What that SQLite left in the FTS5 tables reads, to a connection with FTS5 that does not check, as an empty index, whole.
      for (const fts of ['trace_search', 'trace_search_cjk']) expect(Number((db().prepare(`SELECT COUNT(*) AS n FROM ${fts} WHERE ${fts} MATCH 'refund'`).get() as { n: number }).n), fts).toBe(0);
      expect(db().prepare('PRAGMA integrity_check').all()).toEqual([{ integrity_check: 'ok' }]);
    }

    const found = await a.queryTraces(LOCAL_TENANT, { search: MARK });
    expect(found.traces.map((t) => t.trace_id)).toEqual([MARKED]);
    expect(found.search?.index).toBe(NODE_FTS5 ? 'fts5' : 'scan');
    expect(await a.deleteTrace(LOCAL_TENANT, MARKED)).toBe(true);
    await a.insertTraces(LOCAL_TENANT, Array.from({ length: 120 }, (_, i) => trace(`bulk-${i}`, `bulk refund ${i}`)));
    await a.insertTrace(LOCAL_TENANT, trace(SPANS, 'a refund with a span', true));
    expect(await call({ op: 'insertTrace', trace: trace('d'.repeat(32), 'the child stores a refund', true) })).toBeNull();
    expect(await call({ op: 'deleteTrace', traceId: OTHER })).toBe(true);
    const refunds = await a.queryTraces(LOCAL_TENANT, { search: 'refund' });
    expect(refunds.total).toBe(122);
    expect(refunds.search?.index).toBe(NODE_FTS5 ? 'fts5' : 'scan');
    const childRefunds = (await call({ op: 'search', search: 'refund' })) as { traces: string[]; index: string };
    expect(childRefunds.traces).toHaveLength(122);
    expect(childRefunds.index).toBe(NODE_FTS5 ? 'fts5' : 'scan');
    await a.whenIdle();
    await a.checkpoint();
    expect(await erasureDone(a), 'the erasure still waited on the other process after 15 s').toBe(true);
    if (!NODE_FTS5) expect(indexRows()).toBe(0);
    expect(onDisk(MARK)).toEqual([]);
    expect(onDisk(MARKED)).toEqual([]);
    expect(keeperLog.filter(([level]) => level === 'warn')).toEqual(NODE_FTS5 ? [] : [['warn', expect.stringMatching(/^Search index: another process opened this database with a SQLite that has no FTS5 and set the index aside/)]]);
    expect((await call({ op: 'log' })) as Array<[string, string]>).not.toContainEqual(['warn', expect.anything()]);
  });

  /*
   * The one with FTS5 starts while the other runs, and puts the index back:
   * the triggers the other's SQLite cannot run. Whichever write the other
   * makes first meets them, and each kind sets the index aside again.
   * Where node:sqlite has FTS5 there is nothing to put back: both keep the
   * index, and the write goes through as any write does.
   */
  const firstWrite = {
    'stores a trace with a span': { write: async () => expect(await call({ op: 'insertTrace', trace: trace(SPANS, 'the child stores a refund with a span', true) })).toBeNull(), left: [MARKED, OTHER, SPANS] },
    'adds a span to a stored trace': { write: async () => expect(await call({ op: 'insertSpan', span: { span_id: 's-added', trace_id: OTHER, name: 'tool', kind: 'TOOL', status_code: 'OK', start_time: now(), attributes: { result: 'a span added later' } } })).toBeNull(), left: [MARKED, OTHER] },
    'updates a trace’s metadata': { write: async () => expect(await call({ op: 'updateMetadata', traceId: OTHER, metadata: { reviewer: 'ops' } })).toBe(true), left: [MARKED, OTHER] },
    'deletes a trace': { write: async () => expect(await call({ op: 'deleteTrace', traceId: MARKED })).toBe(true), left: [OTHER] },
    sweeps: { write: async () => expect(await call({ op: 'sweep' })).toBe(2), left: [] },
    'purges its tenant': { write: async () => expect(await call({ op: 'purge' })).toEqual({ traces: 2, evalResults: 0 }), left: [] },
    'purges every tenant (--purge)': { write: async () => expect(await call({ op: 'purgeEveryTenant' })).toEqual({ traces: 2, evalResults: 0, tenants: 1 }), left: [] },
  } as const;

  it.each(Object.keys(firstWrite) as Array<keyof typeof firstWrite>)(
    'better-sqlite3 starts while node:sqlite runs, whose next write %s and goes through: without FTS5 it sets the index aside again, with FTS5 both keep it; no word of a deleted trace is left on disk',
    { timeout: 60_000 },
    async (first) => {
      await (await seeded()).close();
      keeper = undefined;
      expect(await startChild()).toBe(NODE_FTS5 ? 'ready' : 'unavailable');
      await call({ op: 'idle' });
      // A sweep that finds nothing old enough, as a running server's hourly one: the statements it runs are compiled, before the triggers come back.
      expect(await call({ op: 'sweep', days: 36_500 })).toBe(0);
      const a = await startKeeper();
      // Anti-theater: the start with FTS5 rebuilt the index, and its triggers, which a child without FTS5 cannot run; one with FTS5 kept them.
      expect(await a.whenSearchIndexReady()).toBe('ready');
      expect(indexRows()).toBeGreaterThan(0);

      await firstWrite[first].write();
      const childLog = (await call({ op: 'log' })) as Array<[string, string]>;
      if (NODE_FTS5) expect(childLog).not.toContainEqual(['warn', expect.anything()]);
      else expect(childLog).toContainEqual(['warn', expect.stringMatching(/^Search index: a process with FTS5 opened this database and put the index back/)]);
      // Both read the traces now, and find the same ones.
      const left = firstWrite[first].left;
      const refunds = left.filter((id) => id !== MARKED).sort();
      const childFound = (await call({ op: 'search', search: 'refund' })) as { traces: string[]; index: string };
      expect(childFound.traces.sort()).toEqual(refunds);
      expect(childFound.index).toBe(NODE_FTS5 ? 'fts5' : 'scan');
      const found = await a.queryTraces(LOCAL_TENANT, { search: 'refund' });
      expect(found.traces.map((t) => t.trace_id).sort()).toEqual(refunds);
      expect(found.search?.index).toBe(NODE_FTS5 ? 'fts5' : 'scan');
      const setAside = ['warn', expect.stringMatching(/^Search index: another process opened this database with a SQLite that has no FTS5 and set the index aside/)];
      if (NODE_FTS5) expect(keeperLog).not.toContainEqual(setAside);
      else expect(keeperLog).toContainEqual(setAside);
      // The child goes on writing, and sweeps what is left.
      expect(await call({ op: 'insertTrace', trace: trace('d'.repeat(32), 'another refund') })).toBeNull();
      expect(await call({ op: 'sweep' })).toBe(left.length + 1);
      await call({ op: 'idle' });
      await a.whenIdle();
      await a.checkpoint();
      expect(await erasureDone(a), 'the erasure still waited on the other process after 15 s').toBe(true);
      if (!NODE_FTS5) expect(indexRows()).toBe(0);
      expect(onDisk(MARK)).toEqual([]);
      expect(onDisk(MARKED)).toEqual([]);
    },
  );

  it('better-sqlite3 starts while node:sqlite sweeps thousands of traces: every trace past the window is gone after that one sweep, the step that meets the triggers made again where node:sqlite has no FTS5', { timeout: 120_000 }, async () => {
    // Stored by a store with the index off, so the one sweep is all that deletes them.
    const OLD = 3_000;
    const old = new Date(Date.now() - 10 * 86_400_000);
    const seeder = new SqliteAdapter(path, { driver: 'native', backup: false, searchIndex: 'off' });
    await seeder.initialize();
    for (let i = 0; i < OLD; i += 500) {
      await seeder.insertTraces(LOCAL_TENANT, Array.from({ length: 500 }, (_, j) => ({ trace_id: `old-${String(i + j).padStart(5, '0')}-${'f'.repeat(20)}`, agent_name: 'forfeit-agent', output: `an old refund ${i + j}`, timestamp: new Date(old.getTime() + i + j).toISOString() })));
    }
    await seeder.close();
    // A pause before each of its steps, so the other start lands between two of them.
    expect(await startChild({ stepDelayMs: 100 })).toBe(NODE_FTS5 ? 'ready' : 'unavailable');
    const reader = openDriver(path, { driver: 'native', readOnly: true });
    try {
      const stored = () => Number((reader.prepare('SELECT COUNT(*) AS n FROM traces').get() as { n: number }).n);
      expect(stored()).toBe(OLD);
      const swept = call({ op: 'sweep', days: 1 });
      while (stored() === OLD) await new Promise((r) => setTimeout(r, 2));
      const atStart = stored();
      await startKeeper();
      // Anti-theater: the start with FTS5 came with most of the sweep still to make, and put the triggers back where the child has no FTS5.
      expect(atStart).toBeGreaterThan(OLD / 2);
      expect(await swept).toBe(OLD);
      expect(stored()).toBe(0);
      const childLog = (await call({ op: 'log' })) as Array<[string, string]>;
      if (NODE_FTS5) expect(childLog).not.toContainEqual(['warn', expect.anything()]);
      else expect(childLog).toContainEqual(['warn', expect.stringMatching(/^Search index: a process with FTS5 opened this database and put the index back/)]);
    } finally {
      reader.close();
    }
    await call({ op: 'idle' });
    await keeper!.whenIdle();
    const left = await keeper!.queryTraces(LOCAL_TENANT, { search: 'refund' });
    expect(left.total).toBe(0);
    expect(left.search?.index).toBe(NODE_FTS5 ? 'fts5' : 'scan');
    expect(await call({ op: 'search', search: 'refund' })).toEqual({ traces: [], index: NODE_FTS5 ? 'fts5' : 'scan' });
  });
});

/*
 * A store without FTS5 that ends between two steps of the erasure (a
 * crash, a kill): the next start, either way, finishes what it began.
 */
const killedChildren = [
  ['node:sqlite, which has no FTS5 or is told it has none', { driver: 'node', ...(NODE_FTS5 ? { fts5: false } : {}) }],
  ['better-sqlite3, told it has no FTS5', { driver: 'native', fts5: false }],
] as const;
describe.each(killedChildren)('a store on %s, killed between two steps of the erasure', (_name, childOptions) => {
  let dir: string;
  let path: string;
  let keeper: SqliteAdapter | undefined;
  let store: ReturnType<typeof forkStore> | undefined;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'iris-forfeit-killed-'));
    path = join(dir, 'iris.db');
  });

  afterEach(async () => {
    await keeper?.close();
    keeper = undefined;
    if (store?.child.connected) await store.call({ op: 'close' }).catch(() => undefined);
    store?.child.kill();
    store = undefined;
    rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
  });

  const onDisk = (needle: string) => [path, `${path}-wal`].filter((f) => existsSync(f) && readFileSync(f).includes(Buffer.from(needle, 'utf8')));
  const EMPTY = `(${EMPTY_FTS5_DATA.map(([id, block]) => `(id = ${id} AND block = X'${Buffer.from(block).toString('hex')}')`).join(' OR ')})`;
  /** Rows of the index's tables, kept or retired, besides each FTS5 table's settings and empty records, read by a connection of the test's own. */
  function indexRows(): number {
    const raw = openDriver(path, { driver: 'native', readOnly: true });
    try {
      return (raw.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name LIKE 'trace_search%' AND name NOT LIKE '%_config' AND sql NOT LIKE 'CREATE VIRTUAL TABLE%'").all() as Array<{ name: string }>).reduce(
        (sum, { name }) => sum + Number((raw.prepare(`SELECT COUNT(*) AS n FROM ${name}${name === 'trace_search_data' || name === 'trace_search_cjk_data' ? ` WHERE NOT ${EMPTY}` : ''}`).get() as { n: number }).n),
        0,
      );
    } finally {
      raw.close();
    }
  }

  async function killedThenStarted(next: 'without FTS5' | 'with FTS5'): Promise<void> {
    keeper = new SqliteAdapter(path, { driver: 'native', backup: false });
    await keeper.initialize();
    await keeper.insertTrace(LOCAL_TENANT, trace(MARKED, `ticket ${MARK}`, true));
    await keeper.insertTraces(LOCAL_TENANT, Array.from({ length: 400 }, (_, i) => trace(`bulk-${String(i).padStart(3, '0')}-${'0'.repeat(20)}`, `bulk refund ${i}`)));
    expect((await keeper.queryTraces(LOCAL_TENANT, { search: MARK })).total).toBe(1);
    expect(await keeper.whenSearchIndexReady()).toBe('ready');
    await keeper.close();
    keeper = undefined;
    const whole = indexRows();

    store = forkStore(dir, path);
    expect(await store.call({ op: 'start', path, stepDelayMs: 300, ...childOptions })).toBe('unavailable');
    expect(await store.call({ op: 'deleteTrace', traceId: MARKED })).toBe(true);
    // Killed once a step of the erasure is made, in the pause before the next.
    while (indexRows() === whole) await new Promise((r) => setTimeout(r, 10));
    store.child.kill('SIGKILL');
    await store.exited;
    store = undefined;
    // Anti-theater: the erasure had begun, and most of it was still to make; the deleted trace's words are in the file.
    const left = indexRows();
    expect(left).toBeGreaterThan(0);
    expect(left).toBeLessThan(whole);
    expect(onDisk(MARK.slice(5)).length).toBeGreaterThan(0);

    if (next === 'without FTS5') {
      store = forkStore(dir, path);
      expect(await store.call({ op: 'start', path, ...childOptions })).toBe('unavailable');
      await store.call({ op: 'idle' });
      expect((await store.call({ op: 'log' })) as Array<[string, string]>).toContainEqual(['info', expect.stringMatching(/^Search index erased in [\d.]+ s$/)]);
      expect(await store.call({ op: 'search', search: MARK })).toEqual({ traces: [], index: 'scan' });
      await store.call({ op: 'close' });
      await store.exited;
      store = undefined;
    } else {
      keeper = new SqliteAdapter(path, { driver: 'native', backup: false });
      await keeper.initialize();
      expect(await keeper.whenSearchIndexReady()).toBe('ready');
      await keeper.whenIdle();
      expect((await keeper.queryTraces(LOCAL_TENANT, { search: 'refund' })).search?.index).toBe('fts5');
      expect((await keeper.queryTraces(LOCAL_TENANT, { search: 'refund' })).total).toBe(400);
      expect((await keeper.queryTraces(LOCAL_TENANT, { search: MARK })).total).toBe(0);
      await keeper.checkpoint();
      await keeper.close();
      keeper = undefined;
    }
    if (next === 'without FTS5') expect(indexRows()).toBe(0);
    expect(onDisk(MARK.slice(5))).toEqual([]);
    expect(onDisk(MARKED)).toEqual([]);
  }

  it('the next start, without FTS5, finishes the erasure: no word or id of a trace deleted before the kill is left on disk', { timeout: 120_000 }, () => killedThenStarted('without FTS5'));
  it('the next start, with FTS5, finishes the erasure: no word or id of a trace deleted before the kill is left on disk', { timeout: 120_000 }, () => killedThenStarted('with FTS5'));
});
