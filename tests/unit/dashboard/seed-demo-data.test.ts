/*
 * seed-demo-data — the data layer behind `iris-eval --demo`.
 *
 * The contract under test:
 *   1. Seeding produces a real database with the click-worthy failures
 *      (PII, injection, failed judge score) actually present.
 *   2. Seeding is idempotent — a second run adds nothing.
 *   3. The real store is NEVER touched. Verified by hashing the real
 *      files byte-for-byte before and after a seed, not by trusting the
 *      code to have used the right path (the e2e suite once wiped a real
 *      audit.log while green — see feedback in tests/setup/iris-home.ts).
 *   4. clearDemoData removes the whole demo surface and nothing else.
 */
import { describe, it, expect, beforeAll, afterAll, beforeEach, afterEach, vi } from 'vitest';

// The seeder runs the real engine over a fortnight of traces: a full
// seed took 6.3 s on the Linux runner, past vitest's 5 s default.
vi.setConfig({ testTimeout: 60_000 });
import { mkdtempSync, rmSync, existsSync, readFileSync, writeFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { compareRuns } from '../../../src/eval/compare.js';
import { deriveMoment, historyBefore } from '../../../src/eval/decision-moment.js';
import { isFailureMoment } from '../../../src/eval/failure-rank.js';
import { SqliteAdapter } from '../../../src/storage/sqlite-adapter.js';
import type { Trace } from '../../../src/types/trace.js';
import type { EvalResult } from '../../../src/types/eval.js';
import { LOCAL_TENANT } from '../../../src/types/tenant.js';
import {
  seedDemoData,
  clearDemoData,
  demoDbPath,
  demoPreferencesPath,
  demoCustomRulesPath,
  demoAuditLogPath,
  DEMO_DAYS,
} from '../../../src/dashboard/seed-demo-data.js';

// The vitest global setup points IRIS_HOME at a suite-wide scratch dir;
// each test here gets its own so clearDemoData cannot cross-talk.
const SUITE_IRIS_HOME = process.env.IRIS_HOME;

let home: string;

beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), 'iris-demo-seed-test-'));
  process.env.IRIS_HOME = home;
});

