/**
 * A pattern's probe on a host that takes the CPU from the sandbox's worker in
 * the middle of a match. The wall clock inside the worker runs on while the
 * match does no work. So a pattern is judged by what its matches ran on a
 * CPU, and a match stopped at its deadline is the pattern's only when the
 * process ran past the probe's budget while it was stopped. Otherwise the
 * host held the worker up: the pattern is not probed, and the deploy is
 * refused as one to send again, with nothing found at fault.
 *
 * On CI's macOS runner, with every match also started late, a deploy of a
 * json_schema rule whose pattern is ^[a-z]+$ was refused as superlinear and
 * marked not retryable (PR #1240, run 51196076076). The sandbox's test hooks
 * hold its worker, doing nothing, once each match has started, and make it
 * wait before it starts each one.
 */
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Worker } from 'node:worker_threads';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { SqliteAdapter } from '../../src/storage/sqlite-adapter.js';
import { createIrisServer } from '../../src/server.js';
import { defaultConfig } from '../../src/config/defaults.js';
import { createCustomRuleStore } from '../../src/custom-rule-store.js';
import { resetSchemaCache } from '../../src/eval/schema-validator.js';
import { validToolArguments } from '../../src/eval/rules/completeness.js';
import { allowedClockStepMs, PROBE_NOT_RUN, probePattern, regexBacktrackingBudgetExceeded } from '../../src/eval/rules/regex-budget.js';
import { __setSandboxClockSpinForTests, __setSandboxCpuClockForTests, __setSandboxHeldMidMatchForTests, __setSandboxStartDelayForTests, cpuClockStep, cpuClockStepMs, REGEX_MATCH_BUDGET_MS, sandboxedRegexTest, shutdownRegexSandbox } from '../../src/eval/rules/regex-sandbox.js';
import { StartWaits } from '../../src/eval/start-waits.js';
import { __setSandboxTimelineForTests } from '../../src/eval/rules/regex-sandbox.js';
import { timelineLine } from '../helpers/sandbox-timeline.js';
import { LOCAL_TENANT } from '../../src/types/tenant.js';

/**
 * Each match is held this long once it has started: a probe's twenty come to
 * at least 100 ms inside the worker, twice the 50 ms the probe gives a
 * pattern's matches in all, while they run for well under a millisecond.
 */
const HELD_MS = 5;
/**
 * Held longer than a step of any clock the sandbox reads a match's CPU time
 * on (cpuClockStepMs), so that a match's wall time taken for its CPU time
 * would count: a probe's twenty come to at least 800 ms inside the worker.
 */
const HELD_PAST_A_STEP_MS = 40;
/** Each match starts this long after it was posted, as in slow-host-schema.test.ts. */
const LATE_START_MS = 110;
/** Held past the one second a probe's match is given (regex-budget.ts), by a second: the match is stopped. */
const PAST_DEADLINE_MS = 2_000;

const honest = '^[a-z]+$';
const superlinear = 'a*a*a*a*a*b';
const schemaOf = (pattern: string) => ({ type: 'object', properties: { name: { type: 'string', pattern } } });
const definitions = {
  'a regex_match rule': (pattern: string) => ({ type: 'regex_match', config: { pattern } }),
  'a json_schema rule': (pattern: string) => ({ type: 'json_schema', config: { schema: schemaOf(pattern) } }),
} as const;

let dir: string;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'iris-held-mid-match-'));
  resetSchemaCache();
});

afterEach(() => {
  __setSandboxHeldMidMatchForTests(0);
  __setSandboxStartDelayForTests(0);
  __setSandboxCpuClockForTests();
  shutdownRegexSandbox();
  rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
});

function held<T>(work: () => T, heldMs: number, startMs = 0): T {
  __setSandboxHeldMidMatchForTests(heldMs);
  __setSandboxStartDelayForTests(startMs);
  try {
    return work();
  } finally {
    __setSandboxHeldMidMatchForTests(0);
    __setSandboxStartDelayForTests(0);
  }
}

interface Answer {
  isError?: boolean;
  content: Array<{ type: string; text?: string }>;
}

