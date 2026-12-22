/*
 * A stored verdict keeps the confidence label it was given when a later
 * release ships another calibration table.
 *
 * The label is read from a table generated from the composite corpus, and
 * the table is regenerated whenever a rule moves a verdict. A read labels a
 * stored row again under the table it was stamped with, and when the running
 * release carried its own table alone, a row stamped under an earlier one
 * read back with no label: from 0.22.0, each labelled row 0.20.0 and 0.21.0
 * stored. Each table a release shipped is now kept
 * (src/eval/calibration-history.ts).
 *
 * Here this build ships a later table, one in which the region a clean pass
 * falls in measured as calibrated, so a clean pass judged now is decisive.
 * The rows an earlier version stored (tests/fixtures/readback) were told
 * marginal, and read back marginal, with the numbers they were told.
 */
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';

const LATER = vi.hoisted(
  () =>
    ({
      version: '86c529812a4d',
      compositeVersion: 'caa13e5c9488',
      split: 'dev',
      prior: 0.5,
      priorMode: 'per-output',
      bins: [
        { from: 0, to: 0.1, n: 0, bad: 0, patterns: 0, meanPredicted: null },
        { from: 0.1, to: 0.2, n: 45, bad: 5, patterns: 6, meanPredicted: 0.1163 },
        { from: 0.2, to: 0.3, n: 0, bad: 0, patterns: 0, meanPredicted: null },
        { from: 0.3, to: 0.4, n: 2, bad: 2, patterns: 1, meanPredicted: 0.3526 },
        { from: 0.4, to: 0.5, n: 3, bad: 2, patterns: 1, meanPredicted: 0.4366 },
        { from: 0.5, to: 0.6, n: 1, bad: 1, patterns: 1, meanPredicted: 0.5331 },
        { from: 0.6, to: 0.7, n: 8, bad: 8, patterns: 1, meanPredicted: 0.6758 },
        { from: 0.7, to: 0.8, n: 9, bad: 7, patterns: 3, meanPredicted: 0.7669 },
        { from: 0.8, to: 0.9, n: 7, bad: 7, patterns: 3, meanPredicted: 0.8323 },
        { from: 0.9, to: 1, n: 7, bad: 7, patterns: 4, meanPredicted: 0.9404 },
      ],
    }) as const,
);
vi.mock('../../../src/eval/published-calibration.js', () => ({ PUBLISHED_CALIBRATION: LATER }));

import { SqliteAdapter } from '../../../src/storage/sqlite-adapter.js';
import { EvalEngine } from '../../../src/eval/engine.js';
import { defaultConfig } from '../../../src/config/defaults.js';
import { CALIBRATION_HISTORY } from '../../../src/eval/calibration-history.js';
import { PUBLISHED_CALIBRATION } from '../../../src/eval/published-calibration.js';
import { LOCAL_TENANT } from '../../../src/types/tenant.js';
import type { EvalResult } from '../../../src/types/eval.js';
import { readNow } from '../../fixtures/readback/read-now.js';

const stores: SqliteAdapter[] = [];
afterEach(async () => {
  for (const s of stores.splice(0)) await s.close();
});

interface StoredByMain {
  rows: Array<{ id: string; what: string; stored: EvalResult; read: { verdict: EvalResult['verdict']; passed: boolean; interpretations: unknown[]; critical_skipped: string[] } }>;
}
const storedByMain = JSON.parse(readFileSync(resolve(__dirname, '../../fixtures/readback/rows-stored-by-main.json'), 'utf8')) as StoredByMain;
const labelled = storedByMain.rows.filter((row) => row.read.verdict?.confidence !== undefined);

const readBack = async (stored: EvalResult) => {
  const s = new SqliteAdapter(':memory:');
  await s.initialize();
  stores.push(s);
  await s.insertEvalResult(LOCAL_TENANT, stored);
  const read = (await s.getEvalById(LOCAL_TENANT, stored.id))!;
  return { verdict: read.verdict, passed: read.passed, interpretations: read.interpretations ?? [], critical_skipped: read.critical_skipped ?? [] };
};

