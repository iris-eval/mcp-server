/*
 * A JSON Schema with a pattern the sandbox could not probe, its worker not
 * started on a match in five seconds, is not judged: what a run needed it
 * for is reported unchecked, and the next run that needs it compiles it. A
 * schema whose patterns' matches ran for its whole turn is refused, and the
 * refusal is kept. The sandbox's test hook makes its worker wait before it
 * starts each match, the way a thread waits on a host too busy to schedule
 * it.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

/** How many matches reached the sandbox; and, when a row sets it, how long each runs there before it answers. */
const sandbox = vi.hoisted(() => ({ reached: 0, runsMs: undefined as number | undefined }));

vi.mock('../../../src/eval/rules/regex-sandbox.js', async (importOriginal) => {
  const real = await importOriginal<typeof import('../../../src/eval/rules/regex-sandbox.js')>();
  return {
    ...real,
    sandboxedRegexTest: (...args: Parameters<typeof real.sandboxedRegexTest>): ReturnType<typeof real.sandboxedRegexTest> => {
      sandbox.reached += 1;
      if (sandbox.runsMs === undefined) return real.sandboxedRegexTest(...args);
      const until = performance.now() + sandbox.runsMs;
      while (performance.now() < until);
      return { kind: 'match', matched: false, durationMs: sandbox.runsMs, ranMs: sandbox.runsMs };
    },
  };
});

import { __setSandboxStartDelayForTests, shutdownRegexSandbox } from '../../../src/eval/rules/regex-sandbox.js';
import { TimeAllowance } from '../../../src/eval/deadline.js';
import { compileToolSchema, MAX_PATTERNS_PER_SCHEMA, resetSchemaCache, schemaTimeForEvaluation, SCHEMA_COMPILE_BUDGET_MS } from '../../../src/eval/schema-validator.js';
import { validToolArguments } from '../../../src/eval/rules/completeness.js';
import { createCustomRule } from '../../../src/eval/rules/custom.js';

/** Past the five seconds the sandbox waits for its worker to start a match: it gives the match up, and none of it runs. */
const NOT_STARTED_MS = 5_100;

/** A schema with one pattern, which a probe on a quiet host passes in milliseconds. Each test names its own field: what is kept of a schema is kept for the process. */
const schemaWithPattern = (field: string): Record<string, unknown> => ({ type: 'object', required: [field], properties: { [field]: { type: 'string', pattern: '^[a-z]+$' } } });

function whileStartDelayed<T>(ms: number, work: () => T): T {
  __setSandboxStartDelayForTests(ms);
  try {
    return work();
  } finally {
    __setSandboxStartDelayForTests(0);
  }
}

beforeEach(() => {
  resetSchemaCache();
  Object.assign(sandbox, { reached: 0, runsMs: undefined });
});

afterEach(() => {
  __setSandboxStartDelayForTests(0);
  shutdownRegexSandbox();
});

describe('a schema with a pattern the sandbox could not probe', () => {
  it("valid_tool_arguments leaves the tool's calls unchecked while the sandbox runs no match, and checks them after", () => {
    const tools = [{ name: 'find', inputSchema: schemaWithPattern('q') }];
    const run = () => validToolArguments.evaluate({ output: 'done', tools, toolCalls: [{ tool_name: 'find', input: { q: 'x' }, output: 'ok' }] } as never);
    const during = whileStartDelayed(NOT_STARTED_MS, run);
    expect(during).toMatchObject({ skipped: true, skipClass: 'defeated', configInvalid: false });
    expect(during.skipReason).toBe('no call could be checked: find (the time one evaluation may spend on schemas was spent)');
    const after = run();
    expect(after).toMatchObject({ passed: true });
    expect(after.skipped).toBeFalsy();
    expect(after.evidence).toContainEqual(expect.objectContaining({ stat: 'calls_checked', value: 1 }));
  }, 30_000);

  it('a json_schema rule does not judge the output while the sandbox runs no match, and judges it after', () => {
    const rule = createCustomRule({ name: 'shape', type: 'json_schema', config: { schema: schemaWithPattern('name') } });
    const judge = (output: string) => rule.evaluate({ output, schemaTime: schemaTimeForEvaluation() } as never);
    expect(whileStartDelayed(NOT_STARTED_MS, () => judge('{"name":"ada"}'))).toMatchObject({ skipped: true, skipClass: 'defeated', message: 'Output shape not judged' });
    expect(judge('{"name":"ada"}')).toMatchObject({ passed: true, message: 'Output matches the configured JSON Schema' });
    expect(judge('{"name":"Ada 1"}')).toMatchObject({ passed: false, message: 'Output does not match the configured JSON Schema: /name pattern' });
  }, 30_000);
});

describe("a schema whose patterns' matches ran for its whole turn", () => {
  it('is refused, and the refusal is kept: asked again, none of its patterns is probed', () => {
    // Each pattern passes, its twenty matches 2 ms each and 40 ms of the 50 a probe has: the schema's together are 960 ms.
    const patterns = Array.from({ length: MAX_PATTERNS_PER_SCHEMA }, (_, n) => [`p${n}`, { type: 'string', pattern: '^[a-z]+$' }]);
    const schema = { type: 'object', properties: Object.fromEntries(patterns) };
    const refused = { ok: false, reason: `the inputSchema did not compile within ${SCHEMA_COMPILE_BUDGET_MS}ms` };
    sandbox.runsMs = 2;
    // A turn a little short of the longest, which still counts as a whole one.
    expect(compileToolSchema(schema, new TimeAllowance(SCHEMA_COMPILE_BUDGET_MS * 0.93))).toEqual(refused);
    expect(sandbox.reached).toBeGreaterThan(400);

    sandbox.reached = 0;
    sandbox.runsMs = undefined;
    expect(compileToolSchema(schema)).toEqual(refused);
    expect(sandbox.reached).toBe(0);
    // Not yet judged, the same schema compiles where its matches are quick.
    resetSchemaCache();
    expect(compileToolSchema(schema).ok).toBe(true);
  }, 30_000);
});
