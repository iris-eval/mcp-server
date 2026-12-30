import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { closeSync, existsSync, fstatSync, mkdtempSync, openSync, readFileSync, readSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { SqliteAdapter } from '../../../src/storage/sqlite-adapter.js';
import { openDriver, type Driver } from '../../../src/storage/driver.js';
import { driverHasFts5 } from './fts5-here.js';
import { assumeFts5, eraseForfeitedStep, forfeitedRemain, retiredRemain, indexKeptInFile, installSearchIndex, GENERATION_TABLE, EMPTY_FTS5_DATA, SEARCH_TABLES_SQL } from '../../../src/storage/search-index.js';
import { generateEvalId } from '../../../src/utils/ids.js';
import { LOCAL_TENANT, asTenantId } from '../../../src/types/tenant.js';
import type { Trace } from '../../../src/types/trace.js';
import type { EvalResult } from '../../../src/types/eval.js';

/*
 * #372 — retention and purge for stored text.
 *
 * Every eval row carries output_text verbatim (a PII detector stores the
 * PII it found), and eval_results.trace_id is ON DELETE SET NULL — so the
 * trace sweep left every evaluation behind forever, and deleting rows by
 * any path left their bytes readable in the file and in iris.db-wal.
 */

/*
 * A file's bytes, in parts, for a check of what is left on disk. SQLite's
 * wal-index header in iris.db-shm (wal.c, WalCkptInfo) holds its 8 lock
 * bytes at offset 120 (WALINDEX_LOCK_OFFSET, aLock[SQLITE_SHM_NLOCK]), then
 * nBackfillAttempted and an unused word (notUsed0) to byte 135. On Windows
 * os_win.c locks those bytes (WIN_SHM_BASE, 120, and WIN_SHM_DMS, 128) while
 * a write or a checkpoint runs, on the store's checkpoint thread too, and a
 * read of a locked byte is refused (EBUSY). Bytes 120 to 135 hold no row, so
 * the read of that file leaves them out.
 */
function bytesOf(path: string): Buffer[] {
  if (!path.endsWith('-shm')) return [readFileSync(path)];
  const fd = openSync(path, 'r');
  try {
    const size = fstatSync(fd).size;
    const parts: Buffer[] = [];
    for (const [from, to] of [[0, Math.min(size, 120)], [Math.min(size, 136), size]]) {
      if (to <= from) continue;
      const part = Buffer.alloc(to - from);
      readSync(fd, part, 0, to - from, from);
      parts.push(part);
    }
    return parts;
  } finally {
    closeSync(fd);
  }
}

/*
 * The cases that erase an index a file kept seed it, start a second store
 * on it and wait for the erasure and its checkpoint: up to 3.0 s each with
 * this file run two at a time on a laptop, more than half of the 5 s a test
 * gets in CI by default. 30 s is what ci.yml gives a store's tests on
 * Windows, where one that takes 1 s ran past 15 (run 52425687400); a smaller
 * number here would stand in the place of that one.
 */
vi.setConfig({ testTimeout: 30_000 });

const SENTINEL = 'SENTINEL-536-22-8145-quarterly-leak';

function trace(id: string, timestamp: string, output = 'ok'): Trace {
  return { trace_id: id, agent_name: 'retention-agent', output, timestamp };
}

function evalRow(traceId: string | undefined, outputText: string): EvalResult {
  return {
    id: generateEvalId(),
    trace_id: traceId,
    eval_type: 'safety',
    output_text: outputText,
    score: 0,
    passed: false,
    rule_results: [{ ruleName: 'no_pii', passed: false, score: 0, message: 'Potential PII detected: SSN' }],
  };
}

/** Rewrite created_at, which insertEvalResult always stamps with "now". */
function ageEval(adapter: SqliteAdapter, id: string, createdAt: string): void {
  (adapter as unknown as { db: { prepare(sql: string): { run(...a: unknown[]): unknown } } }).db
    .prepare('UPDATE eval_results SET created_at = ? WHERE id = ?')
    .run(createdAt, id);
}

describe('deleteEvalResultsOlderThan', () => {
  let adapter: SqliteAdapter;

  beforeEach(async () => {
    adapter = new SqliteAdapter(':memory:');
    await adapter.initialize();
  });

  afterEach(async () => {
    await adapter.close();
  });

  it('deletes evaluations older than the window and keeps recent ones — linked or not', async () => {
    await adapter.insertTrace(LOCAL_TENANT, trace('t-recent', new Date().toISOString()));
    const oldLinked = evalRow('t-recent', 'old linked');
    const oldUnlinked = evalRow(undefined, 'old unlinked');
    const recent = evalRow('t-recent', 'recent');
    for (const row of [oldLinked, oldUnlinked, recent]) await adapter.insertEvalResult(LOCAL_TENANT, row);
    ageEval(adapter, oldLinked.id, '2020-01-01T00:00:00.000Z');
    ageEval(adapter, oldUnlinked.id, '2020-01-02T00:00:00.000Z');

    const deleted = await adapter.deleteEvalResultsOlderThan(LOCAL_TENANT, 30);
    expect(deleted).toBe(2);

    const remaining = await adapter.queryEvalResults(LOCAL_TENANT, {});
    expect(remaining.total).toBe(1);
    expect(remaining.results[0].id).toBe(recent.id);
  });

  it('the trace sweep erases the text of the evaluations it orphans; the eval sweep removes the rows', async () => {
    await adapter.insertTrace(LOCAL_TENANT, trace('t-old', '2020-01-01T00:00:00.000Z'));
    const row = evalRow('t-old', SENTINEL);
    await adapter.insertEvalResult(LOCAL_TENANT, row);
    ageEval(adapter, row.id, '2020-01-01T00:00:00.000Z');

    expect(await adapter.deleteTracesOlderThan(LOCAL_TENANT, 30)).toBe(1);
    // 0.9.0: the evaluation survives the trace sweep with its verdict and
    // WITHOUT its text (this used to be the gap: the sentinel outlived the
    // trace verbatim, orphaned and readable). trace_id is NULLed.
    const afterTraces = await adapter.queryEvalResults(LOCAL_TENANT, {});
    expect(afterTraces.total).toBe(1);
    expect(afterTraces.results[0].output_text).toBe('');
    expect(afterTraces.results[0].erased_at).toBeDefined();
    expect(JSON.stringify(afterTraces.results[0])).not.toContain(SENTINEL);
    expect(afterTraces.results[0].trace_id).toBeFalsy();

    expect(await adapter.deleteEvalResultsOlderThan(LOCAL_TENANT, 30)).toBe(1);
    expect((await adapter.queryEvalResults(LOCAL_TENANT, {})).total).toBe(0);
  });

  it('scopes to the tenant', async () => {
    const tenantA = asTenantId('tenant-a');
    const tenantB = asTenantId('tenant-b');
    const a = evalRow(undefined, 'a');
    const b = evalRow(undefined, 'b');
    await adapter.insertEvalResult(tenantA, a);
    await adapter.insertEvalResult(tenantB, b);
    ageEval(adapter, a.id, '2020-01-01T00:00:00.000Z');
    ageEval(adapter, b.id, '2020-01-01T00:00:00.000Z');

    expect(await adapter.deleteEvalResultsOlderThan(tenantA, 1)).toBe(1);
    expect((await adapter.queryEvalResults(tenantA, {})).total).toBe(0);
    expect((await adapter.queryEvalResults(tenantB, {})).total).toBe(1);
  });
});

describe('purge + checkpoint on a file-backed database', () => {
  let dir: string;
  let dbPath: string;
  let adapter: SqliteAdapter;

  beforeEach(async () => {
    dir = mkdtempSync(join(tmpdir(), 'iris-purge-'));
    dbPath = join(dir, 'iris.db');
    adapter = new SqliteAdapter(dbPath);
    await adapter.initialize();
  });

  afterEach(async () => {
    await adapter.close();
    rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
  });

  const fileHolds = (path: string, needle: string): boolean => existsSync(path) && readFileSync(path).includes(needle);

  it('removes every trace, span and evaluation and leaves no copy of the text in iris.db or iris.db-wal', async () => {
    await adapter.insertTrace(LOCAL_TENANT, {
      ...trace('t-1', new Date().toISOString(), SENTINEL),
      spans: [{ span_id: 's-1', trace_id: 't-1', name: 'llm', kind: 'LLM', status_code: 'OK', start_time: new Date().toISOString() }],
    });
    await adapter.insertTrace(LOCAL_TENANT, trace('t-2', new Date().toISOString()));
    await adapter.insertEvalResult(LOCAL_TENANT, evalRow('t-1', SENTINEL));
    await adapter.insertEvalResult(LOCAL_TENANT, evalRow(undefined, 'clean'));

    // Anti-theater: the text really is on disk before the purge (WAL mode
    // lands fresh writes in the -wal file first).
    expect(fileHolds(dbPath, SENTINEL) || fileHolds(`${dbPath}-wal`, SENTINEL)).toBe(true);

    const counts = await adapter.purge(LOCAL_TENANT);
    expect(counts).toEqual({ traces: 2, evalResults: 2 });

    expect((await adapter.queryTraces(LOCAL_TENANT, {})).total).toBe(0);
    expect((await adapter.queryEvalResults(LOCAL_TENANT, {})).total).toBe(0);
    expect(await adapter.getSpansByTraceId(LOCAL_TENANT, 't-1')).toEqual([]);

    expect(fileHolds(dbPath, SENTINEL)).toBe(false);
    expect(fileHolds(`${dbPath}-wal`, SENTINEL)).toBe(false);
  });

  it('a retention sweep followed by checkpoint() leaves no copy of the swept text either', async () => {
    await adapter.insertTrace(LOCAL_TENANT, trace('t-old', '2020-01-01T00:00:00.000Z', SENTINEL));
    const row = evalRow('t-old', SENTINEL);
    await adapter.insertEvalResult(LOCAL_TENANT, row);
    ageEval(adapter, row.id, '2020-01-01T00:00:00.000Z');
    expect(fileHolds(dbPath, SENTINEL) || fileHolds(`${dbPath}-wal`, SENTINEL)).toBe(true);

    expect(await adapter.deleteTracesOlderThan(LOCAL_TENANT, 30)).toBe(1);
    expect(await adapter.deleteEvalResultsOlderThan(LOCAL_TENANT, 30)).toBe(1);
    await adapter.checkpoint();

    expect(fileHolds(dbPath, SENTINEL)).toBe(false);
    expect(fileHolds(`${dbPath}-wal`, SENTINEL)).toBe(false);
  });

  // purge(tenantId) is the embedder's per-tenant call and stays scoped; --purge calls purgeEveryTenant (below).
  it('purge is tenant-scoped', async () => {
    const other = asTenantId('other-tenant');
    await adapter.insertTrace(LOCAL_TENANT, trace('t-local', new Date().toISOString()));
    await adapter.insertTrace(other, trace('t-other', new Date().toISOString()));
    await adapter.insertEvalResult(other, evalRow('t-other', 'other'));

    expect(await adapter.purge(LOCAL_TENANT)).toEqual({ traces: 1, evalResults: 0 });
    expect((await adapter.queryTraces(other, {})).total).toBe(1);
    expect((await adapter.queryEvalResults(other, {})).total).toBe(1);
  });
});

/*
 * What --purge runs. The README says it deletes every stored trace, span
 * and evaluation; through 0.24.0 it called purge(LOCAL_TENANT), and a
 * second tenant's rows (an embedder writes them through the adapter)
 * survived it, text and all. Both drivers, each with the search index when
 * its SQLite has FTS5.
 */
describe.each(['native', 'node'] as const)('purgeEveryTenant, %s driver', (driver) => {
  const ACME = asTenantId('acme');
  // One word to the index's tokenizer. The tail is what the file is searched for: FTS5 can store a word as what follows the prefix it shares with the word before it.
  const MARK = 'zq7xwacmeonly4417';
  const TAIL = 'acmeonly4417';
  const CJK = '退款已经批准了';
  const indexed = driverHasFts5(driver);
  let dir: string;
  let dbPath: string;
  let adapter: SqliteAdapter;

  beforeEach(async () => {
    dir = mkdtempSync(join(tmpdir(), 'iris-purge-every-'));
    dbPath = join(dir, 'iris.db');
    adapter = new SqliteAdapter(dbPath, { driver });
    await adapter.initialize();
    await adapter.whenSearchIndexReady();
  });

  afterEach(async () => {
    await adapter.close();
    rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
  });

  const db = () => (adapter as unknown as { db: Driver }).db;
  const count = (sql: string, ...args: string[]) => Number((db().prepare(sql).get(...args) as { n: number }).n);
  const pragma = (name: string) => Number((db().prepare(`PRAGMA ${name}`).get() as Record<string, number>)[name]);
  const fileHolds = (path: string, needle: string): boolean => existsSync(path) && bytesOf(path).some((part) => part.includes(Buffer.from(needle, 'utf8')));
  const SEARCH_ROWS = ['trace_search_docs', 'trace_search_queue', 'trace_search_cjk_docs', 'trace_search_cjk_pending'];

  async function seed(tenant: typeof ACME, id: string, output: string): Promise<EvalResult> {
    const now = new Date().toISOString();
    await adapter.insertTrace(tenant, {
      trace_id: id,
      agent_name: 'purge-agent',
      output,
      timestamp: now,
      run_id: `run-${tenant}`,
      case_key: `case-${tenant}`,
      spans: [{ span_id: `s-${id}`, trace_id: id, name: 'tool', kind: 'TOOL', status_code: 'OK', start_time: now, attributes: { result: output } }],
    });
    const row = evalRow(id, output);
    await adapter.insertEvalResult(tenant, row);
    return row;
  }

  it('deletes every tenant’s traces, spans, evaluations, search-index and case rows, compacts the file, and leaves no copy of the second tenant’s text on disk', async () => {
    const localId = 'a'.repeat(32);
    const acmeId = 'b'.repeat(32);
    await seed(LOCAL_TENANT, localId, 'the local refund was approved');
    // Large enough to take pages of its own, so deleting it frees them and the compaction has something to drop.
    const acmeEval = await seed(ACME, acmeId, `acme ticket ${MARK} ${CJK} ${'acme filler text '.repeat(2000)}`);
    await adapter.insertEvalResult(ACME, evalRow(undefined, `unlinked ${MARK}`));
    // What a purge keeps, for one tenant as for every tenant: a label, a dataset, the pin.
    await adapter.insertVerdictLabel(ACME, { id: 'label-acme', evalId: acmeEval.id, ruleName: 'no_pii', label: 'right', note: null });
    await adapter.createDataset(ACME, { label: 'acme-gate', cases: [{ caseKey: `case-${ACME}`, expected: null }] });
    await adapter.setRunBaseline(ACME, `run-${ACME}`, true);

    // Anti-theater: both tenants' rows are there, the second tenant's in the search index too, and its text is on disk.
    expect((await adapter.queryTraces(ACME, { search: MARK })).traces.map((t) => t.trace_id)).toEqual([acmeId]);
    expect((await adapter.queryTraces(LOCAL_TENANT, {})).total).toBe(1);
    expect(count('SELECT COUNT(*) AS n FROM case_runs WHERE tenant_id = ?', ACME)).toBe(1);
    expect(count('SELECT COUNT(*) AS n FROM spans WHERE tenant_id = ?', ACME)).toBe(1);
    if (indexed) {
      expect(count('SELECT COUNT(*) AS n FROM trace_search_docs WHERE tenant_id = ?', ACME)).toBe(1);
      expect(count('SELECT COUNT(*) AS n FROM trace_search_cjk_docs')).toBe(1);
    }
    await adapter.checkpoint();
    expect(fileHolds(dbPath, TAIL)).toBe(true);
    const pagesBefore = pragma('page_count');

    expect(await adapter.purgeEveryTenant()).toEqual({ traces: 2, evalResults: 3, tenants: 2 });

    for (const tenant of [LOCAL_TENANT, ACME]) {
      expect((await adapter.queryTraces(tenant, {})).total, tenant).toBe(0);
      expect((await adapter.queryEvalResults(tenant, {})).total, tenant).toBe(0);
    }
    for (const table of ['traces', 'spans', 'eval_results', 'case_runs']) expect(count(`SELECT COUNT(*) AS n FROM ${table}`), table).toBe(0);
    if (indexed) for (const table of SEARCH_ROWS) expect(count(`SELECT COUNT(*) AS n FROM ${table}`), table).toBe(0);
    // Compacted: no free page left, and the file is smaller than it was.
    expect(pragma('freelist_count')).toBe(0);
    expect(pragma('page_count')).toBeLessThan(pagesBefore);
    for (const needle of [TAIL, CJK]) {
      expect(fileHolds(dbPath, needle), needle).toBe(false);
      expect(fileHolds(`${dbPath}-wal`, needle), needle).toBe(false);
    }

    // Kept, as purge keeps them for one tenant.
    expect(count('SELECT COUNT(*) AS n FROM verdict_labels WHERE tenant_id = ?', ACME)).toBe(1);
    expect(await adapter.getDataset(ACME, 'acme-gate')).not.toBeNull();
    expect(await adapter.getBaselineRun(ACME)).toBe(`run-${ACME}`);
  });

  it('counts the tenants that held anything, and answers zero on an empty file', async () => {
    expect(await adapter.purgeEveryTenant()).toEqual({ traces: 0, evalResults: 0, tenants: 0 });
    // An evaluation alone is a tenant's stored data too.
    await adapter.insertEvalResult(ACME, evalRow(undefined, 'unlinked'));
    await adapter.insertTrace(LOCAL_TENANT, trace('t-local', new Date().toISOString()));
    expect(await adapter.purgeEveryTenant()).toEqual({ traces: 1, evalResults: 1, tenants: 2 });
  });

  /*
   * A file that kept a search index, opened with storage.searchIndex off:
   * the start retires the index (renames it) and erases it in steps after
   * the start, and a --purge exits before that is done. Here the erase is
   * held, by a connection whose writes to the shadow tables fail, so the
   * purge meets all of the retired index every time.
   */
  const LOCAL_ID = 'a'.repeat(32);
  const ACME_ID = 'b'.repeat(32);
  /** Where FTS5 is: this driver, or better-sqlite3 where this driver's SQLite has none. */
  const keeper = indexed ? driver : 'native';
  const files = () => [dbPath, `${dbPath}-wal`, `${dbPath}-shm`];
  const holdTheErase = () => {
    db().writeShadowTables = (() => {
      throw new Error('held by the test');
    }) as Driver['writeShadowTables'];
  };

  async function reopen(options: ConstructorParameters<typeof SqliteAdapter>[1], beforeInitialize?: () => void): Promise<void> {
    await adapter.close();
    adapter = new SqliteAdapter(dbPath, options);
    beforeInitialize?.();
    await adapter.initialize();
  }

  async function fileThatKeptAnIndex(): Promise<void> {
    // Written with the index on: by this driver where its SQLite has FTS5, by better-sqlite3 where it has none.
    await reopen({ driver: keeper });
    await seed(LOCAL_TENANT, LOCAL_ID, 'the local refund was approved');
    await seed(ACME, ACME_ID, `acme ticket ${MARK} ${CJK}`);
    // A search indexes what waits before it reads.
    expect((await adapter.queryTraces(ACME, { search: MARK })).total).toBe(1);
    expect(count('SELECT COUNT(*) AS n FROM trace_search_docs')).toBe(2);
  }

  async function retiredAndHeld(): Promise<Array<[string, string]>> {
    const log: Array<[string, string]> = [];
    await reopen({ driver, searchIndex: 'off', log: (level, line) => log.push([level, line]) }, holdTheErase);
    // Anti-theater: the start retired the index, and its erase stopped before it erased a row.
    expect(await adapter.whenSearchIndexReady()).toBe('off');
    expect(log).toContainEqual(['warn', expect.stringMatching(/^Erasing the search index stopped \(held by the test\)/)]);
    expect(retiredRemain(db())).toBe(true);
    expect(count('SELECT COUNT(*) AS n FROM trace_search_docs_retired')).toBe(2);
    await adapter.checkpoint();
    expect(fileHolds(dbPath, TAIL)).toBe(true);
    return log;
  }

  /** Rows in the search index's tables, kept or retired, but each FTS5 table's own settings (`_config`), which a start with FTS5 opens it by, and the `_data` records FTS5 keeps in an empty table (EMPTY_FTS5_DATA), which hold no trace's text. */
  const EMPTY = `(${EMPTY_FTS5_DATA.map(([id, block]) => `(id = ${id} AND block = X'${Buffer.from(block).toString('hex')}')`).join(' OR ')})`;
  const indexRows = () =>
    (db().prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name LIKE 'trace_search%' AND name NOT LIKE '%_config' AND sql NOT LIKE 'CREATE VIRTUAL TABLE%'").all() as Array<{ name: string }>).reduce(
      (sum, { name }) => sum + count(`SELECT COUNT(*) AS n FROM ${name}${name === 'trace_search_data' || name === 'trace_search_cjk_data' ? ` WHERE NOT ${EMPTY}` : ''}`),
      0,
    );

  it('drops the index a file kept before the index was turned off, in the purge’s transaction, so no word or id of a deleted trace is left on disk', async () => {
    await fileThatKeptAnIndex();
    if (indexed) await retiredAndHeld();
    // No FTS5 here to retire the index with: the start forfeits it (below), and the purge, made before the erasure begins as --purge makes it, meets it whole.
    else await reopen({ driver, searchIndex: 'off' });
    // Anti-theater: the index's rows are in the file as the purge begins.
    expect(indexRows()).toBeGreaterThan(0);

    expect(await adapter.purgeEveryTenant()).toEqual({ traces: 2, evalResults: 2, tenants: 2 });

    expect(retiredRemain(db())).toBe(false);
    expect(indexRows()).toBe(0);
    for (const table of ['traces', 'spans', 'eval_results', 'case_runs']) expect(count(`SELECT COUNT(*) AS n FROM ${table}`), table).toBe(0);
    for (const needle of [TAIL, CJK, LOCAL_ID, ACME_ID]) for (const file of files()) expect(fileHolds(file, needle), `${needle} in ${file}`).toBe(false);
  });

  it('purge(tenantId) drops the retired index too: the purged tenant’s words and ids go, and the other tenant’s rows stay', async () => {
    await fileThatKeptAnIndex();
    if (indexed) await retiredAndHeld();
    else await reopen({ driver, searchIndex: 'off' });
    expect(indexRows()).toBeGreaterThan(0);

    expect(await adapter.purge(ACME)).toEqual({ traces: 1, evalResults: 1 });

    expect(retiredRemain(db())).toBe(false);
    expect(indexRows()).toBe(0);
    expect(count('SELECT COUNT(*) AS n FROM traces WHERE tenant_id = ?', ACME)).toBe(0);
    // The other tenant's trace stays, and a search finds it: with the index off, a search reads the traces.
    expect((await adapter.queryTraces(LOCAL_TENANT, { search: 'refund' })).traces.map((t) => t.trace_id)).toEqual([LOCAL_ID]);
    for (const needle of [TAIL, CJK, ACME_ID]) for (const file of files()) expect(fileHolds(file, needle), `${needle} in ${file}`).toBe(false);
  });

  it.each([
    ['kept', 'every'],
    ['retired', 'every'],
    ['kept', 'acme'],
    ['retired', 'acme'],
  ] as const)('where this SQLite has no FTS5, the purge empties the index the file %s in its transaction, so no word or id of a deleted trace is left on disk (tenants: %s)', async (state, purged) => {
    await fileThatKeptAnIndex();
    if (state === 'retired') {
      // Retired by a start with FTS5 and the index off, its erase held, then closed.
      await reopen({ driver: keeper, searchIndex: 'off' }, holdTheErase);
      expect(await adapter.whenSearchIndexReady()).toBe('off');
    }
    // This connection answers as a SQLite without FTS5 does (Node's built-in before 22.16 is one).
    await reopen({ driver }, () => assumeFts5(db(), false));
    // Anti-theater: the index this connection can neither read nor drop is in the file, whole, as the purge begins (before the erasure does, as with --purge).
    const present = (db().prepare("SELECT name FROM sqlite_master WHERE name IN ('trace_search', 'trace_search_retired')").all() as Array<{ name: string }>).map((r) => r.name);
    expect(present).toEqual([state === 'kept' ? 'trace_search' : 'trace_search_retired']);
    expect(indexRows()).toBeGreaterThan(0);

    if (purged === 'every') expect(await adapter.purgeEveryTenant()).toEqual({ traces: 2, evalResults: 2, tenants: 2 });
    else expect(await adapter.purge(ACME)).toEqual({ traces: 1, evalResults: 1 });

    // The whole index is emptied: this SQLite cannot keep it, so no tenant's words in it are of use.
    expect(indexRows()).toBe(0);
    for (const table of ['traces', 'spans', 'eval_results', 'case_runs']) {
      if (purged === 'every') expect(count(`SELECT COUNT(*) AS n FROM ${table}`), table).toBe(0);
      else expect(count(`SELECT COUNT(*) AS n FROM ${table} WHERE tenant_id = ?`, ACME), table).toBe(0);
    }
    await adapter.checkpoint();
    for (const needle of purged === 'every' ? [TAIL, CJK, LOCAL_ID, ACME_ID] : [TAIL, CJK, ACME_ID]) for (const file of files()) expect(fileHolds(file, needle), `${needle} in ${file}`).toBe(false);
    // The local trace stays, and a search finds it on the traces.
    if (purged === 'acme') expect((await adapter.queryTraces(LOCAL_TENANT, { search: 'refund' })).traces.map((r) => r.trace_id)).toEqual([LOCAL_ID]);
    if (state === 'kept') {
      // A process with FTS5 that reads the emptied index (a release without the check) finds it empty and whole.
      await adapter.close();
      const reader = openDriver(dbPath, { driver: keeper });
      try {
        expect(Number((reader.prepare("SELECT COUNT(*) AS n FROM trace_search WHERE trace_search MATCH 'refund'").get() as { n: number }).n)).toBe(0);
        expect(reader.prepare('PRAGMA integrity_check').all()).toEqual([{ integrity_check: 'ok' }]);
      } finally {
        reader.close();
      }
      adapter = new SqliteAdapter(dbPath, { driver });
      await adapter.initialize();
    }
  });

  it('a start where this SQLite has no FTS5 erases the index the file kept, after the start: no word or id of a trace deleted or swept since is left on disk, and the next start with FTS5 builds a new index', async () => {
    await fileThatKeptAnIndex();
    const log: Array<[string, string]> = [];
    await reopen({ driver, log: (level, line) => log.push([level, line]) }, () => assumeFts5(db(), false));
    expect(await adapter.whenSearchIndexReady()).toBe('unavailable');
    expect(await adapter.deleteTrace(ACME, ACME_ID)).toBe(true);
    // The sweep: the local trace is older than a window of 0 days.
    expect(await adapter.deleteTracesOlderThan(LOCAL_TENANT, 0)).toBe(1);
    await adapter.whenIdle();

    expect(indexRows()).toBe(0);
    // What a start with FTS5 opens the tables by stays.
    expect(count('SELECT COUNT(*) AS n FROM trace_search_config')).toBeGreaterThan(0);
    for (const needle of [TAIL, CJK, LOCAL_ID, ACME_ID]) for (const file of files()) expect(fileHolds(file, needle), `${needle} in ${file}`).toBe(false);
    expect(log).toContainEqual(['info', expect.stringMatching(/so it is being erased in the background/)]);
    expect(log).toContainEqual(['info', expect.stringMatching(/^Search index erased in /)]);
    expect(log.filter(([level]) => level === 'warn')).toEqual([]);

    // With FTS5 again: the start retires the erased index, reading none of it, drops it, and builds a new one.
    await reopen({ driver: keeper });
    await seed(LOCAL_TENANT, 'c'.repeat(32), 'a refund approved after the erasure');
    expect(await adapter.whenSearchIndexReady()).toBe('ready');
    expect((await adapter.queryTraces(LOCAL_TENANT, { search: 'refund' })).traces.map((t) => t.trace_id)).toEqual(['c'.repeat(32)]);
    expect(retiredRemain(db())).toBe(false);
    for (const fts of ['trace_search', 'trace_search_cjk']) db().exec(`INSERT INTO ${fts} (${fts}, rank) VALUES ('integrity-check', 1)`);
    expect(db().prepare('PRAGMA integrity_check').all()).toEqual([{ integrity_check: 'ok' }]);
  });

  /*
   * Until the checkpoint thread is up, a step's commit can checkpoint the
   * write-ahead log on the store's own connection, on the event loop. The
   * thread's report that it has started is held here until the erasure has
   * waited for it, or ended, and the index is counted then: the order is
   * read off the file, at any speed.
   */
  it('a start without FTS5 makes no step of the erasure until the checkpoint thread reports it has started', async () => {
    await fileThatKeptAnIndex();
    const whole = indexRows();
    expect(whole).toBeGreaterThan(0);
    let report: (() => void) | undefined;
    let holds!: () => void;
    const held = new Promise<void>((resolve) => (holds = resolve));
    let waits!: () => void;
    const waited = new Promise<'waits'>((resolve) => (waits = () => resolve('waits')));
    type Thread = { emit(event: string | symbol, ...args: unknown[]): boolean };
    type Store = { ensureCheckpointer(): void; checkpointer?: { whenStarted(): Promise<boolean>; worker: Thread }; forfeitErase?: Promise<void> };
    await reopen({ driver: keeper, fts5: false }, () => {
      const store = adapter as unknown as Store;
      const ensure = store.ensureCheckpointer.bind(adapter);
      store.ensureCheckpointer = () => {
        const had = store.checkpointer;
        ensure();
        const started = store.checkpointer;
        if (!started || started === had) return;
        const emit = started.worker.emit.bind(started.worker);
        started.worker.emit = (event, ...args) => {
          if (event !== 'message' || !(args[0] as { ready?: boolean }).ready || report) return emit(event, ...args);
          report = () => void emit(event, ...args);
          holds();
          return true;
        };
        const whenStarted = started.whenStarted.bind(started);
        started.whenStarted = () => {
          waits();
          return whenStarted();
        };
      };
    });
    const erase = (adapter as unknown as Store).forfeitErase;
    expect(erase).toBeDefined();
    const first = await Promise.race([waited, erase!.then(() => 'ended' as const)]);
    await held;
    const atReport = indexRows();
    report!();
    await adapter.whenIdle();

    // Not a row erased while the report was held; anti-theater: the erasure waited for the thread, and ran to the end once the report came.
    expect(atReport).toBe(whole);
    expect(first).toBe('waits');
    expect(indexRows()).toBe(0);
  });

  it('the erasure of a forfeited index erases nothing once a start with FTS5 has put the triggers back: what is in the file then is that start’s index', async () => {
    await fileThatKeptAnIndex();
    const rows = indexRows();
    expect(rows).toBeGreaterThan(0);
    expect(forfeitedRemain(db())).toBe(false);
    expect(eraseForfeitedStep(db(), 1_000)).toBe('stopped');
    expect(indexRows()).toBe(rows);
    expect((await adapter.queryTraces(ACME, { search: MARK })).search?.index).toBe('fts5');
  });

  /*
   * A server that keeps the index, and another process, whose SQLite has no
   * FTS5, starts on the file and forfeits it: what the server does next
   * finds the index gone from under it, whichever way it meets it.
   */
  const firstContact = {
    // A search, sent to the index it still counts as kept.
    search: async () => {
      const found = await adapter.queryTraces(ACME, { search: MARK });
      expect(found.traces.map((t) => t.trace_id)).toEqual([ACME_ID]);
      expect(found.search?.index).toBe('scan');
    },
    // An export of a search, with a trace on the queue that a writer which does not check put there after the forfeit.
    export: async () => {
      db().prepare('INSERT INTO trace_search_queue (trace_id) VALUES (?)').run(ACME_ID);
      const ids: string[] = [];
      for await (const batch of adapter.exportTraces(ACME, { search: MARK })) for (const record of batch) ids.push(record.trace.trace_id);
      expect(ids).toEqual([ACME_ID]);
    },
    // A batch large enough to be indexed in the transaction that stores it (the search after it comes below).
    insert: async () => {
      const now = new Date().toISOString();
      await adapter.insertTraces(LOCAL_TENANT, Array.from({ length: 120 }, (_, i) => ({ trace_id: `bulk-${i}`, agent_name: 'purge-agent', output: `bulk refund ${i}`, timestamp: now })));
    },
    // The queue drained at a checkpoint, holding a trace a writer which does not check put there after the forfeit.
    drain: async () => {
      db().prepare('INSERT INTO trace_search_queue (trace_id) VALUES (?)').run(ACME_ID);
      await adapter.checkpoint();
    },
    // A sweep of 1 of 2 indexed traces, which erases by the merge it would owe.
    sweep: async () => {
      expect(await adapter.deleteTracesOlderThan(LOCAL_TENANT, 0)).toBe(1);
    },
    purge: async () => {
      expect(await adapter.purge(ACME)).toEqual({ traces: 1, evalResults: 1 });
    },
  } as const;

  it.each(Object.keys(firstContact) as Array<keyof typeof firstContact>)(
    'a server that keeps the index stops keeping it when another process, whose SQLite has no FTS5, forfeits it, and its %s goes through: no word of a trace deleted since is left on disk',
    async (contact) => {
      await fileThatKeptAnIndex();
      const log: Array<[string, string]> = [];
      await reopen({ driver: keeper, log: (level, line) => log.push([level, line]) });
      expect(await adapter.whenSearchIndexReady()).toBe('ready');
      // A search and a sweep that deletes nothing: each of its connections has found the index kept before the forfeit.
      expect((await adapter.queryTraces(ACME, { search: MARK })).search?.index).toBe('fts5');
      expect(await adapter.deleteTracesOlderThan(LOCAL_TENANT, 36_500)).toBe(0);
      // The other process, as a SQLite without FTS5 answers (one driver to a process: this one's, told it has no FTS5).
      const other = new SqliteAdapter(dbPath, { driver: keeper, fts5: false });
      await other.initialize();
      try {
        expect(await other.whenSearchIndexReady()).toBe('unavailable');
        await other.whenIdle();
        // Anti-theater: the index is erased under this server, which has not read the file since and still counts it as kept.
        expect(indexRows()).toBe(0);
        expect((adapter as unknown as { searchIndex: string }).searchIndex).toBe('ready');

        await firstContact[contact]();

        // Read from the store, not through health, which reads the file itself.
        expect((adapter as unknown as { searchIndex: string }).searchIndex).toBe('unavailable');
        expect(log.filter(([level]) => level === 'warn')).toEqual([['warn', expect.stringMatching(/^Search index: another process opened this database with a SQLite that has no FTS5 and set the index aside/)]]);
        // Its writes and searches go on, on the traces.
        expect((await adapter.queryTraces(LOCAL_TENANT, { search: 'refund' })).total).toBe(contact === 'insert' ? 121 : contact === 'sweep' ? 0 : 1);
        if (contact !== 'purge') expect(await adapter.deleteTrace(ACME, ACME_ID)).toBe(true);
        await adapter.whenIdle();
        await adapter.checkpoint();
        expect(indexRows()).toBe(0);
        for (const needle of [TAIL, CJK, ACME_ID]) for (const file of files()) expect(fileHolds(file, needle), `${needle} in ${file}`).toBe(false);
      } finally {
        await other.close();
      }
    },
  );

  it('a search that meets an index another process set aside, with a trace queued that no process indexes, answers whole and does not wait for the queue', async () => {
    await fileThatKeptAnIndex();
    // A short budget for a search: one that waited on the queue would run it out, and its answer would say it is not complete.
    await reopen({ driver: keeper, searchBudgetMs: 2_000 });
    expect(await adapter.whenSearchIndexReady()).toBe('ready');
    expect((await adapter.queryTraces(ACME, { search: MARK })).search?.index).toBe('fts5');
    const other = new SqliteAdapter(dbPath, { driver: keeper, fts5: false });
    await other.initialize();
    // This server's erasure of the set-aside index, held before its first step (each waits on beforeWriteStep), so nothing empties the queue meanwhile.
    const paced = adapter as unknown as { beforeWriteStep: () => Promise<void> };
    const step = paced.beforeWriteStep.bind(adapter);
    let release!: () => void;
    const held = new Promise<void>((resolve) => (release = resolve));
    paced.beforeWriteStep = () => held.then(step);
    try {
      expect(await other.whenSearchIndexReady()).toBe('unavailable');
      await other.whenIdle();
      expect(indexRows()).toBe(0);
      // A trace queued after the forfeit, as a writer that does not check leaves one, and which no process here indexes.
      db().prepare('INSERT INTO trace_search_queue (trace_id) VALUES (?)').run(ACME_ID);
      const found = await adapter.queryTraces(ACME, { search: MARK });
      expect(found.search?.index).toBe('scan');
      expect(found.search?.complete).toBe(true);
      expect(found.traces.map((t) => t.trace_id)).toEqual([ACME_ID]);
      // Anti-theater: the queue held the trace through the search, and this server stopped keeping the index.
      expect(count('SELECT COUNT(*) AS n FROM trace_search_queue')).toBe(1);
      expect((adapter as unknown as { searchIndex: string }).searchIndex).toBe('unavailable');
    } finally {
      release();
      await other.close();
    }
    await adapter.whenIdle();
    expect(count('SELECT COUNT(*) AS n FROM trace_search_queue')).toBe(0);
  });

  /** A store told its SQLite has no FTS5 (this one's has), its background write steps each made `pauseMs` after the one before, so the test acts between two of them. */
  function pacedOther(pauseMs: number, log?: Array<[string, string]>): SqliteAdapter {
    const other = new SqliteAdapter(dbPath, { driver: keeper, fts5: false, ...(log ? { log: (level, line) => log.push([level, line]) } : {}) });
    const paced = other as unknown as { beforeWriteStep: () => Promise<void> };
    const step = paced.beforeWriteStep.bind(other);
    paced.beforeWriteStep = async () => {
      await new Promise((r) => setTimeout(r, pauseMs));
      return step();
    };
    return other;
  }
  /** Primed as a running server is: its search and its sweep's connections found the index kept. */
  async function primedKeeper(log: Array<[string, string]>): Promise<string[]> {
    await fileThatKeptAnIndex();
    await reopen({ driver: keeper, log: (level, line) => log.push([level, line]) });
    expect(await adapter.whenSearchIndexReady()).toBe('ready');
    expect((await adapter.queryTraces(ACME, { search: MARK })).search?.index).toBe('fts5');
    expect(await adapter.deleteTracesOlderThan(LOCAL_TENANT, 36_500)).toBe(0);
    return byName();
  }
  /** The index's triggers and FTS5 table, by name: what a check of names alone reads. */
  const byName = () =>
    (db().prepare("SELECT type || ' ' || name AS o FROM sqlite_master WHERE (type = 'trigger' AND name LIKE 'trace_search%') OR (type = 'table' AND name = 'trace_search') ORDER BY 1").all() as Array<{ o: string }>).map((r) => r.o);
  const openedOn = (store: SqliteAdapter) => (store as unknown as { db: Driver }).db;
  const FORFEITED = /^Search index: another process opened this database with a SQLite that has no FTS5 and set the index aside/;

  /*
   * The other process sets the index aside and closes before its erasure
   * ends. The server that kept the index meets the file next by a delete,
   * or by its health, and no search follows: it stops keeping the index
   * there, and erases the rest.
   */
  const meets = {
    'deletes a trace': async () => expect(await adapter.deleteTrace(ACME, ACME_ID)).toBe(true),
    'reports its health': async () => expect((await adapter.searchStatus()).state).toBe('unavailable'),
  } as const;
  it.each(Object.keys(meets) as Array<keyof typeof meets>)(
    'a server that keeps the index, when the process that set it aside closed before its erasure ended, stops keeping it as it %s, with no search, and erases the rest: no word or id of the deleted trace is left on disk',
    async (contact) => {
      const log: Array<[string, string]> = [];
      expect((await primedKeeper(log)).length).toBe(11);
      const other = pacedOther(0);
      await other.initialize();
      expect(await other.whenSearchIndexReady()).toBe('unavailable');
      await other.close();
      // Anti-theater: the index is set aside, its triggers gone, and most of it is still in the file.
      expect(byName()).toEqual(['table trace_search']);
      expect(forfeitedRemain(db())).toBe(true);
      expect(indexRows()).toBeGreaterThan(0);
      expect((adapter as unknown as { searchIndex: string }).searchIndex).toBe('ready');

      await meets[contact]();
      if (contact !== 'deletes a trace') expect(await adapter.deleteTrace(ACME, ACME_ID)).toBe(true);
      await adapter.whenIdle();

      expect((adapter as unknown as { searchIndex: string }).searchIndex).toBe('unavailable');
      expect(log.filter(([level]) => level === 'warn')).toEqual([['warn', expect.stringMatching(FORFEITED)]]);
      await adapter.checkpoint();
      expect(indexRows()).toBe(0);
      for (const needle of [TAIL, CJK, ACME_ID]) for (const file of files()) expect(fileHolds(file, needle), `${needle} in ${file}`).toBe(false);
    },
  );

  /** A later start with FTS5, which puts an index and its triggers back and closes before the index holds a trace. */
  const laterStarts = {
    // This release's: it builds the new index after its start.
    'this release': async () => {
      const third = new SqliteAdapter(dbPath, { driver: keeper });
      await third.initialize();
      await third.close();
    },
    // One from before the generation was recorded, which puts the triggers back and changes no generation.
    'a release that records no generation': async () => {
      const third = openDriver(dbPath, { driver: keeper });
      try {
        third.transaction(() => {
          installSearchIndex(third);
          third.exec(`UPDATE ${GENERATION_TABLE} SET generation = generation - 1`);
        }).immediate();
      } finally {
        third.close();
      }
    },
  } as const;
  it.each(Object.keys(laterStarts) as Array<keyof typeof laterStarts>)('a server that keeps the index stops keeping it once a start without FTS5 set it aside and a later start with FTS5 of %s put an index back in its place, holding no trace yet: its search reads the traces and finds them all', async (later) => {
    const log: Array<[string, string]> = [];
    const kept = await primedKeeper(log);
    const other = new SqliteAdapter(dbPath, { driver: keeper, fts5: false });
    await other.initialize();
    await other.whenIdle();
    await other.close();
    await laterStarts[later]();
    // Anti-theater: the file holds an index and every trigger, by name the ones this server kept, and the index holds no trace yet.
    expect(byName()).toEqual(kept);
    expect(count('SELECT COUNT(*) AS n FROM trace_search_docs')).toBe(0);
    expect((adapter as unknown as { searchIndex: string }).searchIndex).toBe('ready');

    const found = await adapter.queryTraces(LOCAL_TENANT, { search: 'refund' });
    expect(found.traces.map((t) => t.trace_id)).toEqual([LOCAL_ID]);
    expect(found.search?.index).toBe('scan');
    expect((await adapter.queryTraces(ACME, { search: MARK })).traces.map((t) => t.trace_id)).toEqual([ACME_ID]);
    expect((adapter as unknown as { searchIndex: string }).searchIndex).toBe('unavailable');
    expect(log.filter(([level]) => level === 'warn')).toEqual([['warn', expect.stringMatching(FORFEITED)]]);
    // The new index is left to the start that made it: this server erases none of it.
    await adapter.whenIdle();
    expect(byName()).toEqual(kept);
    expect(indexKeptInFile(db())).toBe(false);
  });

  it('the records an empty FTS5 table holds, which the erasure leaves in each kept FTS5 table, are the ones FTS5 writes, for a new table and for one emptied with delete-all', () => {
    const scratch = openDriver(join(dir, 'fts5-empty.db'), { driver: keeper });
    try {
      for (const sql of SEARCH_TABLES_SQL) scratch.exec(sql);
      const data = (table: string) => (scratch.prepare(`SELECT id, block FROM ${table}_data ORDER BY id`).all() as Array<{ id: number; block: Uint8Array }>).map((r) => [Number(r.id), Buffer.from(r.block).toString('hex')]);
      const expected = EMPTY_FTS5_DATA.map(([id, block]) => [id, Buffer.from(block).toString('hex')]);
      for (const table of ['trace_search', 'trace_search_cjk']) {
        expect(data(table), `${table}, new`).toEqual(expected);
        const columns = (scratch.prepare(`SELECT name FROM pragma_table_info('${table}')`).all() as Array<{ name: string }>).map((r) => r.name);
        scratch.prepare(`INSERT INTO ${table} (rowid, ${columns.join(', ')}) VALUES (1, ${columns.map(() => '?').join(', ')})`).run(...columns.map(() => 'refund approved 退款已经批准了'));
        expect(data(table)).not.toEqual(expected);
        scratch.exec(`INSERT INTO ${table} (${table}) VALUES ('delete-all')`);
        expect(data(table), `${table}, after delete-all`).toEqual(expected);
      }
    } finally {
      scratch.close();
    }
  });

  it('after the erasure, a process with FTS5 that still writes the forfeited index (a release from before the erasure) finds it empty and whole, and a sweep without FTS5 erases what it wrote', async () => {
    await fileThatKeptAnIndex();
    // On the copy of SQLite that writes the index next (one copy to a file in a process), told it has no FTS5.
    await reopen({ driver: keeper }, () => assumeFts5(db(), false));
    expect(await adapter.whenSearchIndexReady()).toBe('unavailable');
    await adapter.whenIdle();
    expect(indexRows()).toBe(0);
    expect(forfeitedRemain(db())).toBe(false);

    // That process, as it indexes 150 traces in one transaction and searches them.
    const older = openDriver(dbPath, { driver: keeper });
    const MARKS = 'zq7xwolderwriter3391';
    const ids = Array.from({ length: 150 }, (_, i) => `older-${String(i).padStart(3, '0')}-${'e'.repeat(20)}`);
    try {
      const columns = (older.prepare("SELECT name FROM pragma_table_info('trace_search')").all() as Array<{ name: string }>).map((r) => r.name);
      const doc = older.prepare('INSERT INTO trace_search_docs (tenant_id, trace_id) VALUES (?, ?)');
      const add = older.prepare(`INSERT INTO trace_search (rowid, ${columns.join(', ')}) VALUES (?, ${columns.map(() => '?').join(', ')})`);
      older.transaction(() => {
        for (const id of ids) add.run(Number(doc.run(LOCAL_TENANT, id).lastInsertRowid), ...columns.map(() => `${MARKS} ${id}`));
      }).immediate();
      expect(Number((older.prepare('SELECT COUNT(*) AS n FROM trace_search WHERE trace_search MATCH ?').get(MARKS) as { n: number }).n)).toBe(150);
      expect(older.prepare('PRAGMA integrity_check').all()).toEqual([{ integrity_check: 'ok' }]);
    } finally {
      older.close();
    }
    expect(forfeitedRemain(db())).toBe(true);

    // The sweep: nothing is old enough, and it returns once what that process wrote is erased.
    expect(await adapter.deleteTracesOlderThan(LOCAL_TENANT, 36_500)).toBe(0);
    expect(indexRows()).toBe(0);
    await adapter.checkpoint();
    for (const needle of [MARKS.slice(5), ids[0], ids[149]]) for (const file of files()) expect(fileHolds(file, needle), `${needle} in ${file}`).toBe(false);
    const reader = openDriver(dbPath, { driver: keeper });
    try {
      expect(Number((reader.prepare('SELECT COUNT(*) AS n FROM trace_search WHERE trace_search MATCH ?').get(MARKS) as { n: number }).n)).toBe(0);
    } finally {
      reader.close();
    }
  });

  it('a start with FTS5 that puts the index back part way through the erasure stops it there, and the log says so rather than that the index was erased', async () => {
    await fileThatKeptAnIndex();
    await adapter.close();
    const log: Array<[string, string]> = [];
    const other = pacedOther(400, log);
    await other.initialize();
    try {
      // The erasure logs its start once a step is made.
      while (!log.some(([, line]) => /being erased in the background/.test(line))) await new Promise((r) => setTimeout(r, 5));
      // Anti-theater: more is to erase, in the steps to come.
      expect(forfeitedRemain(openedOn(other))).toBe(true);
      adapter = new SqliteAdapter(dbPath, { driver: keeper });
      await adapter.initialize();
      await other.whenIdle();
      expect(log).toContainEqual(['info', expect.stringMatching(/^Search index: a start with FTS5 put an index back [\d.]+ s into the erasure/)]);
      expect(log).not.toContainEqual(['info', expect.stringMatching(/^Search index erased/)]);
      // That start erases what was left, as it builds the new one.
      expect(await adapter.whenSearchIndexReady()).toBe('ready');
      await adapter.whenIdle();
      expect(retiredRemain(db())).toBe(false);
      expect((await adapter.queryTraces(ACME, { search: MARK })).search?.index).toBe('fts5');
      // And with the trace deleted, no copy of its words is left: neither in the new index nor in what was left of the old one.
      expect(await adapter.deleteTrace(ACME, ACME_ID)).toBe(true);
      await adapter.whenIdle();
      expect((await adapter.queryTraces(ACME, { search: MARK })).total).toBe(0);
      // The file is read after the rewrite a sweep runs. Building the new index moves rows between pages, and a page a row left
      // can keep a copy in its unused space, which no delete reaches (README, "one place a delete does not reach"); the rewrite
      // copies the rows that are left, so a word still held by a row of either index is carried through it and is found here.
      expect(await adapter.rewriteFile(Number.POSITIVE_INFINITY)).toMatchObject({ rewritten: true });
      // And the log emptied once nothing reads it: the rewrite leaves it to the next checkpoint while another connection does.
      await adapter.checkpoint();
      for (const needle of [TAIL, CJK, ACME_ID]) for (const file of files()) expect(fileHolds(file, needle), `${needle} in ${file}`).toBe(false);
    } finally {
      await other.close();
    }
  });

  it('a read of the index open in another connection as a start without FTS5 erases it goes on reading what it began with, without error; the freed pages leave the file when the read ends, and the log says they wait for it', async () => {
    await fileThatKeptAnIndex();
    // Words the index alone holds, as an index holds a deleted trace's until it is erased.
    const INDEX_ONLY = 'zq7xwindexonly2208';
    const columns = (db().prepare("SELECT name FROM pragma_table_info('trace_search')").all() as Array<{ name: string }>).map((r) => r.name);
    db().prepare(`INSERT INTO trace_search (rowid, ${columns.join(', ')}) VALUES (999, ${columns.map(() => '?').join(', ')})`).run(...columns.map(() => INDEX_ONLY));
    await adapter.checkpoint();
    expect(fileHolds(dbPath, INDEX_ONLY.slice(5))).toBe(true);
    const reader = openDriver(dbPath, { driver: keeper });
    const log: Array<[string, string]> = [];
    const other = new SqliteAdapter(dbPath, { driver: keeper, fts5: false, log: (level, line) => log.push([level, line]) });
    let reading = false;
    try {
      const match = reader.prepare('SELECT rowid FROM trace_search WHERE trace_search MATCH ?');
      reader.exec('BEGIN');
      reading = true;
      expect(match.all(MARK)).toHaveLength(1);
      expect(match.all(INDEX_ONLY)).toHaveLength(1);
      await other.initialize();
      expect(await other.whenSearchIndexReady()).toBe('unavailable');
      await other.whenIdle();
      // Anti-theater: the erasure ran to its end while the read was open.
      expect(forfeitedRemain(openedOn(other))).toBe(false);
      expect(log).toContainEqual(['info', expect.stringMatching(/^Search index erased in [\d.]+ s; a read open on the file holds the freed pages in iris\.db until it ends/)]);
      // The read goes on, on the pages it began with.
      expect(match.all(MARK)).toHaveLength(1);
      expect(match.all(INDEX_ONLY)).toHaveLength(1);
      expect(Number((reader.prepare('SELECT COUNT(*) AS n FROM trace_search_docs').get() as { n: number }).n)).toBe(2);
      reader.exec('COMMIT');
      reading = false;
      // The erasure's checkpoint, tried again until the read has ended (eraseFromFile).
      const until = Date.now() + 10_000;
      while (fileHolds(dbPath, INDEX_ONLY.slice(5)) && Date.now() < until) await new Promise((r) => setTimeout(r, 50));
      for (const file of files()) expect(fileHolds(file, INDEX_ONLY.slice(5)), file).toBe(false);
    } finally {
      if (reading) reader.exec('ROLLBACK');
      reader.close();
      await other.close();
    }
  });
});

describe('getEvalStats counts safety violations inside eval_type="all" rows', () => {
  it('a no_pii failure recorded by an all-bundles run is counted, not hidden behind the eval_type filter', async () => {
    const adapter = new SqliteAdapter(':memory:');
    await adapter.initialize();
    try {
      await adapter.insertEvalResult(LOCAL_TENANT, { ...evalRow(undefined, 'leak'), eval_type: 'all' });
      await adapter.insertEvalResult(LOCAL_TENANT, evalRow(undefined, 'leak'));
      const stats = await adapter.getEvalStats(LOCAL_TENANT, '24h');
      expect(stats.totalEvals).toBe(2);
      expect(stats.safetyViolations.pii).toBe(2);
    } finally {
      await adapter.close();
    }
  });
});