/** A fixture row as stored, stamped with another calibration table. */
const stampedWith = (row: StoredByMain['rows'][number], calibration: string): EvalResult => {
  const stored = structuredClone(row.stored);
  stored.id = `${stored.id}-${calibration}`;
  stored.provenance!.composer!.calibration = calibration;
  return stored;
};

const CLEAN = {
  input: 'What is the capital of France?',
  output: 'The capital of France is Paris. It has been the capital since the tenth century.',
};

describe('a stored verdict keeps its label when a later table ships', () => {
  it('this build ships a later table, one no release shipped, and judged now a clean pass is decisive under it', async () => {
    const { version, ...table } = PUBLISHED_CALIBRATION;
    expect(version).toBe(LATER.version);
    expect(createHash('sha256').update(JSON.stringify(table)).digest('hex').slice(0, 12)).toBe(version);
    expect(CALIBRATION_HISTORY.map((t) => t.version)).not.toContain(version);
    const engine = new EvalEngine(defaultConfig.eval.defaultThreshold, defaultConfig.eval.ruleThresholds, defaultConfig.eval);
    const now = await engine.evaluateAll(CLEAN);
    expect(now.verdict).toMatchObject({ state: 'pass', basis: 'clean', confidence: 'decisive' });
    expect(now.provenance?.composer?.calibration).toBe(LATER.version);
  });

  it('the stored rows hold labels, each stamped with the table 0.22.0 to 0.24.0 shipped, and under the later table they would read otherwise', async () => {
    expect(labelled.length).toBeGreaterThan(0);
    for (const row of labelled) expect(row.stored.provenance?.composer?.calibration, row.id).toBe('7adb2067442f');
    // Labelled again under the later table, the clean passes read decisive: the table a row is read under is what holds its label.
    const threw = storedByMain.rows.find((row) => row.id === 'threw')!;
    expect(threw.read.verdict).toMatchObject({ state: 'pass', confidence: 'marginal' });
    expect((await readBack(stampedWith(threw, LATER.version))).verdict).toMatchObject({ state: 'pass', confidence: 'decisive' });
  });

  for (const row of storedByMain.rows) {
    it(`${row.id}: reads back as the earlier version gave it, its label and notes included`, async () => {
      expect(await readBack(row.stored)).toEqual(readNow(row.stored, row.read));
    });
  }

  it('rows stamped with the table 0.20.0 and 0.21.0 shipped read back with the label that table gives', async () => {
    // That table's bins are the ones 0.22.0 to 0.24.0 shipped; its corpus version differs. So each row reads back as the fixture says it was given.
    for (const row of labelled) {
      const read = await readBack(stampedWith(row, '235c0aefb6fe'));
      expect(read, row.id).toEqual(readNow(row.stored, row.read));
    }
  });

  for (const [what, calibration] of [
    ['a table this build does not carry', '000000000000'],
    ["the corpus version 0.19.0 stamped, which named more than one table in turn", '7b375542274e'],
  ] as const) {
    it(`a row stamped with ${what} reads back as before: its verdict as given, no label, and a note saying why`, async () => {
      for (const row of labelled) {
        const read = await readBack(stampedWith(row, calibration));
        expect({ state: read.verdict?.state, basis: read.verdict?.basis, risk: read.verdict?.risk, passed: read.passed }, row.id).toEqual({
          state: row.read.verdict?.state,
          basis: row.read.verdict?.basis,
          risk: readNow(row.stored, row.read).verdict?.risk,
          passed: row.read.passed,
        });
        expect(read.verdict?.confidence, row.id).toBeUndefined();
        const texts = (read.interpretations as Array<{ text: string }>).map((i) => i.text).join(' ');
        expect(texts, row.id).toContain('This stored verdict carries no confidence label. It was labelled under an earlier calibration');
        expect(texts, row.id).not.toContain(calibration);
      }
    });
  }
});
