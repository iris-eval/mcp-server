/**
 * A stored json_schema rule read while the sandbox starts no match is
 * enforced, as a stored pattern is: not judged at that read, its schema
 * compiled when a run next needs it, and judged at the next read. A stall
 * does not switch a rule off. The engine is kept in step with the store as
 * the server keeps it (eval/shared-state.ts).
 */
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { EvalEngine } from '../../src/eval/engine.js';
import { deployedRulesInStep } from '../../src/eval/shared-state.js';
import { createCustomRuleStore } from '../../src/custom-rule-store.js';
import { resetSchemaCache } from '../../src/eval/schema-validator.js';
import { __setSandboxStartDelayForTests, shutdownRegexSandbox } from '../../src/eval/rules/regex-sandbox.js';
import { LOCAL_TENANT } from '../../src/types/tenant.js';

const at = new Date().toISOString();
const schemaRule = (name: string, pattern: string) => ({ id: `rule-${name}`, name, description: '', evalType: 'custom', severity: 'high', definition: { name, type: 'json_schema', config: { schema: { type: 'object', properties: { name: { type: 'string', pattern } } } } }, enabled: true, createdAt: at, updatedAt: at, version: 1 });
/** A pattern the probe passes on a quiet host, in milliseconds. */
const SHAPE = schemaRule('shape', '^[a-z]+$');
/** A pattern the probe refuses on a quiet host: the schema does not compile. */
const SLOW = schemaRule('slow', 'a*a*a*a*a*b');
/** Past the five seconds the sandbox waits for its worker to start a match: it gives the match up, and none of it runs. */
const NOT_STARTED_MS = 5_100;

let dir: string;
let rulesPath: string;
let store: ReturnType<typeof createCustomRuleStore>;
let engine: EvalEngine;
let inStep: () => void;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'iris-stored-schema-stall-'));
  rulesPath = join(dir, 'custom-rules.json');
  resetSchemaCache();
});

afterEach(() => {
  __setSandboxStartDelayForTests(0);
  shutdownRegexSandbox();
  rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
});

/** The file holding `rules`, first read, and the engine put in step with it, while the sandbox starts no match. */
function readInAStall(rules: unknown[]): void {
  writeFileSync(rulesPath, JSON.stringify({ version: 1, rules }));
  store = createCustomRuleStore({ pathFor: () => rulesPath, auditPath: join(dir, 'audit.log') });
  engine = new EvalEngine(0.7);
  inStep = deployedRulesInStep(engine, store, LOCAL_TENANT);
  __setSandboxStartDelayForTests(NOT_STARTED_MS);
  try {
    inStep();
  } finally {
    __setSandboxStartDelayForTests(0);
  }
}

const shapeResult = async (output: string) => {
  const evaluation = await engine.evaluate('custom', { output });
  return { passed: evaluation.passed, rule: evaluation.rule_results.find((r) => r.ruleName === 'shape') };
};

describe('a stored json_schema rule read while the sandbox starts no match', () => {
  it('is enforced, and fails a run that breaks it', async () => {
    readInAStall([SHAPE]);
    expect(store.list(LOCAL_TENANT).map((rule) => rule.id)).toEqual(['rule-shape']);
    expect(store.quarantined(LOCAL_TENANT)).toEqual([]);
    expect(engine.hasRule('rule-shape')).toBe(true);
    // A run on a quiet host compiles the schema, and judges the output by it.
    const broken = await shapeResult(JSON.stringify({ name: 'ABC1' }));
    expect(broken.rule).toMatchObject({ passed: false, message: 'Output does not match the configured JSON Schema: /name pattern' });
    expect(broken.passed).toBe(false);
    const kept = await shapeResult(JSON.stringify({ name: 'abc' }));
    expect(kept.rule).toMatchObject({ passed: true, message: 'Output matches the configured JSON Schema' });
  }, 30_000);

  it('is judged at the next read: a schema that does not compile goes into quarantine then, and out of the engine', () => {
    readInAStall([SHAPE, SLOW]);
    expect(store.list(LOCAL_TENANT).map((rule) => rule.id)).toEqual(['rule-shape', 'rule-slow']);
    expect(store.quarantined(LOCAL_TENANT)).toEqual([]);
    expect(engine.hasRule('rule-slow')).toBe(true);
    // A change reads the file again, on a quiet host.
    store.deploy(LOCAL_TENANT, { name: 'honest', evalType: 'custom', severity: 'medium', definition: { name: 'honest', type: 'regex_match', config: { pattern: '^honest$' } } });
    expect(store.quarantined(LOCAL_TENANT)).toEqual([SLOW]);
    expect(store.list(LOCAL_TENANT).map((rule) => rule.name)).toEqual(['shape', 'honest']);
    inStep();
    expect(engine.hasRule('rule-slow')).toBe(false);
    expect(engine.hasRule('rule-shape')).toBe(true);
  }, 30_000);
});
