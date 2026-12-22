/*
 * longestCycle in one pass, held to the scan it replaces.
 *
 * The search for a repeated sequence asked, for each period, from every
 * start: slice a k-gram, check it repeats nothing shorter, extend it. That
 * is n × k work for one period. The pass that replaces it meets each run of
 * a period once, n work for a period, and it can leave a run out (a poll)
 * and go on to the next one of the same period, where the scan knew only
 * the longest.
 *
 * This file holds its answers to the earlier scan's on generated
 * sequences, and holds what "leaving a run out" means.
 */
import { describe, expect, it } from 'vitest';
import { internKeys, longestCycle, longestCycleIn } from '../../../src/eval/rules/trajectory.js';

const repeatsSomethingShorter = (gram: readonly string[]): boolean => {
  for (let p = 1; p < gram.length; p += 1) {
    if (gram.length % p !== 0) continue;
    let uniform = true;
    for (let i = p; i < gram.length && uniform; i += 1) if (gram[i] !== gram[i - p]) uniform = false;
    if (uniform) return true;
  }
  return false;
};

/** The scan as it was: from every start, a k-gram that repeats nothing shorter, extended as far as it goes. */
function byEveryStart(keys: readonly string[], k: number): { start: number; repetitions: number } | null {
  if (k < 1 || keys.length < k * 2) return null;
  let best: { start: number; repetitions: number } | null = null;
  for (let start = 0; start + k * 2 <= keys.length; start += 1) {
    if (repeatsSomethingShorter(keys.slice(start, start + k))) continue;
    let len = k;
    while (start + len < keys.length && keys[start + len] === keys[start + len - k]) len += 1;
    const repetitions = Math.floor(len / k);
    if (repetitions >= 2 && (best === null || repetitions > best.repetitions)) best = { start, repetitions };
  }
  return best;
}

/**
 * The same scan with runs left out. A run is offered once, whole: from the
 * start no earlier start of the same run reaches (the key before it does not
 * repeat k places on), with every repetition it has.
 */
function byEveryRun(keys: readonly string[], k: number, accept: (start: number, repetitions: number) => boolean): { start: number; repetitions: number } | null {
  if (k < 1 || keys.length < k * 2) return null;
  let best: { start: number; repetitions: number } | null = null;
  for (let start = 0; start + k * 2 <= keys.length; start += 1) {
    if (start > 0 && keys[start - 1] === keys[start - 1 + k]) continue;
    if (repeatsSomethingShorter(keys.slice(start, start + k))) continue;
    let len = k;
    while (start + len < keys.length && keys[start + len] === keys[start + len - k]) len += 1;
    const repetitions = Math.floor(len / k);
    if (repetitions >= 2 && (best === null || repetitions > best.repetitions) && accept(start, repetitions)) best = { start, repetitions };
  }
  return best;
}

function rng(seed: number): () => number {
  let s = seed >>> 0;
  return () => {
    s = (Math.imul(s, 1664525) + 1013904223) >>> 0;
    return s / 0x100000000;
  };
}

/** Sequences of 0 to 110 keys over alphabets of 1 to 60, most of them with a k-gram planted two or more times. */
function sequences(seed: number, count: number): string[][] {
  const next = rng(seed);
  const int = (lo: number, hi: number): number => lo + Math.floor(next() * (hi - lo + 1));
  const out: string[][] = [];
  for (let t = 0; t < count; t += 1) {
    const n = int(0, 90);
    const alphabet = [1, 2, 3, 5, 12, 60][int(0, 5)];
    let keys = Array.from({ length: n }, () => `k${int(0, alphabet - 1)}`);
    if (n >= 8 && next() < 0.6) {
      const k = int(1, Math.floor(n / 2));
      const reps = int(2, Math.max(2, Math.floor(n / k)));
      const gram = Array.from({ length: k }, () => `g${int(0, alphabet + 2)}`);
      const start = int(0, Math.max(0, n - k * reps));
      keys = [...keys.slice(0, start), ...Array.from({ length: reps }, () => gram).flat(), ...keys.slice(start + k * reps)].slice(0, 110);
    }
    out.push(keys);
  }
  return out;
}

