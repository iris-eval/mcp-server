import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { SqliteAdapter } from '../../../src/storage/sqlite-adapter.js';
import type { Driver } from '../../../src/storage/driver.js';
import { driverHasFts5 } from './fts5-here.js';
import { assumeFts5, retiredRemain } from '../../../src/storage/search-index.js';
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
  const fileHolds = (path: string, needle: string): boolean => existsSync(path) && readFileSync(path).includes(Buffer.from(needle, 'utf8'));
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
  const REFUSED = 'this database holds a full-text search index, and this SQLite has no FTS5 to erase it with, so nothing was deleted';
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
    await reopen({ driver: indexed ? driver : 'native' });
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

  it('drops the index a file kept before the index was turned off, in the purge’s transaction, so no word or id of a deleted trace is left on disk', async () => {
    await fileThatKeptAnIndex();
    if (!indexed) {
      // No FTS5 here to retire the index with, or to drop it: the purge refuses (the last test in this block).
      await reopen({ driver, searchIndex: 'off' });
      await expect(adapter.purgeEveryTenant()).rejects.toThrow(REFUSED);
      expect(count('SELECT COUNT(*) AS n FROM traces')).toBe(2);
      return;
    }
    await retiredAndHeld();

    expect(await adapter.purgeEveryTenant()).toEqual({ traces: 2, evalResults: 2, tenants: 2 });

    expect(retiredRemain(db())).toBe(false);
    for (const table of ['traces', 'spans', 'eval_results', 'case_runs']) expect(count(`SELECT COUNT(*) AS n FROM ${table}`), table).toBe(0);
    for (const needle of [TAIL, CJK, LOCAL_ID, ACME_ID]) for (const file of files()) expect(fileHolds(file, needle), `${needle} in ${file}`).toBe(false);
  });

  it('purge(tenantId) drops the retired index too: the purged tenant’s words and ids go, and the other tenant’s rows stay', async () => {
    await fileThatKeptAnIndex();
    if (!indexed) {
      await reopen({ driver, searchIndex: 'off' });
      await expect(adapter.purge(ACME)).rejects.toThrow(REFUSED);
      expect(count('SELECT COUNT(*) AS n FROM traces')).toBe(2);
      return;
    }
    await retiredAndHeld();

    expect(await adapter.purge(ACME)).toEqual({ traces: 1, evalResults: 1 });

    expect(retiredRemain(db())).toBe(false);
    expect(count('SELECT COUNT(*) AS n FROM traces WHERE tenant_id = ?', ACME)).toBe(0);
    // The other tenant's trace stays, and a search finds it: with the index off, a search reads the traces.
    expect((await adapter.queryTraces(LOCAL_TENANT, { search: 'refund' })).traces.map((t) => t.trace_id)).toEqual([LOCAL_ID]);
    for (const needle of [TAIL, CJK, ACME_ID]) for (const file of files()) expect(fileHolds(file, needle), `${needle} in ${file}`).toBe(false);
  });

  it('refuses, and deletes nothing, where this SQLite has no FTS5 and the file holds a search index, kept or retired', async () => {
    await fileThatKeptAnIndex();
    for (const state of ['kept', 'retired'] as const) {
      if (state === 'retired') {
        // Retired by a start with FTS5 and the index off, its erase held, then closed.
        await reopen({ driver: indexed ? driver : 'native', searchIndex: 'off' }, holdTheErase);
        expect(await adapter.whenSearchIndexReady()).toBe('off');
      }
      // This connection answers as a SQLite without FTS5 does (Node's built-in before 22.16 is one).
      await reopen({ driver }, () => assumeFts5(db(), false));
      // Anti-theater: the index this connection can neither empty nor drop is in the file.
      const present = (db().prepare("SELECT name FROM sqlite_master WHERE name IN ('trace_search', 'trace_search_retired')").all() as Array<{ name: string }>).map((r) => r.name);
      expect(present, state).toEqual([state === 'kept' ? 'trace_search' : 'trace_search_retired']);
      await expect(adapter.purgeEveryTenant(), state).rejects.toThrow(REFUSED);
      await expect(adapter.purge(ACME), state).rejects.toThrow(REFUSED);
      expect(count('SELECT COUNT(*) AS n FROM traces'), state).toBe(2);
      expect(count('SELECT COUNT(*) AS n FROM eval_results'), state).toBe(2);
    }
    await adapter.checkpoint();
    expect(fileHolds(dbPath, TAIL)).toBe(true);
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
