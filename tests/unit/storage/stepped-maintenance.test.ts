/*
 * Work that grows with the store runs in steps, never as one statement
 * (search-index.ts, never holding the event loop).
 *
 * The retention sweep deletes a few traces per transaction and then merges
 * the index in steps, with the event loop turning between them; it can be
 * stopped by close() at any step and finishes on the next sweep or start,
 * and every route leaves none of the swept words in the file once the file
 * is rewritten after the sweep, as the retention sweep does (#758): before
 * the rewrite, none in a row, a freeblock, a free page or the log. An index
 * retired at the start (#695) is erased a bounded number of rows at a time
 * before the rebuild indexes anything, with a one-statement fallback for a
 * connection that refuses the writes. And the build says what it is doing.
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { SqliteAdapter } from '../../../src/storage/sqlite-adapter.js';
import { openDriver, type Driver } from '../../../src/storage/driver.js';
import { deleteOwingMerge, deletesKept, eraseRetiredStep, forfeitIndex, levelMergeStep, mergeOwedStep, nextStepSize, retiredRemain, segmentsByLevel, sweepEraseMode, ERASE_OWED_TABLE, SEARCH_FILTER_INDEX, STEP_TARGET_MS } from '../../../src/storage/search-index.js';
import { LOCAL_TENANT, asTenantId, type TenantId } from '../../../src/types/tenant.js';
import type { Trace } from '../../../src/types/trace.js';
import { SEARCH_DRIVER } from './fts5-here.js';
import { heldOutsideUnusedSpace, placesHolding } from './places-holding.js';

// File-backed stores, several opens per test (see trace-search.test.ts).
vi.setConfig({ testTimeout: 60_000 });

const dirs: string[] = [];
const open: SqliteAdapter[] = [];
afterEach(async () => {
  for (const s of open.splice(0)) await s.close().catch(() => undefined);
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
});

function tempDb(): string {
  const dir = mkdtempSync(join(tmpdir(), 'iris-steps-'));
  dirs.push(dir);
  return join(dir, 'iris.db');
}

type Log = Array<['info' | 'warn', string]>;

function store(path: string, options: { fts5?: boolean; log?: Log } = {}): SqliteAdapter {
  const s = new SqliteAdapter(path, { driver: SEARCH_DRIVER, ...(options.fts5 === false ? { fts5: false } : {}), ...(options.log ? { log: (level, line) => void options.log!.push([level, line]) } : {}) });
  open.push(s);
  return s;
}

async function started(path: string, options: { fts5?: boolean; log?: Log } = {}): Promise<SqliteAdapter> {
  const s = store(path, options);
  await s.initialize();
  await s.whenIdle();
  return s;
}

async function closed(s: SqliteAdapter): Promise<void> {
  await s.close();
  open.splice(open.indexOf(s), 1);
}

const dbOf = (s: SqliteAdapter) => (s as unknown as { db: Driver }).db;
/** Where a word left on disk is, and the store's state: the message when an erasure assertion fails. */
const residue = (s: SqliteAdapter, path: string, word: string): string => {
  const w = (s as unknown as { checkpointer?: { active: boolean; stopped: string; truncateInProgress: boolean } }).checkpointer;
  const has = (file: string) => existsSync(file) && readFileSync(file).includes(Buffer.from(word));
  return JSON.stringify({ inDb: has(path), inWal: has(`${path}-wal`), walBytes: existsSync(`${path}-wal`) ? readFileSync(`${path}-wal`).length : -1, worker: w ? { active: w.active, stopped: w.stopped, truncating: w.truncateInProgress } : null, retrying: (s as unknown as { eraseRetry?: unknown }).eraseRetry !== undefined, passive: dbOf(s).pragma('wal_checkpoint(PASSIVE)'), pages: placesHolding(path, word).map((p) => ({ ...p, table: tableOf(s, p.page) })), secureDelete: dbOf(s).pragma('secure_delete'), freelist: dbOf(s).pragma('freelist_count'), owedMerge: owedRows(s) });
};
/** The table or index a page belongs to, from SQLite's dbstat table, or null where this SQLite has none. */
const tableOf = (s: SqliteAdapter, page: number): string | null => {
  try {
    return (dbOf(s).prepare('SELECT name FROM dbstat WHERE pageno = ?').get(page) as { name: string } | undefined)?.name ?? null;
  } catch {
    return null;
  }
};
/** Rows of the merge a sweep owes, or null when the store has no such table. */
const owedRows = (s: SqliteAdapter): number | null => {
  try {
    return Number((dbOf(s).prepare(`SELECT COUNT(*) AS n FROM ${ERASE_OWED_TABLE}`).get() as { n: number }).n);
  } catch {
    return null;
  }
};
const fileHolds = (path: string, needle: string): boolean => existsSync(path) && readFileSync(path).includes(needle);
/** Whether the word is in iris.db or its WAL. FTS5 stores a term after the prefix it shares with the term before it, so look for its tail. */
const onDisk = (path: string, word: string) => fileHolds(path, word.slice(4)) || fileHolds(`${path}-wal`, word.slice(4));
/**
 * The erasure a retention sweep makes after its deletes (src/retention.ts):
 * the checkpoint, then the rewrite of the file. After the checkpoint, none
 * of the swept words is in a row, a freeblock, a free page or the log; a
 * copy the b-tree left in the unused space of a page when it moved a row
 * can be (#758), and the rewrite is what removes it. After the rewrite,
 * none is anywhere in the file or the log.
 */
