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

/**
 * The most CPU a whole may take on any machine, however evenly it grew. A
 * cost that is high but grows with the length passes the bound above, so this
 * holds it: four times the 5 s the dearest whole took on a slow CI runner with
 * coverage on (#1227).
 */
export const WHOLE_CEILING_MS = 20_000;

/** What `run` returned, and the CPU milliseconds it took on the calling thread. */
export interface Timed<R> {
  cpu: number;
  result: R;
}

/**
 * `run` timed on the value `value` makes at a quarter of `length`, then at the
 * whole of it. The values are made before the clock starts, and `run` is
 * called once untimed on a sixteenth first. Code no earlier call has run is
 * read at the quarter before the JIT has compiled it, which hides a cost that
 * grows with the square of the length: a list whose reading starts again at
 * each of its elements cost 3.8 times its quarter's CPU at the whole when
 * cold, and 9.9 times after the untimed call.
 *
 * A busy machine slows CPU time as well as wall time, so load that starts
 * between the two measurements makes a linear cost look like a steeper one:
 * a quarter read on a quiet machine and a whole read on a busy one. A whole at
 * or over the bound is therefore measured again with a fresh quarter, the two
 * under the same load, and the second pair is returned. With load set to
 * start at a random moment during the check, measuring the whole alone again
 * failed a linear read 4 times in 12, and the fresh pair 0 times in 12. A cost
 * that grows with the square of the length fails both pairs.
 *
 * `bound` is the most the whole may cost for its quarter's CPU, fourfoldBound
 * unless another is given: a cost that is not to grow with the length at all
 * is measured again against a bound of its own (a-later-call-is-looked-for).
 */
export function cpuAtAQuarterAndWhole<V, R>(
  value: (length: number) => V,
  length: number,
  run: (value: V) => R,
  bound: (quarterMs: number) => number = fourfoldBound,
): { quarter: Timed<R>; whole: Timed<R> } {
  const timed = (v: V): Timed<R> => {
    let result!: R;
    const cpu = cpuMs(() => (result = run(v)));
    return { cpu, result };
  };
  run(value(Math.floor(length / 16)));
  const [short, long] = [value(length / 4), value(length)];
  const quarter = timed(short);
  const whole = timed(long);
  if (whole.cpu < bound(quarter.cpu)) return { quarter, whole };
  return { quarter: timed(short), whole: timed(long) };
}

/** As `cpuAtAQuarterAndWhole`, for a call whose promise is awaited: timed on every thread, as `cpuMsAsync` is. */
export async function cpuAtAQuarterAndWholeAsync<V, R>(
  value: (length: number) => V,
  length: number,
  run: (value: V) => Promise<R>,
): Promise<{ quarter: Timed<R>; whole: Timed<R> }> {
  const timed = async (v: V): Promise<Timed<R>> => {
    let result!: R;
    const cpu = await cpuMsAsync(async () => {
      result = await run(v);
    });
    return { cpu, result };
  };
  await run(value(Math.floor(length / 16)));
  const [short, long] = [value(length / 4), value(length)];
  const quarter = await timed(short);
  const whole = await timed(long);
  if (whole.cpu < fourfoldBound(quarter.cpu)) return { quarter, whole };
  return { quarter: await timed(short), whole: await timed(long) };
}
