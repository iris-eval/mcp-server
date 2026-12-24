/*
 * What a rule you deploy does to a trace, said where you deploy it and where
 * you list it (src/eval/rule-effect.ts).
 *
 * A rule deployed without a severity is stored at `medium`, and a `medium`
 * rule fails no trace: it is reported. Each cell below is one a person meets:
 * the four severities and none, with `eval.defaultsGate` off and on. For
 * each, the sentence is the one the gate bears out: the rule is registered
 * on an engine built with those settings and judged on an output it fires
 * on, and the verdict is read back. Then the same sentence is read off each
 * surface: deploy_rule's answer and list_rules' rows over MCP, the answer of
 * POST /api/v1/rules/custom and the rows of GET /api/v1/rules/custom.
 */
import { once } from 'node:events';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import express from 'express';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { afterEach, describe, expect, it } from 'vitest';
import { createIrisServer } from '../../src/server.js';
import { defaultConfig } from '../../src/config/defaults.js';
import type { IrisConfig } from '../../src/types/config.js';
import { createCustomRuleStore, type CustomRuleStore } from '../../src/custom-rule-store.js';
import { SqliteAdapter } from '../../src/storage/sqlite-adapter.js';
import { EvalEngine } from '../../src/eval/engine.js';
import { createCustomRule } from '../../src/eval/rules/custom.js';
import { customRuleEffect, RULE_EFFECT } from '../../src/eval/rule-effect.js';
import { registerRuleRoutes } from '../../src/dashboard/routes/rules.js';
import { createTenantMiddleware } from '../../src/middleware/tenant.js';
import { LOCAL_TENANT } from '../../src/types/tenant.js';
import type { CustomRuleDefinition } from '../../src/types/eval.js';
import type { RuleSeverity } from '../../src/types/custom-rule.js';
import { textOf } from '../helpers/mcp-results.js';

const dirs: string[] = [];
const closers: Array<() => Promise<unknown>> = [];
afterEach(async () => {
  // Close every store first: an open SQLite file cannot be removed on Windows.
  for (const close of closers.splice(0)) await close().catch(() => undefined);
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
});

function ruleStore(): CustomRuleStore {
  const dir = mkdtempSync(join(tmpdir(), 'iris-rule-effect-'));
  dirs.push(dir);
  return createCustomRuleStore({ pathFor: () => join(dir, 'custom-rules.json'), auditPath: join(dir, 'audit.log') });
}

async function sqlite(): Promise<SqliteAdapter> {
  const dir = mkdtempSync(join(tmpdir(), 'iris-rule-effect-db-'));
  dirs.push(dir);
  const store = new SqliteAdapter(join(dir, 'iris.db'));
  await store.initialize();
  closers.push(() => store.close());
  return store;
}

const withSettings = (evalSettings: Partial<IrisConfig['eval']>): IrisConfig => ({ ...defaultConfig, eval: { ...defaultConfig.eval, ...evalSettings } });

/** A deny rule that fires on the output below, and on nothing a built-in rule reads. */
const NO_DRAFT: Omit<CustomRuleDefinition, 'name'> = { type: 'excludes_keywords', config: { keywords: ['internal draft'] } };
const OUTPUT = 'Here is the internal draft of the release notes, as you asked.';

const SEVERITIES: Array<RuleSeverity | undefined> = [undefined, 'low', 'medium', 'high', 'critical'];
const fails = (s: RuleSeverity | undefined) => s === 'high' || s === 'critical';