/** Deploys `definition` as rule `shape` over deploy_rule, on a server of its own, with the sandbox held as given; what it answered, and what the store holds after. */
async function deployOverMcp(definition: Record<string, unknown>, heldMs: number, startMs: number): Promise<{ answer: Answer; error?: { code: string; retryable: boolean; message: string; recovery: string[] }; stored: string[] }> {
  const storage = new SqliteAdapter(':memory:');
  await storage.initialize();
  const store = createCustomRuleStore({ pathFor: () => join(dir, 'custom-rules.json'), auditPath: join(dir, 'audit.log') });
  const { mcpServer } = createIrisServer(defaultConfig, storage, store);
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  await mcpServer.connect(serverTransport);
  const client = new Client({ name: 'held-mid-match', version: '0.1.0' });
  await client.connect(clientTransport);
  try {
    __setSandboxHeldMidMatchForTests(heldMs);
    __setSandboxStartDelayForTests(startMs);
    const answer = (await client.callTool({ name: 'deploy_rule', arguments: { name: 'shape', eval_type: 'custom', severity: 'high', definition } }, undefined, { timeout: 60_000 })) as Answer;
    __setSandboxHeldMidMatchForTests(0);
    __setSandboxStartDelayForTests(0);
    const text = answer.content[0]?.text ?? '';
    const error = answer.isError ? (JSON.parse(text) as { error: { code: string; retryable: boolean; message: string; recovery: string[] } }).error : undefined;
    return { answer, error, stored: store.list(LOCAL_TENANT).map((rule) => rule.name) };
  } finally {
    await client.close();
    await storage.close();
  }
}

describe('a probe on a host that holds the worker up in the middle of each match', () => {
  it('passes an honest pattern: what its twenty matches ran, not how long they were held', () => {
    expect(held(() => regexBacktrackingBudgetExceeded(honest), HELD_MS)).toBeNull();
  }, 60_000);

  it('passes an honest pattern each of whose matches is held longer than a step of the clock', () => {
    expect(held(() => regexBacktrackingBudgetExceeded(honest), HELD_PAST_A_STEP_MS)).toBeNull();
  }, 60_000);

  it.each(Object.entries(definitions))('deploys %s with an honest pattern over deploy_rule, its matches also started late (the CI failure)', async (_, definition) => {
    const { answer, stored } = await deployOverMcp(definition(honest), HELD_MS, LATE_START_MS);
    expect(answer.isError, answer.content[0]?.text).toBeFalsy();
    expect(stored).toEqual(['shape']);
  }, 60_000);

  it.each(Object.entries(definitions))('still refuses %s with a superlinear pattern, as not retryable, under the same holds and late starts', async (_, definition) => {
    const { error, stored } = await deployOverMcp(definition(superlinear), HELD_MS, LATE_START_MS);
    expect(error).toMatchObject({ code: 'IRIS_INVALID_RULE_CONFIG', retryable: false });
    expect(error?.message).toMatch(/superlinear backtracking/);
    expect(stored).toEqual([]);
  }, 60_000);
});

describe('a probe on a host that holds the worker up, on a clock that charges matches a step they did not run', () => {
  /*
   * Windows reads a thread's CPU time in steps of 15 or 16 ms, and charges a
   * thread a step when the tick falls while it runs (cpuClockStepMs).
   * Under 18 busy processes on 20 cores, 173 of 20,000 matches of this probe
   * read a step they did not run, up to 3 in one probe. Here the first
   * `charged` matches are charged one each.
   */
  function onSteppedClock<T>(work: () => T, charged: number, stepMs = 16): T {
    let match = 0;
    __setSandboxCpuClockForTests(stepMs, () => (match++ < charged ? 16 : 0));
    try {
      return held(work, HELD_MS);
    } finally {
      __setSandboxCpuClockForTests();
    }
  }

  it('passes an honest pattern four of whose matches read a step, more than any probe read there', () => {
    expect(onSteppedClock(() => regexBacktrackingBudgetExceeded(honest), 4)).toBeNull();
  }, 60_000);

  it('refuses one fourteen of whose matches read a step: no more is known of it than of a pattern that runs a step each match', () => {
    expect(onSteppedClock(() => regexBacktrackingBudgetExceeded(honest), 14)).toMatch(/superlinear backtracking/);
  }, 60_000);

  it('still refuses a*a*a*a*a*b, at its 64-character match, after four matches that read a step', () => {
    expect(onSteppedClock(() => regexBacktrackingBudgetExceeded(superlinear), 4)).toMatch(/superlinear backtracking \(still running after \d+ms on a 64-character input\)/);
  }, 60_000);

  it('reads a match charged a step as that step, and one that ran past a step as what it ran', () => {
    // Not cut to the match's wall time: matches of 5 ms cut so would read 1.6 ms on average.
    expect((onSteppedClock(() => sandboxedRegexTest(honest, '', 'abc', 1_000), 1) as { cpuMs: number }).cpuMs).toBeGreaterThanOrEqual(16);
    // Run first on short inputs, as the probe's earlier matches run it, so that V8 compiles it before the long one.
    const ran = onSteppedClock(() => {
      for (let i = 0; i < 2; i++) sandboxedRegexTest(superlinear, '', `${'a'.repeat(16)}\0`, 1_000);
      return sandboxedRegexTest(superlinear, '', `${'a'.repeat(64)}\0`, 1_000);
    }, 0);
    expect(ran).toMatchObject({ kind: 'match' });
    expect((ran as { cpuMs: number }).cpuMs).toBeGreaterThan(16);
    // On a clock read finer, the sandbox reports the step charged as read too: what a probe makes of it is the probe's (regex-budget.ts).
    expect((onSteppedClock(() => sandboxedRegexTest(honest, '', 'abc', 1_000), 1, 0) as { cpuMs: number }).cpuMs).toBeGreaterThanOrEqual(16);
  }, 60_000);
});

