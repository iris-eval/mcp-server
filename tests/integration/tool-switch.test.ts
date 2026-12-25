/*
 * What a server does with the tools an operator turned off
 * (src/tools/tool-switch.ts): the tool is not on the list, a call to it is
 * answered with Iris's own envelope naming the setting that turned it off,
 * and where delete_rule is off, deploy_rule's replace: true (which deletes a
 * rule) is refused with nothing deployed, and a taken name is no longer
 * told to use it. The settings themselves are held in
 * tests/unit/config-tool-switch.test.ts; that no text names a tool a server
 * does not have, on all eight subsets, in tests/unit/tools/descriptions.test.ts.
 */
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { StdioClientTransport, getDefaultEnvironment } from '@modelcontextprotocol/sdk/client/stdio.js';
import { afterEach, describe, expect, it } from 'vitest';
import { createIrisServer } from '../../src/server.js';
import { loadConfig } from '../../src/config/index.js';
import { defaultConfig } from '../../src/config/defaults.js';
import { createCustomRuleStore, type CustomRuleStore } from '../../src/custom-rule-store.js';
import { SqliteAdapter } from '../../src/storage/sqlite-adapter.js';
import { LOCAL_TENANT } from '../../src/types/tenant.js';
import type { CustomRuleDefinition } from '../../src/types/eval.js';
import type { IrisConfig } from '../../src/types/config.js';
import { DISABLEABLE_TOOLS, type DisableableTool } from '../../src/tools/tool-switch.js';
import { builtInNameKept } from '../../src/eval/built-in-names.js';
import { textOf } from '../helpers/mcp-results.js';

const dirs: string[] = [];
const closers: Array<() => Promise<unknown>> = [];
const savedEnv: Record<string, string | undefined> = {};
afterEach(async () => {
  for (const close of closers.splice(0)) await close().catch(() => undefined);
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
  for (const [name, value] of Object.entries(savedEnv)) {
    if (value === undefined) delete process.env[name];
    else process.env[name] = value;
    delete savedEnv[name];
  }
});

function scratch(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  dirs.push(dir);
  return dir;
}

/**
 * A server built as Iris builds it from `config`, asked by a client that has
 * listed the tools. `rulesFile` is the rules file as it is on disk before the
 * store first reads it.
 */
async function server(
  config: IrisConfig,
  options: { warn?: (line: string) => void; before?: (rules: CustomRuleStore) => void; rulesFile?: unknown } = {},
): Promise<{ client: Client; rules: CustomRuleStore }> {
  const dir = scratch('iris-tool-switch-');
  const storage = new SqliteAdapter(join(dir, 'iris.db'));
  await storage.initialize();
  closers.push(() => storage.close());
  if (options.rulesFile !== undefined) writeFileSync(join(dir, 'custom-rules.json'), JSON.stringify(options.rulesFile));
  const rules = createCustomRuleStore({ pathFor: () => join(dir, 'custom-rules.json'), auditPath: join(dir, 'audit.log') });
  options.before?.(rules);
  const { mcpServer } = createIrisServer(config, storage, rules, options.warn ? { warn: options.warn } : undefined);
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  await mcpServer.connect(serverTransport);
  const client = new Client({ name: 'tool-switch', version: '0.1.0' });
  await client.connect(clientTransport);
  closers.unshift(() => client.close());
  await client.listTools();
  return { client, rules };
}

const withOff = (...disabled: DisableableTool[]): IrisConfig => ({ ...defaultConfig, tools: { disabled } });

interface Envelope {
  code: string;
  message: string;
  field?: string;
  recovery: string[];
  retryable: boolean;
  see?: string;
}

/** The envelope of an error a tool answered. */
function envelope(result: unknown): Envelope {
  expect((result as { isError?: boolean }).isError).toBe(true);
  return (JSON.parse(textOf(result as Parameters<typeof textOf>[0])) as { error: Envelope }).error;
}

const DEFINITION: Omit<CustomRuleDefinition, 'name'> = { type: 'regex_no_match', config: { pattern: 'write the summary', flags: 'i' } };
/** The duplicate refusal's way out where delete_rule is off: the channel, never the request (SECURITY.md has the request). */
const DUPLICATE_WAY_OUT =
  'Or ask the person who runs this server to replace it through the dashboard API, which retires every rule of this name, those in quarantine too, once the new one has passed its checks.';
