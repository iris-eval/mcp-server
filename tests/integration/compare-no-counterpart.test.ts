/*
 * The cases with no counterpart, through the doors a reader meets them at:
 * compare_runs, the dashboard's POST /api/v1/compare, and evaluate_runs.
 *
 * A run of 60 cases compared with one that held 42 of them read "Equivalent
 * within 10.0 points" over the 42 pairs, and nothing said the other 18 were
 * read by no test; the same where those 18 were asked under new case keys and
 * failed. And evaluate_runs, scoring again a run part of which it left alone
 * or could not score, named the run it wrote as the one to compare without
 * saying that it held part of its source. Each row here is one of those, as a
 * caller sees it.
 */
import { afterEach, describe, expect, it } from 'vitest';
import type { Server } from 'node:http';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { SqliteAdapter } from '../../src/storage/sqlite-adapter.js';
import { createIrisServer } from '../../src/server.js';
import { createDashboardServer } from '../../src/dashboard/server.js';
import { defaultConfig } from '../../src/config/defaults.js';
import { createLogger } from '../../src/utils/logger.js';
import { compareRunsOutputSchema } from '../../src/tools/compare-runs.js';
import { evaluateRunsOutputSchema } from '../../src/tools/evaluate-runs.js';
import type { EvalEngine } from '../../src/eval/engine.js';
import type { EvalRule } from '../../src/types/eval.js';
import { textOf, type ToolResult } from '../helpers/mcp-results.js';

interface Harness {
  client: Client;
  engine: EvalEngine;
  base: string;
}

const cleanup: Array<() => Promise<void>> = [];
afterEach(async () => {
  for (const fn of cleanup.splice(0).reverse()) await fn();
});

async function harness(): Promise<Harness> {
  const storage = new SqliteAdapter(':memory:');
  await storage.initialize();
  const config = structuredClone(defaultConfig);
  config.dashboard.port = 0;
  config.dashboard.host = '127.0.0.1';
  config.logging.level = 'error';
  const { mcpServer, evalEngine } = createIrisServer(config, storage);
  const [clientSide, serverSide] = InMemoryTransport.createLinkedPair();
  await mcpServer.connect(serverSide);
  const client = new Client({ name: 'compare-no-counterpart', version: '0.1.0' });
  await client.connect(clientSide);
  const server: Server = createDashboardServer(storage, config, createLogger(config), { evalEngine }).start();
  await new Promise<void>((done, fail) => {
    server.once('listening', done);
    server.once('error', fail);
  });
  cleanup.push(async () => {
    await client.close();
    server.closeAllConnections?.();
    await new Promise<void>((done) => server.close(() => done()));
    await storage.close();
  });
  return { client, engine: evalEngine, base: `http://127.0.0.1:${(server.address() as { port: number }).port}` };
}

async function call(h: Harness, name: string, args: Record<string, unknown>): Promise<Record<string, unknown>> {
  const r: ToolResult = await h.client.callTool({ name, arguments: args });
  const text = textOf(r);
  if (r.isError === true) throw new Error(`${name}: ${text}`);
  return ('structuredContent' in r && r.structuredContent ? r.structuredContent : JSON.parse(text)) as Record<string, unknown>;
}

const good = (n: number): string => `The deployment for region ${n} finished, and all ${n + 3} services report healthy after the rollout.`;
const STUB = 'TODO: write the summary.';
const log = (h: Harness, run: string, key: string, output: string): Promise<Record<string, unknown>> =>
  call(h, 'log_trace', { agent_name: 'deployer', run, case_key: key, input: `Deploy region ${key}`, output, evaluate: true });

/** A rule registered between two scorings, so the ruleset moves and evaluate_runs scores the run again. It judges nothing. */
const BUMP = 'changes_the_ruleset';
const bump: EvalRule = {
  name: BUMP,
  description: 'Changes the ruleset and judges nothing',
  evalType: 'safety',
  weight: 1,
  evaluate: () => ({ ruleName: BUMP, passed: false, score: 0, message: 'Nothing to judge', skipped: true, skipClass: 'not_applicable', skipReason: 'it judges nothing' }),
};

/** compare_runs, and the dashboard's compare, which answer alike. */
async function compared(h: Harness, args: Record<string, unknown>): Promise<Record<string, unknown>> {
  const tool = compareRunsOutputSchema.parse(await call(h, 'compare_runs', args));
  const res = await fetch(`${h.base}/api/v1/compare`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(args) });
  expect(res.status).toBe(200);
  expect(await res.json()).toEqual(tool);
  return tool;
}

