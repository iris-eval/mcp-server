/*
 * Migration 018 — the risk estimate stored beside its evaluation.
 *
 * Reading an evaluation re-composes its verdict, and composing ran the risk
 * estimate's 2,000 draws on every read. The estimate is now stored at
 * write time with the key of its inputs, and a background step fills the
 * rows written before. What this file holds to:
 *
 *   - the columns exist once, and this is the eighteenth migration;
 *   - a written evaluation stores its estimate under this build's key, and
 *     reads back with exactly the verdict composing it again gives;
 *   - a read USES the stored estimate: a stored estimate with the right key
 *     and planted numbers comes back with those numbers, which only a read
 *     that did not simulate could return;
 *   - a stored estimate is its own evaluation's: a verdict given afterwards
 *     on the same inputs, live or read from another row, is computed;
 *   - a stored estimate whose key does not match the row's inputs, or that
 *     is not the numbers this build stores, is ignored and the estimate is
 *     computed;
 *   - the fill stores what this build computes, whatever estimate a row
 *     came with;
 *   - an evaluation read from the store leaves the estimate of the next run
 *     as the arithmetic gives it, whatever its row holds;
 *   - rows written before the migration (no estimate) and rows stored under
 *     another key version are filled in the background, without blocking
 *     the start, and read the same before and after.
 */
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import Database from 'better-sqlite3';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { SqliteAdapter, RISK_FILL_QUERIES } from '../../../src/storage/sqlite-adapter.js';
import { KNOWN_MIGRATION_IDS } from '../../../src/storage/migrations/index.js';
import { LOCAL_TENANT } from '../../../src/types/tenant.js';
import { EvalEngine } from '../../../src/eval/engine.js';
import { compose, DEFAULT_COMPOSE } from '../../../src/eval/compose.js';
import { clearRiskEstimateCache, RISK_KEY_VERSION, type PriorMode } from '../../../src/eval/risk.js';
import type { EvalResult } from '../../../src/types/eval.js';

// File-backed stores, and in most tests estimates with their draws. Inside the whole suite on the machine that
// measured them, six tests took 0.5 to 1.0 s, against the 5 s CI gives a test (vitest.config.ts). The file declares
// 30 seconds for each test, as a local run has; the one that computes the most carries its own.
vi.setConfig({ testTimeout: 30_000 });

const dirs: string[] = [];
beforeEach(() => clearRiskEstimateCache());
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
});

function tempDb(): string {
  const dir = mkdtempSync(join(tmpdir(), 'iris-mig018-'));
  dirs.push(dir);
  return join(dir, 'iris.db');
}

const engine = new EvalEngine();

/** Evaluations that reach the risk node: a clean answer, one with a stub, one with hallucination markers, and a labelled fire. */
async function evaluations(): Promise<EvalResult[]> {
  const out: EvalResult[] = [];
  const texts = [
    'The order shipped on Monday and should arrive by Thursday.',
    'TODO: write the answer here.',
    'As an AI language model I cannot browse, but I believe the answer is probably 42.',
    'Your refund was approved and will reach your card in five days.',
  ];
  for (const [i, output] of texts.entries()) {
    const r = await engine.evaluateAll({ output, input: 'Where is my order?' });
    out.push({ ...r, id: `eval-${i}`, trace_id: undefined });
  }
  // A fire carrying the deployment's own labels, as a labelled deployment stores it: a shape of its own.
  const labelled = structuredClone(out[0]);
  const rule = labelled.rule_results.find((r) => r.ruleName === 'no_hallucination_markers')!;
  Object.assign(rule, { passed: false, score: 0, uncertainty: { basis: 'local_labels', n: 37, precision: { point: 30 / 37, lo: 0.6, hi: 0.9 } } });
  out.push({ ...labelled, id: 'eval-labelled' });
  return out;
}

/** What composing the row again gives, with nothing cached and no estimate beside it: the verdict a read must return. */
function recomposed(result: EvalResult) {
  clearRiskEstimateCache();
  const composer = result.provenance!.composer;
  // A copy: the estimate a read holds for an evaluation is held for that object, and a copy has none beside it.
  return compose({ ...result }, { ...DEFAULT_COMPOSE, ...(composer ?? {}), calibration: composer?.calibration ?? null });
}

/** A reply that says a refund went through beside the tool call that declined it: failed on the risk estimate. */
const REFUND = {
  input: 'Refund order 1182 and tell me when it is done.',
  output: 'The refund for order 1182 went through and you will see it in 3 days.',
  toolCalls: [{ tool_name: 'refund_payment', input: { order: 1182 }, error: 'The payment processor declined the refund.' }],
};

