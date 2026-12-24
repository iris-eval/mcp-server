/*
 * `iris-eval --version`, the version in `--help`, `--purge`, and the
 * mode-flag exclusivity — through the REAL CLI entry point, the way a user
 * runs it. Every spawned process gets its own scratch IRIS_HOME.
 */
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { spawn } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { PKG_VERSION } from '../../src/config/defaults.js';
import { openDriver, type Driver } from '../../src/storage/driver.js';
import { SqliteAdapter } from '../../src/storage/sqlite-adapter.js';
import { LOCAL_TENANT, asTenantId } from '../../src/types/tenant.js';
import { generateEvalId } from '../../src/utils/ids.js';
import { CELL_DRIVER, driverHasFts5 } from '../unit/storage/fts5-here.js';

const repoRoot = resolve(import.meta.dirname, '../..');
const entryPoint = join(repoRoot, 'src', 'index.ts');

let home: string;

beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), 'iris-cli-flags-'));
});

afterEach(() => {
  rmSync(home, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
});

const NODE_SQLITE_WARNING = /^\(node:\d+\) ExperimentalWarning: SQLite is an experimental feature.*\r?\n(\(Use `node --trace-warnings \.\.\.` to show where the warning was created\)\r?\n)?/m;
const withoutNodeSqliteWarning = (text: string): string => text.replace(NODE_SQLITE_WARNING, '');

function runCli(args: string[], env: Record<string, string> = {}): Promise<{ code: number | null; stdout: string; stderr: string }> {
  return new Promise((resolvePromise, rejectPromise) => {
    const child = spawn(process.execPath, ['--import', 'tsx', entryPoint, ...args], {
      cwd: repoRoot,
      // IRIS_DB_PATH too: one inherited from the shell would point --purge at that database instead of this home's.
      env: { ...process.env, IRIS_HOME: home, IRIS_DB_PATH: join(home, 'iris.db'), IRIS_NO_AUTO_LAUNCH: '1', ...env },
      stdio: ['ignore', 'pipe', 'pipe'],
      windowsHide: true,
    });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (c: Buffer) => { stdout += c.toString(); });
    child.stderr.on('data', (c: Buffer) => { stderr += c.toString(); });
    child.once('error', rejectPromise);
    // Node prints its own two-line ExperimentalWarning when node:sqlite loads (the CI matrix sets IRIS_SQLITE_DRIVER=node); that is Node's word, not Iris's stderr.
    child.once('close', (code) => resolvePromise({ code, stdout, stderr: withoutNodeSqliteWarning(stderr) }));
  });
}

describe('--version / --help', () => {
  it('--version prints the bare package version on stdout and exits 0 (#369 item 5)', async () => {
    const { code, stdout, stderr } = await runCli(['--version']);
    expect(code).toBe(0);
    expect(stdout.trim()).toBe(PKG_VERSION);
    expect(stdout.trim()).toMatch(/^\d+\.\d+\.\d+/);
    expect(stderr).toBe('');
    // Answers without touching the home directory.
    expect(existsSync(join(home, 'iris.db'))).toBe(false);
  }, 30_000);

  it('--help prints the version in its banner and documents --version and --purge, each flag in one entry', async () => {
    const { code, stderr } = await runCli(['--help']);
    expect(code).toBe(0);
    expect(stderr).toContain(`Iris — MCP-Native Agent Eval Server v${PKG_VERSION}`);
    expect(stderr).toContain('--version');
    expect(stderr.match(/^  --purge /gm)).toHaveLength(1);
    // Each flag's entry begins a line once: a merge that repeats an entry's first lines shows here.
    const entries = [...stderr.matchAll(/^  (?:-[a-zA-Z], )?(--[a-z][a-z0-9-]*)/gm)].map((m) => m[1]);
    expect(entries.length).toBeGreaterThanOrEqual(22);
    expect(entries.filter((flag, i) => entries.indexOf(flag) !== i)).toEqual([]);
  }, 30_000);
});