async function erased(s: SqliteAdapter, path: string, word: string): Promise<void> {
  await s.checkpoint();
  const outside = [...heldOutsideUnusedSpace(path, word.slice(4)), ...(fileHolds(`${path}-wal`, word.slice(4)) ? ['the log'] : [])];
  expect(outside, residue(s, path, word)).toEqual([]);
  expect(await s.rewriteFile(Number.POSITIVE_INFINITY)).toMatchObject({ rewritten: true, logEmptied: true });
  expect(onDisk(path, word), residue(s, path, word)).toBe(false);
}
const OLD = '2020-01-01T00:00:00.000Z';
const recent = () => new Date().toISOString();

/** `n` traces, the old ones carrying `word`: what a retention sweep of 30 days removes. */
function traces(n: number, old: number, word: string): Trace[] {
  return Array.from({ length: n }, (_, i) => ({
    trace_id: `t-${i}`,
    agent_name: 'a',
    input: `question ${i} about an order`,
    output: i < old ? `record ${i} holds ${word} and more text` : `record ${i} is ordinary text about the order`,
    timestamp: i < old ? OLD : recent(),
  }));
}

/** FTS5's own integrity-check on both indexes (the words, and the CJK stream), and the id table against the traces. */
function integrity(s: SqliteAdapter): void {
  dbOf(s).exec("INSERT INTO trace_search (trace_search, rank) VALUES ('integrity-check', 0)");
  dbOf(s).exec("INSERT INTO trace_search_cjk (trace_search_cjk, rank) VALUES ('integrity-check', 0)");
  const row = dbOf(s).prepare('SELECT (SELECT COUNT(*) FROM traces) AS traces, (SELECT COUNT(*) FROM trace_search_docs) AS docs').get() as { traces: number; docs: number };
  expect(Number(row.docs)).toBe(Number(row.traces));
}

/** 'merge' with a negative count until FTS5 has nothing left to merge in the index: every segment merged into one. */
function mergeIntoOne(db: Driver): void {
  const changes = () => Number((db.prepare('SELECT total_changes() AS n').get() as { n: number }).n);
  for (let i = 0; i < 100; i++) {
    const before = changes();
    db.exec("INSERT INTO trace_search (trace_search, rank) VALUES ('merge', -64)");
    if (changes() - before < 2) return;
  }
}

/**
 * Whether a merge of level 0 writes a level other than the index's last.
 * FTS5 drops what was deleted only in a merge into the oldest segment, the
 * one on the last level (fts5IndexMergeLevel, bOldest). Level 0 merges
 * into level 1, so from three levels on, that merge keeps every deleted
 * entry, and with it each word.
 */
const level0MergeKeepsDeletes = (levels: number[][]) => levels.length >= 3;

/**
 * An index of several pages, merged into one segment, then nearly all of it
 * swept: the sweep's merge leaves one segment of one page on its last
 * level, the third or the fourth. Which one depends on how many steps the
 * sweep took, and they are sized by time (nextStepSize). FTS5 merges
 * level 0 by itself once it holds 16 segments (its crisis merge, which
 * automerge off does not stop). A sweep whose last delete step ends in one
 * leaves every segment on level 1, which the merge it owes merges into a
 * third level. Any other count leaves segments on two levels, which that
 * merge gathers onto a third and merges into a fourth. Leaves four traces
 * of `tenant`, none older than the window.
 */
