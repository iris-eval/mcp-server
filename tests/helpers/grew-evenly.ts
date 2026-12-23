import { expect } from 'vitest';
import { fourfoldBound, WHOLE_CEILING_MS } from './cpu-time.js';

/**
 * A pair from cpuAtAQuarterAndWhole grew evenly: the whole cost under eight
 * times its quarter (tests/helpers/cpu-time.ts), and under the ceiling.
 */
export function expectGrewEvenly(what: string, { quarter, whole }: { quarter: { cpu: number }; whole: { cpu: number } }): void {
  expect(whole.cpu, `${what}: ${quarter.cpu} ms at a quarter of its length, ${whole.cpu} ms at the whole`).toBeLessThan(fourfoldBound(quarter.cpu));
  expect(whole.cpu, `${what}: ${whole.cpu} ms at the whole`).toBeLessThan(WHOLE_CEILING_MS);
}