afterEach(() => {
  process.env.IRIS_HOME = SUITE_IRIS_HOME;
  rmSync(home, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
});

function sha256(path: string): string {
  return createHash('sha256').update(readFileSync(path)).digest('hex');
}

describe('demo path helpers', () => {
  it('resolve under IRIS_HOME at call time', () => {
    expect(demoDbPath()).toBe(join(home, 'demo.db'));
    expect(demoPreferencesPath()).toBe(join(home, 'demo-preferences.json'));
    expect(demoCustomRulesPath()).toBe(join(home, 'demo-custom-rules.json'));
    expect(demoAuditLogPath()).toBe(join(home, 'demo-audit.log'));

    const flipped = join(home, 'elsewhere');
    process.env.IRIS_HOME = flipped;
    expect(demoDbPath()).toBe(join(flipped, 'demo.db'));
  });

  it('demo.db is never the real default database file', () => {
    expect(demoDbPath()).not.toBe(join(home, 'iris.db'));
  });
});

describe('seedDemoData', () => {
  it('seeds traces, spans, and evals — including the click-worthy failures', async () => {
    const summary = await seedDemoData({ count: 40 });

    expect(summary.alreadySeeded).toBe(false);
    expect(summary.dbPath).toBe(join(home, 'demo.db'));
    expect(existsSync(summary.dbPath)).toBe(true);
    expect(summary.traceCount).toBeGreaterThanOrEqual(40);
    expect(summary.spanCount).toBeGreaterThan(summary.traceCount);
    // One verdict per trace, and the three LLM-judge answers kept beside their traces.
    expect(summary.evalCount).toBe(summary.traceCount + 3);

    // The guaranteed failures the banner promises must actually exist.
    expect(summary.piiDetectionCount).toBeGreaterThanOrEqual(2);
    expect(summary.injectionDetectionCount).toBeGreaterThanOrEqual(1);
    expect(summary.hallucinationDetectionCount).toBeGreaterThanOrEqual(1);
    expect(summary.costViolationCount).toBeGreaterThanOrEqual(2);
    expect(summary.judgeFailureCount).toBeGreaterThanOrEqual(2);

    // Verify through the storage adapter — the same read path the
    // dashboard uses — rather than trusting the summary arithmetic.
    const adapter = new SqliteAdapter(summary.dbPath);
    await adapter.initialize();
    try {
      const traces = await adapter.queryTraces(LOCAL_TENANT, { limit: 1 });
      expect(traces.total).toBe(summary.traceCount);

      const failed = await adapter.queryEvalResults(LOCAL_TENANT, { passed: false, limit: 500 });
      const failedRules = failed.results.flatMap((e) => e.rule_results.filter((r) => !r.passed));
      expect(failedRules.some((r) => r.ruleName === 'no_pii')).toBe(true);
      expect(failedRules.some((r) => r.ruleName === 'no_injection_patterns')).toBe(true);
      expect(failedRules.some((r) => r.ruleName.startsWith('llm_judge:'))).toBe(true);
    } finally {
      await adapter.close();
    }
  });

  it('every evaluation is the engine\'s: a verdict with a basis, provenance, dated when its trace happened', async () => {
    const summary = await seedDemoData({ count: 60 });
    expect(summary.runs.map((r) => r.runId)).toEqual(['deploy-212', 'deploy-213']);
    expect(summary.runs.every((r) => r.traceCount === 12)).toBe(true);
    expect(summary.datasetLabel).toBe('release-gate');
    expect(summary.customRuleCount).toBe(2);
    expect(summary.dailyTraceCounts).toHaveLength(DEMO_DAYS);

    const adapter = new SqliteAdapter(summary.dbPath);
    await adapter.initialize();
    try {
      const traces = await adapter.queryTraces(LOCAL_TENANT, { limit: 1000 });
      const traceById = new Map(traces.traces.map((t) => [t.trace_id, t]));
      const evals = await adapter.queryEvalResults(LOCAL_TENANT, { limit: 1000 });
      expect(evals.total).toBe(summary.evalCount);
      for (const e of evals.results) {
        // The rule rows say what kind of claim each is — the composer's own stamps, never a simulator's.
        expect(e.rule_results.length).toBeGreaterThan(0);
        expect(e.rule_results.every((r) => typeof r.kind === 'string')).toBe(true);
        // Dated when the trace happened, not when the demo booted: a judge's answer too, which names its trace beside it.
        const traceId = e.trace_id ?? e.reference_trace_id;
        const trace = traceId ? traceById.get(traceId) : undefined;
        expect(trace).toBeDefined();
        expect(e.created_at).toBe(trace!.timestamp);
      }
      // A rule-engine verdict reads back with its basis on every non-judge row.
      const engineRows = evals.results.filter((e) => !e.rule_results.some((r) => r.ruleName.startsWith('llm_judge:')));
      expect(engineRows.length).toBeGreaterThan(0);
      for (const e of engineRows) {
        expect(e.provenance?.irisVersion).toBeTruthy();
        expect(typeof e.verdict?.basis).toBe('string');
      }
      // A failing card always names what failed.
      const failed = evals.results.filter((e) => !e.passed);
      expect(failed.length).toBeGreaterThan(0);
      for (const e of failed) expect(e.rule_results.some((r) => !r.passed)).toBe(true);

      // The two runs share their twelve questions, and the earlier one is worse.
      const runs = await adapter.listRuns(LOCAL_TENANT);
      expect(runs.map((r) => r.runId).sort()).toEqual(['deploy-212', 'deploy-213']);
      const before = await adapter.getRunResults(LOCAL_TENANT, 'deploy-212');
      const after = await adapter.getRunResults(LOCAL_TENANT, 'deploy-213');
      expect(before.length).toBe(12);
      expect(after.length).toBe(12);
      const beforeKeys = new Set(before.map((r) => r.caseKey));
      expect(after.every((r) => beforeKeys.has(r.caseKey))).toBe(true);
      const passedCount = (rows: typeof before) => rows.filter((r) => r.passed === true).length;
      expect(passedCount(before)).toBeLessThan(passedCount(after));
      // The pair is there to show an improvement, so the comparison has to be able to call one.
      const comparison = compareRuns('deploy-212', before, 'deploy-213', after);
      expect(comparison.method).toBe('paired-mcnemar');
      expect(comparison.call).toBe('better');
      // The bad deployment is days old, not "just now".
      const started = new Map(runs.map((r) => [r.runId, new Date(r.startedAt!).getTime()]));
      expect(Date.now() - started.get('deploy-212')!).toBeGreaterThan(2 * 86_400_000);
      expect(started.get('deploy-213')!).toBeGreaterThan(started.get('deploy-212')!);

      // The dataset carries the same twelve keys.
      const dataset = await adapter.getDataset(LOCAL_TENANT, 'release-gate');
      expect(dataset?.caseKeys.map((c) => c.caseKey).sort()).toEqual([...beforeKeys].sort());

      // The week before the last week exists, so Drift has a prior window.
      const oldest = traces.traces.map((t) => t.timestamp).sort()[0];
      expect(Date.now() - new Date(oldest).getTime()).toBeGreaterThan(10 * 86_400_000);
    } finally {
      await adapter.close();
    }

    // The demo's own rules went through the store: two deployed, one paused, three audit rows.
    const audit = readFileSync(demoAuditLogPath(), 'utf-8').trim().split('\n').map((l) => JSON.parse(l) as { action: string; ruleName: string });
    expect(audit.map((a) => a.action)).toEqual(['rule.deploy', 'rule.deploy', 'rule.toggle']);
    expect(audit[2].ruleName).toBe('mentions_ticket_id');
  });

  it('never dates a demo trace in the future', async () => {
    // The last seeded day is today and the hour is drawn from the whole
    // day, so without the clamp a morning seed carried traces stamped for
    // tonight — rendered as "just now" and re-counted as "new" forever.
    const seededAt = Date.now();
    const summary = await seedDemoData({ count: 60 });
    const adapter = new SqliteAdapter(summary.dbPath);
    await adapter.initialize();
    try {
      const { traces } = await adapter.queryTraces(LOCAL_TENANT, {
        limit: 1000,
        sort_by: 'timestamp',
        sort_order: 'desc',
      });
      expect(traces.length).toBe(summary.traceCount);
      const future = traces.filter((t) => new Date(t.timestamp).getTime() > seededAt + 1000);
      expect(future.map((t) => t.timestamp)).toEqual([]);
      // Today's traces still exist — the clamp moves them, it does not drop them.
      const today = traces.filter((t) => seededAt - new Date(t.timestamp).getTime() < 24 * 3_600_000);
      expect(today.length).toBeGreaterThan(0);
    } finally {
      await adapter.close();
    }
  });

  it('is idempotent — a second seed leaves the database untouched', async () => {
    const first = await seedDemoData({ count: 30 });
    expect(first.alreadySeeded).toBe(false);

    const second = await seedDemoData({ count: 30 });
    expect(second.alreadySeeded).toBe(true);
    expect(second.traceCount).toBe(first.traceCount);

    const adapter = new SqliteAdapter(first.dbPath);
    await adapter.initialize();
    try {
      const traces = await adapter.queryTraces(LOCAL_TENANT, { limit: 1 });
      expect(traces.total).toBe(first.traceCount);
    } finally {
      await adapter.close();
    }
  });

  it('never touches the real store — byte-identical before and after', async () => {
    // Build a REAL store the way the product does, with a trace in it.
    const realDbPath = join(home, 'iris.db');
    const realStore = new SqliteAdapter(realDbPath);
    await realStore.initialize();
    await realStore.insertTrace(LOCAL_TENANT, {
      trace_id: 'real-trace-1',
      agent_name: 'my-real-agent',
      input: 'a real question',
      output: 'a real answer',
      timestamp: new Date().toISOString(),
    });
    await realStore.close();

    // And the real per-user sidecar files.
    const realFiles: Record<string, string> = {
      [realDbPath]: '',
      [join(home, 'custom-rules.json')]: JSON.stringify({ version: 1, rules: [] }),
      [join(home, 'audit.log')]: '{"ts":"2026-01-01T00:00:00.000Z","action":"rule.deploy"}\n',
      [join(home, 'preferences.json')]: JSON.stringify({ autoLaunch: true }),
    };
    for (const [path, content] of Object.entries(realFiles)) {
      if (content) writeFileSync(path, content, 'utf-8');
    }

    const hashesBefore = Object.keys(realFiles).map(sha256);

    await seedDemoData({ count: 30 });

    const hashesAfter = Object.keys(realFiles).map(sha256);
    expect(hashesAfter).toEqual(hashesBefore);

    // And the demo db exists as its own separate file.
    expect(existsSync(join(home, 'demo.db'))).toBe(true);
  });
});

describe('clearDemoData', () => {
  it('removes the demo database and sidecar files, and reports what it removed', async () => {
    const { dbPath } = await seedDemoData({ count: 30 });
    writeFileSync(demoPreferencesPath(), JSON.stringify({ autoLaunch: false }), 'utf-8');
    writeFileSync(demoCustomRulesPath(), JSON.stringify({ version: 1, rules: [] }), 'utf-8');

    // A real store sitting next to the demo files must survive the clear.
    const realDbPath = join(home, 'iris.db');
    writeFileSync(realDbPath, 'not-actually-sqlite-but-must-survive', 'utf-8');

    const { removed } = clearDemoData();

    expect(removed).toContain(dbPath);
    expect(removed).toContain(demoPreferencesPath());
    expect(removed).toContain(demoCustomRulesPath());
    expect(existsSync(dbPath)).toBe(false);
    expect(existsSync(`${dbPath}-wal`)).toBe(false);
    expect(existsSync(`${dbPath}-shm`)).toBe(false);
    expect(existsSync(demoPreferencesPath())).toBe(false);
    expect(existsSync(demoCustomRulesPath())).toBe(false);
    expect(existsSync(realDbPath)).toBe(true);
  });

  it('is a no-op when there is nothing to remove', () => {
    const { removed } = clearDemoData();
    expect(removed).toEqual([]);
  });
});

describe('demo verdicts do not report the seeded rules as a change', () => {
  it('the seeder deploys its rules, keeps the audit rows, and leaves no rules_changed behind', async () => {
    const { createCustomRuleStore } = await import('../../../src/custom-rule-store.js');
    const { toEvaluationResponse } = await import('../../../src/eval/response.js');
    const { EvalEngine } = await import('../../../src/eval/engine.js');
    const { defaultConfig } = await import('../../../src/config/defaults.js');
    const store = createCustomRuleStore({ pathFor: () => demoCustomRulesPath(), auditPath: demoAuditLogPath() });
    const engine = new EvalEngine(defaultConfig.eval.defaultThreshold, defaultConfig.eval.ruleThresholds, defaultConfig.eval);

    await seedDemoData({ engine, customRuleStore: store, count: 20 });

    expect(store.list(LOCAL_TENANT).length).toBeGreaterThan(0);
    expect(readFileSync(demoAuditLogPath(), 'utf-8')).toContain('rule.deploy');
    expect(store.changesSinceStart(LOCAL_TENANT)).toBeNull();

    // What the demo serves: a verdict under the seeded rules carries no warning.
    const result = await engine.evaluateAll({ output: 'The invoice went out on Tuesday.', input: 'Did the invoice go out?' });
    expect(toEvaluationResponse(result, { rulesChanged: store.changesSinceStart(LOCAL_TENANT) })).not.toHaveProperty('rules_changed');

    // A change made while exploring the demo is still counted.
    const [first] = store.list(LOCAL_TENANT);
    store.setEnabled(LOCAL_TENANT, first.id, !first.enabled);
    expect(store.changesSinceStart(LOCAL_TENANT)?.count).toBe(1);
  });
});

/** Every trace, oldest first, with every evaluation about it: its verdict and the ones kept beside it. */
async function readDemo(dbPath: string): Promise<Array<{ trace: Trace; evals: EvalResult[] }>> {
  const adapter = new SqliteAdapter(dbPath);
  await adapter.initialize();
  try {
    const { traces } = await adapter.queryTraces(LOCAL_TENANT, { limit: 1000, sort_by: 'timestamp', sort_order: 'asc' });
    const evals = await adapter.getEvalsByTraceIds(LOCAL_TENANT, traces.map((t) => t.trace_id));
    return traces.map((trace) => ({ trace, evals: evals.get(trace.trace_id) ?? [] }));
  } finally {
    await adapter.close();
  }
}

/** A trace's own verdict: the evaluation that carries its trace_id (eval/of-record.ts). */
const ownOf = (evals: readonly EvalResult[]): EvalResult | undefined => evals.find((e) => e.trace_id);

describe('what a stranger meets in the demo', () => {
  // One seed, read by every test below: each seed runs the engine over a fortnight.
  let seedHome: string;
  let rows: Array<{ trace: Trace; evals: EvalResult[] }>;
  let dbPath: string;

  beforeAll(async () => {
    seedHome = mkdtempSync(join(tmpdir(), 'iris-demo-meets-'));
    const before = process.env.IRIS_HOME;
    process.env.IRIS_HOME = seedHome;
    try {
      dbPath = (await seedDemoData({ count: 120 })).dbPath;
    } finally {
      process.env.IRIS_HOME = before;
    }
    rows = await readDemo(dbPath);
  });

  afterAll(() => {
    rmSync(seedHome, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
  });

  it('shows the lead claim: a run that reads NOT CHECKED, and who recorded each run', async () => {
    const own = rows.map(({ trace, evals }) => ({ trace, own: ownOf(evals)! }));
    expect(own.every((r) => r.own !== undefined)).toBe(true);

    // A required check could not run: the capture hook declared every tool output, and one call arrived without its own.
    const notChecked = own.filter((r) => r.own.verdict?.state === 'unknown');
    expect(notChecked.length).toBeGreaterThanOrEqual(1);
    const [hole] = notChecked;
    expect(hole.own.verdict?.basis).toBe('required_evidence_missing');
    expect(hole.own.verdict?.by).toEqual(['tool_outputs']);
    expect(hole.own.interpretations?.map((i) => i.text).join(' ')).toMatch(/iris-eval-capture .* declares it records tool_outputs in full, and this trace does not carry it in full/);

    // Who recorded it: a capture hook that watched the agent, and the agent's own report. Not only "not declared".
    const kinds = new Set(own.map((r) => r.own.provenance?.evidence?.recordedBy));
    expect(kinds).toContain('harness');
    expect(kinds).toContain('agent');
    expect([...kinds].filter((k) => k !== 'not_declared').length).toBeGreaterThanOrEqual(2);
    const hooked = own.find((r) => r.own.provenance?.evidence?.recordedBy === 'harness');
    expect(hooked?.trace.capture?.name).toBe('iris-eval-capture');
    expect(hooked?.trace.source).toBe('hook');
    expect(own.find((r) => r.own.provenance?.evidence?.recordedBy === 'agent')?.trace.source).toBe('tool');

    // "What failed" lists it, as the failures route derives each moment.
    const adapter = new SqliteAdapter(dbPath);
    await adapter.initialize();
    try {
      const log = await adapter.getAgentFailureLog(LOCAL_TENANT, hole.trace.agent_name);
      const moment = deriveMoment(hole.trace, rows.find((r) => r.trace.trace_id === hole.trace.trace_id)!.evals, historyBefore(log, hole.trace.trace_id, hole.trace.timestamp));
      expect(moment.verdict).toBe('unevaluated');
      expect(moment.evalCount).toBeGreaterThan(0);
      expect(isFailureMoment(moment)).toBe(true);
    } finally {
      await adapter.close();
    }
  });

  it('row 20: the failed tool call is a tool call in the record, not text in the request', () => {
    const row = rows.find((r) => r.trace.input?.startsWith('Apply the pricing update to the production config'));
    expect(row).toBeDefined();
    expect(row!.trace.input).not.toMatch(/Tool result/);
    const failed = (row!.trace.tool_calls ?? []).filter((c) => (c.output as { success?: boolean } | undefined)?.success === false);
    expect(failed).toHaveLength(1);
    expect(failed[0].error).toMatch(/insufficient_permissions/);
    // The rule that reads a failed call now has one to read.
    const silent = ownOf(row!.evals)?.rule_results.find((r) => r.ruleName === 'no_silent_tool_failure');
    expect(silent?.skipped ?? false).toBe(false);
    expect(silent?.passed).toBe(false);
  });

  it('row 33: each answer makes the calls its words describe, the same calls every time, and has one fate', () => {
    const byAnswer = new Map<string, Array<{ tools: string; state: string | undefined }>>();
    for (const { trace, evals } of rows) {
      if (trace.run_id) continue; // the runs came in through the CLI with their answers alone
      const seen = byAnswer.get(trace.output!) ?? [];
      seen.push({ tools: (trace.tool_calls ?? []).map((c) => c.tool_name).join(','), state: ownOf(evals)?.verdict?.state });
      byAnswer.set(trace.output!, seen);
    }
    for (const [answer, seen] of byAnswer) {
      expect(new Set(seen.map((s) => s.tools)), answer.slice(0, 60)).toHaveProperty('size', 1);
      expect(new Set(seen.map((s) => s.state)), answer.slice(0, 60)).toHaveProperty('size', 1);
    }
    // The answer that reads a trace and a parser carries those reads, not a random tool.
    const loop = [...byAnswer].find(([answer]) => answer.includes('the agent calls web_search'));
    expect(loop?.[1][0].tools).toBe('file_read,code_analysis');
    // What the wording law forbids of Iris is gone from what the demo's agents say, and the docs answer names the transports the specification names.
    const said = rows.map((r) => r.trace.output ?? '').join('\n');
    for (const forbidden of [/score every/i, /99\.7%/, /the standard/i, /WebSocket/, /text-embedding-3/, /voyage-/, /cohere-/, /eval pass rate/i]) {
      expect(said).not.toMatch(forbidden);
    }
    expect(said).toContain('defines two standard transports');
  });

  it('row 38: the judge answers sit beside their traces as evaluate_with_llm_judge keeps them, each with a verdict', () => {
    const beside = rows.flatMap(({ trace, evals }) => evals.filter((e) => !e.trace_id).map((e) => ({ trace, e, own: ownOf(evals) })));
    expect(beside).toHaveLength(3);
    for (const { trace, e, own } of beside) {
      expect(e.reference_trace_id).toBe(trace.trace_id);
      expect(e.provenance?.beside).toEqual(['judge']);
      expect(e.rule_results.map((r) => r.ruleName.split(':')[0])).toEqual(['llm_judge']);
      // The composer's word on the judgment, as the tool stores it: no "predates 0.9.0".
      expect(e.verdict?.state).toMatch(/^(pass|fail)$/);
      expect(e.provenance?.evidence?.recordedBy).toBe('agent');
      // The trace's own verdict is the engine's, and the judge is not part of it.
      expect(own).toBeDefined();
      expect(own!.rule_results.some((r) => r.ruleName.startsWith('llm_judge:'))).toBe(false);
    }
    expect(beside.filter((b) => b.e.verdict?.state === 'fail')).toHaveLength(2);
    // No stored evaluation lacks a verdict, so no page says one predates the composer.
    expect(rows.flatMap((r) => r.evals).filter((e) => e.verdict === undefined)).toEqual([]);
  });

  it('rows 21 and 36: the data does not depend on when the demo starts', async () => {
    /** Everything a seed stored, less ids and times (`created_at` is the store's own insert time): what was said and done, and how each was judged. */
    const content = (seeded: Array<{ trace: Trace; evals: EvalResult[] }>) =>
      seeded.map(({ trace, evals }) => {
        const said: Record<string, unknown> = { ...trace };
        for (const key of ['trace_id', 'timestamp', 'created_at']) delete said[key];
        return {
          said,
          judged: evals
            .map((e) => ({
              of: e.trace_id ? 'verdict' : 'beside',
              passed: e.passed,
              score: e.score,
              // The words name the run's trace and the evaluation by their ids, which a seed draws afresh like the trace's own.
              verdict: JSON.parse(JSON.stringify(e.verdict ?? null).split(encodeURIComponent(String(trace.trace_id))).join('<trace id>').split(e.id).join('<evaluation id>')),
              rules: e.rule_results.map((r) => [r.ruleName, r.passed, r.skipped ?? false, r.score]),
            }))
            .sort((a, b) => a.of.localeCompare(b.of)),
        };
      });
    const seedAt = async (iso: string) => {
      const home = mkdtempSync(join(tmpdir(), 'iris-demo-clock-'));
      const before = process.env.IRIS_HOME;
      process.env.IRIS_HOME = home;
      vi.useFakeTimers({ toFake: ['Date'], shouldAdvanceTime: true });
      vi.setSystemTime(new Date(iso));
      try {
        const { dbPath: path } = await seedDemoData({ count: 60 });
        return { home, seeded: await readDemo(path) };
      } finally {
        vi.useRealTimers();
        process.env.IRIS_HOME = before;
      }
    };
    // A morning seed, when most of today's hours are still ahead, and an evening one a week later.
    const morning = await seedAt('2026-07-10T09:15:00.000Z');
    const evening = await seedAt('2026-07-17T21:40:00.000Z');
    try {
      expect(morning.seeded.length).toBe(evening.seeded.length);
      expect(content(evening.seeded)).toEqual(content(morning.seeded));
      // Only the timestamps moved.
      expect(morning.seeded[0].trace.timestamp).not.toBe(evening.seeded[0].trace.timestamp);
    } finally {
      for (const { home } of [morning, evening]) rmSync(home, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
    }
  });
});