async function oneSmallSegmentOnItsLastLevel(s: SqliteAdapter, tenant: TenantId): Promise<void> {
  await s.insertTraces(tenant, Array.from({ length: 300 }, (_, i) => ({ trace_id: `f-${i}`, agent_name: 'a', output: `filler${i} text${i * 7} more${i * 13}`, timestamp: i < 297 ? OLD : recent() })));
  await s.insertTraces(tenant, [{ trace_id: 'k', agent_name: 'a', output: 'kept text', timestamp: recent() }]);
  await s.checkpoint();
  mergeIntoOne(dbOf(s));
  expect(await s.deleteTracesOlderThan(tenant, 30)).toBe(297);
  const levels = segmentsByLevel(dbOf(s), 'trace_search');
  // One segment, of one page, on the last level: a segment of one page written next moves it to level 0 (FTS5's promotion).
  expect(levels.flat(), JSON.stringify(levels)).toEqual([1]);
  expect(levels.at(-1), JSON.stringify(levels)).toEqual([1]);
  // On the third level or deeper, so the callers' next merge of level 0 is not one into the oldest segment.
  expect(level0MergeKeepsDeletes(levels), JSON.stringify(levels)).toBe(true);
}

/** Whether every segment of an index is on its last level: where a merge drops what was deleted. */
const onlyLast = (levels: number[][]) => levels.every((l, i) => l.length === 0 || i === levels.length - 1);

const owed = (s: SqliteAdapter) => Number((dbOf(s).prepare(`SELECT COUNT(*) AS n FROM ${ERASE_OWED_TABLE}`).get() as { n: number }).n);

/**
 * Make the next `times` steps of the merge a sweep owes throw, as a lock
 * another process held past the busy timeout does: each step's merge
 * statement fails inside its transaction. Returns how many have thrown, and
 * a way to stop.
 */
function failMergeSteps(s: SqliteAdapter, times: number): { thrown: () => number; restore: () => void } {
  const db = dbOf(s);
  const exec = db.exec;
  let thrown = 0;
  db.exec = (sql: string) => {
    if (thrown < times && /VALUES \('merge', -\d+\)/.test(sql)) {
      thrown += 1;
      throw Object.assign(new Error('database is locked'), { code: 'SQLITE_BUSY' });
    }
    exec(sql);
  };
  return { thrown: () => thrown, restore: () => void (db.exec = exec) };
}

/**
 * How many traces, of 600, the two tests of a failing merge sweep: few
 * enough that the merge they fail or run again has the swept words to
 * erase. Each delete step writes a segment on level 0, and FTS5 merges
 * level 0 by itself once it holds 16 segments (its crisis merge, which
 * automerge off does not stop). When the sweep's last step is that one, its
 * merge is one into the oldest segment and drops every swept word before
 * the merge the sweep owes runs. A step deletes one trace or more, so ten
 * traces take ten steps at most: with the index's own segment, 11 on level
 * 0. Ten of 600 is still more than 1 in 125, so the sweep owes a merge.
 */
const SWEPT_BEFORE_A_FAILING_MERGE = 10;

/** Counts the event loop's turns until `work` settles. */
async function turnsDuring<T>(work: Promise<T>): Promise<{ value: T; turns: number }> {
  let turns = 0;
  let stop = false;
  const tick = () => {
    if (stop) return;
    turns += 1;
    setImmediate(tick);
  };
  setImmediate(tick);
  const value = await work;
  stop = true;
  return { value, turns };
}