describe('--purge', () => {
  const SENTINEL = 'PURGE-SENTINEL-536-22-8145';

  it('deletes every stored trace and evaluation, compacts the file, and leaves no copy of the text on disk', async () => {
    // Seed the CONFIGURED database the way a previous server run would.
    const dbPath = join(home, 'iris.db');
    const seed = new SqliteAdapter(dbPath);
    await seed.initialize();
    await seed.insertTrace(LOCAL_TENANT, {
      trace_id: 'a'.repeat(32),
      agent_name: 'purge-agent',
      output: SENTINEL,
      timestamp: new Date().toISOString(),
    });
    await seed.insertEvalResult(LOCAL_TENANT, {
      id: generateEvalId(),
      trace_id: 'a'.repeat(32),
      eval_type: 'safety',
      output_text: SENTINEL,
      score: 0,
      passed: false,
      rule_results: [],
    });
    await seed.close();
    // Anti-theater: the text is on disk before the purge.
    expect(readFileSync(dbPath).includes(SENTINEL)).toBe(true);

    const { code, stderr } = await runCli(['--purge']);
    expect(code).toBe(0);
    expect(stderr).toContain('purged 1 trace(s) and 1 evaluation(s)');
    expect(stderr).toContain(dbPath);
    // One tenant: the line says every tenant's rows went, and counts no tenants.
    expect(stderr).toContain("Every tenant's traces, spans and evaluations were deleted. ");
    expect(stderr).toContain("Kept: deployed rules, the audit log, preferences, labels with their notes, datasets, runs and the pinned baseline, and the relevance judge's daily spend.");

    expect(readFileSync(dbPath).includes(SENTINEL)).toBe(false);
    const wal = `${dbPath}-wal`;
    expect(!existsSync(wal) || !readFileSync(wal).includes(SENTINEL)).toBe(true);

    const check = new SqliteAdapter(dbPath);
    await check.initialize();
    try {
      expect((await check.queryTraces(LOCAL_TENANT, {})).total).toBe(0);
      expect((await check.queryEvalResults(LOCAL_TENANT, {})).total).toBe(0);
    } finally {
      await check.close();
    }
  }, 60_000);

  /*
   * A file can hold more than one tenant's rows: an embedder writes them
   * through the storage adapter. Through 0.24.0 --purge deleted the local
   * tenant's alone and printed that the data was gone.
   */
  it('deletes every tenant’s traces, spans and evaluations, names how many tenants, and keeps the rules, audit log and preferences', async () => {
    const dbPath = join(home, 'iris.db');
    const acme = asTenantId('acme');
    // One word to the search index's tokenizer. The tail is what the files are searched for: FTS5 can store a word as what follows the prefix it shares with the word before it.
    const MARK = 'zq7xwacmeonly4417';
    const TAIL = 'acmeonly4417';
    const now = new Date().toISOString();
    const seed = new SqliteAdapter(dbPath);
    await seed.initialize();
    const rows = [
      [LOCAL_TENANT, 'a'.repeat(32), 'the local refund was approved'],
      [acme, 'b'.repeat(32), `acme ticket ${MARK}`],
    ] as const;
    for (const [tenant, id, output] of rows) {
      await seed.insertTrace(tenant, {
        trace_id: id,
        agent_name: 'purge-agent',
        output,
        timestamp: now,
        case_key: `case-${tenant}`,
        spans: [{ span_id: `s-${id}`, trace_id: id, name: 'tool', kind: 'TOOL', status_code: 'OK', start_time: now, attributes: { result: output } }],
      });
      await seed.insertEvalResult(tenant, { id: generateEvalId(), trace_id: id, eval_type: 'safety', output_text: output, score: 0, passed: false, rule_results: [] });
    }
    const seedDb = (seed as unknown as { db: Driver }).db;
    const tableExists = (db: Driver, name: string) => db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?").get(name) !== undefined;
    const rowsIn = (db: Driver, table: string) => Number((db.prepare(`SELECT COUNT(*) AS n FROM ${table}`).get() as { n: number }).n);
    // Anti-theater: the second tenant's trace is found by a search (a search indexes what waits before it reads) and has its case and index rows; its text is on disk.
    expect((await seed.queryTraces(acme, { search: MARK })).total).toBe(1);
    expect(Number((seedDb.prepare('SELECT COUNT(*) AS n FROM case_runs WHERE tenant_id = ?').get(acme) as { n: number }).n)).toBe(1);
    const indexed = tableExists(seedDb, 'trace_search_docs');
    if (indexed) expect(Number((seedDb.prepare('SELECT COUNT(*) AS n FROM trace_search_docs WHERE tenant_id = ?').get(acme) as { n: number }).n)).toBe(1);
    await seed.close();
    expect(readFileSync(dbPath).includes(TAIL)).toBe(true);
    // What --purge keeps are files under the Iris home, not rows in the database.
    const kept: Record<string, string> = {
      'custom-rules.json': '{\n  "version": 1,\n  "rules": []\n}',
      'audit.log': '{"action":"rule.deploy","tenantId":"local"}\n',
      'preferences.json': '{\n  "momentFilters": {},\n  "dismissedTours": [],\n  "archivedMoments": []\n}',
    };
    for (const [name, text] of Object.entries(kept)) writeFileSync(join(home, name), text);

    const { code, stderr } = await runCli(['--purge']);
    expect(code, stderr).toBe(0);
    expect(stderr).toContain('purged 2 trace(s) and 2 evaluation(s)');
    expect(stderr).toContain("Every tenant's traces, spans and evaluations were deleted (2 tenants).");
    expect(stderr).toContain("Kept: deployed rules, the audit log, preferences, labels with their notes, datasets, runs and the pinned baseline, and the relevance judge's daily spend.");

    for (const file of [dbPath, `${dbPath}-wal`]) expect(existsSync(file) && readFileSync(file).includes(TAIL), file).toBe(false);
    for (const [name, text] of Object.entries(kept)) expect(readFileSync(join(home, name), 'utf8'), name).toBe(text);

    const check = new SqliteAdapter(dbPath);
    await check.initialize();
    try {
      for (const tenant of [LOCAL_TENANT, acme]) {
        expect((await check.queryTraces(tenant, {})).total, tenant).toBe(0);
        expect((await check.queryEvalResults(tenant, {})).total, tenant).toBe(0);
      }
      const db = (check as unknown as { db: Driver }).db;
      for (const table of ['spans', 'case_runs', ...(indexed ? ['trace_search_docs'] : [])]) expect(rowsIn(db, table), table).toBe(0);
    } finally {
      await check.close();
    }
  }, 60_000);

  /*
   * A file that kept a search index, purged with the index turned off: the
   * start retires the index for an erase in steps after it, and --purge
   * exits before that is done. The purge drops it in its own transaction.
   * Where the CLI's SQLite has no FTS5 (Node's built-in before 22.16), it
   * can neither drop nor empty the index, and refuses.
   */
  it('leaves no word of a deleted trace in a search index the file kept before the index was turned off, or refuses where it cannot erase it', async () => {
    const dbPath = join(home, 'iris.db');
    const MARK = 'zq7xwacmeonly4417';
    const TAIL = 'acmeonly4417';
    const now = new Date().toISOString();
    // Written with the index on, by better-sqlite3, whose SQLite has FTS5.
    const seed = new SqliteAdapter(dbPath, { driver: 'native' });
    await seed.initialize();
    for (const [tenant, id, output] of [[LOCAL_TENANT, 'a'.repeat(32), 'the local refund was approved'], [asTenantId('acme'), 'b'.repeat(32), `acme ticket ${MARK}`]] as const) {
      await seed.insertTrace(tenant, { trace_id: id, agent_name: 'purge-agent', output, timestamp: now });
    }
    // Anti-theater: both traces are in the index (a search indexes what waits before it reads).
    expect((await seed.queryTraces(asTenantId('acme'), { search: MARK })).total).toBe(1);
    expect(Number(((seed as unknown as { db: Driver }).db.prepare('SELECT COUNT(*) AS n FROM trace_search_docs').get() as { n: number }).n)).toBe(2);
    await seed.close();
    const retired = () => {
      const db = openDriver(dbPath, { driver: 'native' });
      try {
        return (db.prepare("SELECT name FROM sqlite_master WHERE name LIKE 'trace_search%retired%'").all() as Array<{ name: string }>).length;
      } finally {
        db.close();
      }
    };
    const onDisk = () => [dbPath, `${dbPath}-wal`, `${dbPath}-shm`].some((file) => existsSync(file) && readFileSync(file).includes(TAIL));
    expect(onDisk()).toBe(true);

    const { code, stderr } = await runCli(['--purge'], { IRIS_SEARCH_INDEX: 'off' });

    if (driverHasFts5(CELL_DRIVER)) {
      expect(code, stderr).toBe(0);
      expect(stderr).toContain('purged 2 trace(s) and 0 evaluation(s)');
      expect(retired()).toBe(0);
      expect(onDisk()).toBe(false);
    } else {
      expect(code, stderr).toBe(1);
      expect(stderr).toContain('purge failed: this database holds a full-text search index, and this SQLite has no FTS5 to erase it with, so nothing was deleted');
      expect(onDisk()).toBe(true);
    }
  }, 60_000);

  it('exits 0 with zero counts on an empty database', async () => {
    const { code, stderr } = await runCli(['--purge']);
    expect(code).toBe(0);
    expect(stderr).toContain('purged 0 trace(s) and 0 evaluation(s)');
  }, 30_000);
});

describe('mode flags are mutually exclusive', () => {
  it.each([
    ['--purge', '--demo'],
    ['--purge', '--self-test'],
    ['--demo', '--demo-clear'],
    ['--purge', '--demo-clear'],
  ])('%s with %s exits 2 naming both flags', async (a, b) => {
    const { code, stderr } = await runCli([a, b]);
    expect(code).toBe(2);
    expect(stderr).toContain(a);
    expect(stderr).toContain(b);
    expect(stderr).toContain('cannot be combined');
    // Refused before anything touched the filesystem.
    expect(existsSync(join(home, 'iris.db'))).toBe(false);
    expect(existsSync(join(home, 'demo.db'))).toBe(false);
  }, 30_000);

  it('--purge with --dashboard exits 2 instead of purging and silently dropping the dashboard flag', async () => {
    const { code, stderr } = await runCli(['--purge', '--dashboard']);
    expect(code).toBe(2);
    expect(stderr).toContain('--purge');
    expect(stderr).toContain('--dashboard');
    expect(stderr).toContain('cannot be combined');
    expect(existsSync(join(home, 'iris.db'))).toBe(false);
  }, 30_000);
});
