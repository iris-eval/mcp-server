/**
 * A rule's match at evaluation on a host that takes the CPU from the
 * sandbox's worker in the middle of it, for longer than the 100 ms a match
 * may take. The match is stopped at its deadline, as one that backtracks is,
 * but the process ran next to nothing while it was stopped: the rule says the
 * host was too busy to run the match, and is not reported as backtracking.
 * As where the host does not start a match, the request's later patterns are
 * not run, and evaluate_runs finishes the verdict on a later call. The stop
 * and the patterns not run after it carry `budgetExceeded`, as every stop at
 * the deadline does, so a gate that fails closed on it fails closed here,
 * and `stoppedBy: 'host'` beside it. A pattern that backtracks is stopped and
 * reported as it was, with `stoppedBy: 'pattern'`.
 *
 * Until 0.25.0, ^[a-z]+$ held so came back as having "exceeded the 100ms
 * matching budget on this output (superlinear backtracking)", killed in its
 * sandbox worker. The sandbox's test hook holds its worker, doing nothing,
 * once each match has started (pattern-held-mid-match.test.ts holds a
 * pattern's probe the same way).
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { clearStops, expectAnsweredAsRead, expectNotRunAfterAHeldStop, recordingStops, stops } from '../helpers/stopped-matches.js';

vi.mock('../../src/eval/rules/regex-sandbox.js', async (original) => recordingStops(await original()));

import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { SqliteAdapter } from '../../src/storage/sqlite-adapter.js';
import { createIrisServer } from '../../src/server.js';
import { defaultConfig } from '../../src/config/defaults.js';
import { createCustomRuleStore } from '../../src/custom-rule-store.js';
import { keepInStep } from '../../src/eval/shared-state.js';
import { createCustomRule } from '../../src/eval/rules/custom.js';
import { schemaTimeForEvaluation, schemaTimeForRequest } from '../../src/eval/schema-validator.js';
import { AFTER_A_HELD_UP_MATCH } from '../../src/eval/start-waits.js';
import { __setSandboxHeldMidMatchForTests, REGEX_MATCH_BUDGET_MS, shutdownRegexSandbox } from '../../src/eval/rules/regex-sandbox.js';
import { LOCAL_TENANT } from '../../src/types/tenant.js';
import type { CustomRuleDefinition } from '../../src/types/eval.js';

/** Held past the 100 ms a match may take: the match is stopped at its deadline. */
const HELD_MS = 300;

const honest = '^[a-z]+$';
const types = ['regex_match', 'regex_no_match'] as const;
const HELD_UP = new RegExp(
  `^Regex evaluation stopped: the host was too busy to run the match, which ran no more than \\d+ ms of the ${REGEX_MATCH_BUDGET_MS} ms it may take, so the pattern was not judged\\. The rule did not judge this output; a gate that must fail closed should treat budgetExceeded skips as failures\\.$`,
);

function held<T>(work: () => T, ms = HELD_MS): T {
  __setSandboxHeldMidMatchForTests(ms);
  try {
    return work();
  } finally {
    __setSandboxHeldMidMatchForTests(0);
  }
}

async function heldAsync<T>(work: () => Promise<T>, ms = HELD_MS): Promise<T> {
  __setSandboxHeldMidMatchForTests(ms);
  try {
    return await work();
  } finally {
    __setSandboxHeldMidMatchForTests(0);
  }
}

/** One request's time for schemas and patterns, one evaluation's part of it, and the evaluation's breaker. */
function aRequest() {
  const request = schemaTimeForRequest();
  return { request, time: schemaTimeForEvaluation(request), budget: { breaches: 0, undone: 0 } };
}

const rule = (type: CustomRuleDefinition['type'], pattern: string, name = 'lower') => createCustomRule({ name, type, config: { pattern } });

afterEach(() => {
  __setSandboxHeldMidMatchForTests(0);
  shutdownRegexSandbox();
  clearStops();
});

describe("a rule's match the host holds up past its 100 ms", () => {
  it.each(types)('%s is not checked, the host too busy, and not reported as backtracking', (type) => {
    const { request, time, budget } = aRequest();
    const answer = held(() => rule(type, honest).evaluate({ output: 'hello', schemaTime: time, regexBudget: budget }));
    expect(answer).toMatchObject({ passed: false, score: 0, skipped: true, skipClass: 'defeated', budgetExceeded: true, stoppedBy: 'host' });
    expect(answer.skipReason).toMatch(HELD_UP);
    expect(answer.skipReason).not.toMatch(/superlinear|backtrack|matching budget/);
    // Not a breach, and left undone where the time that was spent says so.
    expect(budget).toEqual({ breaches: 0, undone: 0 });
    expect(time.undone).toBe(1);
    expect(request.startWaits.spent).toBe(true);
  }, 30_000);

  it.each(types)('%s is judged by the next request on a quiet host', (type) => {
    const { time, budget } = aRequest();
    held(() => rule(type, honest).evaluate({ output: 'hello', schemaTime: time, regexBudget: budget }));
    const next = aRequest();
    const answer = rule(type, honest).evaluate({ output: 'hello', schemaTime: next.time, regexBudget: next.budget });
    expect(answer).toMatchObject({ passed: type === 'regex_match', score: type === 'regex_match' ? 1 : 0 });
    expect(answer.skipped).toBeUndefined();
  }, 30_000);

  it("leaves the request's later patterns not run, each saying the host was too busy", () => {
    const { request, time, budget } = aRequest();
    held(() => rule('regex_match', honest).evaluate({ output: 'hello', schemaTime: time, regexBudget: budget }));
    const later = held(() => rule('regex_match', 'hello', 'greeting').evaluate({ output: 'hello', schemaTime: schemaTimeForEvaluation(request), regexBudget: { breaches: 0, undone: 0 } }));
    expectNotRunAfterAHeldStop(later);
  }, 30_000);
});