describe('the retention sweep runs in steps', () => {
  it('deletes in steps with the event loop turning between them, then merges the index and leaves none of the swept words', async () => {
    const path = tempDb();
    const s = await started(path);
    const word = 'qazwsxedcrfvtgbyhnujmikolp';
    await s.insertTraces(LOCAL_TENANT, traces(600, 300, word));
    await s.checkpoint();
    expect(onDisk(path, word)).toBe(true);
    // Half the index is going: the sweep deletes with secure-delete off and merges afterwards.
    expect(sweepEraseMode(300, 600)).toBe('merge');

    const { value, turns } = await turnsDuring(s.deleteTracesOlderThan(LOCAL_TENANT, 30));
    expect(value).toBe(300);
    // Steps start at one trace and at most double: 300 traces take at least nine, and the loop turned between each.
    expect(turns).toBeGreaterThanOrEqual(8);
    expect(owed(s)).toBe(0);
    await erased(s, path, word);
    integrity(s);
    expect((await s.queryTraces(LOCAL_TENANT, { search: word })).total).toBe(0);
    expect((await s.queryTraces(LOCAL_TENANT, { search: 'ordinary' })).total).toBe(300);
    // secure-delete is back on for the deletes that follow, and automerge (off inside each step) back at FTS5's default.
    const config = (k: string) => Number((dbOf(s).prepare('SELECT v FROM trace_search_config WHERE k = ?').get(k) as { v: number }).v);
    expect(config('secure-delete')).toBe(1);
    expect(config('automerge')).toBe(4);
  });

  it('a small sweep erases each trace as it deletes it, and owes no merge', async () => {
    const path = tempDb();
    const s = await started(path);
    const word = 'plokijuhygtfrdeswaqzxcvbnm';
    await s.insertTraces(LOCAL_TENANT, traces(400, 2, word));
    expect(sweepEraseMode(2, 400)).toBe('rows');
    expect(await s.deleteTracesOlderThan(LOCAL_TENANT, 30)).toBe(2);
    expect(owed(s)).toBe(0);
    await erased(s, path, word);
    integrity(s);
  });

  it('close() stops a sweep at its next step; the next start finishes the merge it owed, and the next sweep deletes the rest', async () => {
    const path = tempDb();
    const first = await started(path);
    const word = 'mjuhnbgtrfvcdewsxzaqplokiy';
    await first.insertTraces(LOCAL_TENANT, traces(600, 300, word));
    const sweep = first.deleteTracesOlderThan(LOCAL_TENANT, 30);
    await closed(first);
    // The first step (one trace) ran before close(); the sweep stopped at the next.
    expect(await sweep).toBe(1);

    // That trace's words were deleted with secure-delete off: they are still in the index's pages, and a merge is owed.
    const raw = openDriver(path, { driver: SEARCH_DRIVER });
    expect(Number((raw.prepare(`SELECT COUNT(*) AS n FROM ${ERASE_OWED_TABLE}`).get() as { n: number }).n)).toBeGreaterThan(0);
    expect(Number((raw.prepare('SELECT COUNT(*) AS n FROM traces').get() as { n: number }).n)).toBe(599);
    raw.close();

    const next = store(path);
    await next.initialize();
    // The start does not wait for the merge; it runs after.
    expect(owed(next)).toBeGreaterThan(0);
    await next.whenIdle();
    expect(owed(next)).toBe(0);
    expect(await next.deleteTracesOlderThan(LOCAL_TENANT, 30)).toBe(299);
    await erased(next, path, word);
    integrity(next);
  });

  it('the swept words are on disk until the merge a sweep owes is done, and gone after it', async () => {
    const path = tempDb();
    const first = await started(path);
    const word = 'zaqxswcdevfrbgtnhymjukilop';
    await first.insertTraces(LOCAL_TENANT, traces(300, 150, word));
    // A sweep's deletes, done the way its steps do them, and the server closed before any merge step ran.
    const db = dbOf(first);
    expect(db.transaction(() => deleteOwingMerge(db, () => db.prepare('DELETE FROM traces WHERE timestamp < ?').run('2021-01-01T00:00:00.000Z').changes)).immediate()).toBe(150);
    await closed(first);
    const raw = openDriver(path, { driver: SEARCH_DRIVER });
    raw.pragma('wal_checkpoint(TRUNCATE)');
    raw.close();
    // Anti-theater: the rows are gone and zeroed, but the index's older segments still hold the word.
    expect(onDisk(path, word)).toBe(true);

    const next = await started(path);
    expect(owed(next)).toBe(0);
    await erased(next, path, word);
    integrity(next);
  });

  it('a merge that leaves the index one segment on a level below its last merges it again, into its oldest segment: none of the swept words are left (#758)', async () => {
    const path = tempDb();
    const s = await started(path);
    const db = dbOf(s);
    const levels = () => segmentsByLevel(db, 'trace_search');
    await oneSmallSegmentOnItsLastLevel(s, LOCAL_TENANT);

    // A segment written below one that size moves it down a level (FTS5's promotion), so the traces stored next put every segment on level 0, of three levels or more.
    const word = 'lkjhgfdsapoiuytrewqmnbvcxz';
    await s.insertTraces(LOCAL_TENANT, [
      { trace_id: 'a', agent_name: 'a', output: `old ${word} one`, timestamp: OLD },
      { trace_id: 'b', agent_name: 'a', output: `old ${word} two`, timestamp: OLD },
    ]);
    await s.checkpoint();
    expect(level0MergeKeepsDeletes(levels()), JSON.stringify(levels())).toBe(true);
    expect(levels().slice(1).every((l) => l.length === 0)).toBe(true);
    expect(onDisk(path, word)).toBe(true);

    // Merging level 0 writes level 1, not the oldest segment: FTS5 keeps what was deleted there, and calls one segment merged.
    expect(await s.deleteTracesOlderThan(LOCAL_TENANT, 30)).toBe(2);
    expect(owed(s)).toBe(0);
    expect(deletesKept(db, 'trace_search')).toBe(false);
    expect(onlyLast(levels())).toBe(true);
    await erased(s, path, word);
    integrity(s);
    expect((await s.queryTraces(LOCAL_TENANT, { search: 'kept' })).total).toBe(1);
    expect((await s.queryTraces(LOCAL_TENANT, { search: 'pad0' })).total).toBe(0);
  });

  it('--purge of one tenant, whose index FTS5 calls merged while it is one segment below its last level, merges it into its oldest segment: none of the purged words are left', async () => {
    const path = tempDb();
    const s = await started(path);
    const db = dbOf(s);
    await oneSmallSegmentOnItsLastLevel(s, LOCAL_TENANT);
    const other = asTenantId('acme');
    const word = 'mnbvcxzlkjhgfdsapoiuytrewq';
    await s.insertTraces(other, [
      { trace_id: 'a', agent_name: 'a', output: `${word} one`, timestamp: recent() },
      { trace_id: 'b', agent_name: 'a', output: `${word} two`, timestamp: recent() },
    ]);
    await s.checkpoint();
    // Every segment on level 0, of three levels or more: 'optimize' merges them into level 1, not into the oldest segment.
    expect(level0MergeKeepsDeletes(segmentsByLevel(db, 'trace_search'))).toBe(true);
    expect(segmentsByLevel(db, 'trace_search').slice(1).every((l) => l.length === 0)).toBe(true);
    expect(onDisk(path, word)).toBe(true);

    expect(await s.purge(other)).toEqual({ traces: 2, evalResults: 0 });
    expect(deletesKept(db, 'trace_search')).toBe(false);
    expect(onDisk(path, word), residue(s, path, word)).toBe(false);
    integrity(s);
    expect((await s.queryTraces(LOCAL_TENANT, { search: 'kept' })).total).toBe(1);
  });

  it('a merge step that throws is run again: the sweep returns once the merge it owes is done, and leaves none of the swept words', async () => {
    const path = tempDb();
    const log: Log = [];
    const s = await started(path, { log });
    const word = 'ikmjunhybgtvfrcdexswzaqlop';
    await s.insertTraces(LOCAL_TENANT, traces(600, SWEPT_BEFORE_A_FAILING_MERGE, word));
    await s.checkpoint();
    expect(onDisk(path, word)).toBe(true);
    expect(sweepEraseMode(SWEPT_BEFORE_A_FAILING_MERGE, 600)).toBe('merge');
    const fault = failMergeSteps(s, 2);
    expect(await s.deleteTracesOlderThan(LOCAL_TENANT, 30)).toBe(SWEPT_BEFORE_A_FAILING_MERGE);
    expect(fault.thrown()).toBe(2);
    expect(owed(s)).toBe(0);
    await erased(s, path, word);
    expect(log.filter(([level]) => level === 'warn')).toEqual([]);
    integrity(s);
  });

  it('a merge that keeps failing fails the sweep, which says what it deleted and why; the next sweep finishes the merge and leaves none of the swept words', async () => {
    const path = tempDb();
    const log: Log = [];
    const s = await started(path, { log });
    const word = 'okmijnuhbygvtfcrdxeszwaqpl';
    await s.insertTraces(LOCAL_TENANT, traces(600, SWEPT_BEFORE_A_FAILING_MERGE, word));
    expect(sweepEraseMode(SWEPT_BEFORE_A_FAILING_MERGE, 600)).toBe('merge');
    const fault = failMergeSteps(s, Infinity);
    await expect(s.deleteTracesOlderThan(LOCAL_TENANT, 30)).rejects.toThrow(/^the sweep deleted 10 trace\(s\), but merging the search index after it failed \(database is locked\)/);
    // Three attempts at the step, then the merge stopped: it is still owed, and the swept words are still in the index's pages.
    expect(fault.thrown()).toBe(3);
    expect(owed(s)).toBeGreaterThan(0);
    expect(log).toContainEqual(['warn', expect.stringMatching(/^Merging the search index after a retention sweep stopped \(database is locked\)/)]);
    await s.checkpoint();
    expect(onDisk(path, word)).toBe(true);

    fault.restore();
    expect(await s.deleteTracesOlderThan(LOCAL_TENANT, 30)).toBe(0);
    expect(owed(s)).toBe(0);
    await erased(s, path, word);
    integrity(s);
  });

  it('the evaluation sweep deletes in steps too', async () => {
    const s = await started(tempDb());
    const at = OLD;
    const db = dbOf(s);
    const insert = db.prepare("INSERT INTO eval_results (id, tenant_id, eval_type, output_text, score, passed, rule_results, suggestions, created_at) VALUES (?, 'local', 'completeness', 'x', 1, 1, '[]', '[]', ?)");
    db.transaction(() => {
      for (let i = 0; i < 2000; i += 1) insert.run(`e-${i}`, i < 1500 ? at : recent());
    })();
    const { value, turns } = await turnsDuring(s.deleteEvalResultsOlderThan(LOCAL_TENANT, 30));
    expect(value).toBe(1500);
    expect(turns).toBeGreaterThanOrEqual(2);
    expect(Number((db.prepare('SELECT COUNT(*) AS n FROM eval_results').get() as { n: number }).n)).toBe(500);
  });
});

