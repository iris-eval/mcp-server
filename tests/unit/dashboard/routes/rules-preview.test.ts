/*
 * Rule-preview 422 regression test.
 *
 * The preview route promised "Rule definition rejected" (422) for
 * uncompilable definitions, but the guard checked `!probe.skipped` while
 * custom.ts routes EVERY compile/config failure through configError() —
 * which sets skipped:true. The 422 was unreachable: an invalid or
 * ReDoS-rejected pattern came back 200 with "wouldSkip: N", telling the
 * author their rule was fine and their traces were odd.
 *
 * The fix marks config failures with configInvalid, which the probe now
 * checks. These tests hit the REAL route with the REAL rule compiler —
 * only storage is stubbed.
 */
import { afterEach, describe, it, expect, vi } from 'vitest';
import { once } from 'node:events';
import express from 'express';
import { registerRuleRoutes } from '../../../../src/dashboard/routes/rules.js';
import { __setSandboxHeldMidMatchForTests, shutdownRegexSandbox, type SandboxedRegexResult } from '../../../../src/eval/rules/regex-sandbox.js';
import { createTenantMiddleware } from '../../../../src/middleware/tenant.js';
import type { CustomRuleStore } from '../../../../src/custom-rule-store.js';
import type { EvalEngine } from '../../../../src/eval/engine.js';
import type { IStorageAdapter } from '../../../../src/types/query.js';
import type { Trace } from '../../../../src/types/trace.js';

/*
 * The real sandbox, counted: how many matches ran out the budget. The
 * shared-breaker test below counts these instead of timing the request, so
 * a loaded machine cannot fail it. A test that sets `answer` has the sandbox
 * answer each match itself where it returns one.
 */
const sandbox = vi.hoisted(() => ({ timeouts: 0, answer: undefined as undefined | ((input: string) => SandboxedRegexResult | undefined) }));

/** Each trace is counted once, and each count by reason adds up to its count. */
function expectCountsAddUp(body: Record<string, unknown>): void {
  const sum = (by: unknown): number => Object.values(by as Record<string, number>).reduce((a, n) => a + n, 0);
  expect(sum(body.wouldSkipBy)).toBe(body.wouldSkip);
  expect(sum(body.notJudgedBy)).toBe(body.notJudged);
  expect((body.wouldPass as number) + (body.wouldFail as number) + (body.wouldSkip as number) + (body.notJudged as number)).toBe(body.tracesEvaluated);
}
vi.mock('../../../../src/eval/rules/regex-sandbox.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../../../src/eval/rules/regex-sandbox.js')>();
  return {
    ...actual,
    sandboxedRegexTest: (...args: Parameters<typeof actual.sandboxedRegexTest>) => {
      const outcome = sandbox.answer?.(args[2]) ?? actual.sandboxedRegexTest(...args);
      if (outcome.kind === 'timeout') sandbox.timeouts += 1;
      return outcome;
    },
  };
});

const traces: Trace[] = [
  {
    trace_id: 't1',
    agent_name: 'agent-a',
    input: 'in',
    output: 'hello world',
    timestamp: new Date().toISOString(),
  },
  {
    trace_id: 't2',
    agent_name: 'agent-a',
    input: 'in',
    output: 'ERROR: something broke',
    timestamp: new Date().toISOString(),
  },
  {
    // No output — the preview must count this as a legitimate skip.
    trace_id: 't3',
    agent_name: 'agent-b',
    input: 'in',
    timestamp: new Date().toISOString(),
  },
];

// Preview never touches the store or engine; storage only needs queryTraces.
const stubStore = {} as unknown as CustomRuleStore;
const stubEngine = {} as unknown as EvalEngine;
// The window holds more traces than one replay returns.
const TRACES_IN_WINDOW = 4210;
const stubStorage = {
  queryTraces: async () => ({ traces, total: TRACES_IN_WINDOW }),
} as unknown as IStorageAdapter;

function makeApp() {
  const app = express();
  app.use(express.json());
  app.use(createTenantMiddleware());
  const router = express.Router();
  registerRuleRoutes(router, stubStorage, {
    customRuleStore: stubStore,
    evalEngine: stubEngine,
  });
  app.use('/api/v1', router);
  return app;
}

async function preview(
  definition: Record<string, unknown>,
  extra: Record<string, unknown> = {},
): Promise<{ status: number; body: Record<string, unknown> }> {
  const app = makeApp();
  const server = app.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const addr = server.address() as { port: number };
  try {
    const res = await fetch(`http://127.0.0.1:${addr.port}/api/v1/rules/custom/preview`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ definition, ...extra }),
    });
    return { status: res.status, body: (await res.json()) as Record<string, unknown> };
  } finally {
    server.close();
  }
}

