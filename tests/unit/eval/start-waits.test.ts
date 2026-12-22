/*
 * What one read of the rules, one deploy or one request waits in all for the
 * sandbox's worker to start its matches (eval/start-waits.ts): what counts,
 * who shares it, and that a worker which never starts is given up within it.
 * What a caller sees past it is in tests/integration/start-waits-bounded.test.ts.
 */
import { afterEach, describe, expect, it, vi } from 'vitest';

/** When a row sets it, a worker that is spawned and never says it is ready, as on a host with no time for a new thread. */
const threads = vi.hoisted(() => ({ neverReady: false, spawned: 0, terminated: 0 }));

vi.mock('node:worker_threads', async (importOriginal) => {
  const real = await importOriginal<typeof import('node:worker_threads')>();
  return {
    ...real,
    Worker: class {
      constructor(...args: ConstructorParameters<typeof real.Worker>) {
        if (!threads.neverReady) return new real.Worker(...args) as never;
        threads.spawned += 1;
      }
      on(): void {}
      unref(): void {}
      postMessage(): void {}
      terminate(): Promise<number> {
        threads.terminated += 1;
        return Promise.resolve(0);
      }
    },
  };
});

const { START_WAIT_MS, StartWaits } = await import('../../../src/eval/start-waits.js');
const { __setSandboxStartDelayForTests, regexSandboxRunning, sandboxedRegexTest, shutdownRegexSandbox } = await import('../../../src/eval/rules/regex-sandbox.js');
const { schemaTimeForEvaluation, schemaTimeForRequest } = await import('../../../src/eval/schema-validator.js');

afterEach(() => {
  __setSandboxStartDelayForTests(0);
  shutdownRegexSandbox();
  Object.assign(threads, { neverReady: false, spawned: 0, terminated: 0 });
});

describe('the waits of one piece of work', () => {
  it('come to five seconds at most, and an ordinary start is not counted, however many there are', () => {
    const waits = new StartWaits();
    for (let n = 0; n < 1_000_000; n++) waits.waited(0.02);
    expect(waits.leftMs).toBe(START_WAIT_MS);
    waits.waited(START_WAIT_MS - 100);
    expect(waits.leftMs).toBe(100);
    expect(waits.spent).toBe(false);
    waits.waited(150);
    expect(waits.leftMs).toBe(0);
    expect(waits.spent).toBe(true);
  });

  it('say whether any has begun, and whether it was matches that started that took them all', () => {
    const waits = new StartWaits();
    waits.waited(0.9, true);
    expect(waits.untouched).toBe(true);
    waits.waited(START_WAIT_MS / 2, true);
    expect([waits.untouched, waits.spent, waits.spentOnStarts]).toEqual([false, false, false]);
    waits.waited(START_WAIT_MS / 2);
    waits.gaveUp();
    expect([waits.spent, waits.spentOnStarts]).toEqual([true, true]);
    const other = new StartWaits();
    other.waited(START_WAIT_MS / 2 - 1, true);
    other.gaveUp();
    expect([other.untouched, other.spent, other.spentOnStarts]).toEqual([false, true, false]);
  });

  it('are shared by the evaluations of one request and by the requests of one POST, and not with another request', () => {
    const post = schemaTimeForRequest();
    const [one, two] = [schemaTimeForRequest(post), schemaTimeForRequest(post)];
    schemaTimeForEvaluation(one).startWaits.waited(START_WAIT_MS);
    expect(schemaTimeForEvaluation(one).startWaits.spent).toBe(true);
    expect(schemaTimeForEvaluation(two).startWaits.spent).toBe(true);
    expect(schemaTimeForRequest().startWaits.spent).toBe(false);
    expect(schemaTimeForEvaluation().startWaits.spent).toBe(false);
  });
});

describe('a match', () => {
  it('waits for what is left and is given up, the worker stopped; the next is not asked of the worker', () => {
    sandboxedRegexTest('a', '', 'a');
    __setSandboxStartDelayForTests(1_000);
    const waits = new StartWaits();
    waits.waited(START_WAIT_MS - 200);
    const started = performance.now();
    expect(sandboxedRegexTest('a', '', 'a', 100, waits)).toEqual({ kind: 'not_started' });
    const tookMs = performance.now() - started;
    expect(tookMs).toBeGreaterThanOrEqual(195);
    expect(tookMs).toBeLessThan(900);
    expect(regexSandboxRunning()).toBe(false);

    // Spent: no worker is started again for it.
    expect(sandboxedRegexTest('a', '', 'a', 100, waits)).toEqual({ kind: 'not_started' });
    expect(regexSandboxRunning()).toBe(false);
    // Another piece of work has waits of its own.
    __setSandboxStartDelayForTests(0);
    expect(sandboxedRegexTest('a', '', 'a', 100, new StartWaits())).toMatchObject({ kind: 'match', matched: true });
  });

  it('whose worker never boots is given up in the same time, booting included, and the worker is stopped', () => {
    threads.neverReady = true;
    const waits = new StartWaits();
    waits.waited(START_WAIT_MS - 300);
    const started = performance.now();
    expect(sandboxedRegexTest('a', '', 'a', 100, waits)).toEqual({ kind: 'not_started' });
    const tookMs = performance.now() - started;
    expect(tookMs).toBeGreaterThanOrEqual(295);
    expect(tookMs).toBeLessThan(1_500);
    expect(threads).toMatchObject({ spawned: 1, terminated: 1 });
    expect(regexSandboxRunning()).toBe(false);
    expect(waits.spent).toBe(true);
    sandboxedRegexTest('a', '', 'a', 100, waits);
    expect(threads.spawned).toBe(1);
  });

  it('given up leaves nothing to wait, whatever the clock made of the wait', () => {
    sandboxedRegexTest('a', '', 'a');
    const clock = vi.spyOn(performance, 'now').mockReturnValue(0);
    try {
      __setSandboxStartDelayForTests(1_000);
      const [late, unready] = [new StartWaits(), new StartWaits()];
      for (const waits of [late, unready]) waits.waited(START_WAIT_MS - 50);
      expect(sandboxedRegexTest('a', '', 'a', 100, late)).toEqual({ kind: 'not_started' });
      threads.neverReady = true;
      expect(sandboxedRegexTest('a', '', 'a', 100, unready)).toEqual({ kind: 'not_started' });
      expect(threads.spawned).toBe(1);
      expect([late.leftMs, unready.leftMs]).toEqual([0, 0]);
    } finally {
      clock.mockRestore();
    }
  });
});
