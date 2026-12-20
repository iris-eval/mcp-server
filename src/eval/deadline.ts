/*
 * A deadline the server's own thread keeps.
 *
 * Work a caller can make expensive (a validator generated from a schema it
 * sent, a pattern inside one) runs on the thread that serves every request,
 * and nothing on that thread can interrupt it. Node can: a script run through
 * `node:vm` with a `timeout` is stopped from another thread when its time is
 * up, inside a loop, a recursion or a regular expression that is
 * backtracking. One run costs about 0.1 ms, so a caller with many small
 * pieces of work puts them under one deadline (schema-validator.ts,
 * checkCalls).
 */
import { createContext, Script, type Context } from 'node:vm';

let room: { work?: () => void } | undefined;
let script: Script | undefined;

/**
 * Runs `work` for at most `ms` milliseconds of wall time. True when it
 * finished; false when it was stopped, wherever it was, with what it had
 * done by then left as it was. What it throws is thrown. `work` must not
 * wait on another thread, or start a second deadline inside this one.
 */
export function finishesWithin(ms: number, work: () => void): boolean {
  if (ms < 1) return false;
  room ??= createContext({}) as Context as { work?: () => void };
  script ??= new Script('work()');
  room.work = work;
  try {
    script.runInContext(room as Context, { timeout: Math.ceil(ms) });
    return true;
  } catch (error) {
    if ((error as { code?: unknown } | null)?.code === 'ERR_SCRIPT_EXECUTION_TIMEOUT') return false;
    throw error;
  } finally {
    room.work = undefined;
  }
}

/** Milliseconds one piece of work may still take, from an allowance several share. */
export class TimeAllowance {
  private spentMs = 0;

  /** Part `of` a larger one, when given: what is spent of it is spent of that one too, and it never has more left. */
  constructor(
    private readonly ms: number,
    private readonly of?: TimeAllowance,
  ) {}

  get leftMs(): number {
    return Math.max(0, Math.min(this.ms - this.spentMs, this.of?.leftMs ?? Infinity));
  }

  private take(ms: number): void {
    this.spentMs += ms;
    this.of?.take(ms);
  }

  /** Runs `work`, and takes the wall time it took from the allowance whatever comes of it. */
  spend<T>(work: () => T): T {
    const started = performance.now();
    try {
      return work();
    } finally {
      this.take(performance.now() - started);
    }
  }
}
