import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { TOOL_NAMES } from '../src/tools/index.js';
import { logTraceInputShape, toolCallSchema } from '../src/tools/log-trace.js';

/*
 * The API reference must cover what the server actually registers.
 *
 * `docs/api-reference.md` is the page a reader opens to find out what Iris
 * can do, and nothing checked that it kept up. Three tools and four routes
 * shipped in 0.12.0 before anyone noticed it had not moved — and a reference
 * missing a tool is worse than a reference with none, because the omission
 * reads as "that does not exist" rather than as "look elsewhere".
 *
 * The existing docs-contract test runs the other direction: it catches prose
 * naming a tool, flag or route that does NOT exist. This is the direction it
 * cannot check — a real thing the prose never mentions.
 */

const root = resolve(__dirname, '..');
const reference = readFileSync(resolve(root, 'docs', 'api-reference.md'), 'utf8');

/*
 * Routes documented by hand rather than enumerated from the router: the
 * mounted stack does not carry a reliable path string for every layer, and a
 * test that silently matched nothing would be worse than a short list. Adding
 * a route means adding it here, which is the prompt to document it.
 */
const ROUTES_THAT_MUST_BE_DOCUMENTED = [
  'POST /api/v1/traces',
  'GET /api/v1/traces',
  'GET /api/v1/traces/export',
  'GET /api/v1/evaluations',
  'GET /api/v1/evaluations/export',
  'GET /api/v1/summary',
  'GET /api/v1/capabilities',
  'GET /api/v1/health',
  'GET /api/v1/runs',
  'GET /api/v1/runs/:id',
  'GET /api/v1/cases/:key',
  'POST /api/v1/compare',
  'GET /api/v1/eval-stats/drift',
];

describe('the API reference covers what ships', () => {
  it('the log_trace parameter table names every argument the tool accepts', () => {
    // The table lacked tools, run and case_key for two releases: a heading
    // check cannot see a missing row. Read the shape, not a list.
    const start = reference.indexOf('### log_trace');
    const end = reference.indexOf('\n### ', start + 1);
    const section = reference.slice(start, end === -1 ? undefined : end);
    const missing = Object.keys(logTraceInputShape).filter((key) => !section.includes(`| \`${key}\` |`));
    expect(missing).toEqual([]);
  });

  it('the ToolCall table names every field a tool call is accepted with, and says that any other is refused', () => {
    // Four fields were accepted and not listed from 0.11.0 on, one of which decides whether a rule judges the run.
    const start = reference.indexOf('**ToolCall**');
    const section = reference.slice(start, reference.indexOf('**ToolDescriptor**', start));
    const fields = Object.keys(toolCallSchema.shape);
    expect(fields.length).toBeGreaterThan(5);
    expect(fields.filter((key) => !section.includes(`| \`${key}\` |`))).toEqual([]);
    expect([...section.matchAll(/^\| `([a-z_]+)` \|/gm)].map((m) => m[1]).sort()).toEqual([...fields].sort());
    expect(section).toContain('Any other key is refused by name.');
    expect(toolCallSchema.safeParse({ tool_name: 'search', err: 'timed out' }).success).toBe(false);
  });

  it.each([...TOOL_NAMES])('documents the tool %s under its own heading', (name) => {
    expect(reference, `docs/api-reference.md has no "### ${name}" section`).toContain(`### ${name}`);
  });

  it.each(ROUTES_THAT_MUST_BE_DOCUMENTED)('documents the route %s', (route) => {
    expect(reference, `docs/api-reference.md does not document ${route}`).toContain(`### ${route}`);
  });

  it('documents no tool the server does not register', () => {
    /*
     * Scoped to the "MCP Tools" section. Snake_case headings elsewhere in
     * this file are custom RULE TYPES (regex_match, json_schema, …), which
     * are a different vocabulary — reading them as tools would make this
     * test fail on correct documentation, which is how a guard gets deleted
     * rather than fixed.
     */
    const start = reference.indexOf('## MCP Tools');
    expect(start, 'the reference no longer has an "MCP Tools" section').toBeGreaterThan(-1);
    const after = reference.indexOf(String.fromCharCode(10) + "## ", start + 1);
    const section = reference.slice(start, after === -1 ? undefined : after);

    const documented = [...section.matchAll(/^### ([a-z][a-z0-9_]*)$/gm)].map((m) => m[1]);
    expect(documented.length, 'no tool headings found — the extractor stopped matching').toBeGreaterThanOrEqual(TOOL_NAMES.length);
    const registered = new Set<string>(TOOL_NAMES);
    for (const name of documented) {
      // A heading here that no tool registers is a rename left behind.
      expect(registered.has(name), `docs/api-reference.md documents "${name}", which no tool registers`).toBe(true);
    }
  });
});