const deploy = (client: Client, args: Record<string, unknown>) =>
  client.callTool({ name: 'deploy_rule', arguments: { name: 'no_stub_text', eval_type: 'custom', definition: DEFINITION, ...args } });

describe('a tool turned off', () => {
  it('is not on the list, and a call to it is answered with the envelope, not the SDK\'s "not found"', async () => {
    const { client, rules } = await server(withOff('delete_rule', 'delete_trace'));
    const names = (await client.listTools()).tools.map((t) => t.name);
    expect(names).not.toContain('delete_rule');
    expect(names).not.toContain('delete_trace');
    expect(names).toContain('deploy_rule');

    const rule = rules.deploy(LOCAL_TENANT, { name: 'kept', evalType: 'custom', definition: { name: 'kept', ...DEFINITION } });
    const refused = envelope(await client.callTool({ name: 'delete_rule', arguments: { rule_id: rule.id } }));
    expect(refused).toEqual({
      code: 'IRIS_INVALID_ARGUMENT',
      message: "delete_rule is not on this server's tool list: its operator turned it off (tools.disabled). Nothing was done.",
      recovery: [
        "The operator turned this off on purpose: ask the person who runs this server. They can remove or pause a rule on the dashboard's Custom Rules page, and delete an entry in quarantine through the dashboard API.",
        'iris://capabilities lists the tools this server has under tools, and the ones turned off under disabledTools.',
      ],
      retryable: false,
      see: 'iris://capabilities',
    });
    // Nothing was done: the rule is still deployed and enabled.
    expect(rules.list(LOCAL_TENANT).map((r) => [r.id, r.enabled])).toEqual([[rule.id, true]]);

    const trace = envelope(await client.callTool({ name: 'delete_trace', arguments: { trace_id: '0'.repeat(32) } }));
    expect(trace.code).toBe('IRIS_INVALID_ARGUMENT');
    expect(trace.recovery[0]).toContain('retention.days');
  });

  it('a name the server does not have is still the SDK\'s own answer', async () => {
    const { client } = await server(withOff('delete_trace'));
    const result = (await client.callTool({ name: 'delete_traces', arguments: {} })) as { isError?: boolean };
    expect(result.isError).toBe(true);
    const text = textOf(result as Parameters<typeof textOf>[0]);
    expect(text).toContain('Tool delete_traces not found');
    expect(text).not.toContain('operator turned it off');
  });

  it('names the setting that turned it off: the environment, the file, or both', async () => {
    const home = scratch('iris-tool-switch-home-');
    mkdirSync(home, { recursive: true });
    for (const name of ['IRIS_HOME', 'IRIS_DB_PATH', 'IRIS_DISABLED_TOOLS']) savedEnv[name] = process.env[name];
    process.env.IRIS_HOME = home;
    delete process.env.IRIS_DB_PATH;
    writeFileSync(join(home, 'config.json'), JSON.stringify({ tools: { disabled: ['delete_rule'] } }));
    process.env.IRIS_DISABLED_TOOLS = 'delete_rule, deploy_rule';
    const { client } = await server(loadConfig());
    const off = envelope(await client.callTool({ name: 'deploy_rule', arguments: {} }));
    expect(off.message).toBe("deploy_rule is not on this server's tool list: its operator turned it off (IRIS_DISABLED_TOOLS). Nothing was done.");
    const both = envelope(await client.callTool({ name: 'delete_rule', arguments: {} }));
    expect(both.message).toContain('(tools.disabled and IRIS_DISABLED_TOOLS)');
    const caps = JSON.parse(((await client.readResource({ uri: 'iris://capabilities' })).contents[0] as { text: string }).text) as {
      tools: string[];
      disabledTools: Array<{ name: string; setBy: string[] }>;
    };
    expect(caps.disabledTools).toEqual([
      { name: 'deploy_rule', setBy: ['IRIS_DISABLED_TOOLS'] },
      { name: 'delete_rule', setBy: ['tools.disabled', 'IRIS_DISABLED_TOOLS'] },
    ]);
    expect(caps.tools).not.toContain('deploy_rule');
    expect(caps.tools).toContain('delete_trace');
  });
});