describe('a pattern that backtracks, on a host that runs it', () => {
  const hostile = [
    // Each was still running at 5 s where it was measured, fifty times the 100 ms a rule's match is given.
    // Polynomial over any character: with no = in the output, each start tries every split of what follows it.
    ['.*.*.*.*=.*', 'a'.repeat(20_000)],
    // Polynomial with no nesting at all, and the static checks pass it.
    ['a*a*a*a*a*b', 'a'.repeat(200)],
  ] as const;

  it.each(hostile.flatMap(([pattern, output]) => [0, 5].map((ms) => [pattern, ms, output] as const)))(
    '%s is still stopped at its 100 ms, the host holding it up %i ms of them, and is reported as backtracking where it ran half of them',
    (pattern, ms, output) => {
      const { request, time, budget } = aRequest();
      const answer = held(() => rule('regex_no_match', pattern, 'hostile').evaluate({ output, schemaTime: time, regexBudget: budget }), ms);
      expect(stops).toHaveLength(1);
      if (expectAnsweredAsRead(answer, stops[0]) === 'backtracked') {
        expect(answer.skipReason).toMatch(/^Regex evaluation terminated: pattern exceeded the 100ms matching budget on this output \(superlinear backtracking\) and was killed in its sandbox worker\./);
        expect(budget).toEqual({ breaches: 1, undone: 1 });
        expect(request.startWaits.spent).toBe(false);
      } else {
        // A host that gave the match less than half of its 100 ms, as a loaded runner can: not a breach, and the request's later patterns are not run.
        expect(budget).toEqual({ breaches: 0, undone: 0 });
        expect(request.startWaits.spent).toBe(true);
      }
    },
    30_000,
  );
});

describe('a verdict whose critical rule the host held up, over evaluate_runs', () => {
  let dir: string;
  let storage: SqliteAdapter;
  let client: Client;
  const call = async (name: string, args: Record<string, unknown>): Promise<Record<string, any>> => {
    const answer = (await client.callTool({ name, arguments: args })) as { isError?: boolean; content: Array<{ text?: string }>; structuredContent?: Record<string, any> };
    if (answer.isError || !answer.structuredContent) throw new Error(answer.content[0]?.text);
    return answer.structuredContent;
  };
  const ids: string[] = [];

  beforeEach(async () => {
    dir = mkdtempSync(join(tmpdir(), 'iris-held-at-evaluation-'));
    storage = new SqliteAdapter(':memory:');
    await storage.initialize();
    const at = new Date().toISOString();
    const path = join(dir, 'custom-rules.json');
    writeFileSync(path, JSON.stringify({ version: 1, rules: [{ id: 'rule-launch', name: 'launch', description: '', evalType: 'custom', severity: 'high', definition: { name: 'launch', type: 'regex_match', config: { pattern: 'launch' } }, enabled: true, createdAt: at, updatedAt: at, version: 1 }] }));
    const store = createCustomRuleStore({ pathFor: () => path, auditPath: join(dir, 'audit.log') });
    const { mcpServer, evalEngine } = createIrisServer(defaultConfig, storage, store);
    keepInStep(evalEngine, store, storage, LOCAL_TENANT, 0)();
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    await mcpServer.connect(serverTransport);
    client = new Client({ name: 'held-at-evaluation', version: '0.1.0' });
    await client.connect(clientTransport);
    ids.length = 0;
    for (let n = 0; n < 4; n++) {
      const { trace_id } = await call('log_trace', { agent_name: 'runner', input: `When is launch ${n}?`, output: `the launch ${n} is on tuesday`, run: 'v1', case_key: `case-${n}`, timestamp: new Date(Date.UTC(2026, 0, 1) + n * 1_000).toISOString() });
      ids.push(trace_id as string);
    }
  });

  afterEach(async () => {
    await client.close();
    await storage.close();
    rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  });

  const launchRow = async (id: string) => {
    const stored = (await storage.getEvalsByTraceId(LOCAL_TENANT, id))[0]!;
    return { stored, row: stored.rule_results.find((r) => r.ruleName === 'launch')! };
  };

  it('is unknown, its rule not checked for a busy host and left to finish, and the next call on a quiet host finishes it', async () => {
    const first = await heldAsync(() => call('evaluate_runs', { run: 'v1', into: 'one' }));
    expect(first).toMatchObject({ evaluated: 4, unfinished: 4 });
    expect(first.summary).toContain('once the host is less busy');
    expect(first.summary).not.toContain(`had a pattern stopped at its ${REGEX_MATCH_BUDGET_MS} ms`);

    // The trace whose match was held up, and one whose pattern was then not run.
    for (const [id, reason] of [
      [ids[0]!, HELD_UP],
      [ids[3]!, new RegExp(`^Regex evaluation skipped: ${AFTER_A_HELD_UP_MATCH}, so the pattern was not run\\.`)],
    ] as const) {
      const { stored, row } = await launchRow(id);
      expect(row).toMatchObject({ skipped: true, skipClass: 'defeated', budgetExceeded: true, stoppedBy: 'host', unfinished: { undone: 1, whole: false, final: false } });
      expect(row.skipReason).toMatch(reason);
      expect(stored.verdict).toMatchObject({ state: 'unknown', basis: 'critical_unknown', by: ['launch'] });
      expect(stored.critical_skipped).toEqual(['launch']);
    }

    const next = await call('evaluate_runs', { run: 'v1', into: 'one' });
    expect(next).toMatchObject({ evaluated: 4, unfinished: 0 });
    for (const id of ids) {
      const { stored, row } = await launchRow(id);
      expect(row).toMatchObject({ passed: true });
      expect(row.unfinished).toBeUndefined();
      expect(stored.verdict?.state).toBe('pass');
    }
  }, 60_000);

  it('is not final when the host holds it up again: the call after that still finishes it', async () => {
    await heldAsync(() => call('evaluate_runs', { run: 'v1', into: 'one' }));
    const again = await heldAsync(() => call('evaluate_runs', { run: 'v1', into: 'one' }));
    expect(again).toMatchObject({ unfinished: 4 });
    expect(again.summary).not.toContain('not finishable');
    expect((await launchRow(ids[0]!)).row.unfinished).toMatchObject({ final: false });
    expect(await call('evaluate_runs', { run: 'v1', into: 'one' })).toMatchObject({ evaluated: 4, unfinished: 0 });
  }, 60_000);
});

