/*
 * Every tool description comes from one template: five fixed headings in
 * order, a Returns heading generated from the output schema, a size cap,
 * siblings that are registered tools, and none of the phrases the truth
 * patch removed (era stamps, status numbers, a hosted tier, "calibrated"
 * while the judge measurement is pending).
 *
 * An operator can turn off deploy_rule, delete_rule and delete_trace
 * (src/tools/tool-switch.ts), so each check runs on all eight servers that
 * can make: with every tool, and without each subset of the three. On each,
 * no text an agent reads names a tool the server does not have.
 */
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { SqliteAdapter } from '../../../src/storage/sqlite-adapter.js';
import { createIrisServer } from '../../../src/server.js';
import { defaultConfig } from '../../../src/config/defaults.js';
import { DESCRIPTION_BYTE_CAP, DESCRIPTION_HEADINGS, FENCE_HEADER, describeTool, descriptionBytes } from '../../../src/tools/describe.js';
import { DISABLEABLE_TOOLS, type DisableableTool } from '../../../src/tools/tool-switch.js';
import { z } from 'zod';

const root = resolve(__dirname, '..', '..', '..');
const claims = JSON.parse(readFileSync(resolve(root, '.claims.json'), 'utf8')) as {
  proof?: { judge?: { status?: string } };
  mcpTools: { count: number };
};
const judgeMeasured = claims.proof?.judge?.status === 'measured';

/** Every subset of the tools an operator can turn off: the empty one (the default), then the seven others. */
const SUBSETS: DisableableTool[][] = Array.from({ length: 2 ** DISABLEABLE_TOOLS.length }, (_, bits) =>
  DISABLEABLE_TOOLS.filter((_, i) => bits & (1 << i)),
);

/** A tool name as a word, so delete_rule is not found inside a longer name. */
const named = (text: string, tool: string): boolean => new RegExp(`(?<![A-Za-z0-9_])${tool}(?![A-Za-z0-9_])`).test(text);

