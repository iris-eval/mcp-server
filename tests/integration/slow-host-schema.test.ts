/**
 * A JSON Schema with a pattern, on a host slow to start the sandbox's worker
 * on each match but not stalled: every match starts, a few hundred
 * milliseconds late. A schema's compile is charged what its probe's matches
 * ran in the worker, as a rule's pattern is, never the waits for the worker
 * to start them: so a stored json_schema rule read there is judged, a
 * deploy of one is checked in full, and a tool's honest schema is compiled
 * and its calls checked. That holds while a probe's twenty matches wait less
 * than the five seconds one read, deploy or request waits in all
 * (eval/start-waits.ts); past it the schema is not judged, and nothing says
 * it is at fault. The sandbox's test hook makes its worker wait before it
 * starts each match, the way a thread waits on a busy host.
 */
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { SqliteAdapter } from '../../src/storage/sqlite-adapter.js';
import { createIrisServer } from '../../src/server.js';
import { defaultConfig } from '../../src/config/defaults.js';
import { createCustomRuleStore } from '../../src/custom-rule-store.js';
import { compileToolSchema, resetSchemaCache, schemaTimeForEvaluation } from '../../src/eval/schema-validator.js';
import { validToolArguments } from '../../src/eval/rules/completeness.js';
import { __setSandboxStartDelayForTests, shutdownRegexSandbox } from '../../src/eval/rules/regex-sandbox.js';
import { LOCAL_TENANT } from '../../src/types/tenant.js';

/**
 * Each match starts this long after it was posted: a probe's twenty wait 2.2 seconds, longer than the two seconds a whole
 * evaluation may spend on schemas (RUN_CHECKING_BUDGET_MS), and short of the five one read, deploy or request waits in all
 * (START_WAIT_MS) by enough for a slow runner's own waits: on CI's macOS runners those added about two seconds to twenty matches.
 */
const SLOW_START_MS = 110;
/** And here eight seconds: more than one read, deploy or request waits in all. */
const TOO_SLOW_MS = 400;

const at = new Date().toISOString();
const schemaOf = (pattern: string) => ({ type: 'object', properties: { name: { type: 'string', pattern } } });
const schemaRule = (name: string, pattern: string) => ({ id: `rule-${name}`, name, description: '', evalType: 'custom', severity: 'high', definition: { name, type: 'json_schema', config: { schema: schemaOf(pattern) } }, enabled: true, createdAt: at, updatedAt: at, version: 1 });

let dir: string;
let rulesPath: string;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'iris-slow-host-schema-'));
  rulesPath = join(dir, 'custom-rules.json');
  resetSchemaCache();
});

afterEach(() => {
  __setSandboxStartDelayForTests(0);
  shutdownRegexSandbox();
  rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
});

function slowly<T>(work: () => T, startMs = SLOW_START_MS): T {
  __setSandboxStartDelayForTests(startMs);
  try {
    return work();
  } finally {
    __setSandboxStartDelayForTests(0);
  }
}