/*
 * deploy_rule's description has always said to use this endpoint "for
 * dry-run validation against sample output". The endpoint accepted
 * `sampleOutput` and ignored it (#373 item 2) — a caller got the
 * historical replay only, with no sign their sample was never read.
 */
describe('POST /rules/custom/preview — sampleOutput', () => {
  it('judges the sample and reports the verdict alongside the replay', async () => {
    const def = { name: 'find-errors', type: 'regex_match', config: { pattern: 'ERROR' } };
    const miss = await preview(def, { sampleOutput: 'all good here' });
    expect(miss.status).toBe(200);
    expect(miss.body.sample).toMatchObject({ passed: false, skipped: false });
    // The replay still ran — the sample is in addition to it, not instead.
    expect(miss.body.tracesEvaluated).toBe(3);
    // And says how many traces it did not reach, so a count from the newest is not read as the window's.
    expect(miss.body.tracesInWindow).toBe(TRACES_IN_WINDOW);

    const hit = await preview(def, { sampleOutput: 'ERROR: disk full' });
    expect(hit.body.sample).toMatchObject({ passed: true, skipped: false });
  });

  it('reports a skip (with the reason) when the sample cannot be judged', async () => {
    const res = await preview(
      { name: 'cap', type: 'cost_threshold', config: { max_cost: 0.5 } },
      { sampleOutput: 'no cost travels with a bare sample' },
    );
    expect(res.status).toBe(200);
    const sample = res.body.sample as { skipped: boolean; skipReason?: string };
    expect(sample.skipped).toBe(true);
    expect(sample.skipReason).toBeTruthy();
    // A skip the deployed rule makes too: the preview judged it.
    expect(sample).not.toHaveProperty('notJudged');
  });

  it('omits `sample` entirely when no sample was sent', async () => {
    const res = await preview({ name: 'find-errors', type: 'regex_match', config: { pattern: 'ERROR' } });
    expect(res.status).toBe(200);
    expect(res.body).not.toHaveProperty('sample');
  });

  it('rejects a misspelled key instead of silently ignoring it, listing the valid ones', async () => {
    const res = await preview(
      { name: 'find-errors', type: 'regex_match', config: { pattern: 'ERROR' } },
      { sampleOutpt: 'typo' },
    );
    expect(res.status).toBe(400);
    const details = JSON.stringify(res.body.details);
    expect(details).toContain('"sampleOutpt"');
    expect(details).toContain('sampleOutput');
  });

  it('rejects a misspelled key one level down, inside definition', async () => {
    const res = await preview({ name: 'x', type: 'min_length', config: { min_length: 5 }, wieght: 2 });
    expect(res.status).toBe(400);
    expect(JSON.stringify(res.body.details)).toContain('"wieght"');
  });

  it('accepts a definition without a name — the server names it on deploy anyway', async () => {
    const res = await preview({ type: 'regex_match', config: { pattern: 'ERROR' } });
    expect(res.status).toBe(200);
    expect(res.body.wouldFail).toBe(1);
  });
});