describe('deploy_rule where delete_rule is turned off', () => {
  it('refuses replace: true and deploys nothing, the name taken or not', async () => {
    const { client, rules } = await server(withOff('delete_rule'));
    const earlier = rules.deploy(LOCAL_TENANT, { name: 'no_stub_text', evalType: 'custom', definition: { name: 'no_stub_text', ...DEFINITION } });
    for (const name of ['no_stub_text', 'a_fresh_name']) {
      const refused = envelope(await deploy(client, { name, replace: true }));
      expect(refused.code, name).toBe('IRIS_INVALID_ARGUMENT');
      expect(refused.field, name).toBe('replace');
      expect(refused.message, name).toContain('Nothing was deployed.');
      expect(refused.recovery[0], name).toBe('Ask the person who runs this server to replace it through the dashboard API.');
      expect(refused.retryable, name).toBe(false);
    }
    expect(rules.list(LOCAL_TENANT).map((r) => r.id)).toEqual([earlier.id]);
  });

  it('refuses a taken name without telling the caller to use replace: true or delete_rule', async () => {
    const { client, rules } = await server(withOff('delete_rule'));
    const earlier = rules.deploy(LOCAL_TENANT, { name: 'no_stub_text', evalType: 'custom', definition: { name: 'no_stub_text', ...DEFINITION } });
    const refused = envelope(await deploy(client, {}));
    expect(refused.code).toBe('IRIS_DUPLICATE_RULE');
    expect(refused.field).toBe('name');
    expect(refused.message).toContain(earlier.id);
    expect(refused.message).toContain('Choose a different name. Nothing was deployed.');
    const said = JSON.stringify(refused);
    expect(said).not.toContain('replace: true');
    expect(said).not.toContain('delete_rule');
    expect(refused.recovery).toEqual(['Choose a different name.', DUPLICATE_WAY_OUT]);
    // replace: false is the default, and still deploys a name of its own.
    expect(((await deploy(client, { name: 'a_fresh_name', replace: false })) as { isError?: boolean }).isError).toBeFalsy();
    expect(rules.list(LOCAL_TENANT).map((r) => r.name).sort()).toEqual(['a_fresh_name', 'no_stub_text']);
  });

  it('says so in its input schema', async () => {
    const { client } = await server(withOff('delete_rule'));
    const tool = (await client.listTools()).tools.find((t) => t.name === 'deploy_rule')!;
    const replace = (tool.inputSchema as { properties: Record<string, { description?: string }> }).properties.replace;
    expect(replace.description).toContain('true is refused on this server');
    expect(tool.description).toContain('this server refuses replace: true');
  });

  it('where an entry in quarantine holds the name: list_rules offers no way to remove it that is refused, and a deploy, replace: true and delete_rule are refused, the entry kept', async () => {
    // A rule whose pattern this version refuses on sight (nested quantifiers): read, it goes into quarantine and does not run.
    const held = {
      id: 'rule-q1',
      name: 'shape',
      description: '',
      evalType: 'custom',
      severity: 'high',
      definition: { name: 'shape', type: 'regex_match', config: { pattern: '(a+)+$' } },
      enabled: true,
      createdAt: '2026-12-22T00:00:00.000Z',
      updatedAt: '2026-12-22T00:00:00.000Z',
      version: 1,
    };
    const { client, rules } = await server(withOff('delete_rule'), { rulesFile: { version: 1, rules: [held] } });
    expect(rules.list(LOCAL_TENANT)).toEqual([]);
    expect(rules.quarantined(LOCAL_TENANT)).toEqual([held]);

    // What list_rules offers: the entry is listed, and neither its description nor its guide names a way to remove it that this server refuses.
    const listed = JSON.parse(textOf((await client.callTool({ name: 'list_rules', arguments: {} })) as Parameters<typeof textOf>[0])) as { quarantined: unknown[] };
    expect(listed.quarantined).toHaveLength(1);
    expect(JSON.stringify(listed.quarantined)).toContain('rule-q1');
    const description = (await client.listTools()).tools.find((t) => t.name === 'list_rules')!.description!;
    expect(description).not.toContain('delete_rule');
    const caps = JSON.parse(((await client.readResource({ uri: 'iris://capabilities' })).contents[0] as { text: string }).text) as {
      toolGuide: Record<string, { whenNot: string; returns: Record<string, string> }>;
    };
    const guide = caps.toolGuide.list_rules;
    expect(guide.whenNot).not.toContain('delete_rule');
    expect(guide.returns.quarantined).toBe(
      "entries in the store this version could not validate; they do not fire. A deploy leaves them, and this server refuses replace: true, which would delete those of its name. The dashboard's pages do not show them: the person who runs this server deletes one through the dashboard API",
    );
    expect(guide.returns.quarantined).not.toContain('delete_rule');

    // A deploy under its name: refused, naming the entry, with no way out this server refuses.
    const taken = envelope(await deploy(client, { name: 'shape' }));
    expect(taken.code).toBe('IRIS_DUPLICATE_RULE');
    expect(taken.field).toBe('name');
    expect(taken.message).toBe(
      'A rule named "shape" is already stored: rule-q1 (in quarantine). A rule in quarantine does not run, because this version refused its stored definition when it read the file; ' +
        'a later read that passes it, such as at a restart, runs it beside a second rule of the same name, with indistinguishable rule_results. Choose a different name. Nothing was deployed.',
    );
    expect(JSON.stringify(taken)).not.toContain('replace: true');
    expect(JSON.stringify(taken)).not.toContain('delete_rule');
    expect(taken.recovery).toEqual(['Choose a different name.', DUPLICATE_WAY_OUT]);

    // replace: true, which would delete the entry: refused before the store is read or written.
    const replaced = envelope(await deploy(client, { name: 'shape', replace: true }));
    expect(replaced.code).toBe('IRIS_INVALID_ARGUMENT');
    expect(replaced.field).toBe('replace');
    expect(replaced.message).toContain('those stored in quarantine too');
    expect(replaced.recovery[0]).toBe('Ask the person who runs this server to replace it through the dashboard API.');

    // delete_rule by the entry's id: the tool is not on this server, and the call does nothing.
    const deleted = envelope(await client.callTool({ name: 'delete_rule', arguments: { rule_id: 'rule-q1' } }));
    expect(deleted.code).toBe('IRIS_INVALID_ARGUMENT');
    expect(deleted.message).toBe("delete_rule is not on this server's tool list: its operator turned it off (tools.disabled). Nothing was done.");

    // The entry is kept, and nothing was deployed.
    expect(rules.list(LOCAL_TENANT)).toEqual([]);
    expect(rules.quarantined(LOCAL_TENANT)).toEqual([held]);
  });
});

