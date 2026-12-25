/*
 * An honest schema that is slow to check, checked in a process of its own.
 * `uniqueItems` over 1,500 distinct objects compares every pair, some 1.1
 * million calls of a small function, and coverage counts the blocks of each
 * call: CI collects coverage, and there the check took 4.6 to 6.8 times as long
 * as without it (an Intel macOS runner, 738 ms against 140, and past the
 * 1,000 ms one check may take beside other tests). In the test's own process the
 * budget would hold the counting, not the check. Prints
 * {"distinct": check, "repeated": check, "ms": n}, where `ms` is what checking
 * the distinct list took.
 *
 *   node --import tsx schema-check-cost.ts
 */
// Before anything else, as every process that evaluates starts (tests/setup/runtime-guard.ts).
import '../../src/apply-runtime-guard.js';
import { checkArguments, compileToolSchema } from '../../src/eval/schema-validator.js';

const list = compileToolSchema({ type: 'array', uniqueItems: true, items: { type: 'object' } });
const rows = Array.from({ length: 1_500 }, (_, n) => ({ n }));
const from = performance.now();
const distinct = checkArguments(list, rows);
const ms = Math.round(performance.now() - from);
const repeated = checkArguments(list, [...rows, { n: 1_499 }]);
process.stdout.write(JSON.stringify({ distinct, repeated, ms }));
