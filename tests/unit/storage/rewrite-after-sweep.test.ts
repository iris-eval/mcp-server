/*
 * After a retention sweep that deleted rows, the file is rewritten from the
 * rows it keeps (#758; src/retention.ts, SqliteAdapter.rewriteFile).
 *
 * secure_delete zeroes a row where it is deleted. But SQLite's b-tree moves
 * rows between pages as pages fill and empty, and the page a row left can
 * keep the old copy in its unused space for as long as it holds other rows:
 * no delete reaches it. The layout below leaves such a copy of the one old
 * trace every time, on both drivers, so the case is caught on every run and
 * not only when a sweep's timing happens to produce it. With the rewrite
 * off, the copy is where the docs say it is; with it on, nothing of the
 * swept trace is left in iris.db or iris.db-wal. A write that arrives
 * during the rewrite waits for it and succeeds; over the size cap, and when
 * nothing was deleted, the file is not rewritten, and the log says why.
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { SqliteAdapter, BUSY_TIMEOUT_MS } from '../../../src/storage/sqlite-adapter.js';
import { openDriver, type Driver } from '../../../src/storage/driver.js';
import { runRetentionSweep, type SweepOutcome } from '../../../src/retention.js';
import { defaultConfig } from '../../../src/config/defaults.js';
import { LOCAL_TENANT } from '../../../src/types/tenant.js';
import type { IrisConfig } from '../../../src/types/config.js';
import type { Trace } from '../../../src/types/trace.js';
import type { EvalResult } from '../../../src/types/eval.js';
import { SEARCH_DRIVER } from './fts5-here.js';
import { placesHolding } from './places-holding.js';

vi.setConfig({ testTimeout: 60_000, hookTimeout: 30_000 });

const dirs: string[] = [];
const open: SqliteAdapter[] = [];
afterEach(async () => {
  vi.restoreAllMocks();
  for (const s of open.splice(0)) await s.close().catch(() => undefined);
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
});

function tempDb(): string {
  const dir = mkdtempSync(join(tmpdir(), 'iris-rewrite-'));
  dirs.push(dir);
  return join(dir, 'iris.db');
}

async function started(path: string, options: { noWorker?: boolean } = {}): Promise<SqliteAdapter> {
  const s = new SqliteAdapter(path, { driver: SEARCH_DRIVER });
  open.push(s);
  await s.initialize();
  // A store whose checkpoint worker cannot start: checkpoints, and the rewrite, stay on its own connection.
  if (options.noWorker) (s as unknown as { ensureCheckpointer: () => void }).ensureCheckpointer = () => undefined;
  await s.whenIdle();
  return s;
}

const dbOf = (s: SqliteAdapter) => (s as unknown as { db: Driver }).db;
const workerOf = (s: SqliteAdapter) => (s as unknown as { checkpointer?: { vacuum: () => Promise<void>; whenStarted: () => Promise<boolean> } }).checkpointer;
const fileHolds = (file: string, needle: string) => existsSync(file) && readFileSync(file).includes(needle);
const tableOf = (s: SqliteAdapter, page: number) => (dbOf(s).prepare('SELECT name FROM dbstat WHERE pageno = ?').get(page) as { name: string } | undefined)?.name ?? null;

const OLD = '2020-01-01T00:00:00.000Z';
const RECENT = '2099-01-01T00:00:00.000Z';
const WORD = 'qwhvzkjxplmrtbnygcfadseiou';
/** FTS5 stores a term after the prefix it shares with the term before it: look for its tail too. */
const onDisk = (path: string) => fileHolds(path, WORD.slice(4)) || fileHolds(`${path}-wal`, WORD.slice(4));

/**
 * 140 traces whose outputs are 10 to 849 characters long, drawn from a
 * xorshift generator with seed 491; trace 112, the only old one, carries
 * WORD. Deleting traces 111, 114, 108 and 113 in that order makes SQLite
 * rebalance the page that holds trace 112 and leave a copy of it in the
 * page's unused space. Found by a seeded search; on SQLite 3.53.2
 * (better-sqlite3) and 3.50.4 (node:sqlite) it leaves the copy every time.
 */
