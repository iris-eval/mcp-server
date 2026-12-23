/*
 * A json_schema rule's `config.schema` goes through the checks a tool's
 * inputSchema does, and their reasons are kept once for a schema's text. A
 * rule's messages call it the rule's schema, at the deploy and in an
 * evaluation; a tool's call it the inputSchema; whichever was asked first.
 */
import { beforeEach, describe, expect, it } from 'vitest';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { createCustomRuleStore } from '../../../src/custom-rule-store.js';
import { createCustomRule } from '../../../src/eval/rules/custom.js';
import { validToolArguments } from '../../../src/eval/rules/completeness.js';
import { START_WAIT_MS } from '../../../src/eval/start-waits.js';
import { MAX_PATTERN_LENGTH } from '../../../src/eval/rules/regex-budget.js';
import { MAX_PATTERNS_PER_SCHEMA, MAX_TOOL_SCHEMA_BYTES, MAX_TOOL_SCHEMA_NODES, resetSchemaCache, schemaTimeForEvaluation } from '../../../src/eval/schema-validator.js';
import { LOCAL_TENANT } from '../../../src/types/tenant.js';

const nested = (levels: number): unknown => (levels === 0 ? { type: 'string' } : { type: 'object', properties: { a: nested(levels - 1) } });
const withPattern = (pattern: string) => ({ type: 'object', properties: { q: { type: 'string', pattern } } });

/** One schema for each check that refuses one, and how its reason goes on after what it calls the schema. */
const REFUSED: Array<[string, unknown, string]> = [
  ['not an object', ['type'], '{} is not a JSON Schema object'],
  ['too large', { type: 'object', description: 'x'.repeat(MAX_TOOL_SCHEMA_BYTES) }, '{} is '],
  ['too deep', nested(100), '{} nests '],
  ['too many nodes', { type: 'object', enum: Array.from({ length: MAX_TOOL_SCHEMA_NODES }, () => ({})) }, '{} has more than '],
  ['a keyword Iris does not compile', { $id: 'x', type: 'object' }, '{} uses $id'],
  ['another dialect', { $schema: 'https://json-schema.org/draft/2020-12/schema', type: 'object' }, "{}'s $schema is "],
  ['a remote reference', { type: 'object', properties: { q: { $ref: 'https://example.com/q.json' } } }, '{} references "https://example.com/q.json"'],
  ['too many patterns', { type: 'object', properties: Object.fromEntries(Array.from({ length: MAX_PATTERNS_PER_SCHEMA + 1 }, (_, n) => [`p${n}`, { type: 'string', pattern: `^${n}$` }])) }, '{} carries '],
  ['a pattern too long', withPattern('a'.repeat(MAX_PATTERN_LENGTH + 1)), 'a pattern in {} is '],
  ['a pattern that is no regex', withPattern('['), 'a pattern in {} does not compile: ['],
  ['an exponential pattern', withPattern('(a+)+$'), 'a pattern in {} is exponential by star height: (a+)+$'],
  ['an exponential pattern that has the words in it', withPattern('the inputSchema(a+)+$'), 'a pattern in {} is exponential by star height: the inputSchema(a+)+$'],
  ['a superlinear pattern', withPattern('a*a*a*a*a*b'), 'a pattern in {} showed superlinear backtracking: a*a*a*a*a*b'],
  ['one ajv refuses', { type: 'object', required: 'q' }, '{} did not compile: '],
  ['one marked $async', { $async: true, type: 'object' }, '{} is marked $async'],
];

const asATools = (schema: unknown, schemaTime = schemaTimeForEvaluation()): string => {
  const answer = validToolArguments.evaluate({ output: 'done', tools: [{ name: 'find', inputSchema: schema }], toolCalls: [{ tool_name: 'find', input: { q: 'x' }, output: 'ok' }], schemaTime } as never);
  return `${answer.message} ${answer.skipReason ?? ''}`;
};
const asARules = (schema: unknown, schemaTime = schemaTimeForEvaluation()): string => {
  const answer = createCustomRule({ name: 'shape', type: 'json_schema', config: { schema } }).evaluate({ output: '{"q":"x"}', schemaTime } as never);
  return `${answer.message} ${answer.skipReason ?? ''}`;
};
const atItsDeploy = (schema: unknown): string => {
  const path = join(tmpdir(), 'iris-rule-schema-named-never-written.json');
  const store = createCustomRuleStore({ pathFor: () => path, auditPath: `${path}.log` });
  try {
    store.deploy(LOCAL_TENANT, { name: 'shape', evalType: 'custom', severity: 'high', definition: { name: 'shape', type: 'json_schema', config: { schema } } });
  } catch (err) {
    return (JSON.parse((err as Error).message) as Array<{ message: string }>).map((issue) => issue.message).join(' ');
  }
  throw new Error('it was deployed');
};

beforeEach(() => {
  resetSchemaCache();
});

describe('a schema refused, as a rule’s own and as a tool’s', () => {
  it.each(REFUSED)('%s: each is told of its own', (_, schema, reason) => {
    const ofTheRule = reason.replace('{}', "the rule's schema");
    const ofTheTool = reason.replace('{}', 'the inputSchema');
    expect(atItsDeploy(schema)).toContain(`config.schema was not compiled: ${ofTheRule}`);
    // From what the deploy left kept, a tool's; and from what that left, the rule's in an evaluation.
    expect(asATools(schema)).toContain(ofTheTool);
    expect(asARules(schema)).toContain(`config.schema was not compiled: ${ofTheRule}`);
    // Asked first for a tool.
    resetSchemaCache();
    expect(asATools(schema)).toContain(ofTheTool);
    expect(asARules(schema)).toContain(ofTheRule);
  }, 30_000);

  it('a pattern not probed, on a host too busy to start its match: the rule names its schema', () => {
    const schema = withPattern('^[a-z]+$');
    const time = schemaTimeForEvaluation();
    time.startWaits.waited(START_WAIT_MS);
    expect(asARules(schema, time)).toContain("the output could not be checked: a pattern in the rule's schema was not probed: the host was too busy to start a match");
    expect(asATools(schema, time)).toContain('a pattern in the inputSchema was not probed: the host was too busy to start a match');
  });
});