describe('longestCycle — one pass a period, the same answers', () => {
  it('agrees with the scan from every start on 4,000 generated sequences, at every period', () => {
    let compared = 0;
    let holding = 0;
    for (const [t, keys] of sequences(9, 4_000).entries()) {
      const ids = internKeys(keys);
      for (let k = 1; k <= Math.floor(keys.length / 2) + 1; k += 1) {
        const want = byEveryStart(keys, k);
        expect(longestCycleIn(ids, k), `sequence ${t}, period ${k}: ${keys.join(',')}`).toEqual(want);
        compared += 1;
        if (want !== null) holding += 1;
      }
    }
    // The generator reaches both answers many times over.
    expect(compared).toBeGreaterThan(50_000);
    expect(holding).toBeGreaterThan(5_000);
  }, 30_000);

  it('gives the k-gram with the run, and the earliest of the runs that repeat most', () => {
    const keys = ['x', 'a', 'b', 'a', 'b', 'a', 'b', 'y', 'c', 'd', 'c', 'd', 'c', 'd'];
    expect(longestCycle(keys, 2)).toEqual({ gram: ['a', 'b'], start: 1, repetitions: 3 });
    // A run whose k-gram repeats something shorter belongs to the shorter period.
    expect(longestCycle(['a', 'a', 'a', 'a', 'a', 'a'], 2)).toBeNull();
    expect(longestCycle(['a', 'a', 'a', 'a', 'a', 'a'], 1)).toEqual({ gram: ['a'], start: 0, repetitions: 6 });
    expect(longestCycle(['a', 'b'], 2)).toBeNull();
    expect(longestCycle([], 1)).toBeNull();
  });

  it('interns each distinct key once, in the order it first appears', () => {
    expect([...internKeys(['b', 'a', 'b', 'c', 'a'])]).toEqual([0, 1, 0, 2, 1]);
  });
});

describe('longestCycleIn — a run left out does not end the search of its period', () => {
  it('each run of a period is offered once, whole, and the longest one taken is the answer: 2,000 generated sequences, three ways of leaving runs out', () => {
    const ways: Array<[string, (start: number, repetitions: number) => boolean]> = [
      ['every third start', (start) => start % 3 !== 0],
      ['runs of an odd number of repetitions', (_start, repetitions) => repetitions % 2 === 0],
      ['runs of fewer than three repetitions', (_start, repetitions) => repetitions > 2],
    ];
    let compared = 0;
    let moved = 0;
    for (const [t, keys] of sequences(23, 2_000).entries()) {
      const ids = internKeys(keys);
      for (let k = 1; k <= Math.floor(keys.length / 2) + 1; k += 1) {
        for (const [label, accept] of ways) {
          const offered: Array<[number, number]> = [];
          const got = longestCycleIn(ids, k, (start, repetitions) => {
            offered.push([start, repetitions]);
            return accept(start, repetitions);
          });
          const want = byEveryRun(keys, k, accept);
          expect(got, `sequence ${t}, period ${k}, leaving out ${label}: ${keys.join(',')}`).toEqual(want);
          // No run is offered twice.
          expect(new Set(offered.map(([start]) => start)).size).toBe(offered.length);
          compared += 1;
          // Leaving the longest run out moved the answer to another run of the same period, or to none.
          if (JSON.stringify(want) !== JSON.stringify(byEveryStart(keys, k))) moved += 1;
        }
      }
    }
    expect(compared).toBeGreaterThan(80_000);
    expect(moved).toBeGreaterThan(2_000);
  }, 60_000);

  it('the run behind the one left out is found: two runs of one period and one length', () => {
    //                   0    1    2    3    4    5    6    7    8    9    10   11
    const keys = ['a', 'b', 'a', 'b', 'a', 'b', 'x', 'c', 'd', 'c', 'd', 'c', 'd'];
    const ids = internKeys(keys);
    expect(longestCycleIn(ids, 2)).toEqual({ start: 0, repetitions: 3 });
    expect(longestCycleIn(ids, 2, (start) => start !== 0)).toEqual({ start: 7, repetitions: 3 });
    expect(longestCycleIn(ids, 2, () => false)).toBeNull();
    // A shorter run behind a longer one that is left out.
    const uneven = ['a', 'b', 'a', 'b', 'a', 'b', 'a', 'b', 'x', 'c', 'd', 'c', 'd', 'c', 'd'];
    expect(longestCycleIn(internKeys(uneven), 2, (start) => start !== 0)).toEqual({ start: 9, repetitions: 3 });
  });
});
