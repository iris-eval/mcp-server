/*
 * How long a test makes the sandbox's worker wait before it starts a match
 * (__setSandboxStartDelayForTests), on either side of the most the sandbox
 * waits for one to start (START_WAIT_MS).
 *
 * Each is clear of that limit by more than a slow runner adds of its own. The
 * thread that waits and the worker that starts the match are each woken late
 * on a busy machine: on CI's macOS runners, by about a tenth of a second a
 * match (slow-host-schema.test.ts). At a tenth of a second past the limit, a
 * match meant never to start was started once, its start signal ahead of the
 * waiting thread's own timeout: the request's two seconds came back with
 * 1,999.91 ms left, as a match that started and ran for 0.09 ms leaves them,
 * where a match given up is charged its wait.
 */
import { START_WAIT_MS } from '../../src/eval/start-waits.js';

/** Never started: the sandbox gives the match up at START_WAIT_MS and stops the worker, so a test waits that long and no longer. */
export const NEVER_STARTED_MS = START_WAIT_MS + 1_000;

/** Started late, inside the wait, with half a second to spare: the match after it has that half second left to wait, and is not started. */
export const STARTS_LATE_MS = START_WAIT_MS - 500;
