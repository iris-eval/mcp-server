/*
 * Reads, on each runner, what a backtracking pattern ran on the CPU before
 * its 100 ms stop, sixty times, and holds each answer to its reading
 * (stopped-matches.ts). The summary says how many read under half, and how
 * many of the answers a test that takes only the matching-budget answer
 * would refuse. On a CI runner it is the message of the last test, which
 * fails there so that the summary is in the job's log; it is written to
 * PROBE_OUT where that is set.
 */
import { appendFileSync } from 'node:fs';
import { cpus } from 'node:os';
import { afterAll, expect, it, vi } from 'vitest';
import { clearStops, expectAnsweredAsRead, heldUp, recordingStops, stops } from '../../helpers/stopped-matches.js';

vi.mock('../../../src/eval/rules/regex-sandbox.js', async (original) => recordingStops(await original()));

import { createCustomRule } from '../../../src/eval/rules/custom.js';
import { shutdownRegexSandbox } from '../../../src/eval/rules/regex-sandbox.js';

// lgtm[js/redos] — intentionally hostile test inputs
const CASES: Array<{ type: 'regex_match' | 'regex_no_match'; pattern: string; fuel: string }> = [
  { type: 'regex_match', pattern: '^(a|a)*$', fuel: 'a'.repeat(40) + 'b' },
  { type: 'regex_match', pattern: '.*.*.*.*=.*', fuel: 'a'.repeat(20_000) },
  { type: 'regex_no_match', pattern: '^(a|a)*$', fuel: 'a'.repeat(40) + 'b' },
];

const read: Array<{ cpuMs: number; held: boolean; budgetAnswer: boolean }> = [];

function summary(): string {
  const held = read.filter((r) => r.held).length;
  const refused = read.filter((r) => !r.budgetAnswer).length;
  const sorted = read.map((r) => r.cpuMs).sort((a, b) => a - b);
  return (
    `STOP READINGS ${process.platform} ${cpus().length} cores: ${held} of ${read.length} under 50 ms; ` +
    `${refused} answers not at the matching budget; min ${sorted[0]} median ${sorted[Math.floor(sorted.length / 2)]} max ${sorted[sorted.length - 1]}; ` +
    JSON.stringify(read.map((r) => Math.round(r.cpuMs * 1000) / 1000))
  );
}

afterAll(() => {
  shutdownRegexSandbox();
});

for (let round = 1; round <= 20; round++) {
  for (const { type, pattern, fuel } of CASES) {
    it(`round ${round}: ${type} ${pattern}`, () => {
      clearStops();
      const result = createCustomRule({ name: 'hostile', type, config: { pattern } }).evaluate({ output: fuel }); // codeql-suppress js/redos
      expect(stops).toHaveLength(1);
      read.push({ cpuMs: stops[0]!.cpuMs, held: heldUp(stops[0]!), budgetAnswer: String(result.message).includes('matching budget') });
      expectAnsweredAsRead(result, stops[0]);
    });
  }
}

it('the readings', () => {
  const line = summary();
  if (process.env.PROBE_OUT) appendFileSync(process.env.PROBE_OUT, `${line}\n`);
  // On a CI runner only: a local run, and the gate before a push, pass.
  if (process.env.CI) throw new Error(line);
});