describe('every connection that writes zeroes what it frees', () => {
  it('a connection opened for writing has secure_delete on', async () => {
    const path = tempDb();
    await started(path);
    const db = openDriver(path, { driver: SEARCH_DRIVER });
    try {
      const out = db.pragma('secure_delete') as { secure_delete: number } | Array<{ secure_delete: number }>;
      expect(Number((Array.isArray(out) ? out[0] : out).secure_delete)).toBe(1);
    } finally {
      db.close();
    }
  });

  it("the checkpoint worker's connection: a row it deletes leaves none of its text in iris.db or its WAL", async () => {
    const path = tempDb();
    const s = await started(path);
    // The worker starts at the store's first write.
    await s.insertTraces(LOCAL_TENANT, traces(1, 0, 'unused'));
    const worker = (s as unknown as { checkpointer?: { whenStarted(): Promise<boolean>; active: boolean; exec(sql: string): Promise<void> } }).checkpointer;
    expect(worker !== undefined && (await worker.whenStarted()) && worker.active).toBe(true);
    const word = 'ujmyhntgbrfvedcwsxqazplkoi';
    await worker!.exec(`CREATE TABLE scratch (t TEXT); WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < 50) INSERT INTO scratch (t) SELECT '${word} ' || i FROM n`);
    await s.checkpoint();
    // Anti-theater: the rows reached the file.
    expect(onDisk(path, word)).toBe(true);
    await worker!.exec('DELETE FROM scratch');
    await s.checkpoint();
    expect(onDisk(path, word), residue(s, path, word)).toBe(false);
  });
});

