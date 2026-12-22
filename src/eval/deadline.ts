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
 *
 * A deadline bounds one piece of work. What it does not bound is how many
 * pieces one request runs back to back. So the thread is also taken in turns
 * (nextTurn), and a request that scores many traces holds it for one at a
 * time; and the pieces of one request can share one allowance (TimeAllowance,
 * with `uncountedMs`).
 */
import { createContext, Script, type Context } from 'node:vm';
import { StartWaits } from './start-waits.js';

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
  private undoneCount = 0;
  private kept = 0;
  private readonly ownStartWaits = new StartWaits();

  /**
   * Part `of` a larger one, when given: what is spent of it is spent of that
   * one too, and it never has more left. With `uncountedMs`, the first that
   * many milliseconds spent of it are its own and not spent of the larger
   * one, which may already be spent: work that short, repeated for each of
   * thousands of traces one request scores, leaves the time they share whole,
   * and one trace that spent it leaves the next its own
   * (schema-validator.ts, schemaTimeForEvaluation). `whose` names whose time
   * it is, for the reason given where work was left undone (spentBy).
   */
  constructor(
    private readonly ms: number,
    private readonly of?: TimeAllowance,
    private readonly terms: { uncountedMs?: number; whose?: string } = {},
  ) {}

  get leftMs(): number {
    const own = this.ms - this.spentMs;
    const uncounted = Math.max(0, (this.terms.uncountedMs ?? 0) - this.spentMs);
    return Math.max(0, Math.min(own, (this.of?.leftMs ?? Infinity) + uncounted));
  }

  /**
   * What it has left beyond its first `uncountedMs`, and beyond those of each
   * allowance it is part of: what work may take that every larger one pays
   * for too. A part of an evaluation's allowance reads it there, past the
   * milliseconds the evaluation has of its own (completeness.ts).
   */
  get countedLeftMs(): number {
    return Math.max(0, Math.min(this.ms - this.spentMs, this.of?.countedLeftMs ?? Infinity));
  }

  /** What its patterns' matches have waited for the sandbox's worker to start them, which no allowance pays for: the outermost allowance's, so one request's evaluations share one (start-waits.ts). */
  get startWaits(): StartWaits {
    return this.of?.startWaits ?? this.ownStartWaits;
  }

  /** How many pieces of work this allowance was to pay for, here or in one that is part of it, were left undone for want of time. */
  get undone(): number {
    return this.undoneCount;
  }

  /** `pieces` of work were left undone for want of time: counted here, and in each allowance this one is part of. */
  leftUndone(pieces = 1): void {
    this.undoneCount += pieces;
    this.of?.leftUndone(pieces);
  }

  /** How many milliseconds of it went on work that is kept, so that the same work done again would start that much further on. */
  get keptMs(): number {
    return this.kept;
  }

  /** `ms` of what was taken went on work that is kept (a compiled schema): counted here, and in each allowance this one is part of. */
  keep(ms: number): void {
    this.kept += ms;
    this.of?.keep(ms);
  }

  /** Whose time is spent: the `whose` of the outermost allowance, this one or one it is part of, with less than a millisecond of its own left. */
  get spentBy(): string | undefined {
    return this.of?.spentBy ?? (this.terms.whose !== undefined && this.ms - this.spentMs < 1 ? this.terms.whose : undefined);
  }

  /** How many milliseconds of it are gone, whatever they went on. */
  get takenMs(): number {
    return this.spentMs;
  }

  private take(ms: number): void {
    const counted = (spent: number): number => Math.max(0, spent - (this.terms.uncountedMs ?? 0));
    const before = counted(this.spentMs);
    this.spentMs += ms;
    this.of?.take(counted(this.spentMs) - before);
  }

  /** Takes `ms` of work the caller waited on and measured itself, a worker thread's, as `spend` takes the wall time of its own. */
  charge(ms: number): void {
    this.take(ms);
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

let lastTurn: Promise<void> = Promise.resolve();

/**
 * A turn of the thread for one piece of work that holds it: after the piece
 * before it has ended, and after the event loop has gone round once more, so
 * what arrived meanwhile (a ping, a second request, the rest of a request's
 * body) is read and answered first. Every evaluation takes one (engine.ts,
 * run), so a request that scores many traces, or a batch of requests, holds
 * the thread for one evaluation at a time. Awaiting a store that answers at
 * once does not do this: what it awaits is settled before the event loop
 * moves. Resolves to the function that ends the turn; no later turn starts
 * until it is called, so the work in between must not wait on anything that
 * needs another turn.
 */
export async function nextTurn(): Promise<() => void> {
  const before = lastTurn;
  let end!: () => void;
  lastTurn = new Promise<void>((resolve) => {
    end = resolve;
  });
  await before;
  await new Promise<void>((resolve) => setImmediate(resolve));
  return end;
}
