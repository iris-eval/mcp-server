/**
 * A diagnostic, removed by the next commit: the deepest nesting that
 * JSON.stringify and JSON.parse take on this runner before they throw
 * (RangeError), written to the job's log as one JSON-CEILING line. Measured
 * in this test's own thread (the main thread of one of vitest's forks), in a
 * worker thread it starts, and in a fresh Node process, the thread a server
 * writes out on.
 */
import { execFileSync } from 'node:child_process';
import { Worker } from 'node:worker_threads';
import { it } from 'vitest';

const PROBE = `
const objects = (n) => JSON.parse('{"a":'.repeat(n) + '1' + '}'.repeat(n));
const ok = (f) => { try { f(); return true; } catch (e) { if (e instanceof RangeError) return false; throw e; } };
const bisect = (works) => { let lo = 1, hi = 200000; while (lo < hi) { const mid = Math.ceil((lo + hi) / 2); if (works(mid)) lo = mid; else hi = mid - 1; } return lo; };
const measure = () => ({
  parse: bisect((n) => ok(() => JSON.parse('{"a":'.repeat(n) + '1' + '}'.repeat(n)))),
  stringify: bisect((n) => { let v; try { v = objects(n); } catch { return false; } return ok(() => JSON.stringify(v)); }),
  stringifyAsStored: bisect((n) => { let v; try { v = [{ tool_name: 'x', input: objects(n) }]; } catch { return false; } return ok(() => JSON.stringify(v)); }),
});
`;

const objects = (n: number): unknown => JSON.parse(`${'{"a":'.repeat(n)}1${'}'.repeat(n)}`);
const ok = (f: () => unknown): boolean => {
  try {
    f();
    return true;
  } catch (e) {
    if (e instanceof RangeError) return false;
    throw e;
  }
};
const bisect = (works: (n: number) => boolean): number => {
  let lo = 1;
  let hi = 200_000;
  while (lo < hi) {
    const mid = Math.ceil((lo + hi) / 2);
    if (works(mid)) lo = mid;
    else hi = mid - 1;
  }
  return lo;
};
const deep = (build: () => unknown): unknown => {
  try {
    return build();
  } catch {
    return undefined;
  }
};
const measure = () => ({
  parse: bisect((n) => ok(() => objects(n))),
  stringify: bisect((n) => {
    const v = deep(() => objects(n));
    return v !== undefined && ok(() => JSON.stringify(v));
  }),
  stringifyAsStored: bisect((n) => {
    const v = deep(() => [{ tool_name: 'x', input: objects(n) }]);
    return v !== undefined && ok(() => JSON.stringify(v));
  }),
});

it('measures the JSON depth ceilings on this runner', async () => {
  const testThread = measure();
  const workerThread = await new Promise((done, fail) => {
    const w = new Worker(`${PROBE}\nrequire('node:worker_threads').parentPort.postMessage(measure());`, { eval: true });
    w.once('message', done);
    w.once('error', fail);
  });
  const freshProcess = JSON.parse(execFileSync(process.execPath, ['-e', `${PROBE}\nprocess.stdout.write(JSON.stringify(measure()));`], { encoding: 'utf8' })) as unknown;
  process.stdout.write(`JSON-CEILING ${JSON.stringify({ node: process.version, platform: process.platform, arch: process.arch, testThread, workerThread, freshProcess })}\n`);
}, 120_000);