describe('an index retired at the start is erased in steps (#695)', () => {
  /**
   * A file whose index lost its triggers and kept its words, with one trace
   * deleted meanwhile: its words are then in the old index's pages alone,
   * which the rebuild must erase. A start without FTS5 left a file so until
   * the release that erases a forfeited index; here the triggers are
   * dropped by hand, as that start did.
   */
  async function retiredFile(word: string): Promise<string> {
    const path = tempDb();
    const s = await started(path);
    await s.insertTraces(LOCAL_TENANT, [
      ...traces(800, 0, word),
      { trace_id: 'gone', agent_name: 'a', output: `the only trace with ${word}`, timestamp: recent() },
      // One trace in the CJK stream, so both indexes are retired and rebuilt.
      { trace_id: 'cjk', agent_name: 'a', output: '退款已经批准了', timestamp: recent() },
    ]);
    await closed(s);
    const db = openDriver(path, { driver: SEARCH_DRIVER });
    try {
      db.pragma('secure_delete = ON');
      db.transaction(() => forfeitIndex(db)).immediate();
      expect(db.prepare("DELETE FROM traces WHERE trace_id = 'gone'").run().changes).toBe(1);
      db.pragma('wal_checkpoint(TRUNCATE)');
    } finally {
      db.close();
    }
    expect(onDisk(path, word)).toBe(true);
    return path;
  }

  const rowsLeft = (db: Driver) =>
    (db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name LIKE 'trace_search%retired%' AND sql NOT LIKE 'CREATE VIRTUAL TABLE%'").all() as Array<{ name: string }>).reduce(
      (sum, { name }) => sum + Number((db.prepare(`SELECT COUNT(*) AS n FROM ${name}`).get() as { n: number }).n),
      0,
    );

  it('each step deletes at most the rows it is given, zeroing what it frees, and the last drops the emptied tables', async () => {
    const word = 'wsxedcrfvtgbyhnujmikolpqaz';
    const path = await retiredFile(word);
    // Retire it, and close before the build's first step.
    const s = store(path);
    await s.initialize();
    await closed(s);

    const db = openDriver(path, { driver: SEARCH_DRIVER });
    db.pragma('secure_delete = ON');
    try {
      expect(retiredRemain(db)).toBe(true);
      let steps = 0;
      for (let left = rowsLeft(db); ; steps += 1) {
        const more = eraseRetiredStep(db, 16);
        const now = retiredRemain(db) ? rowsLeft(db) : 0;
        if (more) expect(left - now).toBeLessThanOrEqual(16);
        left = now;
        if (!more) break;
      }
      expect(steps).toBeGreaterThan(3);
      expect(retiredRemain(db)).toBe(false);
      db.pragma('wal_checkpoint(TRUNCATE)');
    } finally {
      db.close();
    }
    expect(onDisk(path, word)).toBe(false);
  });

  it('the rebuild erases it before indexing, a trace deleted while it was retired leaves none of its words, and FTS5’s integrity-check passes on both indexes', async () => {
    const word = 'edcrfvtgbyhnujmikolpqazwsx';
    const path = await retiredFile(word);
    const log: Log = [];
    const s = store(path, { log });
    await s.initialize();
    expect(retiredRemain(dbOf(s))).toBe(true);
    // Both indexes were retired: the words and the CJK stream.
    const retired = (dbOf(s).prepare("SELECT name FROM sqlite_master WHERE name IN ('trace_search_retired', 'trace_search_cjk_retired')").all() as Array<{ name: string }>).map((r) => r.name).sort();
    expect(retired).toEqual(['trace_search_cjk_retired', 'trace_search_retired']);
    const { value, turns } = await turnsDuring(s.whenSearchIndexReady());
    expect(value).toBe('ready');
    expect(turns).toBeGreaterThan(3);
    expect(retiredRemain(dbOf(s))).toBe(false);
    await s.checkpoint();
    expect(onDisk(path, word), residue(s, path, word)).toBe(false);
    integrity(s);
    expect((await s.queryTraces(LOCAL_TENANT, { search: 'ordinary' })).total).toBe(800);
    expect((await s.queryTraces(LOCAL_TENANT, { search: '批准' })).traces.map((t) => t.trace_id)).toEqual(['cjk']);
    expect(log[0]).toEqual(['info', expect.stringMatching(/^Search index: erasing the previous index, then indexing 801 of 801 stored trace\(s\) in the background/)]);
    expect(log.filter(([level]) => level === 'warn')).toEqual([]);
  });

  it('a connection that refuses writes to the shadow tables drops it in one statement, and says so; FTS5’s integrity-check passes on both indexes', async () => {
    const word = 'rfvtgbyhnujmikolpqazwsxedc';
    const path = await retiredFile(word);
    const log: Log = [];
    const s = store(path, { log });
    // What a connection in defensive mode with no way to turn it off answers.
    dbOf(s).writeShadowTables = () => {
      throw new Error('table trace_search_retired_data may not be modified');
    };
    await s.initialize();
    expect(await s.whenSearchIndexReady()).toBe('ready');
    expect(log).toContainEqual(['warn', expect.stringMatching(/dropped in one statement/)]);
    expect(retiredRemain(dbOf(s))).toBe(false);
    await s.checkpoint();
    expect(onDisk(path, word), residue(s, path, word)).toBe(false);
    integrity(s);
  });
});