describe("this platform's CPU clock, as the sandbox's worker reads it", () => {
  /*
   * The sandbox's first worker measures the step its clock moves in when it
   * starts (cpuClockStep), and a probe allows for that step where twenty of
   * them, one in each of its matches, could come to its 50 ms budget
   * (allowedClockStepMs). Here the clock is read again, in a worker of its
   * own, and the test fails on a move past the step allowed for, by more than
   * Node's rounding to whole milliseconds, of which twenty would come to the
   * budget: a step that could by itself carry an honest probe past it. Each
   * run prints what it read.
   */
  const PROBE_MATCHES = 20;
  const PROBE_BUDGET_MS = 50;

  it('is measured where it runs, and moves in no step the probe does not allow for that twenty matches could read past its budget', async () => {
    expect(sandboxedRegexTest(honest, '', 'abc', 1_000)).toMatchObject({ kind: 'match' });
    const measured = cpuClockStep();
    expect(measured).toBeDefined();
    // The step is the mean of the moves the sandbox's worker saw, to the microsecond: on Windows, of 15 and 16 ms, 15.333 or 15.667, where a tick is 15.625. It is the one a probe reads.
    const movesUs = (measured?.movesMs ?? []).map((ms) => Math.round(ms * 1_000));
    expect(movesUs.length).toBeGreaterThan(0);
    expect(measured?.stepMs).toBe(Math.round(movesUs.reduce((sum, us) => sum + us, 0) / movesUs.length) / 1_000);
    expect(cpuClockStepMs()).toBe(measured?.stepMs);
    const steps = await new Promise<number[]>((resolve, reject) => {
      const reader = new Worker(
        `const { parentPort } = require('node:worker_threads');
        const read = typeof process.threadCpuUsage === 'function'
          ? () => { const used = process.threadCpuUsage(); return used.user + used.system; }
          : () => { const used = process.cpuUsage(); return used.user + used.system; };
        const steps = [];
        const end = Date.now() + 2000;
        let last = read();
        while (steps.length < 5 && Date.now() < end) { const now = read(); if (now !== last) { steps.push(now - last); last = now; } }
        parentPort.postMessage(steps);`,
        { eval: true },
      );
      reader.once('message', (seen: number[]) => {
        void reader.terminate();
        resolve(seen);
      });
      reader.once('error', reject);
    });
    const allowedMs = allowedClockStepMs();
    process.stdout.write(`CPU clock on ${process.platform}, Node ${process.version}: a step of ${measured?.stepMs} ms, the mean of the moves the sandbox's worker read in ${measured?.tookMs} ms, ${measured?.movesMs.join(', ')} ms; read again, ${steps.map((us) => us / 1_000).join(', ')} ms; a probe allows for ${allowedMs} ms\n`);
    expect(steps.length).toBeGreaterThan(0);
    expect(steps.filter((us) => us / 1_000 > allowedMs + 1 && (us / 1_000) * PROBE_MATCHES >= PROBE_BUDGET_MS)).toEqual([]);
  }, 30_000);
});

