/*
 * The calibration tables a stored verdict is labelled again under.
 *
 * A verdict is stamped with the version of the table its confidence label
 * was read from, and a read labels it again under that table alone
 * (src/eval/compose.ts, calibrationOf). The table is regenerated whenever a
 * rule moves a verdict, so a release that ships a new one would leave each
 * labelled row an earlier release stored without its label, unless this
 * build still carries the earlier table: src/eval/calibration-history.ts
 * keeps each one, and `npm run proof -- --composite` appends to it.
 */
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import { CALIBRATION_HISTORY } from '../../../src/eval/calibration-history.js';
import { PUBLISHED_CALIBRATION } from '../../../src/eval/published-calibration.js';
import type { CalibrationTable } from '../../../src/eval/confidence.js';
import { calibrationHistoryWith, renderCalibrationHistory } from '../../../proof/lib/composite-report.js';

const root = resolve(__dirname, '../../..');
const released = JSON.parse(readFileSync(resolve(root, 'tests/fixtures/calibration/released-tables.json'), 'utf8')) as { releases: Record<string, string> };
/** The version the runner gives a table (proof/lib/composite-report.ts, calibrationTable): a hash over everything but the version. */
const hashOf = ({ version: _version, ...table }: CalibrationTable): string => createHash('sha256').update(JSON.stringify(table)).digest('hex').slice(0, 12);

describe('the calibration history', () => {
  it('keeps each table under its own version, a hash over its content as the runner computes it', () => {
    for (const t of CALIBRATION_HISTORY) expect(hashOf(t), t.version).toBe(t.version);
    expect(new Set(CALIBRATION_HISTORY.map((t) => t.version)).size).toBe(CALIBRATION_HISTORY.length);
  });

  it('holds the table this build ships, as it ships it', () => {
    expect(CALIBRATION_HISTORY.find((t) => t.version === PUBLISHED_CALIBRATION.version)).toEqual(PUBLISHED_CALIBRATION);
  });

  it('holds every table a release shipped, by a list kept in the repository: a checkout can be shallow and carry no tags', () => {
    const kept = new Set(CALIBRATION_HISTORY.map((t) => t.version));
    expect(Object.keys(released.releases)).toEqual(expect.arrayContaining(['0.20.0', '0.21.0', '0.22.0', '0.23.0', '0.24.0']));
    for (const [release, version] of Object.entries(released.releases)) expect(kept.has(version), `${release} shipped ${version}`).toBe(true);
  });

  it('the newest release CHANGELOG.md names has its line in that list', () => {
    const newest = /^## \[(\d+\.\d+\.\d+)\]/m.exec(readFileSync(resolve(root, 'CHANGELOG.md'), 'utf8'))![1];
    expect(
      Object.keys(released.releases),
      `add "${newest}": "${PUBLISHED_CALIBRATION.version}" (the version in src/eval/published-calibration.ts at that release) to tests/fixtures/calibration/released-tables.json`,
    ).toContain(newest);
  });

  it('a regeneration keeps every table in its order and appends a new one after them', () => {
    const later: CalibrationTable = { ...PUBLISHED_CALIBRATION, version: 'aaaaaaaaaaaa' };
    expect(calibrationHistoryWith(CALIBRATION_HISTORY, PUBLISHED_CALIBRATION)).toEqual([...CALIBRATION_HISTORY]);
    expect(calibrationHistoryWith(CALIBRATION_HISTORY, later)).toEqual([...CALIBRATION_HISTORY, later]);
  });

  it('the committed file is what the runner renders from it', () => {
    const committed = readFileSync(resolve(root, 'src/eval/calibration-history.ts'), 'utf8').replace(/\r\n/g, '\n');
    expect(renderCalibrationHistory(CALIBRATION_HISTORY)).toBe(committed);
  });
});
