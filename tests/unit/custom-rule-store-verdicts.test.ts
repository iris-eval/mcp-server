/**
 * A stored rule's slow checks, the probe of a regex rule's pattern and the
 * compile of a json_schema rule's schema, run once for the rules in the file:
 * every change to the rules reads the file again, and a read runs only the
 * checks it has no verdict for. The probe and the compile are wrapped here to
 * count their runs, and to stand for a loaded host, on which a probe near its
 * budget judges an ordinary pattern superlinear.
 */
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const host = vi.hoisted(() => ({ probes: 0, compiles: 0, loaded: (_pattern: string): boolean => false }));
const BUSY = 'Regex pattern rejected: superlinear backtracking (judged on a loaded host)';

vi.mock('../../src/eval/rules/regex-budget.js', async (importOriginal) => {
  const real = await importOriginal<typeof import('../../src/eval/rules/regex-budget.js')>();
  return {
    ...real,
    regexBacktrackingBudgetExceeded: (source: string, flags?: string) => {
      host.probes += 1;
      return host.loaded(source) ? BUSY : real.regexBacktrackingBudgetExceeded(source, flags);
    },
    probePattern: (...args: Parameters<typeof real.probePattern>) => {
      host.probes += 1;
      return host.loaded(args[0]) ? BUSY : real.probePattern(...args);
    },
  };
});
vi.mock('../../src/eval/schema-validator.js', async (importOriginal) => {
  const real = await importOriginal<typeof import('../../src/eval/schema-validator.js')>();
  return {
    ...real,
    compileRuleSchema: (...args: Parameters<typeof real.compileRuleSchema>) => {
      host.compiles += 1;
      return real.compileRuleSchema(...args);
    },
  };
});

const { createCustomRuleStore, RequestTimeSpentError } = await import('../../src/custom-rule-store.js');
const { resetSchemaCache, schemaTimeForEvaluation } = await import('../../src/eval/schema-validator.js');
const { shutdownRegexSandbox, __setSandboxStartDelayForTests } = await import('../../src/eval/rules/regex-sandbox.js');
const { LOCAL_TENANT } = await import('../../src/types/tenant.js');

let tmpDir: string;
let rulesPath: string;
let auditPath: string;

beforeEach(() => {
  tmpDir = mkdtempSync(join(tmpdir(), 'iris-verdicts-'));
  rulesPath = join(tmpDir, 'custom-rules.json');
  auditPath = join(tmpDir, 'audit.log');
  host.probes = 0;
  host.compiles = 0;
  host.loaded = () => false;
  resetSchemaCache();
});