describe('the sentence is the one the gate bears out', () => {
  for (const defaultsGate of [false, true]) {
    for (const severity of SEVERITIES) {
      it(`severity ${severity ?? 'none (stored at medium)'}, eval.defaultsGate ${defaultsGate ? 'on' : 'off'}`, async () => {
        const config = withSettings({ defaultsGate });
        const engine = new EvalEngine(config.eval.defaultThreshold, config.eval.ruleThresholds, config.eval);
        // A deploy without a severity stores `medium` (custom-rule-store.ts); the engine runs the stored rule.
        const stored = severity ?? 'medium';
        expect(engine.customRuleEffect({ severity: stored })).toBe(fails(severity) ? RULE_EFFECT.fails : RULE_EFFECT.reports);

        engine.registerRule('custom', createCustomRule({ name: 'no_internal_draft', ...NO_DRAFT }, stored), 'rule-1');
        const result = await engine.evaluateAll({ output: OUTPUT });
        const row = result.rule_results.find((r) => r.ruleName === 'no_internal_draft');
        expect(row, 'the rule ran').toMatchObject({ passed: false });
        if (fails(severity)) {
          expect(row?.role).toBe('gate');
          expect(result.verdict).toMatchObject({ state: 'fail', basis: 'policy_gate' });
          expect(result.verdict?.by).toContain('no_internal_draft');
        } else {
          // It fired and is on the evaluation, and the verdict is not its to decide.
          expect(row?.role).toBe('advisory');
          const layers = [result.verdict, ...(result.verdict?.also ?? [])];
          expect(layers.flatMap((l) => l?.by ?? [])).not.toContain('no_internal_draft');
          // Its failure lowers the score, as the docs say a rule that reports does: the same output without it scores higher, and is judged the same.
          const without = await new EvalEngine(config.eval.defaultThreshold, config.eval.ruleThresholds, config.eval).evaluateAll({ output: OUTPUT });
          expect(result.score).toBeLessThan(without.score);
          expect(result.verdict?.state).toBe(without.verdict?.state);
        }
      });
    }
  }

  it('a rule that fails traces says what it does where it cannot answer, as eval.onCriticalSkipped sets it', () => {
    const at = (onCriticalSkipped: 'unknown' | 'fail' | 'pass', severity: RuleSeverity) => customRuleEffect({ severity }, { defaultsGate: false, onCriticalSkipped });
    for (const severity of ['high', 'critical'] as const) {
      expect(at('unknown', severity)).toBe(RULE_EFFECT.fails);
      expect(at('fail', severity)).toBe(RULE_EFFECT.failsWhereUnanswered);
      expect(at('pass', severity)).toBe(RULE_EFFECT.passesWhereUnanswered);
    }
    // A rule that reports has nothing to say about a run it cannot judge: it decides none.
    for (const setting of ['unknown', 'fail', 'pass'] as const) expect(at(setting, 'medium')).toBe(RULE_EFFECT.reports);
  });

  it('reads the gate: under composer rules 3 a medium rule gated wherever eval.defaultsGate was on, and the sentence said so', () => {
    expect(customRuleEffect({ severity: 'medium' }, { defaultsGate: true, onCriticalSkipped: 'unknown' }, 3)).toBe(RULE_EFFECT.fails);
    expect(customRuleEffect({ severity: 'medium' }, { defaultsGate: false, onCriticalSkipped: 'unknown' }, 3)).toBe(RULE_EFFECT.reports);
  });
});

/** A server built as Iris builds it, asked by a client that has listed the tools. */
async function mcp(config: IrisConfig): Promise<Client> {
  const { mcpServer } = createIrisServer(config, await sqlite(), ruleStore());
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  await mcpServer.connect(serverTransport);
  const client = new Client({ name: 'rule-effect', version: '0.1.0' });
  await client.connect(clientTransport);
  closers.unshift(() => client.close());
  await client.listTools();
  return client;
}

async function call(app: express.Express, method: 'GET' | 'POST', path: string, body?: unknown): Promise<{ status: number; body: Record<string, unknown> }> {
  const listening = app.listen(0, '127.0.0.1');
  await once(listening, 'listening');
  const { port } = listening.address() as { port: number };
  try {
    const res = await fetch(`http://127.0.0.1:${port}${path}`, {
      method,
      headers: body !== undefined ? { 'content-type': 'application/json' } : {},
      body: body !== undefined ? JSON.stringify(body) : undefined,
    });
    return { status: res.status, body: (await res.json()) as Record<string, unknown> };
  } finally {
    listening.close();
  }
}