describe('step sizes stay under the bound', () => {
  it('a step is sized to STEP_TARGET_MS from the work the last one did, and grows by at most half', () => {
    expect(STEP_TARGET_MS).toBe(35);
    // 100 traces in 70 ms: 50 next.
    expect(nextStepSize(100, 70, [8, 1024])).toBe(50);
    // 100 in 10 ms would scale to 350: at most 150.
    expect(nextStepSize(100, 10, [8, 1024])).toBe(150);
    // By what it did, not what it was allowed: a merge that wrote 20 rows of a 512-page budget in 1 ms grows from 20.
    expect(nextStepSize(20, 1, [16, 512])).toBe(30);
    // Within the range.
    expect(nextStepSize(10, 1000, [8, 1024])).toBe(8);
    expect(nextStepSize(1000, 1, [8, 1024])).toBe(1024);
  });

  it('the build turns automerge off in its steps and merges the levels in steps of its own: nothing is left to merge, automerge is back at 4, and the index is whole', async () => {
    const path = tempDb();
    const bare = await started(path, { fts5: false });
    await bare.insertTraces(LOCAL_TENANT, traces(3000, 0, 'unused'));
    await closed(bare);
    const s = await started(path);
    expect(await s.whenSearchIndexReady()).toBe('ready');
    const db = dbOf(s);
    // The merges the build's writes owed are done: a level merge finds nothing to do.
    expect(levelMergeStep(db, 512)).toBe(0);
    expect(Number((db.prepare("SELECT v FROM trace_search_config WHERE k = 'automerge'").get() as { v: number }).v)).toBe(4);
    integrity(s);
    expect((await s.queryTraces(LOCAL_TENANT, { search: 'ordinary' })).total).toBe(3000);
  });

  it('the merge a sweep owes reports the rows each step wrote, which sizes the next', async () => {
    const path = tempDb();
    const s = await started(path);
    await s.insertTraces(LOCAL_TENANT, traces(400, 200, 'zxcvbnmasdfghjklqwertyuiop'));
    const db = dbOf(s);
    db.transaction(() => deleteOwingMerge(db, () => db.prepare('DELETE FROM traces WHERE timestamp < ?').run('2021-01-01T00:00:00.000Z').changes)).immediate();
    const first = mergeOwedStep(db, 16);
    expect(first.written).toBeGreaterThan(0);
    let step = first;
    while (step.owed) step = mergeOwedStep(db, 512);
    expect(owed(s)).toBe(0);
    integrity(s);
  });
});

