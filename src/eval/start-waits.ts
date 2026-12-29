/*
 * What one read of the stored rules, one deploy or one request may wait, in
 * all, for the sandbox's worker to start the matches of its patterns
 * (rules/regex-sandbox.ts).
 *
 * That wait is the host's and not the pattern's, so nothing a pattern pays
 * from bounds it: on a host that starts every match, but seconds late, a
 * rule's probe of twenty matches would hold the server's thread for minutes,
 * and a request over many traces for longer. So the waits of one piece of
 * work together are held to what the sandbox gives one match. Past it, no
 * match of that work is started, and what was not checked says the host was
 * too busy, or, at a read of the rules, is checked at the next one.
 */
import { say } from './text/sentence.js';

/** The longest one match may wait to be started, and the longest one read, one deploy or one request waits in all. */
export const START_WAIT_MS = 5_000;

/**
 * A start that took less than this is an ordinary one and is not counted: on
 * a quiet host a match starts in about 0.02 ms, and in under a millisecond
 * with an output of a megabyte. Counted, a run of some three hundred
 * thousand matches on a quiet host would come to START_WAIT_MS, and its
 * later traces would be reported as met by a busy one.
 */
const COUNTED_FROM_MS = 1;

/** Why a pattern was not run where the waits were spent. */
export const HOST_TOO_BUSY_SAID = say`the host was too busy to start a match`;
export const HOST_TOO_BUSY_TO_MATCH = String(HOST_TOO_BUSY_SAID);
/** Why a pattern was not run where a match before it, in the same request, was stopped having been held up (rules/custom.ts). */
export const AFTER_A_HELD_UP_SAID = say`a match before it in this request was stopped at its deadline, held up by a busy host`;
export const AFTER_A_HELD_UP_MATCH = String(AFTER_A_HELD_UP_SAID);

/** The waits of one read, one deploy or one request, and what is left of the most they may come to. */
export class StartWaits {
  private waitedMs = 0;
  /** How much of it went before matches that were then started. */
  private beforeStartsMs = 0;
  /** A match of this work was stopped at its deadline having been held up (heldUp). */
  private heldAMatch = false;

  get leftMs(): number {
    return Math.max(0, START_WAIT_MS - this.waitedMs);
  }

  /** No match may wait any longer: none is started. */
  get spent(): boolean {
    return this.leftMs < 1;
  }

  /** Nothing has been waited for that counts. */
  get untouched(): boolean {
    return this.waitedMs === 0;
  }

  /** All of it is gone, and most of it before matches that were started: the work takes more starts than one request waits for on this host. */
  get spentOnStarts(): boolean {
    return this.spent && this.beforeStartsMs * 2 >= START_WAIT_MS;
  }

  /** A match waited `ms` to be `started`, or for as long before it was given up. */
  waited(ms: number, started = false): void {
    if (ms < COUNTED_FROM_MS) return;
    this.waitedMs += ms;
    if (started) this.beforeStartsMs += ms;
  }

  /**
   * A match was given up, not started in what was left: nothing is left. Said
   * outright, and not left to the waits counted above, so that a wait a
   * caller's time paid for (rules/custom.ts) is always one that `spent` tells
   * of, and what the host did is never read as the trace's (unfinished.ts).
   */
  gaveUp(): void {
    this.waitedMs = START_WAIT_MS;
  }

  /**
   * A match was stopped at its deadline, and the host had held it up: no
   * later match of this work is started, as where one was given up, and
   * those not run say why (afterAHeldUpMatch).
   */
  heldUp(): void {
    this.heldAMatch = true;
    this.gaveUp();
  }

  /** The waits are spent because a match was held up and stopped (heldUp). */
  get afterAHeldUpMatch(): boolean {
    return this.heldAMatch && this.spent;
  }
}