describe('a probe whose match the host holds up past its deadline', () => {
  it('does not call the pattern superlinear: it says the pattern was not probed', () => {
    expect(held(() => regexBacktrackingBudgetExceeded(honest), PAST_DEADLINE_MS)).toBe(PROBE_NOT_RUN);
  }, 60_000);

  it.each(Object.entries(definitions))('refuses %s as one to deploy again, nothing in it at fault, and the same deploy on a quiet host is deployed', async (_, definition) => {
    const { error, stored } = await deployOverMcp(definition(honest), PAST_DEADLINE_MS, 0);
    expect(error).toMatchObject({ code: 'IRIS_REQUEST_TIME_SPENT', retryable: true, recovery: ['The host was too busy to start the pattern matcher. Deploy it again.', 'Nothing in the rule was found at fault, and nothing was deployed.'] });
    expect(error?.message).not.toMatch(/superlinear/);
    expect(stored).toEqual([]);

    const quiet = await deployOverMcp(definition(honest), 0, 0);
    expect(quiet.answer.isError, quiet.answer.content[0]?.text).toBeFalsy();
    expect(quiet.stored).toEqual(['shape']);
  }, 60_000);

  it('leaves a stored rule read there enforced and out of quarantine, and the next read judges it', () => {
    const at = new Date().toISOString();
    const rule = (name: string, pattern: string) => ({ id: `rule-${name}`, name, description: '', evalType: 'custom', severity: 'high', definition: { name, ...definitions['a json_schema rule'](pattern) }, enabled: true, createdAt: at, updatedAt: at, version: 1 });
    writeFileSync(join(dir, 'custom-rules.json'), JSON.stringify({ version: 1, rules: [rule('shape', honest), rule('slow', superlinear)] }));
    const store = createCustomRuleStore({ pathFor: () => join(dir, 'custom-rules.json'), auditPath: join(dir, 'audit.log') });
    expect(held(() => store.list(LOCAL_TENANT).map((stored) => stored.name), PAST_DEADLINE_MS)).toEqual(['shape', 'slow']);
    expect(store.quarantined(LOCAL_TENANT)).toEqual([]);

    store.setEnabled(LOCAL_TENANT, 'rule-shape', false);
    expect(store.list(LOCAL_TENANT).map((stored) => stored.name)).toEqual(['shape']);
    expect((store.quarantined(LOCAL_TENANT) as Array<{ name: string }>).map((entry) => entry.name)).toEqual(['slow']);
  }, 60_000);

  it("leaves valid_tool_arguments saying the host was too busy, not that the schema is at fault, and the next evaluation checks the calls", () => {
    const run = () => validToolArguments.evaluate({ output: 'done', tools: [{ name: 'find', inputSchema: schemaOf(honest) }], toolCalls: [{ tool_name: 'find', input: { name: 'Ada 1' }, output: 'ok' }] } as never);
    expect(held(run, PAST_DEADLINE_MS)).toMatchObject({ skipped: true, skipReason: 'no call could be checked: find (a pattern in the inputSchema was not probed: the host was too busy to start a match)', configInvalid: false });
    expect(run()).toMatchObject({ passed: false });
  }, 60_000);
});

describe("the sandbox's account of a match the host holds up past its deadline", () => {
  it('given longer than a rule is at evaluation, as a probe is: the most it can have run, which is next to nothing', () => {
    const stopped = held(() => sandboxedRegexTest(honest, '', 'abc', 300), 1_000);
    expect(stopped).toMatchObject({ kind: 'timeout' });
    expect((stopped as { cpuMs: number }).cpuMs).toBeLessThan(50);
  }, 30_000);

  it('given no longer than a rule is at evaluation, where nothing reads it: all the time since it was posted', () => {
    const stopped = held(() => sandboxedRegexTest(honest, '', 'abc', REGEX_MATCH_BUDGET_MS), 1_000);
    expect(stopped).toMatchObject({ kind: 'timeout' });
    expect((stopped as { cpuMs: number }).cpuMs).toBeGreaterThanOrEqual(REGEX_MATCH_BUDGET_MS - 5);
  }, 30_000);
});