describe('POST /rules/custom/preview — definition rejection', () => {
  it('422s an invalid regex instead of 200 "wouldSkip: N"', async () => {
    const res = await preview({ name: 'bad', type: 'regex_match', config: { pattern: '(' } });
    expect(res.status).toBe(422);
    expect(res.body.error).toBe('Rule definition rejected');
    expect(res.body.message).toMatch(/^Invalid regex syntax/);
  });

  it('422s a ReDoS-rejected pattern', async () => {
    const res = await preview({ name: 'redos', type: 'regex_match', config: { pattern: '(a+)+$' } });
    expect(res.status).toBe(422);
    expect(res.body.error).toBe('Rule definition rejected');
    expect(res.body.message).toMatch(/^Regex pattern rejected/);
  });

  it('422s a pattern over the length cap', async () => {
    const res = await preview({
      name: 'long',
      type: 'regex_match',
      config: { pattern: 'a'.repeat(1001) },
    });
    expect(res.status).toBe(422);
    expect(res.body.message).toMatch(/^Regex pattern too long/);
  });

  it('422s a non-regex config error (min_length without a minimum)', async () => {
    const res = await preview({ name: 'no-min', type: 'min_length', config: {} });
    expect(res.status).toBe(422);
    expect(res.body.error).toBe('Rule definition rejected');
  });

  it('still previews a valid rule, counting output-less traces as skips', async () => {
    const res = await preview({
      name: 'find-errors',
      type: 'regex_match',
      config: { pattern: 'ERROR' },
    });
    expect(res.status).toBe(200);
    expect(res.body.tracesEvaluated).toBe(3);
    expect(res.body.wouldPass).toBe(1);
    expect(res.body.wouldFail).toBe(1);
    // t3 has no output — a legitimate skip, NOT a definition rejection.
    expect(res.body.wouldSkip).toBe(1);
    expect(res.body.wouldSkipBy).toEqual({ not_applicable: 1 });
    expectCountsAddUp(res.body);
  });

  it('shares ONE regex budget across the whole preview — a defeated pattern cannot stall per trace', async () => {
    /*
     * The preview loop runs a caller-supplied pattern against up to 5000
     * seedable traces on the main thread. With a fresh budget per trace, a
     * sandbox-defeating pattern×output pair cost ~142ms EACH (~12 min at
     * the cap, one self-serve request). The loop must share one breaker:
     * at most 3 traces pay the budget, the rest skip instantly.
     */
    const hostileTraces: Trace[] = Array.from({ length: 12 }, (_, i) => ({
      trace_id: `h${i}`,
      agent_name: 'agent-h',
      input: 'in',
      output: 'a'.repeat(40) + 'b',
      timestamp: new Date().toISOString(),
    }));
    const app = express();
    app.use(express.json());
    app.use(createTenantMiddleware());
    const router = express.Router();
    registerRuleRoutes(
      router,
      { queryTraces: async () => ({ traces: hostileTraces, total: hostileTraces.length }) } as unknown as IStorageAdapter,
      { customRuleStore: stubStore, evalEngine: stubEngine },
    );
    app.use('/api/v1', router);
    const server = app.listen(0, '127.0.0.1');
    await once(server, 'listening');
    const addr = server.address() as { port: number };
    try {
      sandbox.timeouts = 0;
      const res = await fetch(`http://127.0.0.1:${addr.port}/api/v1/rules/custom/preview`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          // lgtm[js/redos] — intentionally hostile test input
          definition: { name: 'hostile', type: 'regex_match', config: { pattern: '^(a|a)*$' } }, // codeql-suppress js/redos
        }),
      });
      const body = (await res.json()) as Record<string, unknown>;
      expect(res.status).toBe(200);
      /*
       * Each of the 12 traces is stopped, and each by one of three things:
       * its own pattern, run to the 100 ms it may take; the breaker its
       * pattern's third such stop opened; or a busy host that held a match
       * up, after which the request's later patterns are not run (custom.ts,
       * runSandboxed). Which, and how many of each, is the host's to decide,
       * so the test counts them: on a quiet host it is 3 and 9.
       */
      const skipBy = body.wouldSkipBy as Record<string, number>;
      const notBy = body.notJudgedBy as Record<string, number>;
      const pattern = skipBy.pattern ?? 0;
      const breaker = notBy.breaker ?? 0;
      const host = notBy.host ?? 0;
      expect(Object.keys(skipBy).filter((k) => k !== 'pattern')).toEqual([]);
      expect(Object.keys(notBy).filter((k) => k !== 'host' && k !== 'breaker')).toEqual([]);
      expect(pattern + breaker + host).toBe(12);
      /*
       * The pattern's own stops are skips the deployed rule makes. The
       * breaker's after them, and the host's, are not judged: an evaluation
       * of one of those traces has a breaker of its own, and the host's
       * time of its own.
       */
      expect(body.wouldSkip).toBe(pattern);
      expect(body.notJudged).toBe(breaker + host);
      expect(body.wouldPass).toBe(0);
      expect(body.wouldFail).toBe(0);
      expectCountsAddUp(body);
      // The breaker opens on the pattern's third stop, and a match held up runs to its deadline once.
      expect(breaker === 0 || pattern === 3).toBe(true);
      expect(sandbox.timeouts).toBe(pattern + (host > 0 ? 1 : 0));
      // At most 3 paid the budget: per-trace budgets would have run all 12 out, ≥12 × ~140 ms.
      expect(sandbox.timeouts).toBeLessThanOrEqual(3);
    } finally {
      server.close();
    }
  });
});