describe('deploy_rule with every tool on', () => {
  it('replaces as before, and a taken name is told the three ways out', async () => {
    const { client, rules } = await server(defaultConfig);
    const earlier = rules.deploy(LOCAL_TENANT, { name: 'no_stub_text', evalType: 'custom', definition: { name: 'no_stub_text', ...DEFINITION } });
    const refused = envelope(await deploy(client, {}));
    expect(refused.code).toBe('IRIS_DUPLICATE_RULE');
    expect(refused.recovery).toEqual([
      'Pass replace: true to retire the rule(s) with this name and deploy this one in their place.',
      'Or call delete_rule with the existing rule id first.',
      'Or choose a different name.',
    ]);
    const replaced = (await deploy(client, { replace: true })) as { isError?: boolean };
    expect(replaced.isError).toBeFalsy();
    const ids = rules.list(LOCAL_TENANT).map((r) => r.id);
    expect(ids).toHaveLength(1);
    expect(ids).not.toContain(earlier.id);
  });

  it('is annotated destructive: replace: true deletes the rule it replaces', async () => {
    const { client } = await server(defaultConfig);
    const tool = (await client.listTools()).tools.find((t) => t.name === 'deploy_rule')!;
    expect(tool.annotations?.destructiveHint).toBe(true);
  });
});