describe('compare_runs says the cases with no counterpart, and reads them before equivalent', () => {
  it('60 cases against 42 of them: the 18 counted, in the fields and the summary, and the runs not called equivalent', async () => {
    const h = await harness();
    for (let i = 1; i <= 60; i++) await log(h, 'A', `c${i}`, good(i));
    for (let i = 1; i <= 42; i++) await log(h, 'B', `c${i}`, good(i));
    const c = await compared(h, { before: 'A', after: 'B', equivalence_margin: 0.1 });
    expect(c).toMatchObject({
      comparable: true,
      method: 'paired-mcnemar',
      call: 'undetermined',
      paired: { pairs: 42, concordant: 42, no_counterpart_before: 18, no_counterpart_after: 0 },
      equivalent_within: { margin: 0.1, holds: false },
    });
    const e = c.equivalent_within as { interval: { lo: number; hi: number }; with_no_counterpart: { lo: number; hi: number } };
    expect(e.interval.lo).toBeGreaterThan(-0.1);
    expect(e.with_no_counterpart.lo).toBeLessThan(-0.1);
    expect(c.summary).toContain('18 cases of "A" have no counterpart in "B", and are in no pair, so the test above does not read them.');
    expect(c.summary).toContain('and the runs are not called equivalent: with the 18 cases that have no counterpart counted as pairs, at either end they can come to, it reaches [');
    expect(c.summary).not.toContain('Equivalent within');
  });

  it('the other 18 asked under new case keys, and failing: 18 of each run counted, and not called equivalent', async () => {
    const h = await harness();
    for (let i = 1; i <= 60; i++) await log(h, 'A', `c${i}`, good(i));
    for (let i = 1; i <= 42; i++) await log(h, 'B', `c${i}`, good(i));
    for (let i = 43; i <= 60; i++) await log(h, 'B', `d${i}`, STUB);
    const c = await compared(h, { before: 'A', after: 'B', equivalence_margin: 0.1 });
    expect(c).toMatchObject({ call: 'undetermined', paired: { pairs: 42, no_counterpart_before: 18, no_counterpart_after: 18 }, equivalent_within: { holds: false } });
    expect(c.summary).toContain('18 cases of "A" and 18 of "B" have no counterpart in the other run, and are in no pair');
  });

  it('with every case paired, nothing is counted apart and equivalent is given as it was', async () => {
    const h = await harness();
    for (let i = 1; i <= 60; i++) await log(h, 'A', `c${i}`, good(i));
    for (let i = 1; i <= 60; i++) await log(h, 'B', `c${i}`, good(i));
    const c = await compared(h, { before: 'A', after: 'B', equivalence_margin: 0.1 });
    expect(c).toMatchObject({ call: 'equivalent', paired: { no_counterpart_before: 0, no_counterpart_after: 0 }, equivalent_within: { holds: true } });
    expect(c.equivalent_within).not.toHaveProperty('with_no_counterpart');
    expect(c.summary).not.toContain('counterpart');
  });
});

describe('evaluate_runs says when the run it wrote holds part of its source', () => {
  it('18 of 60 traces logged without an output: the run it wrote holds 42 of them, and says so', async () => {
    const h = await harness();
    for (let i = 1; i <= 42; i++) await log(h, 'D', `c${i}`, good(i));
    for (let i = 43; i <= 60; i++) await call(h, 'log_trace', { agent_name: 'deployer', run: 'D', case_key: `c${i}`, input: `Deploy region c${i}` });
    h.engine.registerRule('safety', bump);
    const r = evaluateRunsOutputSchema.parse(await call(h, 'evaluate_runs', { run: 'D' }));
    expect(r).toMatchObject({ source_run: 'D', traces: 60, traces_in_run: 42, evaluated: 42 });
    expect(r.failed).toHaveLength(18);
    expect(r.summary).toContain(`"${r.run}" holds a verdict on 42 of the 60 traces of "D", which is part of that run: the other 18 have no verdict in "${r.run}", so a comparison of the two pairs none of them.`);
  });

  it('20 of 60 already current: the run it wrote holds 40, says so, and a comparison of the two counts the 20 apart', async () => {
    const h = await harness();
    for (let i = 1; i <= 40; i++) await log(h, 'C', `c${i}`, good(i));
    h.engine.registerRule('safety', bump);
    for (let i = 41; i <= 60; i++) await log(h, 'C', `c${i}`, STUB);
    const r = evaluateRunsOutputSchema.parse(await call(h, 'evaluate_runs', { run: 'C' }));
    expect(r).toMatchObject({ traces: 60, traces_in_run: 40, evaluated: 40, already_current: 20 });
    expect(r.summary).toContain(`"${r.run}" holds a verdict on 40 of the 60 traces of "C", which is part of that run: the other 20 have no verdict in "${r.run}"`);
    // "C" holds verdicts from two rulesets, so the comparison is forced; the 20 are counted, and nothing is called equivalent.
    const c = await compared(h, { before: 'C', after: r.run, equivalence_margin: 0.1, force: true });
    expect(c).toMatchObject({ forced: true, call: 'undetermined', paired: { pairs: 40, no_counterpart_before: 20, no_counterpart_after: 0 }, equivalent_within: { holds: false } });
  });

  it('a run scored again whole holds all of its source, and says nothing more', async () => {
    const h = await harness();
    for (let i = 1; i <= 6; i++) await log(h, 'E', `c${i}`, good(i));
    h.engine.registerRule('safety', bump);
    const r = evaluateRunsOutputSchema.parse(await call(h, 'evaluate_runs', { run: 'E' }));
    expect(r).toMatchObject({ traces: 6, traces_in_run: 6, evaluated: 6 });
    expect(r.summary).not.toContain('which is part of that run');
  });

  it('where nothing is scored again, the run to compare is the source itself, and no count is given', async () => {
    const h = await harness();
    for (let i = 1; i <= 3; i++) await log(h, 'F', `c${i}`, good(i));
    const r = evaluateRunsOutputSchema.parse(await call(h, 'evaluate_runs', { run: 'F' }));
    expect(r).toMatchObject({ run: 'F', traces: 3, evaluated: 0, already_current: 3 });
    expect(r).not.toHaveProperty('traces_in_run');
    expect(r.summary).not.toContain('which is part of that run');
  });
});