describe('a rule that is not critical, held up past its 100 ms over evaluate_output', () => {
  it('is left out of the score, as a rule that did not judge is', async () => {
    const storage = new SqliteAdapter(':memory:');
    await storage.initialize();
    const { mcpServer } = createIrisServer(defaultConfig, storage);
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    await mcpServer.connect(serverTransport);
    const client = new Client({ name: 'held-not-critical', version: '0.1.0' });
    await client.connect(clientTransport);
    try {
      const answer = await heldAsync(async () => {
        const reply = (await client.callTool({
          name: 'evaluate_output',
          arguments: {
            output: 'the launch is on tuesday',
            eval_type: 'custom',
            custom_rules: [
              { name: 'lower', type: 'regex_match', config: { pattern: honest } },
              { name: 'long_enough', type: 'min_length', config: { length: 5 } },
            ],
          },
        })) as { isError?: boolean; content: Array<{ text?: string }>; structuredContent?: Record<string, any> };
        if (reply.isError || !reply.structuredContent) throw new Error(reply.content[0]?.text);
        return reply.structuredContent;
      });
      const lower = answer.rule_results.find((r: { ruleName: string }) => r.ruleName === 'lower');
      // Left out of the score, as a rule that did not judge is; a gate that fails closed on budgetExceeded fails closed on it.
      expect(lower).toMatchObject({ skipped: true, skipClass: 'defeated', budgetExceeded: true, stoppedBy: 'host' });
      expect(lower.skipReason).toMatch(HELD_UP);
      expect(answer).toMatchObject({ score: 1, rules_evaluated: 1, passed: true });
    } finally {
      await client.close();
      await storage.close();
    }
  }, 30_000);
});

describe('the custom rule types whose answer changed in 0.25.0', () => {
  it('are at version 2: the pattern types for a busy host, excludes_keywords for its decoded reading, beside action_policy; every other type means what it meant', () => {
    const versions = Object.fromEntries(
      (['regex_match', 'regex_no_match', 'json_schema', 'action_policy', 'min_length', 'max_length', 'contains_keywords', 'excludes_keywords', 'cost_threshold'] as const).map((type) => [type, createCustomRule({ name: type, type, config: {} }).version]),
    );
    // regex_match, regex_no_match and json_schema are at 2 for what a busy host makes them answer; excludes_keywords is at 2 because it reads the output with its JSON escapes decoded, its default, and at 1 read as sent.
    expect(versions).toEqual({ regex_match: 2, regex_no_match: 2, json_schema: 2, action_policy: 2, min_length: 1, max_length: 1, contains_keywords: 1, excludes_keywords: 2, cost_threshold: 1 });
    expect(createCustomRule({ name: 'excludes_keywords', type: 'excludes_keywords', config: { read: 'as_sent' } }).version).toBe(1);
  });
});
