/*
 * What a deploy refused before its checks were made is told to do. On a host
 * too busy to start the pattern matcher: that, and to deploy it again, with
 * nothing said of a request's time, which was not spent. Where the time was
 * spent: to send it in a request of its own. Nothing in the rule was found at
 * fault either way. The sandbox is stood in for, so that it can be busy, or
 * slow, at once.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { StartWaits } from '../../../src/eval/start-waits.js';

/** How the sandbox answers, in place of a match. */
const sandbox = vi.hoisted(() => ({ answers: 'match' as 'match' | 'host too busy' | 'slow' }));

vi.mock('../../../src/eval/rules/regex-sandbox.js', async (importOriginal) => {
  const real = await importOriginal<typeof import('../../../src/eval/rules/regex-sandbox.js')>();
  const { START_WAIT_MS } = await import('../../../src/eval/start-waits.js');
  return {
    ...real,
    regexSandboxRunning: () => true,
    sandboxedRegexTest: (_pattern: string, _flags: string, _input: string, _budgetMs: number, waits?: StartWaits) => {
      if (sandbox.answers === 'host too busy') {
        waits?.waited(START_WAIT_MS);
        return { kind: 'not_started' };
      }
      // Slow: 47 ms for the twenty matches of a pattern's probe, which may take 50; a schema of the most patterns takes more than its turn of a second.
      const ms = sandbox.answers === 'slow' ? 47 / 20 : 0.01;
      const until = performance.now() + ms;
      while (performance.now() < until);
      return { kind: 'match', matched: false, durationMs: ms, ranMs: ms };
    },
  };
});

const { createCustomRuleStore } = await import('../../../src/custom-rule-store.js');
const { MAX_PATTERNS_PER_SCHEMA, resetSchemaCache, RUN_CHECKING_BUDGET_MS, schemaTimeForRequest } = await import('../../../src/eval/schema-validator.js');
const { toIrisError } = await import('../../../src/tools/errors.js');
const { LOCAL_TENANT } = await import('../../../src/types/tenant.js');

const withPatterns = (count: number) => ({ type: 'json_schema' as const, config: { schema: { type: 'object', properties: Object.fromEntries(Array.from({ length: count }, (_, n) => [`p${n}`, { type: 'string', pattern: `^honest${n}$` }])) } } });
const RULES = [
  ['a pattern', { type: 'regex_match' as const, config: { pattern: '^honest$' } }],
  ['a schema with a pattern', withPatterns(1)],
] as const;
const BUSY = ['The host was too busy to start the pattern matcher. Deploy it again.', 'Nothing in the rule was found at fault, and nothing was deployed.'];

let dir: string;
let store: ReturnType<typeof createCustomRuleStore>;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'iris-busy-host-'));
  store = createCustomRuleStore({ pathFor: () => join(dir, 'custom-rules.json'), auditPath: join(dir, 'audit.log') });
  sandbox.answers = 'match';
  resetSchemaCache();
});

afterEach(() => {
  rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
});

function refused(definition: (typeof RULES)[number][1], checkTime?: ReturnType<typeof schemaTimeForRequest>) {
  try {
    store.deploy(LOCAL_TENANT, { name: 'honest', evalType: 'custom', severity: 'high', definition: { name: 'honest', ...definition }, checkTime });
  } catch (err) {
    const { envelope } = toIrisError(err);
    expect(envelope).toMatchObject({ code: 'IRIS_REQUEST_TIME_SPENT', retryable: true });
    expect(store.list(LOCAL_TENANT)).toEqual([]);
    return envelope;
  }
  throw new Error('it was deployed');
}

describe.each(RULES)('a deploy of %s', (_, definition) => {
  it.each([
    ['with no request time, as over stdio', () => undefined],
    ['with its request’s time, none of it spent', schemaTimeForRequest],
  ])('%s, on a host too busy, is told that and to deploy it again', (__, checkTime) => {
    sandbox.answers = 'host too busy';
    const envelope = refused(definition, checkTime());
    expect(envelope.message).toContain('the host was too busy to start checking a pattern. Deploy it again.');
    expect(envelope.recovery).toEqual(BUSY);
    expect(`${envelope.message} ${envelope.recovery.join(' ')}`).not.toMatch(/request|spent/);
    // And what it is told to do works, once the host is quiet.
    sandbox.answers = 'match';
    expect(store.deploy(LOCAL_TENANT, { name: 'honest', evalType: 'custom', severity: 'high', definition: { name: 'honest', ...definition } }).name).toBe('honest');
  });

  it('whose request’s time was spent is told to send it in a request of its own', () => {
    const spent = schemaTimeForRequest();
    // One deploy's first milliseconds are its own, whatever its request has spent.
    spent.charge(RUN_CHECKING_BUDGET_MS + 1_000);
    const envelope = refused(definition, spent);
    expect(envelope.message).toContain('Deploy it again in a request of its own.');
    expect(envelope.recovery[0]).toContain('Send this deploy again in a request of its own.');
    expect(envelope.recovery).not.toContain(BUSY[0]);
  });
});

it('with no request time, a schema whose own patterns take the time is refused for that, and no host is said to have been busy', () => {
  sandbox.answers = 'slow';
  let refusal: unknown;
  try {
    store.deploy(LOCAL_TENANT, { name: 'honest', evalType: 'custom', severity: 'high', definition: { name: 'honest', ...withPatterns(MAX_PATTERNS_PER_SCHEMA) } });
  } catch (err) {
    refusal = err;
  }
  const { envelope } = toIrisError(refusal);
  expect(envelope).toMatchObject({ code: 'IRIS_INVALID_RULE_CONFIG', retryable: false });
  expect(envelope.message).toContain("config.schema was not compiled: the rule's schema did not compile within 1000ms");
}, 30_000);