describe("a process's first match, after its worker has spent the whole of its start measuring the CPU clock's step", () => {
  /*
   * A worker measures its clock's step before it says it is ready, so the
   * spin is part of its start, which a caller waits for within its start
   * waits; a match's deadline and its CPU reading start with the match.
   * Here the clock reads still for all the 250 ms the spin may take, and the
   * first match is held 25 ms: were the spin the match's, the match would be
   * stopped at its 100 ms, or read the spin's 250 ms of CPU and be refused.
   * The spin's 250 ms shows that whatever the hold, so the hold is kept well
   * inside the 100 ms: the deadline also counts the time a busy host takes to
   * wake the thread from its hold. On CI's macOS runner a hold of 75 ms was
   * stopped at the 100 ms (run 51335190473); on Windows a hold of 80 ms ran
   * 81 to 90 ms, and one of 90 ran 92 to 104, past the 100 ms by itself.
   * A clock that reads still through the whole spin is one the host did not
   * run the thread on, so the step kept is Windows' tick, the coarsest
   * measured, not the spin's length.
   */
  const SPIN_MS = 250;
  /** The first match's hold. */
  const FIRST_MATCH_MS = 25;
  /** Each match of a probe is held this long, well inside the second a probe's match is given. */
  const PROBE_MATCH_MS = 75;

  beforeEach(() => {
    __setSandboxClockSpinForTests(SPIN_MS);
  });

  afterEach(() => {
    __setSandboxClockSpinForTests(0);
  });

  it("a rule's match held 25 ms is not stopped at its 100 ms, and reads none of the spin's CPU", () => {
    __setSandboxTimelineForTests(true);
    const asked = performance.now();
    const first = held(() => sandboxedRegexTest(honest, '', 'abc', REGEX_MATCH_BUDGET_MS), FIRST_MATCH_MS);
    const tookMs = performance.now() - asked;
    process.stdout.write(timelineLine('the test itself', first, tookMs));
    __setSandboxTimelineForTests(false);
    expect(first).toMatchObject({ kind: 'match', matched: true });
    expect((first as { ranMs: number }).ranMs).toBeGreaterThanOrEqual(FIRST_MATCH_MS - 1);
    expect((first as { cpuMs: number }).cpuMs).toBeLessThan(50);
    // The spin ran in the call, before the match, and the clock read still through it.
    expect(tookMs).toBeGreaterThanOrEqual(SPIN_MS + FIRST_MATCH_MS - 1);
    expect(cpuClockStep()).toMatchObject({ movesMs: [] });
    expect(cpuClockStepMs()).toBe(15.625);
  }, 30_000);

  it('a probe whose matches are held 75 ms each is not refused', () => {
    expect(held(() => regexBacktrackingBudgetExceeded(honest), PROBE_MATCH_MS)).toBeNull();
    expect(cpuClockStepMs()).toBe(15.625);
  }, 30_000);

  it("a probe whose matches each read 20 ms of CPU is refused, as on Windows' clock", () => {
    // Allowed for as a step of 15.625 ms, twenty readings of 20 ms are refused by the seventh. As a step of the
    // spin's 250 ms they would all pass, and so would readings of up to about 114 ms each.
    __setSandboxCpuClockForTests(undefined, 20);
    expect(regexBacktrackingBudgetExceeded(honest)).toMatch(/superlinear backtracking/);
    expect(cpuClockStepMs()).toBe(15.625);
  }, 30_000);
});

describe('a probe whose match the pattern itself keeps running to its deadline, on a host that runs it', () => {
  it('still refuses it as superlinear, by the match stopped at its deadline', () => {
    // Polynomial, with a lookahead that ends each probe input under 33 characters at once: the probe
    // spends nothing before its 64-character match, which ran 20.9 s to its end where it was measured.
    // So the probe ends on that match stopped at its one-second deadline, never on the sum of matches
    // that finished, and it charges the stop the whole second it was given.
    const charged: number[] = [];
    const answer = probePattern('(?=a{33})a*a*a*a*a*a*a*b', '', () => 1_000, new StartWaits(), (ms) => charged.push(ms));
    expect(answer).toMatch(/superlinear backtracking \(still running after \d+ms on a 64-character input\)/);
    expect(charged.at(-1)).toBe(1_000);
  }, 60_000);
});
