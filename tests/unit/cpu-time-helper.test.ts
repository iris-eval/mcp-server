/*
 * The linearity tripwires measure CPU time (tests/helpers/cpu-time.ts), so
 * a busy machine cannot fail them. This holds the two properties they rely
 * on: waiting is not counted, and work is. And, for the tripwires that hold
 * how the cost grows with the length, what is timed and what the bound is.
 */
import { Worker } from 'node:worker_threads';
import { describe, it, expect } from 'vitest';
import { cpuAtAQuarterAndWhole, cpuMs, cpuMsAsync, fourfoldBound } from '../helpers/cpu-time.js';

describe('cpuMs', () => {
  it('does not count time spent waiting', () => {
    const started = performance.now();
    const cpu = cpuMs(() => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 300));
    expect(performance.now() - started).toBeGreaterThanOrEqual(290);
    expect(cpu).toBeLessThan(150);
  });

  it('counts time spent computing', () => {
    // The spin stops on the clock cpuMs reads, the calling thread's where Node
    // has one. Stopped on the process's clock, it also counted V8's helper
    // threads and every other thread in the process, so on a busy machine it
    // could end before this thread had spent 50 ms (47 measured at 93% load).
    const clock = (): number => {
      const used = typeof process.threadCpuUsage === 'function' ? process.threadCpuUsage() : process.cpuUsage();
      return (used.user + used.system) / 1000;
    };
    const cpu = cpuMs(() => {
      const end = clock() + 50;
      while (clock() < end) {
        // spin for 50 ms of this thread's CPU
      }
    });
    expect(cpu).toBeGreaterThanOrEqual(50);
  });

  // A call is timed on its own thread: V8's helpers collect garbage beside a
  // call over a large input, and their share grows with the heap
  // (tests/helpers/cpu-time.ts). Here the main thread waits while a worker
  // computes for 200 ms; the call's own time is the waiting, not the work.
  it.skipIf(typeof process.threadCpuUsage !== 'function')('does not count work done on another thread', async () => {
    const signal = new Int32Array(new SharedArrayBuffer(8));
    const worker = new Worker(
      `const { workerData } = require('node:worker_threads');
       const s = new Int32Array(workerData);
       Atomics.wait(s, 0, 0);
       const end = performance.now() + 200;
       while (performance.now() < end) {}
       Atomics.store(s, 1, 1);
       Atomics.notify(s, 1);`,
      { eval: true, workerData: signal.buffer },
    );
    await new Promise((resolve) => worker.once('online', resolve));
    const processBefore = process.cpuUsage();
    const cpu = cpuMs(() => {
      Atomics.store(signal, 0, 1);
      Atomics.notify(signal, 0);
      Atomics.wait(signal, 1, 0, 5_000);
    });
    const processUsed = process.cpuUsage(processBefore);
    await worker.terminate();
    expect(Atomics.load(signal, 1), 'the worker finished its work').toBe(1);
    expect(cpu, `the process spent ${(processUsed.user + processUsed.system) / 1000} ms`).toBeLessThan(100);
  });

  it('cpuMsAsync does not count an await on a timer', async () => {
    const cpu = await cpuMsAsync(() => new Promise((resolve) => setTimeout(resolve, 300)));
    expect(cpu).toBeLessThan(150);
  });
});

/** Spins until the process has spent `ms` more of CPU. Reading the clock is a system call, so system time counts too. */
function spin(ms: number): void {
  const used = (): number => {
    const { user, system } = process.cpuUsage();
    return user + system;
  };
  const end = used() + ms * 1000;
  while (used() < end) {
    // spin
  }
}

describe('cpuAtAQuarterAndWhole', () => {
  it('runs a sixteenth of the length untimed, then times a quarter and the whole, and not the making of any', () => {
    const lengths: number[] = [];
    const { quarter, whole } = cpuAtAQuarterAndWhole(
      (n) => {
        spin(100);
        return n;
      },
      400,
      (n) => {
        lengths.push(n);
        return n * 2;
      },
    );
    expect(lengths).toEqual([25, 100, 400]);
    expect([quarter.result, whole.result]).toEqual([200, 800]);
    expect(quarter.cpu).toBeLessThan(50);
    expect(whole.cpu).toBeLessThan(50);
  });

  it('measures a whole under the bound once, with its quarter', () => {
    // The untimed sixteenth, then a quarter that takes nothing, so the bound is 400 ms, and a whole of 200.
    const spent = [0, 0, 200, 0, 0];
    cpuAtAQuarterAndWhole((n) => n, 64, () => spin(spent.shift()!));
    expect(spent).toEqual([0, 0]);
  });

  it('measures the pair again against the bound it is given, in place of the fourfold one', () => {
    // A quarter that takes nothing has a bound of 100 ms here, so a whole of 200 is measured again; the fourfold bound would be 400.
    const spent = [0, 0, 200, 0, 0];
    cpuAtAQuarterAndWhole((n) => n, 64, () => spin(spent.shift()!), (quarterMs) => 2 * Math.max(quarterMs, 50));
    expect(spent).toEqual([]);
  });

  it('measures the pair again when the whole is at or over the bound, and returns the second pair', () => {
    // After the untimed sixteenth, the first quarter takes nothing, so its bound is 400 ms,
    // and its whole takes 500. The second quarter takes 100 ms, as on a machine that became
    // busy after the first, so the second bound is 800 ms, and the second whole takes 500 again.
    const spent = [0, 0, 500, 100, 500];
    const lengths: number[] = [];
    const { quarter, whole } = cpuAtAQuarterAndWhole((n) => n, 64, (n) => {
      lengths.push(n);
      spin(spent.shift()!);
    });
    expect(lengths).toEqual([4, 16, 64, 16, 64]);
    expect(quarter.cpu).toBeGreaterThanOrEqual(90);
    expect(whole.cpu).toBeGreaterThanOrEqual(450);
    expect(whole.cpu).toBeLessThan(fourfoldBound(quarter.cpu));
  });
});

describe('fourfoldBound', () => {
  it('is eight times the quarter, and counts a quarter under 50 ms as 50', () => {
    expect([0, 16, 50, 300].map(fourfoldBound)).toEqual([400, 400, 400, 2_400]);
  });
});