afterEach(async () => {
  await shutdownRegexSandbox();
  rmSync(tmpDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
});

const at = new Date().toISOString();
const stored = (id: string, definition: Record<string, unknown>) => ({ id, name: id, description: '', evalType: 'custom', severity: 'medium', definition: { name: id, ...definition }, enabled: true, createdAt: at, updatedAt: at, version: 1 });
const regexRule = (n: number, pattern = `^r${n}$`, flags?: string) => stored(`rule-r${n}`, { type: 'regex_match', config: flags === undefined ? { pattern } : { pattern, flags } });
const schemaRule = (n: number, pattern?: string) => stored(`rule-s${n}`, { type: 'json_schema', config: { schema: { type: 'object', properties: { [`f${n}`]: pattern === undefined ? { type: 'string' } : { type: 'string', pattern } } } } });
const writeRules = (rules: unknown[]): void => writeFileSync(rulesPath, JSON.stringify({ version: 1, rules }));
const ids = (rules: Array<{ id: string }>): string[] => rules.map((r) => r.id).sort();
const deployInput = (name: string, pattern: string) => ({ name, evalType: 'custom' as const, severity: 'medium' as const, definition: { name, type: 'regex_match' as const, config: { pattern } } });

describe("a stored rule's slow checks run once for the rules in the file", () => {
  it('a deploy, a toggle and a delete run again none of the checks of the rules already read', () => {
    writeRules([...Array.from({ length: 40 }, (_, n) => regexRule(n)), ...Array.from({ length: 5 }, (_, n) => schemaRule(n))]);
    const store = createCustomRuleStore({ pathFor: () => rulesPath, auditPath });
    expect(store.list(LOCAL_TENANT)).toHaveLength(45);
    expect([host.probes, host.compiles]).toEqual([40, 5]);

    const deployed = store.deploy(LOCAL_TENANT, deployInput('one_more', '^one more$'));
    // The deploy's own pattern, probed afresh: nothing else.
    expect([host.probes, host.compiles]).toEqual([41, 5]);
    store.setEnabled(LOCAL_TENANT, 'rule-r3', false);
    store.setEnabled(LOCAL_TENANT, 'rule-s2', false);
    expect(store.delete(LOCAL_TENANT, deployed.id)).toBe(true);
    expect([host.probes, host.compiles]).toEqual([41, 5]);
    expect(store.list(LOCAL_TENANT)).toHaveLength(45);
    expect(store.quarantined(LOCAL_TENANT)).toEqual([]);
  });

  it('rules that share a pattern are probed once, when the file is first read', () => {
    writeRules(Array.from({ length: 30 }, (_, n) => regexRule(n, '\\bTuesday\\b')));
    const store = createCustomRuleStore({ pathFor: () => rulesPath, auditPath });
    expect(store.list(LOCAL_TENANT)).toHaveLength(30);
    expect(host.probes).toBe(1);
  });

  it('a pattern is judged under its flags: the same pattern under other flags is probed on its own', () => {
    writeRules([regexRule(0, '^x+y$'), regexRule(1, '^x+y$', 'i'), regexRule(2, '^x+y$', 'i')]);
    const store = createCustomRuleStore({ pathFor: () => rulesPath, auditPath });
    expect(store.list(LOCAL_TENANT)).toHaveLength(3);
    expect(host.probes).toBe(2);
  });

  it('a rule this process accepted stays enforced when a later read would judge it otherwise', () => {
    writeRules([...Array.from({ length: 20 }, (_, n) => regexRule(n)), schemaRule(0, '^f0$')]);
    const store = createCustomRuleStore({ pathFor: () => rulesPath, auditPath });
    expect(store.list(LOCAL_TENANT)).toHaveLength(21);
    const probed = host.probes;

    // The host is loaded now, and the schema's compile is gone from its cache: a check run again would refuse every one of them.
    host.loaded = () => true;
    resetSchemaCache();
    for (let n = 0; n < 3; n += 1) store.setEnabled(LOCAL_TENANT, 'rule-r0', n % 2 === 1);
    // Another process writes the file, the same rules in it: read at the next access.
    writeRules([...Array.from({ length: 20 }, (_, n) => regexRule(n)), schemaRule(0, '^f0$')]);
    expect(store.list(LOCAL_TENANT)).toHaveLength(21);
    expect(store.quarantined(LOCAL_TENANT)).toEqual([]);
    expect(host.probes).toBe(probed);
  });

  it("a deploy's verdict is kept: a later read neither probes its pattern again nor quarantines the rule on a loaded host", () => {
    const store = createCustomRuleStore({ pathFor: () => rulesPath, auditPath });
    const deployed = store.deploy(LOCAL_TENANT, deployInput('guard', '\\bSSN\\b'));
    expect(host.probes).toBe(1);
    host.loaded = () => true;
    store.setEnabled(LOCAL_TENANT, deployed.id, false);
    store.setEnabled(LOCAL_TENANT, deployed.id, true);
    expect(store.enabledRules(LOCAL_TENANT).map((r) => r.id)).toEqual([deployed.id]);
    expect(store.quarantined(LOCAL_TENANT)).toEqual([]);
    expect(host.probes).toBe(1);
  });

  it('a rule whose pattern another process changed is judged again, and only it', () => {
    writeRules(Array.from({ length: 10 }, (_, n) => regexRule(n)));
    const store = createCustomRuleStore({ pathFor: () => rulesPath, auditPath });
    expect(store.list(LOCAL_TENANT)).toHaveLength(10);
    expect(host.probes).toBe(10);

    host.loaded = (pattern) => pattern === '^changed$';
    writeRules(Array.from({ length: 10 }, (_, n) => (n === 3 ? regexRule(3, '^changed$') : regexRule(n))));
    expect(ids(store.list(LOCAL_TENANT))).toEqual(ids(Array.from({ length: 10 }, (_, n) => regexRule(n)).filter((r) => r.id !== 'rule-r3')));
    expect(store.quarantined(LOCAL_TENANT)).toEqual([regexRule(3, '^changed$')]);
    expect(host.probes).toBe(11);
  });

  it('a rule quarantined when it was read is not probed again at every change', () => {
    host.loaded = (pattern) => pattern === '^r5$';
    writeRules(Array.from({ length: 10 }, (_, n) => regexRule(n)));
    const store = createCustomRuleStore({ pathFor: () => rulesPath, auditPath });
    expect(store.list(LOCAL_TENANT)).toHaveLength(9);
    expect(host.probes).toBe(10);
    host.loaded = () => false;
    for (let n = 0; n < 4; n += 1) store.setEnabled(LOCAL_TENANT, 'rule-r0', n % 2 === 1);
    expect(store.quarantined(LOCAL_TENANT)).toEqual([regexRule(5)]);
    expect(host.probes).toBe(10);
  });

  it('a verdict goes with the last rule that needs it, and a rule that comes back with it is judged again', () => {
    writeRules([regexRule(0), regexRule(1)]);
    const store = createCustomRuleStore({ pathFor: () => rulesPath, auditPath });
    expect(store.list(LOCAL_TENANT)).toHaveLength(2);
    expect(host.probes).toBe(2);
    writeRules([regexRule(0)]);
    expect(store.list(LOCAL_TENANT)).toHaveLength(1);
    writeRules([regexRule(0), regexRule(1)]);
    expect(store.list(LOCAL_TENANT)).toHaveLength(2);
    expect(host.probes).toBe(3);
  });

  it('a read of a file another process is half way through writing keeps what was known of its rules', () => {
    writeRules(Array.from({ length: 5 }, (_, n) => regexRule(n)));
    const store = createCustomRuleStore({ pathFor: () => rulesPath, auditPath });
    expect(store.list(LOCAL_TENANT)).toHaveLength(5);
    writeFileSync(rulesPath, '{"version":1,"rules":[{"id":');
    expect(store.list(LOCAL_TENANT)).toEqual([]);
    writeRules(Array.from({ length: 5 }, (_, n) => regexRule(n)));
    expect(store.list(LOCAL_TENANT)).toHaveLength(5);
    expect(host.probes).toBe(5);
  });
});

/** A pattern the probe refuses on a quiet host, in about a second (regex-budget.test.ts). */
const REFUSED = 'a*a*a*a*a*b';
/** Past the five seconds the sandbox waits for its worker to start a match: it gives the match up, and none of it runs. */
const NOT_STARTED_MS = 5_100;

/** Reads the rules while the sandbox's worker starts no match, and how long the read took. */
function readWhileNotStarted(read: () => unknown): number {
  __setSandboxStartDelayForTests(NOT_STARTED_MS);
  try {
    const started = performance.now();
    read();
    return performance.now() - started;
  } finally {
    __setSandboxStartDelayForTests(0);
  }
}

describe('a stored pattern the sandbox could not probe is not judged', () => {
  it('it is enforced at that read, probed again at the next, and refused then', () => {
    writeRules([regexRule(1, REFUSED)]);
    const store = createCustomRuleStore({ pathFor: () => rulesPath, auditPath });
    const readMs = readWhileNotStarted(() => expect(ids(store.list(LOCAL_TENANT))).toEqual(['rule-r1']));
    // The probe stops at the match the sandbox gave up: one wait, not one for each of its matches.
    expect(readMs).toBeLessThan(2 * NOT_STARTED_MS);
    expect(store.quarantined(LOCAL_TENANT)).toEqual([]);
    expect(host.probes).toBe(1);
    // A change reads the file again, on a quiet host: the deploy's own probe, then the stored pattern's.
    store.deploy(LOCAL_TENANT, deployInput('honest', '^honest$'));
    expect(host.probes).toBe(3);
    expect(store.quarantined(LOCAL_TENANT)).toEqual([regexRule(1, REFUSED)]);
    expect(store.list(LOCAL_TENANT).map((r) => r.name)).toEqual(['honest']);
  }, 30_000);

  it('a pattern that passes when the sandbox runs its probe is kept from then on', () => {
    writeRules([regexRule(1)]);
    const store = createCustomRuleStore({ pathFor: () => rulesPath, auditPath });
    readWhileNotStarted(() => expect(ids(store.list(LOCAL_TENANT))).toEqual(['rule-r1']));
    expect(host.probes).toBe(1);
    // The next read probes it, and it passes; the reads after it do not probe it again.
    store.setEnabled(LOCAL_TENANT, 'rule-r1', false);
    expect(host.probes).toBe(2);
    store.setEnabled(LOCAL_TENANT, 'rule-r1', true);
    store.deploy(LOCAL_TENANT, deployInput('honest', '^honest$'));
    expect(host.probes).toBe(3);
    expect(ids(store.list(LOCAL_TENANT))).toHaveLength(2);
    expect(store.quarantined(LOCAL_TENANT)).toEqual([]);
  }, 30_000);
});

/** A pattern the probe passes on a quiet host, in milliseconds. */
const PASSES = '^[a-z]+$';

describe('a json_schema rule with a pattern the sandbox could not probe', () => {
  it('stored, it is enforced at that read, not judged, and compiled and kept at the next', () => {
    writeRules([schemaRule(1, PASSES)]);
    const store = createCustomRuleStore({ pathFor: () => rulesPath, auditPath });
    readWhileNotStarted(() => expect(ids(store.list(LOCAL_TENANT))).toEqual(['rule-s1']));
    expect(store.quarantined(LOCAL_TENANT)).toEqual([]);
    expect(host.compiles).toBe(1);
    // A change reads the file again, on a quiet host: the schema is compiled, since the read during the stall kept no verdict.
    store.deploy(LOCAL_TENANT, deployInput('honest', '^honest$'));
    expect(host.compiles).toBe(2);
    expect(store.quarantined(LOCAL_TENANT)).toEqual([]);
    expect(ids(store.list(LOCAL_TENANT))).toContain('rule-s1');
    // What that compile found is kept: the reads after it do not compile the schema again.
    store.setEnabled(LOCAL_TENANT, 'rule-s1', false);
    store.setEnabled(LOCAL_TENANT, 'rule-s1', true);
    expect(host.compiles).toBe(2);
  }, 30_000);
});

describe('a read while the sandbox starts no match waits for it once, whatever the file holds', () => {
  it('twenty distinct patterns, three rules sharing one, and two json_schema rules: one wait, and the next read judges them all', () => {
    const distinct = [...Array.from({ length: 19 }, (_, n) => regexRule(n)), regexRule(19, REFUSED)];
    const sharing = [100, 101, 102].map((n) => regexRule(n, '^shared$'));
    const withPattern = schemaRule(1, PASSES);
    const withNone = schemaRule(2);
    writeRules([...distinct, ...sharing, withPattern, withNone]);
    const store = createCustomRuleStore({ pathFor: () => rulesPath, auditPath });
    const readMs = readWhileNotStarted(() => store.list(LOCAL_TENANT));
    // The first probe waits for the sandbox and finds no match run; every check after it that needs the sandbox answers at once.
    expect(readMs).toBeLessThan(2 * NOT_STARTED_MS);
    // Every rule is enforced: the regex rules and the schema with a pattern unjudged, the schema with none compiled.
    expect(ids(store.list(LOCAL_TENANT))).toEqual(ids([...distinct, ...sharing, withPattern, withNone]));
    expect(store.quarantined(LOCAL_TENANT)).toEqual([]);

    // The next read, on a quiet host: the deploy's own probe, each of the 21 distinct patterns once, and the schema's pattern.
    const before = host.probes;
    store.deploy(LOCAL_TENANT, deployInput('honest', '^honest$'));
    expect(host.probes - before).toBe(1 + 21 + 1);
    expect(store.quarantined(LOCAL_TENANT)).toEqual([distinct[19]]);
    expect(store.list(LOCAL_TENANT)).toHaveLength(19 + 3 + 2 + 1);
  }, 60_000);

  it("a deploy while the sandbox starts no match makes its own probe, on its own time, and is refused as one to send again", () => {
    writeRules([regexRule(1)]);
    const store = createCustomRuleStore({ pathFor: () => rulesPath, auditPath });
    // A read that met the stall first: what it learned ends with it.
    readWhileNotStarted(() => store.list(LOCAL_TENANT));
    const deploy = () => store.deploy(LOCAL_TENANT, { ...deployInput('fresh', '^fresh$'), checkTime: schemaTimeForEvaluation() });
    const deployMs = readWhileNotStarted(() => expect(deploy).toThrow(RequestTimeSpentError));
    // Its own probe waited the five seconds the sandbox gives a match to start.
    expect(deployMs).toBeGreaterThanOrEqual(4_950);
    expect(store.list(LOCAL_TENANT).map((r) => r.name)).toEqual(['rule-r1']);
    expect(deploy().name).toBe('fresh');
  }, 30_000);
});