describe.each(SUBSETS.map((off) => [off.length === 0 ? 'every tool on' : `${off.join(', ')} turned off`, off] as const))('tool descriptions, %s', (_label, off) => {
  let client: Client;
  let storage: SqliteAdapter;
  let tools: Array<{ name: string; description?: string }>;

  beforeEach(async () => {
    storage = new SqliteAdapter(':memory:');
    await storage.initialize();
    const { mcpServer } = createIrisServer({ ...defaultConfig, tools: { disabled: [...off] } }, storage);
    const [c, s] = InMemoryTransport.createLinkedPair();
    await mcpServer.connect(s);
    client = new Client({ name: 'descriptions', version: '0.1.0' });
    await client.connect(c);
    tools = (await client.listTools()).tools;
  });
  afterEach(async () => {
    await client.close();
    await storage.close();
  });

  it('every registered tool carries the five headings in order', () => {
    // Read from the truthbase, never typed: a literal here passes today and
    // rots at the next tool, which is the exact drift this repo keeps finding.
    // A tool turned off is not registered.
    expect(tools.length).toBe(claims.mcpTools.count - off.length);
    for (const name of off) expect(tools.map((t) => t.name)).not.toContain(name);
    for (const t of tools) {
      const d = t.description ?? '';
      let last = -1;
      for (const h of DESCRIPTION_HEADINGS) {
        const at = d.indexOf(h);
        expect(at, `${t.name} lacks "${h}"`).toBeGreaterThan(last);
        last = at;
      }
    }
  });

  it('none exceeds the size cap', () => {
    // tools/list is paid for in context on every session of the agent being
    // evaluated; the long form of each tool is served in iris://capabilities.
    for (const t of tools) expect(descriptionBytes(t.description ?? ''), t.name).toBeLessThanOrEqual(DESCRIPTION_BYTE_CAP);
  });

  it('none carries an era stamp, a status number, a hosted tier, or an unmeasured "calibrated"', () => {
    for (const t of tools) {
      const d = t.description ?? '';
      expect(d, `${t.name}: era stamp`).not.toMatch(/\bv0\.\d/);
      expect(d, `${t.name}: status number`).not.toMatch(/\b[1-5]\d\d\b/);
      expect(d, `${t.name}: cloud tier`).not.toMatch(/cloud tier/i);
      if (!judgeMeasured) expect(d, `${t.name}: calibrated`).not.toMatch(/\bcalibrated\b/i);
    }
  });

  it('every sibling named is a registered tool, and every tool names at least two', () => {
    const names = new Set(tools.map((t) => t.name));
    for (const t of tools) {
      const d = t.description ?? '';
      const siblings = d.slice(d.indexOf('Siblings.'));
      const named = [...siblings.matchAll(/\b(log|get|delete|evaluate|list|deploy|verify)_[a-z_]+\b/g)].map((m) => m[0]);
      expect(named.length, t.name).toBeGreaterThanOrEqual(2);
      for (const n of named) expect(names.has(n), `${t.name} names ${n}`).toBe(true);
      expect(named, `${t.name} names itself`).not.toContain(t.name);
    }
  });

  it('the Returns heading is generated from the output schema and names every top-level field of the tool\'s own', async () => {
    const { tools: withSchemas } = await client.listTools();
    for (const t of withSchemas) {
      const props = Object.keys((t.outputSchema as { properties?: Record<string, unknown> })?.properties ?? {});
      expect(props.length, t.name).toBeGreaterThan(0);
      const returns = (t.description ?? '').slice((t.description ?? '').indexOf('Returns.'), (t.description ?? '').indexOf('Errors.'));
      const named = new Set(returns.replace(/^Returns\. JSON: /, '').replace(/\.\s*$/, '').split(', '));
      // The fence header is the answer's, whichever tool gave it: in the schema, explained by its own notice in the answer, and in no tool's list.
      for (const p of props) expect(named.has(p), `${t.name}: ${p}`).toBe(p !== FENCE_HEADER);
    }
  });

  it('every tool whose answer can carry fenced text has the fence header in its output schema', async () => {
    const { tools: withSchemas } = await client.listTools();
    const carrying = withSchemas.filter((t) => FENCE_HEADER in ((t.outputSchema as { properties?: Record<string, unknown> })?.properties ?? {})).map((t) => t.name);
    // Every tool that reads a run or a rule back, or writes a sentence about one. delete_trace answers with the id it was given, which its schema holds to 32 hex characters, and a yes or no.
    expect(carrying.sort()).toEqual(withSchemas.map((t) => t.name).filter((n) => n !== 'delete_trace').sort());
  });

  it('tools/list stays inside its context budget', async () => {
    // The whole list is sent to every session of the agent being evaluated.
    // It was 104,567 bytes before the long form moved to iris://capabilities;
    // a new tool or a regrown description has to fit here or say why not.
    // 48,000 until 0.26.0: nine more tools' answers can carry fenced text, and
    // each says so in its advertised schema with the fence header (72 bytes
    // a tool, 648 in all), which took the list from 47,747 bytes to 48,373.
    const bytes = Buffer.byteLength(JSON.stringify(await client.listTools()), 'utf8');
    expect(bytes).toBeLessThanOrEqual(48_500);
  });

  it('iris://capabilities carries the long form of every tool: behaviour, errors, parameters, output fields', async () => {
    const { tools: listed } = await client.listTools();
    const read = await client.readResource({ uri: 'iris://capabilities' });
    const caps = JSON.parse((read.contents[0] as { text: string }).text) as {
      toolGuide: Record<string, { does: string; whenNot: string; errors: string; parameters?: Record<string, string>; returns: Record<string, string> }>;
    };
    for (const t of listed) {
      const g = caps.toolGuide[t.name];
      expect(g, t.name).toBeDefined();
      for (const part of [g.does, g.whenNot, g.errors]) expect(part.length, t.name).toBeGreaterThan(20);
      // Every advertised output field has its meaning in the guide.
      const fields = Object.keys((t.outputSchema as { properties: Record<string, unknown> }).properties);
      expect(Object.keys(g.returns).sort(), t.name).toEqual(fields.sort());
      for (const f of fields) expect(g.returns[f].length, `${t.name}.${f}`).toBeGreaterThan(0);
      // A long-form parameter names a parameter the tool takes.
      const params = Object.keys((t.inputSchema as { properties?: Record<string, unknown> }).properties ?? {});
      for (const p of Object.keys(g.parameters ?? {})) expect(params, `${t.name}: ${p}`).toContain(p.split('.')[0]);
    }
    // The guide is the guide of the tools this server has, no more.
    expect(Object.keys(caps.toolGuide).sort()).toEqual(listed.map((t) => t.name).sort());
  });

  it('no text an agent reads names a tool this server does not have', async () => {
    // tools/list whole: every description, every input schema, every advertised output.
    const list = JSON.stringify(await client.listTools());
    const instructions = client.getInstructions() ?? '';
    const read = await client.readResource({ uri: 'iris://capabilities' });
    const caps = JSON.parse((read.contents[0] as { text: string }).text) as Record<string, unknown> & {
      tools: string[];
      disabledTools: Array<{ name: string; setBy: string[] }>;
    };
    // iris://capabilities names a tool turned off in one place: the list that says it is off.
    const { disabledTools, ...rest } = caps;
    for (const name of off) {
      expect(named(list, name), `tools/list names ${name}`).toBe(false);
      expect(named(instructions, name), `the instructions name ${name}`).toBe(false);
      expect(named(JSON.stringify(rest), name), `iris://capabilities names ${name}`).toBe(false);
    }
    expect(caps.tools.sort()).toEqual(tools.map((t) => t.name).sort());
    expect(disabledTools).toEqual(off.map((name) => ({ name, setBy: ['tools.disabled'] })));
  });

  it('a call to a tool turned off is refused with Iris\'s own envelope, saying the operator turned it off', async () => {
    for (const name of off) {
      const result = (await client.callTool({ name, arguments: {} })) as { isError?: boolean; content: Array<{ type: string; text?: string }> };
      expect(result.isError, name).toBe(true);
      const envelope = JSON.parse(result.content[0].text ?? '') as { error: { code: string; message: string; recovery: string[] } };
      expect(envelope.error.code, name).toBe('IRIS_INVALID_ARGUMENT');
      expect(envelope.error.message, name).toBe(`${name} is not on this server's tool list: its operator turned it off (tools.disabled). Nothing was done.`);
      expect(envelope.error.recovery.join(' '), name).toContain('ask the person who runs this server');
      expect(envelope.error.recovery.join(' '), name).toContain('dashboard');
      expect(result.content[0].text, name).not.toMatch(/not found/i);
    }
  });

});

describe('describeTool', () => {
  it('refuses an undescribed output field and an overlong description', () => {
    const base = { summary: 's', does: 'd', whenNot: 'w', errors: 'e', siblings: { log_trace: 'x', get_traces: 'y' } };
    expect(() => describeTool({ ...base, returns: z.looseObject({ a: z.string() }) })).toThrow(/no description/);
    expect(() => describeTool({ ...base, does: 'x'.repeat(DESCRIPTION_BYTE_CAP), returns: z.looseObject({ a: z.string().describe('a') }) })).toThrow(/the cap is/);
  });
});