describe('the sentences that name a rule tool outside the tool descriptions', () => {
  /** An inline custom rule that fails at severity low: the evaluation says it advises, and where to raise it. */
  const ADVISES = {
    output: 'TODO: write the summary.',
    custom_rules: [{ name: 'no_stub_text', type: 'regex_no_match', config: { pattern: 'write the summary', flags: 'i' }, severity: 'low' }],
  };
  const severityNote = (notes: unknown): string => {
    const found = ((notes ?? []) as Array<{ text: string }>).map((n) => n.text).filter((t) => t.startsWith('no_stub_text is your custom rule and it advises'));
    expect(found).toHaveLength(1);
    return found[0];
  };

  it("an evaluation's note on a custom rule that advises names deploy_rule where it is on and the dashboard where it is off, judged now and read back", async () => {
    for (const [config, where] of [
      [defaultConfig, '(inline or in deploy_rule)'],
      [withOff('deploy_rule'), '(inline, or by redeploying it through the dashboard API)'],
    ] as const) {
      const { client } = await server(config);
      const judged = (await client.callTool({ name: 'evaluate_output', arguments: ADVISES })) as unknown as { structuredContent: { id: string; interpretations?: unknown } };
      expect(severityNote(judged.structuredContent.interpretations), where).toContain(`Give it severity high or critical ${where} to make a failure fail the verdict.`);
      // Read back: the store composes the sentences again, as the server that reads it says them.
      const read = JSON.parse(((await client.readResource({ uri: `iris://evaluations/${judged.structuredContent.id}` })).contents[0] as { text: string }).text) as { interpretations?: unknown };
      expect(severityNote(read.interpretations), where).toContain(where);
    }
  });

  it('the startup warning for a stored rule under the name of a rule Iris ships names delete_rule where it is on and the dashboard where it is off', async () => {
    const rule = { id: 'rule-1a2b', name: 'no_pii' };
    expect(builtInNameKept(rule)).toContain('delete this one (delete_rule with rule_id "rule-1a2b")');
    expect(builtInNameKept(rule, (tool) => tool !== 'delete_rule')).toContain("delete this one (on the dashboard's Custom Rules page)");
    for (const [config, says, not] of [
      [defaultConfig, 'delete_rule with rule_id', "on the dashboard's Custom Rules page"],
      [withOff('delete_rule'), "on the dashboard's Custom Rules page", 'delete_rule'],
    ] as const) {
      const said: string[] = [];
      await server(config, {
        warn: (line) => said.push(line),
        before: (rules) => rules.deploy(LOCAL_TENANT, { name: 'no_pii', evalType: 'safety', definition: { name: 'no_pii', ...DEFINITION } }),
      });
      const warning = said.filter((line) => line.includes('carries the name of a rule Iris ships'));
      expect(warning, says).toHaveLength(1);
      expect(warning[0], says).toContain(says);
      expect(warning[0], says).not.toContain(not);
    }
  });
});

