/*
 * CPU time, for the tests that prove an input cannot stall a pattern.
 *
 * Those tests used to time a call with the wall clock and hold it under a
 * budget. The wall clock also counts the time the process spent waiting to
 * be scheduled. The root suite runs a fork per core, several of them
 * CPU-bound for 10-40 s, and on a busy machine a linear match of a few
 * hundred milliseconds measured over its one-second budget: the Email ReDoS
 * test failed at 1,297 ms in a stressed run. A catastrophic pattern costs
 * seconds to minutes of CPU, so CPU time tells linear from catastrophic
 * without depending on how busy the machine is.
 *
 * A call is timed on the thread that runs it. The process's CPU time also
 * counts V8's helper threads, which collect garbage beside the call, and
 * their share grows with the heap: reading a URL of 1.2 and 2.4 million
 * characters measured 1.16 and 1.33 times its wall time on every thread,
 * and 0.83 and 0.85 times on the calling thread alone. So a bound on how
 * the cost grows with the length (four times the text, at most eight times
 * the CPU) can be failed by the helpers' share rather than by the call; one
 * such bound failed on CI at 620 ms against 618. Where Node has no clock for
 * one thread (Node 22 before 22.19), the process's is read, which can only
 * overstate.
 *
 * An awaited promise is timed on every thread, since what it waits for may
 * run on another (the libuv pool).
 */

/** The calling thread's CPU clock where Node has one, else the process's. */
const threadClock: (previous?: NodeJS.CpuUsage) => NodeJS.CpuUsage =
  typeof process.threadCpuUsage === 'function' ? (previous) => process.threadCpuUsage(previous) : (previous) => process.cpuUsage(previous);

function ms(used: NodeJS.CpuUsage): number {
  return (used.user + used.system) / 1000;
}

/** CPU milliseconds the calling thread spent while `fn` ran. */
export function cpuMs(fn: () => unknown): number {
  const start = threadClock();
  fn();
  return ms(threadClock(start));
}

/** CPU milliseconds the process spent while `fn` ran and its promise settled. */
export async function cpuMsAsync(fn: () => Promise<unknown>): Promise<number> {
  const start = process.cpuUsage();
  await fn();
  return ms(process.cpuUsage(start));
}

/*
 * A bound in milliseconds holds the machine as well as the code. CI's runners
 * read a megabyte of a list of hosts about three times slower than a
 * developer's machine, and one failed the bound of 5,000 ms at 5,012 on a
 * change that touched no source (#1227). A slow or busy machine slows a short
 * text and a long one alike, so how the cost grows with the length holds on
 * any machine: four times the text costs about four times the CPU if the cost
 * grows with the length, and sixteen times if it grows with the square of the
 * length. The bound sits between the two, at eight.
 *
 * Under 50 ms the CPU clock's steps (about 16 ms on Windows) and a call's
 * fixed cost outweigh the text, so a quarter is counted as at least 50 ms.
 */

/** The most CPU a call may take on four times the text it took `quarterMs` on. */
export function fourfoldBound(quarterMs: number): number {
  return 8 * Math.max(quarterMs, 50);
}

/** What `run` returned, and the CPU milliseconds it took on the calling thread. */
export interface Timed<R> {
  cpu: number;
  result: R;
}

/**
 * `run` timed on the value `value` makes at a quarter of `length`, then at the
 * whole of it. The values are made before the clock starts. A whole measured
 * at or over the bound is measured once more and the lesser kept: a machine
 * whose load changed between the two can slow the second.
 */
export function cpuAtAQuarterAndWhole<V, R>(value: (length: number) => V, length: number, run: (value: V) => R): { quarter: Timed<R>; whole: Timed<R> } {
  const timed = (v: V): Timed<R> => {
    let result!: R;
    const cpu = cpuMs(() => (result = run(v)));
    return { cpu, result };
  };
  const [short, long] = [value(length / 4), value(length)];
  const quarter = timed(short);
  let whole = timed(long);
  if (whole.cpu >= fourfoldBound(quarter.cpu)) {
    const again = timed(long);
    if (again.cpu < whole.cpu) whole = again;
  }
  return { quarter, whole };
}