describe('the covering index is built after the start (search-index.ts, CREATE_FILTER_INDEX)', () => {
  it('a store from before the index opens without it, answers searches meanwhile, and has it once the background work is done', async () => {
    const path = tempDb();
    const bare = await started(path, { fts5: false });
    await bare.insertTraces(LOCAL_TENANT, traces(500, 0, 'unused'));
    await closed(bare);
    const log: Log = [];
    const s = store(path, { log });
    await s.initialize();
    const hasIndex = () => dbOf(s).prepare("SELECT 1 FROM sqlite_master WHERE type = 'index' AND name = ?").get(SEARCH_FILTER_INDEX) !== undefined;
    // initialize() did not build it: the start does not wait for a read of every trace row.
    expect(hasIndex()).toBe(false);
    expect((await s.queryTraces(LOCAL_TENANT, { search: 'ordinary', limit: 1 })).total).toBe(500);
    await s.whenIdle();
    expect(hasIndex()).toBe(true);
    expect(log).toContainEqual(['info', expect.stringMatching(/^Search index: the covering index for search filters was built after the start, in [\d.]+ s$/)]);
    integrity(s);
  });
});

describe('the build says what it is doing', () => {
  it('logs when it starts and when it is ready, with the counts and the time, and reports its progress', async () => {
    const path = tempDb();
    const bare = await started(path, { fts5: false });
    await bare.insertTraces(LOCAL_TENANT, traces(500, 0, 'unused'));
    await closed(bare);

    const log: Log = [];
    const s = store(path, { log });
    await s.initialize();
    expect(await s.searchStatus()).toEqual({ state: 'building', index: 'scan', total: 500, indexed: 0, cjk_pending: 0, retired: false });
    await s.whenSearchIndexReady();
    expect(await s.searchStatus()).toEqual({ state: 'ready', index: 'fts5', total: null, indexed: null, cjk_pending: 0, retired: false });
    const lines = log.map(([level, line]) => [level, line.replace(/[\d.]+ s$/, 'N s')]);
    // The covering index is built beside the build, so its line may come before or after the build's first.
    expect(lines[0]).toEqual(['info', 'Search index: indexing 500 of 500 stored trace(s) in the background; until it is done, a search reads the traces (the same results, slower)']);
    expect(lines.slice(1).sort()).toEqual([
      ['info', 'Search index ready: 500 trace(s) indexed in N s'],
      ['info', 'Search index: the covering index for search filters was built after the start, in N s'],
    ]);
  });

  it('reports no index on a SQLite without FTS5', async () => {
    const s = await started(tempDb(), { fts5: false });
    expect(await s.searchStatus()).toEqual({ state: 'unavailable', index: 'scan', total: null, indexed: null, cjk_pending: 0, retired: false });
  });
});