describe('a schema with a pattern, on a host slow to start each match', () => {
  it.each([
    ['an honest one is enforced', '^[a-z]+$', ['shape'], [], { ok: true }],
    ['a superlinear one is put in quarantine', 'a*a*a*a*a*b', [], ['shape'], { ok: false, reason: 'a pattern in the inputSchema showed superlinear backtracking: a*a*a*a*a*b' }],
  ])('a stored json_schema rule read there is judged: %s', (_, pattern, enforced, quarantined, found) => {
    writeFileSync(rulesPath, JSON.stringify({ version: 1, rules: [schemaRule('shape', pattern)] }));
    const store = createCustomRuleStore({ pathFor: () => rulesPath, auditPath: join(dir, 'audit.log') });
    expect(slowly(() => store.list(LOCAL_TENANT).map((rule) => rule.name))).toEqual(enforced);
    expect((store.quarantined(LOCAL_TENANT) as Array<{ name: string }>).map((entry) => entry.name)).toEqual(quarantined);
    // What the read found, kept for the schema: about its pattern, not about how long it took.
    expect(compileToolSchema(schemaOf(pattern))).toMatchObject(found);
  }, 60_000);

  it('a deploy of a json_schema rule over deploy_rule is checked in full and deployed', async () => {
    const storage = new SqliteAdapter(':memory:');
    await storage.initialize();
    const store = createCustomRuleStore({ pathFor: () => rulesPath, auditPath: join(dir, 'audit.log') });
    const { mcpServer } = createIrisServer(defaultConfig, storage, store);
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    await mcpServer.connect(serverTransport);
    const client = new Client({ name: 'slow-host-schema', version: '0.1.0' });
    await client.connect(clientTransport);
    try {
      __setSandboxStartDelayForTests(SLOW_START_MS);
      const r = (await client.callTool({ name: 'deploy_rule', arguments: { name: 'shape', eval_type: 'custom', severity: 'high', definition: { type: 'json_schema', config: { schema: schemaOf('^[a-z]+$') } } } }, undefined, { timeout: 60_000 })) as {
        content: Array<{ type: string; text?: string }>;
        isError?: boolean;
      };
      __setSandboxStartDelayForTests(0);
      expect(r.isError, r.content[0]?.text).toBeFalsy();
      expect(store.list(LOCAL_TENANT).map((rule) => rule.name)).toEqual(['shape']);
    } finally {
      await client.close();
      await storage.close();
    }
  }, 60_000);

  it("valid_tool_arguments compiles a tool's honest schema and checks its calls", () => {
    const tools = [{ name: 'find', inputSchema: schemaOf('^[a-z]+$') }];
    const result = slowly(() => validToolArguments.evaluate({ output: 'done', tools, toolCalls: [{ tool_name: 'find', input: { name: 'Ada 1' }, output: 'ok' }] } as never));
    expect(result.skipped).toBeFalsy();
    expect(result).toMatchObject({ passed: false });
    expect(result.message).toContain('find (/name pattern)');
  }, 60_000);
});

describe('a schema with a pattern, whose matches would wait past what one read, deploy or request waits in all', () => {
  it('a stored json_schema rule stays enforced and out of quarantine, and the next read judges it', () => {
    writeFileSync(rulesPath, JSON.stringify({ version: 1, rules: [schemaRule('shape', '^[a-z]+$'), schemaRule('slow', 'a*a*a*a*a*b')] }));
    const store = createCustomRuleStore({ pathFor: () => rulesPath, auditPath: join(dir, 'audit.log') });
    expect(slowly(() => store.list(LOCAL_TENANT).map((rule) => rule.name), TOO_SLOW_MS)).toEqual(['shape', 'slow']);
    expect(store.quarantined(LOCAL_TENANT)).toEqual([]);

    store.setEnabled(LOCAL_TENANT, 'rule-shape', false);
    expect(store.list(LOCAL_TENANT).map((rule) => rule.name)).toEqual(['shape']);
    expect((store.quarantined(LOCAL_TENANT) as Array<{ name: string }>).map((entry) => entry.name)).toEqual(['slow']);
  }, 60_000);

  it("valid_tool_arguments says the host was too busy, not that the schema is at fault, and the next evaluation checks the calls", () => {
    const tools = [{ name: 'find', inputSchema: schemaOf('^[a-z]+$') }];
    const time = schemaTimeForEvaluation();
    const run = (schemaTime = schemaTimeForEvaluation()) => validToolArguments.evaluate({ output: 'done', tools, toolCalls: [{ tool_name: 'find', input: { name: 'Ada 1' }, output: 'ok' }], schemaTime } as never);
    expect(slowly(() => run(time), TOO_SLOW_MS)).toMatchObject({ skipped: true, skipReason: 'no call could be checked: find (a pattern in the inputSchema was not probed: the host was too busy to start a match)', configInvalid: false });
    // The schema and its call are counted as left undone, with most of the evaluation's time still there.
    expect(time.undone).toBe(2);
    expect(time.leftMs).toBeGreaterThan(1_000);
    expect(run()).toMatchObject({ passed: false });
  }, 60_000);
});