async function storeWithAMovedRow(s: SqliteAdapter, path: string): Promise<void> {
  let x = 491;
  const rand = () => {
    x ^= x << 13;
    x ^= x >>> 17;
    x ^= x << 5;
    return (x >>> 0) / 4294967296;
  };
  const traces: Trace[] = Array.from({ length: 140 }, (_, i) => {
    const len = 10 + Math.floor(rand() * 840);
    return { trace_id: `t-${i}`, agent_name: 'a', output: i === 112 ? `${WORD} ${'v'.repeat(len)}` : 'r'.repeat(len), timestamp: i === 112 ? OLD : RECENT };
  });
  await s.insertTraces(LOCAL_TENANT, traces);
  for (const i of [111, 114, 108, 113]) expect(await s.deleteTrace(LOCAL_TENANT, `t-${i}`)).toBe(true);
  await s.checkpoint();
  // Anti-theater: the old trace is in the file before the sweep, and a search finds it.
  expect(onDisk(path)).toBe(true);
  expect((await s.queryTraces(LOCAL_TENANT, { search: WORD })).total).toBe(1);
}

function config(path: string, retention: Partial<IrisConfig['retention']> = {}): IrisConfig {
  const c = structuredClone(defaultConfig);
  c.storage.path = path;
  Object.assign(c.retention, retention);
  return c;
}

async function sweep(s: SqliteAdapter, c: IrisConfig): Promise<{ out: SweepOutcome; lines: Array<['info' | 'warn', string]> }> {
  const lines: Array<['info' | 'warn', string]> = [];
  const out = await runRetentionSweep(s, c, { info: (m) => void lines.push(['info', m]), warn: (m) => void lines.push(['warn', m]) });
  if (out === null) throw new Error(`the sweep failed: ${JSON.stringify(lines)}`);
  return { out, lines };
}

/** FTS5's own integrity-check on both indexes, and the id table against the traces. */
function integrity(s: SqliteAdapter): void {
  dbOf(s).exec("INSERT INTO trace_search (trace_search, rank) VALUES ('integrity-check', 0)");
  dbOf(s).exec("INSERT INTO trace_search_cjk (trace_search_cjk, rank) VALUES ('integrity-check', 0)");
  const row = dbOf(s).prepare('SELECT (SELECT COUNT(*) FROM traces) AS traces, (SELECT COUNT(*) FROM trace_search_docs) AS docs').get() as { traces: number; docs: number };
  expect(Number(row.docs)).toBe(Number(row.traces));
}