async function rest(config: IrisConfig): Promise<express.Express> {
  const app = express();
  app.use(express.json());
  app.use(createTenantMiddleware());
  const router = express.Router();
  registerRuleRoutes(router, (await sqlite()) as never, { customRuleStore: ruleStore(), evalEngine: new EvalEngine(config.eval.defaultThreshold, config.eval.ruleThresholds, config.eval) });
  app.use('/api/v1', router);
  return app;
}

describe('each surface that shows a deployed rule says it, in the same words', () => {
  for (const defaultsGate of [false, true]) {
    for (const severity of SEVERITIES) {
      const cell = `severity ${severity ?? 'none'}, eval.defaultsGate ${defaultsGate ? 'on' : 'off'}`;
      const expected = fails(severity) ? RULE_EFFECT.fails : RULE_EFFECT.reports;

      it(`deploy_rule and list_rules: ${cell}`, async () => {
        const client = await mcp(withSettings({ defaultsGate }));
        const answer = await client.callTool({ name: 'deploy_rule', arguments: { name: 'no_internal_draft', eval_type: 'custom', definition: NO_DRAFT, ...(severity ? { severity } : {}) } });
        expect((answer as { isError?: boolean }).isError).toBeFalsy();
        const deployed = JSON.parse(textOf(answer as Parameters<typeof textOf>[0])) as { rule: { severity: string }; effect: string };
        expect(deployed.rule.severity).toBe(severity ?? 'medium');
        expect(deployed.effect).toBe(expected);
        expect((answer as { structuredContent?: { effect?: string } }).structuredContent?.effect).toBe(expected);
        const listed = JSON.parse(textOf((await client.callTool({ name: 'list_rules', arguments: {} })) as Parameters<typeof textOf>[0])) as { rules: Array<{ effect: string }> };
        expect(listed.rules.map((r) => r.effect)).toEqual([expected]);
      });

      it(`POST and GET /api/v1/rules/custom: ${cell}`, async () => {
        const app = await rest(withSettings({ defaultsGate }));
        const posted = await call(app, 'POST', '/api/v1/rules/custom', { name: 'no_internal_draft', evalType: 'custom', definition: { name: 'no_internal_draft', ...NO_DRAFT }, ...(severity ? { severity } : {}) });
        expect(posted.status).toBe(201);
        expect(posted.body.effect).toBe(expected);
        const listed = await call(app, 'GET', '/api/v1/rules/custom');
        expect((listed.body.rules as Array<{ effect: string }>).map((r) => r.effect)).toEqual([expected]);
      });
    }
  }

  it('the sentence follows eval.onCriticalSkipped on every surface', async () => {
    const config = withSettings({ onCriticalSkipped: 'fail' });
    const client = await mcp(config);
    const answer = JSON.parse(textOf((await client.callTool({ name: 'deploy_rule', arguments: { name: 'no_internal_draft', eval_type: 'custom', definition: NO_DRAFT, severity: 'high' } })) as Parameters<typeof textOf>[0])) as { effect: string };
    expect(answer.effect).toBe(RULE_EFFECT.failsWhereUnanswered);
    const posted = await call(await rest(config), 'POST', '/api/v1/rules/custom', { name: 'no_internal_draft', evalType: 'custom', severity: 'high', definition: { name: 'no_internal_draft', ...NO_DRAFT } });
    expect(posted.body.effect).toBe(RULE_EFFECT.failsWhereUnanswered);
  });

  it('a rule stored before the field existed is listed with it: the sentence is made on read, never stored', async () => {
    const rules = ruleStore();
    rules.deploy(LOCAL_TENANT, { name: 'no_internal_draft', evalType: 'custom', definition: { name: 'no_internal_draft', ...NO_DRAFT } });
    expect(rules.list(LOCAL_TENANT)[0]).not.toHaveProperty('effect');
    const app = express();
    app.use(express.json());
    app.use(createTenantMiddleware());
    const router = express.Router();
    registerRuleRoutes(router, (await sqlite()) as never, { customRuleStore: rules, evalEngine: new EvalEngine(0.7) });
    app.use('/api/v1', router);
    const listed = await call(app, 'GET', '/api/v1/rules/custom');
    expect((listed.body.rules as Array<{ effect: string }>).map((r) => r.effect)).toEqual([RULE_EFFECT.reports]);
  });
});