describe('POST /rules/custom/preview — the traces the shared breaker leaves unrun', () => {
  afterEach(() => {
    sandbox.answer = undefined;
  });

  it('counts them not judged, apart from the skips the pattern itself makes', async () => {
    /*
     * Twelve stored outputs, newest first: 3 hold 2,000 digits, which
     * `\d+\s*\d+\s*\d+\s*(USD|EUR)` backtracks on past its 100 ms; 5 hold an
     * amount it matches; 4 hold none. Each evaluated on its own, with a
     * breaker of its own as a deployed rule's evaluation has, gives 3 skips
     * by the pattern, 5 passes and 4 fails. The replay's breaker is one for
     * all 12: after the 3 it runs no more, and the 9 it did not run are not
     * judged. The sandbox answers each match here, so that a busy host
     * cannot hold one up: a match of 2,000 digits ran its whole 100 ms of
     * CPU and was stopped, as it does on a quiet host, and any other is the
     * pattern's answer.
     */
    const amount = /\d+\s*\d+\s*\d+\s*(USD|EUR)/; // lgtm[js/redos] codeql-suppress js/redos — run here only on outputs of up to 23 characters
    sandbox.answer = (input) => (input.length === 2000 ? { kind: 'timeout', cpuMs: 100 } : { kind: 'match', matched: amount.test(input), ranMs: 0, cpuMs: 0 });
    const now = Date.now();
    const outputs = [...Array(3).fill('1'.repeat(2000)), ...Array(5).fill('total 12 34 56 USD'), ...Array(4).fill('no amount in this reply')];
    const stored: Trace[] = outputs.map((output, i) => ({
      trace_id: `m${i}`,
      agent_name: 'agent-m',
      input: 'in',
      output,
      timestamp: new Date(now - i * 1000).toISOString(),
    }));
    const app = express();
    app.use(express.json());
    app.use(createTenantMiddleware());
    const router = express.Router();
    registerRuleRoutes(router, { queryTraces: async () => ({ traces: stored, total: stored.length }) } as unknown as IStorageAdapter, {
      customRuleStore: stubStore,
      evalEngine: stubEngine,
    });
    app.use('/api/v1', router);
    const server = app.listen(0, '127.0.0.1');
    await once(server, 'listening');
    const addr = server.address() as { port: number };
    try {
      const res = await fetch(`http://127.0.0.1:${addr.port}/api/v1/rules/custom/preview`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          // lgtm[js/redos] — intentionally hostile test input
          definition: { name: 'amount', type: 'regex_match', config: { pattern: '\\d+\\s*\\d+\\s*\\d+\\s*(USD|EUR)' } }, // codeql-suppress js/redos
        }),
      });
      const body = (await res.json()) as Record<string, unknown>;
      expect(res.status).toBe(200);
      expect(body).toMatchObject({ tracesEvaluated: 12, wouldPass: 0, wouldFail: 0, wouldSkip: 3, notJudged: 9 });
      expect(body.wouldSkipBy).toEqual({ pattern: 3 });
      expect(body.notJudgedBy).toEqual({ breaker: 9 });
      expectCountsAddUp(body);
    } finally {
      server.close();
    }
  });
});

describe('POST /rules/custom/preview — a host too busy to run the match', () => {
  afterEach(() => {
    __setSandboxHeldMidMatchForTests(0);
    shutdownRegexSandbox();
  });

  it('counts the traces it could not judge apart from those the rule would skip', async () => {
    /*
     * The sandbox's test hook holds its worker, doing nothing, once each
     * match has started, past the 100 ms a match may take, as a busy host
     * does: the first match held up spends the request's waits, and the
     * request's later patterns are not run (custom.ts, runSandboxed). ERROR
     * passes t1 and fails t2 on a quiet host. Held, the preview has judged
     * neither, and says so, apart from t3, which has no output and which the
     * deployed rule would skip too.
     */
    __setSandboxHeldMidMatchForTests(300);
    const res = await preview({ name: 'find-errors', type: 'regex_match', config: { pattern: 'ERROR' } });
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({ tracesEvaluated: 3, wouldFail: 0, wouldPass: 0, wouldSkip: 1, notJudged: 2 });
    expect(res.body.notJudgedBy).toEqual({ host: 2 });
    expect(res.body.wouldSkipBy).toEqual({ not_applicable: 1 });
    expectCountsAddUp(res.body);
  });

  it('says it could not judge a sample the host held up', async () => {
    __setSandboxHeldMidMatchForTests(300);
    const res = await preview({ name: 'find-errors', type: 'regex_match', config: { pattern: 'ERROR' } }, { sampleOutput: 'ERROR: disk full' });
    expect(res.status).toBe(200);
    expect(res.body.sample).toMatchObject({ passed: false, skipped: true, notJudged: true, notJudgedBy: 'host' });
    expect(res.body).toMatchObject({ wouldSkip: 1, notJudged: 2 });
  });
});