describe('what a model reads names where a change is made, never the request that makes it', () => {
  /**
   * The routes a model may be told about, as the texts write them. Any other route named in what a model reads
   * fails this test until it is classified here, so a route added later cannot pass unseen. None of these can do
   * what a switched-off tool does: deploy, replace, pause or delete a rule, or delete a trace. The person who runs
   * the server finds the routes that do in SECURITY.md.
   */
  const ROUTES_A_MODEL_MAY_READ = new Set([
    // Answers whether the server is up (src/dashboard/routes/health.ts): a read.
    'GET /api/v1/health',
    // Pins or unpins one run as the baseline for comparisons (src/dashboard/routes/runs.ts): no rule, no trace.
    'PATCH /api/v1/runs/:id',
    // Creates a dataset of cases (src/dashboard/routes/datasets.ts): no rule, and no trace is removed.
    'POST /api/v1/datasets',
    // Replays a definition against stored traces (src/dashboard/routes/rules.ts): writes neither the store nor the engine.
    'POST /api/v1/rules/custom/preview',
  ]);
  /**
   * Every route a text names, as "METHOD /path" where a method is written, else the bare path: a path on the
   * dashboard port (/api/v1/..., /v1/...), a rules path without its prefix, or any path after an HTTP method.
   */
  const routesIn = (text: string): string[] =>
    [
      ...text.matchAll(
        /(?:\b(GET|POST|PUT|PATCH|DELETE)\s+)?(\/(?:api\/)?v1\/[\w:/<>{}.-]+|\/rules\/custom[\w:/<>{}.-]*)|\b(GET|POST|PUT|PATCH|DELETE)\s+(\/[^\s"'`),;]+)/g,
      ),
    ].map((m) => {
      const method = m[1] ?? m[3];
      const path = (m[2] ?? m[4]).replace(/[.,:;]+$/, '');
      return method ? `${method} ${path}` : path;
    });
  /** A sentence that names replace: true to say it is refused, not to offer it. */
  const STATES_REFUSAL = /\brefuses\b|\brefused\b|IRIS_INVALID_ARGUMENT|turned off/;
  const AT = '2026-12-22T00:00:00.000Z';
  const stored = (id: string, name: string, definition: unknown, enabled: boolean) => ({
    id,
    name,
    description: '',
    evalType: 'custom',
    severity: 'high',
    definition,
    enabled,
    createdAt: AT,
    updatedAt: AT,
    version: 1,
  });
  /** A deployed rule, an entry this version holds in quarantine, and a paused rule under the name of a rule Iris ships. */
  const RULES_FILE = {
    version: 1,
    rules: [
      stored('rule-d1', 'taken', { name: 'taken', ...DEFINITION }, true),
      stored('rule-q1', 'shape', { name: 'shape', type: 'regex_match', config: { pattern: '(a+)+$' } }, true),
      stored('rule-p1', 'no_pii', { name: 'no_pii', ...DEFINITION }, false),
    ],
  };
  const ADVISES = {
    output: 'TODO: write the summary.',
    custom_rules: [{ name: 'no_stub_text', type: 'regex_no_match', config: { pattern: 'write the summary', flags: 'i' }, severity: 'low' }],
  };
  /** Every string in what a client was given, JSON text opened up, as the model reads it. */
  const stringsIn = (value: unknown, out: string[] = []): string[] => {
    if (typeof value === 'string') {
      const text = value.trim();
      if (text.startsWith('{') || text.startsWith('[')) {
        try {
          return stringsIn(JSON.parse(text) as unknown, out);
        } catch {
          // prose that starts with a bracket
        }
      }
      out.push(value);
    } else if (Array.isArray(value)) for (const v of value) stringsIn(v, out);
    else if (value !== null && typeof value === 'object') for (const v of Object.values(value)) stringsIn(v, out);
    return out;
  };
  const SETTINGS = Array.from({ length: 2 ** DISABLEABLE_TOOLS.length }, (_, bits) => DISABLEABLE_TOOLS.filter((_, i) => bits & (1 << i)));

  it('on each of the eight settings: the tool list, the guide, the instructions, the prompt, an evaluation and each refusal the switch makes name only the routes a model may be told about, and where replace: true is refused it is named only as refused', async () => {
    expect(SETTINGS).toHaveLength(8);
    const seen = new Set<string>();
    for (const off of SETTINGS) {
      const setting = off.length ? `${off.join(', ')} off` : 'every tool on';
      const on = (tool: DisableableTool) => !off.includes(tool);
      const { client } = await server(withOff(...off), { rulesFile: RULES_FILE });
      const read: Array<[string, unknown]> = [
        ['tools/list', await client.listTools()],
        ['instructions', client.getInstructions()],
        ['iris://capabilities', await client.readResource({ uri: 'iris://capabilities' })],
        ['the prompt (output)', await client.getPrompt({ name: 'evaluate-my-agent', arguments: { what: 'output' } })],
        ['the prompt (trace-file)', await client.getPrompt({ name: 'evaluate-my-agent', arguments: { what: 'trace-file' } })],
        ['evaluate_output, a custom rule that advises', await client.callTool({ name: 'evaluate_output', arguments: ADVISES })],
      ];
      const refusals: Array<[string, Envelope]> = [];
      const refused = async (what: string, name: string, args: Record<string, unknown>) =>
        refusals.push([what, envelope(await client.callTool({ name, arguments: args }))]);
      for (const tool of off) {
        const args = tool === 'deploy_rule' ? { name: 'a_free_name', eval_type: 'custom', definition: DEFINITION } : tool === 'delete_rule' ? { rule_id: 'rule-q1' } : { trace_id: '0'.repeat(32) };
        await refused(`a call to ${tool}`, tool, args);
      }
      if (on('deploy_rule')) {
        await refused('deploy_rule, a deployed name', 'deploy_rule', { name: 'taken', eval_type: 'custom', definition: DEFINITION });
        await refused('deploy_rule, a name held in quarantine', 'deploy_rule', { name: 'shape', eval_type: 'custom', definition: DEFINITION });
        if (!on('delete_rule')) {
          await refused('deploy_rule, replace: true on a taken name', 'deploy_rule', { name: 'taken', eval_type: 'custom', definition: DEFINITION, replace: true });
          await refused('deploy_rule, replace: true on a free name', 'deploy_rule', { name: 'a_free_name', eval_type: 'custom', definition: DEFINITION, replace: true });
        }
      }
      if (on('delete_rule')) await refused('delete_rule, turning on a rule under the name of a rule Iris ships', 'delete_rule', { rule_id: 'rule-p1', enabled: true });

      const everything = [...read, ...refusals];
      for (const route of stringsIn(everything).flatMap(routesIn)) seen.add(route);
      for (const [what, value] of everything) {
        expect(
          stringsIn(value)
            .flatMap(routesIn)
            .filter((route) => !ROUTES_A_MODEL_MAY_READ.has(route)),
          `${setting}: ${what}`,
        ).toEqual([]);
      }
      expect(stringsIn(read).length, setting).toBeGreaterThan(100);

      // Where both are on, replace: true is served, and offering it is right.
      if (on('deploy_rule') && on('delete_rule')) continue;
      for (const [what, e] of refusals) expect(e.recovery.join(' '), `${setting}: ${what}`).not.toContain('replace: true');
      const offered = everything.flatMap(([what, value]) =>
        stringsIn(value)
          .flatMap((s) => s.split(/(?<=[.!?])\s+/))
          .filter((sentence) => sentence.includes('replace: true') && !STATES_REFUSAL.test(sentence))
          .map((sentence) => `${what}: ${sentence}`),
      );
      expect(offered, setting).toEqual([]);
    }
    // Each route on the list is named somewhere: the routes are being read, and the list holds none that is gone.
    expect([...ROUTES_A_MODEL_MAY_READ].filter((route) => !seen.has(route))).toEqual([]);
  }, 60_000);
});

describe('the server Iris starts', () => {
  it('logs each tool turned off once, with the setting that did it, and leaves it off the list', async () => {
    const home = scratch('iris-tool-switch-start-');
    writeFileSync(join(home, 'config.json'), JSON.stringify({ tools: { disabled: ['delete_trace'] } }));
    const transport = new StdioClientTransport({
      command: 'npx',
      args: ['tsx', resolve(import.meta.dirname, '../../src/index.ts')],
      env: { ...getDefaultEnvironment(), IRIS_HOME: home, IRIS_DB_PATH: join(home, 'iris.db'), IRIS_LOG_LEVEL: 'info', IRIS_NO_AUTO_LAUNCH: '1', IRIS_DISABLED_TOOLS: 'delete_rule,delete_trace' },
      stderr: 'pipe',
    });
    let log = '';
    transport.stderr?.on('data', (b: Buffer) => (log += b.toString('utf8')));
    const client = new Client({ name: 'tool-switch-start', version: '0.1.0' });
    try {
      await client.connect(transport);
      const names = (await client.listTools()).tools.map((t) => t.name);
      expect(names).not.toContain('delete_rule');
      expect(names).not.toContain('delete_trace');
      expect(names).toContain('deploy_rule');
      const deadline = Date.now() + 30_000;
      while (!log.includes('delete_trace is turned off') && Date.now() < deadline) await new Promise((r) => setTimeout(r, 100));
      const once = (line: string) => log.split(line).length - 1;
      expect(once('delete_rule is turned off by IRIS_DISABLED_TOOLS: it is not on the tool list, and a call to it is refused.'), log).toBe(1);
      expect(once('delete_trace is turned off by tools.disabled and IRIS_DISABLED_TOOLS: it is not on the tool list, and a call to it is refused.'), log).toBe(1);
      expect(log).not.toContain('deploy_rule is turned off');
    } finally {
      await client.close();
    }
  }, 120_000);
});