describe('the rewrite after a retention sweep (#758)', () => {
  it('with the rewrite off, the sweep zeroes the row where it is, and the copy SQLite left in the unused space of a page when it moved the row stays, as the docs say', async () => {
    const path = tempDb();
    const s = await started(path);
    await storeWithAMovedRow(s, path);
    const vacuum = vi.spyOn(workerOf(s)!, 'vacuum');
    const { out, lines } = await sweep(s, config(path, { rewriteAfterSweep: false }));
    expect(out.deletedTraces).toBe(1);
    expect(out.rewrite).toEqual({ rewritten: false, reason: 'off' });
    expect(vacuum).not.toHaveBeenCalled();
    // Where the text is: never in a row, a freeblock, a free page or the log; only in the unused space of a page of traces that is still in use.
    const places = placesHolding(path, WORD.slice(4), Number.POSITIVE_INFINITY);
    expect(places.length).toBeGreaterThan(0);
    expect(places.map((p) => ({ at: p.at, free: p.free, table: tableOf(s, p.page) }))).toEqual(places.map(() => ({ at: 'unused space', free: false, table: 'traces' })));
    expect(fileHolds(`${path}-wal`, WORD.slice(4))).toBe(false);
    // In no row, so no search finds it.
    expect((await s.queryTraces(LOCAL_TENANT, { search: WORD })).total).toBe(0);
    expect(lines).toEqual([
      [
        'info',
        'Retention cleanup: deleted 1 trace(s) and 0 evaluation(s) older than 30 days; the database file was not rewritten (retention.rewriteAfterSweep is false): where SQLite moved a row inside the file before it was deleted, a copy of its text can stay readable in the file until --purge',
      ],
    ]);
  });

  it('with the rewrite on (the default), the same sweep leaves nothing of the swept trace in iris.db or iris.db-wal, and says it rewrote the file and how long it took', async () => {
    const path = tempDb();
    const s = await started(path);
    await storeWithAMovedRow(s, path);
    // And an evaluation past the window, whose text the sweep deletes with it.
    const EVAL_WORD = 'plokijuhygtfrdeswaqzxcvbnm';
    await s.insertEvalResult(LOCAL_TENANT, { id: 'e-old', eval_type: 'all', output_text: `${EVAL_WORD} judged`, score: 1, passed: true, rule_results: [] } as unknown as EvalResult);
    dbOf(s).prepare("UPDATE eval_results SET created_at = ? WHERE id = 'e-old'").run(OLD);
    await s.checkpoint();
    expect(fileHolds(path, EVAL_WORD.slice(4))).toBe(true);
    const rowids = () => dbOf(s).prepare('SELECT rowid AS r, trace_id AS id FROM traces ORDER BY rowid').all();
    const before = rowids().filter((r) => (r as { id: string }).id !== 't-112');
    expect(defaultConfig.retention.rewriteAfterSweep).toBe(true);
    const { out, lines } = await sweep(s, config(path));
    expect(out).toMatchObject({ deletedTraces: 1, deletedEvals: 1 });
    expect(out.rewrite).toMatchObject({ rewritten: true, on: 'worker', logEmptied: true });
    expect(onDisk(path), JSON.stringify(placesHolding(path, WORD.slice(4)))).toBe(false);
    expect(fileHolds(path, EVAL_WORD.slice(4)) || fileHolds(`${path}-wal`, EVAL_WORD.slice(4))).toBe(false);
    expect(lines).toHaveLength(1);
    expect(lines[0][0]).toBe('info');
    expect(lines[0][1]).toMatch(
      /^Retention cleanup: deleted 1 trace\(s\) and 1 evaluation\(s\) older than 30 days; the database file was rewritten from the rows it keeps in \d+\.\d\d s \(\d+\.\d MB before, \d+\.\d MB after\): no copy of a deleted row is left in it or in its write-ahead log$/,
    );
    // The store is whole: every rowid kept (the search index walks them), the index answers, FTS5's integrity-check passes.
    expect(rowids()).toEqual(before);
    expect((await s.queryTraces(LOCAL_TENANT, { limit: 1 })).total).toBe(135);
    integrity(s);
  });

  it('over retention.rewriteMaxMB the file is not rewritten, and the line says its size and the setting', async () => {
    const path = tempDb();
    const s = await started(path);
    await storeWithAMovedRow(s, path);
    const vacuum = vi.spyOn(workerOf(s)!, 'vacuum');
    const { out, lines } = await sweep(s, config(path, { rewriteMaxMB: 0.1 }));
    expect(out.rewrite).toMatchObject({ rewritten: false, reason: 'over-size' });
    expect(out.rewrite.rewritten === false && out.rewrite.reason === 'over-size' && out.rewrite.bytes).toBeGreaterThan(0.1 * 2 ** 20);
    expect(vacuum).not.toHaveBeenCalled();
    expect(onDisk(path)).toBe(true);
    expect(lines).toHaveLength(1);
    expect(lines[0][1]).toMatch(
      /; the database file was not rewritten: it is \d+\.\d MB, over retention\.rewriteMaxMB \(0\.1 MB\): where SQLite moved a row inside the file before it was deleted, a copy of its text can stay readable in the file until a sweep rewrites it or --purge$/,
    );
  });

  it('a sweep that deleted nothing does not rewrite the file, and says so', async () => {
    const path = tempDb();
    const s = await started(path);
    await s.insertTraces(LOCAL_TENANT, [{ trace_id: 'new', agent_name: 'a', output: 'recent', timestamp: new Date().toISOString() }]);
    const vacuum = vi.spyOn(workerOf(s)!, 'vacuum');
    const { out, lines } = await sweep(s, config(path));
    expect(out).toMatchObject({ deletedTraces: 0, deletedEvals: 0, rewrite: { rewritten: false, reason: 'nothing-deleted' } });
    expect(vacuum).not.toHaveBeenCalled();
    expect(lines).toEqual([['info', 'Retention cleanup: nothing older than 30 days was deleted, so the database file was not rewritten']]);
  });

  it('without a checkpoint worker, the rewrite runs on the store’s own connection, leaves nothing of the swept trace, and the line says where it ran', async () => {
    const path = tempDb();
    const s = await started(path, { noWorker: true });
    await storeWithAMovedRow(s, path);
    expect(workerOf(s)).toBeUndefined();
    const { out, lines } = await sweep(s, config(path));
    expect(out.rewrite).toMatchObject({ rewritten: true, on: 'connection', logEmptied: true });
    expect(onDisk(path)).toBe(false);
    expect(lines[0][1]).toMatch(/; the database file was rewritten from the rows it keeps in \d+\.\d\d s on the server's own connection, which held requests meanwhile \(the checkpoint worker is not running\) \(/);
    integrity(s);
  });

  it('a write that arrives while the file is rewritten waits for it off the event loop and succeeds: log_trace, an ingest batch and delete_trace on the store, and a write on another connection', async () => {
    const path = tempDb();
    const s = await started(path);
    // Enough rows that VACUUM runs for a while: about 10 MB.
    for (let b = 0; b < 3; b += 1) {
      await s.insertTraces(LOCAL_TENANT, Array.from({ length: 1000 }, (_, i) => ({ trace_id: `b${b}-${i}`, agent_name: 'a', output: `answer ${b} ${i} ${'words in a longer answer '.repeat(80)}`, timestamp: new Date().toISOString() })));
    }
    await s.whenIdle();
    const worker = workerOf(s)!;
    expect(await worker.whenStarted()).toBe(true);
    const vacuum = worker.vacuum.bind(worker);
    let inVacuum = false;
    worker.vacuum = async () => {
      inVacuum = true;
      try {
        await vacuum();
      } finally {
        inVacuum = false;
      }
    };
    const untilInVacuum = async () => {
      for (let i = 0; i < 10_000 && !inVacuum; i += 1) await new Promise((r) => setImmediate(r));
      expect(inVacuum).toBe(true);
    };

    // The store's own writes: started while VACUUM runs, answered after it ends, with the event loop turning while they wait.
    const first = s.rewriteFile(Number.POSITIVE_INFINITY);
    await untilInVacuum();
    let turns = 0;
    let waiting = true;
    const tick = () => {
      if (!waiting) return;
      turns += 1;
      setImmediate(tick);
    };
    setImmediate(tick);
    let answered = 0;
    const writes = Promise.all([
      s.insertTrace(LOCAL_TENANT, { trace_id: 'during-1', agent_name: 'a', output: 'log_trace during the rewrite', timestamp: new Date().toISOString() }).then(() => (answered += 1)),
      s.insertTraces(LOCAL_TENANT, Array.from({ length: 100 }, (_, i) => ({ trace_id: `during-batch-${i}`, agent_name: 'a', output: `ingest ${i}`, timestamp: new Date().toISOString() }))).then(() => (answered += 1)),
      s.deleteTrace(LOCAL_TENANT, 'b0-0').then((deleted) => (answered += deleted ? 1 : 0)),
    ]);
    // Two turns later VACUUM still runs, and none of the writes has been answered: each waits for it, where without waiting it would have run in the turn it was made.
    await new Promise((r) => setImmediate(r));
    await new Promise((r) => setImmediate(r));
    expect({ inVacuum, answered }).toEqual({ inVacuum: true, answered: 0 });
    expect(await first).toMatchObject({ rewritten: true, on: 'worker' });
    await writes;
    waiting = false;
    expect(answered).toBe(3);
    expect(turns).toBeGreaterThan(2);

    // Another connection, as another process has: it waits in its busy handler, inside BUSY_TIMEOUT_MS, and its write goes in.
    const other = openDriver(path, { driver: SEARCH_DRIVER, timeout: BUSY_TIMEOUT_MS });
    try {
      const second = s.rewriteFile(Number.POSITIVE_INFINITY);
      await untilInVacuum();
      other.prepare("INSERT OR IGNORE INTO relevance_judge_spend (tenant_id, day) VALUES ('other', '2026-01-01')").run();
      expect(await second).toMatchObject({ rewritten: true });
    } finally {
      other.close();
    }
    const count = (sql: string) => Number((dbOf(s).prepare(sql).get() as { n: number }).n);
    expect(count("SELECT COUNT(*) AS n FROM relevance_judge_spend WHERE tenant_id = 'other'")).toBe(1);
    expect(count("SELECT COUNT(*) AS n FROM traces WHERE trace_id LIKE 'during-%'")).toBe(101);
    expect(count("SELECT COUNT(*) AS n FROM traces WHERE trace_id = 'b0-0'")).toBe(0);
    // The traces written meanwhile are indexed from the queue (#729): once it is drained, the index holds every trace.
    await s.checkpoint();
    integrity(s);
  });

  it('close() while the file is rewritten waits for it, and the file opens whole after', async () => {
    const path = tempDb();
    const s = await started(path);
    await s.insertTraces(LOCAL_TENANT, Array.from({ length: 500 }, (_, i) => ({ trace_id: `t-${i}`, agent_name: 'a', output: `answer ${i} ${'text '.repeat(100)}`, timestamp: new Date().toISOString() })));
    const worker = workerOf(s)!;
    expect(await worker.whenStarted()).toBe(true);
    const vacuum = worker.vacuum.bind(worker);
    let inVacuum = false;
    worker.vacuum = () => ((inVacuum = true), vacuum());
    const rewrite = s.rewriteFile(Number.POSITIVE_INFINITY);
    for (let i = 0; i < 10_000 && !inVacuum; i += 1) await new Promise((r) => setImmediate(r));
    expect(inVacuum).toBe(true);
    await s.close();
    open.splice(open.indexOf(s), 1);
    expect(await rewrite).toMatchObject({ rewritten: true, on: 'worker' });
    const again = await started(path);
    expect((await again.queryTraces(LOCAL_TENANT, { limit: 1 })).total).toBe(500);
    integrity(again);
  });

  it('a store in memory has no file to rewrite', async () => {
    const s = new SqliteAdapter(':memory:', { driver: SEARCH_DRIVER });
    open.push(s);
    await s.initialize();
    expect(await s.rewriteFile(Number.POSITIVE_INFINITY)).toEqual({ rewritten: false, reason: 'in-memory' });
  });

  it('every table with rowids has an INTEGER PRIMARY KEY or an index, so VACUUM keeps every rowid as it was', async () => {
    const s = await started(tempDb());
    const db = dbOf(s);
    const tables = db.prepare("SELECT name, sql FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%'").all() as Array<{ name: string; sql: string }>;
    const renumbered = tables
      .filter((t) => !/WITHOUT ROWID/i.test(t.sql) && !/^CREATE VIRTUAL TABLE/i.test(t.sql))
      .filter((t) => {
        const columns = db.prepare(`PRAGMA table_info("${t.name}")`).all() as Array<{ type: string; pk: number }>;
        const integerKey = columns.filter((c) => c.pk > 0).length === 1 && columns.some((c) => c.pk === 1 && /^INTEGER$/i.test(c.type));
        return !integerKey && (db.prepare(`PRAGMA index_list("${t.name}")`).all() as unknown[]).length === 0;
      })
      .map((t) => t.name);
    // Anti-theater: the schema was read, traces among it.
    expect(tables.map((t) => t.name)).toContain('traces');
    expect(renumbered).toEqual([]);
  });
});