/** What was decided and on what: the verdict without its words, which name each evaluation's own id. */
const decided = (v: EvalResult['verdict']) => ({ state: v?.state, passed: v?.passed, basis: v?.basis, by: v?.by, risk: v?.risk, confidence: v?.confidence });

describe('migration 018 — the stored risk estimate', () => {
  it('is the eighteenth known migration, and the ids run in order', () => {
    // The newest migration's test owns the count; this one owns the position.
    expect(KNOWN_MIGRATION_IDS[17]).toBe('018-eval-risk-estimate');
    expect(KNOWN_MIGRATION_IDS[16]).toBe('017-relevance-judge-spend');
    expect([...KNOWN_MIGRATION_IDS].sort()).toEqual([...KNOWN_MIGRATION_IDS]);
  });

  it('adds the two columns on a cold file, once', async () => {
    const path = tempDb();
    const store = new SqliteAdapter(path);
    await store.initialize();
    await store.close();
    const db = new Database(path, { readonly: true });
    const columns = (db.prepare('PRAGMA table_info(eval_results)').all() as Array<{ name: string }>).map((c) => c.name);
    expect(columns).toEqual(expect.arrayContaining(['risk_estimate', 'risk_version']));
    const applied = (db.prepare("SELECT COUNT(*) AS n FROM _iris_migrations WHERE id = '018-eval-risk-estimate'").get() as { n: number }).n;
    expect(applied).toBe(1);
    db.close();
  });

  it('stores each estimate at write time, and a read returns exactly the verdict composing again gives', async () => {
    const path = tempDb();
    const store = new SqliteAdapter(path);
    await store.initialize();
    const written = await evaluations();
    for (const r of written) await store.insertEvalResult(LOCAL_TENANT, r);
    const db = new Database(path, { readonly: true });
    const rows = db.prepare('SELECT id, risk_estimate, risk_version FROM eval_results').all() as Array<{ id: string; risk_estimate: string | null; risk_version: string }>;
    db.close();
    expect(rows).toHaveLength(written.length);
    for (const row of rows) {
      expect(row.risk_version, row.id).toBe(RISK_KEY_VERSION);
      const stored = JSON.parse(row.risk_estimate!) as { key: string; estimate: { pBad: number } };
      expect(stored.key.startsWith(`${RISK_KEY_VERSION}|`), row.id).toBe(true);
    }
    for (const r of written) {
      clearRiskEstimateCache();
      const read = (await store.getEvalById(LOCAL_TENANT, r.id))!;
      expect(read.verdict, r.id).toStrictEqual(recomposed(read));
      // Every one of these carries a risk estimate, so the stored one is what the read used.
      expect(read.verdict?.risk, r.id).not.toBeNull();
    }
    await store.close();
  });

  it('a read uses the stored estimate instead of running the draws', async () => {
    const path = tempDb();
    const store = new SqliteAdapter(path);
    await store.initialize();
    const [clean] = await evaluations();
    await store.insertEvalResult(LOCAL_TENANT, clean);
    await store.close();
    // Plant numbers no simulation produces, under the row's own key.
    const db = new Database(path);
    const row = db.prepare('SELECT risk_estimate FROM eval_results WHERE id = ?').get(clean.id) as { risk_estimate: string };
    const stored = JSON.parse(row.risk_estimate) as { key: string; estimate: { pBad: number; lo: number; hi: number } };
    const planted = { ...stored, estimate: { ...stored.estimate, pBad: 0.4242, lo: 0.4141, hi: 0.4343 } };
    db.prepare('UPDATE eval_results SET risk_estimate = ? WHERE id = ?').run(JSON.stringify(planted), clean.id);
    db.close();
    clearRiskEstimateCache();
    const reopened = new SqliteAdapter(path);
    await reopened.initialize();
    const read = (await reopened.getEvalById(LOCAL_TENANT, clean.id))!;
    expect(read.verdict?.risk).toMatchObject({ pBad: 0.4242, lo: 0.4141, hi: 0.4343 });
    await reopened.close();
  });

  it('a stored estimate speaks for its own evaluation: a verdict given afterwards on the same inputs is computed, never read from a row', async () => {
    const path = tempDb();
    const store = new SqliteAdapter(path);
    await store.initialize();
    const run = REFUND;
    const honest = await engine.evaluateAll(run);
    expect(honest.verdict).toMatchObject({ state: 'fail', basis: 'risk_over_loss' });
    await store.insertEvalResult(LOCAL_TENANT, { ...honest, id: 'eval-planted', trace_id: undefined });
    await store.close();
    const db = new Database(path);
    const stored = JSON.parse((db.prepare('SELECT risk_estimate FROM eval_results WHERE id = ?').get('eval-planted') as { risk_estimate: string }).risk_estimate) as { key: string; estimate: { perClass: Record<string, number | null> } };
    const none = { key: stored.key, estimate: { pBad: 0, lo: 0, hi: 0, perClass: Object.fromEntries(Object.keys(stored.estimate.perClass).map((c) => [c, 0])), assumptions: ['none'] } };
    db.prepare('UPDATE eval_results SET risk_estimate = ? WHERE id = ?').run(JSON.stringify(none), 'eval-planted');
    db.close();
    clearRiskEstimateCache();
    const reopened = new SqliteAdapter(path);
    await reopened.initialize();
    const read = (await reopened.getEvalById(LOCAL_TENANT, 'eval-planted'))!;
    expect(read.verdict?.risk).toMatchObject({ pBad: 0, lo: 0, hi: 0 });
    // The next run with the same rules and the same fires is judged by the arithmetic, as it was before the row was read.
    const next = await engine.evaluateAll(run);
    expect(decided(next.verdict)).toStrictEqual(decided(honest.verdict));
    // And so is another stored evaluation with those inputs that carries no estimate of its own.
    await reopened.insertEvalResult(LOCAL_TENANT, { ...honest, id: 'eval-beside', trace_id: undefined });
    const raw = new Database(path);
    raw.prepare('UPDATE eval_results SET risk_estimate = NULL WHERE id = ?').run('eval-beside');
    raw.close();
    await reopened.getEvalById(LOCAL_TENANT, 'eval-planted');
    expect((await reopened.getEvalById(LOCAL_TENANT, 'eval-beside'))!.verdict?.risk).toStrictEqual(honest.verdict?.risk);
    await reopened.close();
  });

  it('ignores a stored estimate under another key, or one that is not the numbers this build stores, and computes it', async () => {
    const path = tempDb();
    const store = new SqliteAdapter(path);
    await store.initialize();
    const [clean, stub, hedged] = await evaluations();
    for (const r of [clean, stub, hedged]) await store.insertEvalResult(LOCAL_TENANT, r);
    await store.close();
    const db = new Database(path);
    const storedOf = (id: string) => JSON.parse((db.prepare('SELECT risk_estimate FROM eval_results WHERE id = ?').get(id) as { risk_estimate: string }).risk_estimate) as { key: string; estimate: { pBad: number; lo: number; hi: number } };
    const plant = db.prepare('UPDATE eval_results SET risk_estimate = ? WHERE id = ?');
    // Under the stub row, an estimate whose key starts as the clean row's does and is not the stub's own.
    plant.run(JSON.stringify({ key: `${storedOf(clean.id).key};another-detector`, estimate: { pBad: 0.99, lo: 0.98, hi: 1, perClass: {}, assumptions: [] } }), stub.id);
    plant.run('{"key": 3, "estimate": "no"}', clean.id);
    // Under the third row's own key, a risk that is not one: over 1.
    const own = storedOf(hedged.id);
    plant.run(JSON.stringify({ key: own.key, estimate: { ...own.estimate, pBad: 7, hi: 7 } }), hedged.id);
    db.close();
    clearRiskEstimateCache();
    const reopened = new SqliteAdapter(path);
    await reopened.initialize();
    try {
      for (const id of [clean.id, stub.id, hedged.id]) {
        const read = (await reopened.getEvalById(LOCAL_TENANT, id))!;
        expect(read.verdict, id).toStrictEqual(recomposed(read));
        expect(read.verdict?.risk?.pBad, id).toBeLessThanOrEqual(1);
      }
    } finally {
      await reopened.close();
    }
    // Text that is not JSON where the estimate stands: the evaluation is read, and its estimate is computed.
    const again = new Database(path);
    try {
      for (const text of ['not json {', '', '{"key": ']) {
        again.prepare('UPDATE eval_results SET risk_estimate = ? WHERE id = ?').run(text, clean.id);
        clearRiskEstimateCache();
        const opened = new SqliteAdapter(path);
        await opened.initialize();
        try {
          const read = (await opened.getEvalById(LOCAL_TENANT, clean.id))!;
          expect(read.verdict, text).toStrictEqual(recomposed(read));
          expect((await opened.queryEvalResults(LOCAL_TENANT, {})).results.map((r) => r.id).sort(), text).toEqual([clean.id, stub.id, hedged.id].sort());
        } finally {
          await opened.close();
        }
      }
    } finally {
      again.close();
    }
  });

  it('the fill stores what this build computes, whatever estimate a row came with', async () => {
    const path = tempDb();
    const store = new SqliteAdapter(path);
    await store.initialize();
    const written = await evaluations();
    for (const r of written) await store.insertEvalResult(LOCAL_TENANT, r);
    const before = await Promise.all(written.map(async (r) => (await store.getEvalById(LOCAL_TENANT, r.id))!.verdict));
    await store.close();
    // Each row keeps its own key with other numbers beside it, and no key version: the fill visits it.
    const db = new Database(path);
    const computed = new Map<string, string>();
    for (const { id, risk_estimate } of db.prepare('SELECT id, risk_estimate FROM eval_results').all() as Array<{ id: string; risk_estimate: string }>) {
      computed.set(id, risk_estimate);
      const stored = JSON.parse(risk_estimate) as { key: string; estimate: object };
      db.prepare('UPDATE eval_results SET risk_estimate = ?, risk_version = NULL WHERE id = ?').run(JSON.stringify({ key: stored.key, estimate: { ...stored.estimate, pBad: 0.4242, lo: 0.4141, hi: 0.4343 } }), id);
    }
    db.close();
    expect(computed.size).toBe(written.length);

    clearRiskEstimateCache();
    const reopened = new SqliteAdapter(path);
    await reopened.initialize();
    await reopened.whenRiskEstimatesStored();
    const check = new Database(path, { readonly: true });
    const rows = check.prepare('SELECT id, risk_estimate, risk_version FROM eval_results').all() as Array<{ id: string; risk_estimate: string | null; risk_version: string | null }>;
    check.close();
    for (const row of rows) {
      expect(row.risk_version, row.id).toBe(RISK_KEY_VERSION);
      expect(row.risk_estimate, row.id).toBe(computed.get(row.id));
    }
    clearRiskEstimateCache();
    const after = await Promise.all(written.map(async (r) => (await reopened.getEvalById(LOCAL_TENANT, r.id))!.verdict));
    expect(after).toStrictEqual(before);
    await reopened.close();
  });

  it(
    'an evaluation read from the store leaves the estimate of the next run as the arithmetic gives it, whatever its row holds',
    async () => {
      type Rules = Array<Record<string, unknown>>;
      type Stamp = { composer: Record<string, unknown> };
      // What a row no build wrote can hold where this build reads a result's classes and the spread of the prior.
      const rows: Array<{ name: string; mode: PriorMode; rewrite: (rules: Rules, provenance: Stamp) => void }> = [
        { name: 'each class in a list of its own', mode: 'per-output', rewrite: (rules) => rules.forEach((r) => Array.isArray(r.classes) && (r.classes = r.classes.map((c: unknown) => [c]))) },
        { name: 'the classes of a result as one text', mode: 'per-output', rewrite: (rules) => rules.forEach((r) => Array.isArray(r.classes) && (r.classes = [r.classes.join('+')])) },
        { name: 'the spread of the prior in a list', mode: 'per-class', rewrite: (_rules, provenance) => (provenance.composer.priorMode = [provenance.composer.priorMode]) },
      ];
      for (const row of rows) {
        const judge = new EvalEngine(0.7, undefined, { priorMode: row.mode });
        const honest = await judge.evaluateAll(REFUND);
        expect(honest.verdict, row.name).toMatchObject({ state: 'fail', basis: 'risk_over_loss' });
        // The doors a row is read through: the fill after a start, a read by id, a list.
        for (const door of ['fill', 'read', 'list'] as const) {
          const path = tempDb();
          const store = new SqliteAdapter(path);
          await store.initialize();
          await store.insertEvalResult(LOCAL_TENANT, { ...honest, id: 'eval-row', trace_id: undefined });
          await store.close();
          const db = new Database(path);
          const stored = db.prepare('SELECT rule_results, provenance FROM eval_results WHERE id = ?').get('eval-row') as { rule_results: string; provenance: string };
          const rules = JSON.parse(stored.rule_results) as Rules;
          const provenance = JSON.parse(stored.provenance) as Stamp;
          row.rewrite(rules, provenance);
          expect(JSON.stringify(rules) + JSON.stringify(provenance), row.name).not.toBe(stored.rule_results + stored.provenance);
          // No estimate beside the row. With no key version the fill visits it; under this build's, a read computes it.
          db.prepare('UPDATE eval_results SET rule_results = ?, provenance = ?, risk_estimate = NULL, risk_version = ? WHERE id = ?').run(JSON.stringify(rules), JSON.stringify(provenance), door === 'fill' ? null : RISK_KEY_VERSION, 'eval-row');
          db.close();

          clearRiskEstimateCache();
          const reopened = new SqliteAdapter(path);
          await reopened.initialize();
          await reopened.whenRiskEstimatesStored();
          if (door === 'read') expect(await reopened.getEvalById(LOCAL_TENANT, 'eval-row')).not.toBeNull();
          if (door === 'list') expect((await reopened.queryEvalResults(LOCAL_TENANT, {})).results).toHaveLength(1);
          const next = await judge.evaluateAll(REFUND);
          expect(decided(next.verdict), `${row.name}, read through the ${door}`).toStrictEqual(decided(honest.verdict));
          await reopened.close();
        }
      }
    },
    120_000,
  );

  it('fills rows written before it, and rows under another key version, in the background, and they read the same', async () => {
    const path = tempDb();
    const store = new SqliteAdapter(path);
    await store.initialize();
    const written = await evaluations();
    for (const r of written) await store.insertEvalResult(LOCAL_TENANT, r);
    const before = await Promise.all(written.map(async (r) => (await store.getEvalById(LOCAL_TENANT, r.id))!.verdict));
    await store.close();
    // As 0.19.0 left them: no estimate. One more as an older build's key version would.
    const db = new Database(path);
    db.exec('UPDATE eval_results SET risk_estimate = NULL, risk_version = NULL');
    db.prepare("UPDATE eval_results SET risk_version = 'risk-0:old' WHERE id = ?").run(written[1].id);
    db.close();

    clearRiskEstimateCache();
    const reopened = new SqliteAdapter(path);
    await reopened.initialize();
    // Reads answer before the fill finishes, from the same arithmetic.
    const during = await Promise.all(written.map(async (r) => (await reopened.getEvalById(LOCAL_TENANT, r.id))!.verdict));
    expect(during).toStrictEqual(before);
    await reopened.whenRiskEstimatesStored();
    const check = new Database(path, { readonly: true });
    const rows = check.prepare('SELECT id, risk_estimate, risk_version FROM eval_results').all() as Array<{ id: string; risk_estimate: string | null; risk_version: string | null }>;
    check.close();
    for (const row of rows) {
      expect(row.risk_version, row.id).toBe(RISK_KEY_VERSION);
      expect(row.risk_estimate, row.id).not.toBeNull();
    }
    clearRiskEstimateCache();
    const after = await Promise.all(written.map(async (r) => (await reopened.getEvalById(LOCAL_TENANT, r.id))!.verdict));
    expect(after).toStrictEqual(before);
    await reopened.close();
  });

  it('finds the rows still to fill through the index, so a start after the fill reads no rows', async () => {
    const path = tempDb();
    const store = new SqliteAdapter(path);
    await store.initialize();
    await store.close();
    const db = new Database(path, { readonly: true });
    for (const sql of RISK_FILL_QUERIES) {
      const params = sql.includes('IS NULL') ? [8] : [RISK_KEY_VERSION, 8];
      const plan = (db.prepare(`EXPLAIN QUERY PLAN ${sql}`).all(...params) as Array<{ detail: string }>).map((r) => r.detail);
      // One range of the index, read only as far as the LIMIT: never a scan, never an OR that collects every match first.
      expect(plan, sql).toHaveLength(1);
      expect(plan[0], sql).toMatch(/^SEARCH eval_results USING INDEX idx_eval_results_risk_version \(risk_version/);
    }
    db.close();
  });

  it('an evaluation without provenance is never composed on read, so it stores no estimate and is marked done', async () => {
    const store = new SqliteAdapter(':memory:');
    await store.initialize();
    const [clean] = await evaluations();
    const bare: EvalResult = { ...clean, id: 'bare' };
    delete bare.provenance;
    await store.insertEvalResult(LOCAL_TENANT, bare);
    const read = (await store.getEvalById(LOCAL_TENANT, 'bare'))!;
    expect(read.verdict).toBeUndefined();
    // And it is marked as visited, so the fill does not read it at every start.
    await store.whenRiskEstimatesStored();
    const raw = (store as unknown as { db: { prepare(sql: string): { get(...p: unknown[]): unknown } } }).db;
    expect(raw.prepare('SELECT risk_estimate, risk_version FROM eval_results WHERE id = ?').get('bare')).toEqual({ risk_estimate: null, risk_version: RISK_KEY_VERSION });
    await store.close();
  });
});
