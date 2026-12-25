/**
 * With replace: true, a deploy deletes every rule and every entry in
 * quarantine of its name in its own change: after its checks have passed, and
 * put back, in memory, if the file cannot be written. The write is wrapped
 * here so that it can be made to fail. The name is read as the change's own
 * read of the file has it, whatever this store read before, and the deploy
 * answers what it deleted.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const disk = vi.hoisted(() => ({ full: false }));

vi.mock('../../src/utils/write-atomic.js', async (importOriginal) => {
  const real = await importOriginal<typeof import('../../src/utils/write-atomic.js')>();
  return {
    ...real,
    writeAtomic: (...args: Parameters<typeof real.writeAtomic>) => {
      // As a full disk's error is: its code beside its message, which the store's answer names it by.
      if (disk.full) throw Object.assign(new Error('ENOSPC: no space left on device'), { code: 'ENOSPC' });
      real.writeAtomic(...args);
    },
  };
});

const { createCustomRuleStore, DuplicateRuleNameError } = await import('../../src/custom-rule-store.js');
const { unregisterReplaced } = await import('../../src/tools/deploy-rule.js');
const { EvalEngine } = await import('../../src/eval/engine.js');
const { createCustomRule } = await import('../../src/eval/rules/custom.js');
const { LOCAL_TENANT } = await import('../../src/types/tenant.js');

const at = new Date().toISOString();
const stored = (id: string, pattern: string) => ({ id, name: 'shape', description: '', evalType: 'custom', severity: 'high', definition: { name: 'shape', type: 'regex_match', config: { pattern } }, enabled: true, createdAt: at, updatedAt: at, version: 1 });
const ENFORCED = stored('rule-old', '^old$');
/** Put in quarantine when the file is read: nested quantifiers. */
const QUARANTINED = stored('rule-q1', '(a+)+$');
const deployInput = { name: 'shape', evalType: 'custom' as const, severity: 'high' as const, definition: { name: 'shape', type: 'regex_match' as const, config: { pattern: '^new$' } } };

let dir: string;
let rulesPath: string;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'iris-replaces-'));
  rulesPath = join(dir, 'custom-rules.json');
  writeFileSync(rulesPath, JSON.stringify({ version: 1, rules: [ENFORCED, QUARANTINED] }));
  disk.full = false;
});

afterEach(() => {
  disk.full = false;
  rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
});

describe('what a deploy with replace: true takes the place of', () => {
  it('is deleted with it, in one write', () => {
    const store = createCustomRuleStore({ pathFor: () => rulesPath, auditPath: join(dir, 'audit.log') });
    const rule = store.deploy(LOCAL_TENANT, { ...deployInput, replace: true });
    expect(store.list(LOCAL_TENANT).map((r) => r.id)).toEqual([rule.id]);
    expect(store.quarantined(LOCAL_TENANT)).toEqual([]);
    expect(store.changesSinceStart(LOCAL_TENANT)?.count).toBe(3);
  });

  it('is put back, with the rule not added, when the file cannot be written', () => {
    const store = createCustomRuleStore({ pathFor: () => rulesPath, auditPath: join(dir, 'audit.log') });
    const before = readFileSync(rulesPath, 'utf8');
    disk.full = true;
    expect(() => store.deploy(LOCAL_TENANT, { ...deployInput, replace: true })).toThrow(/ENOSPC/);
    // In memory, as on disk: the rule and the entry in quarantine, in their places, and no new rule.
    expect(store.list(LOCAL_TENANT)).toEqual([ENFORCED]);
    expect(store.quarantined(LOCAL_TENANT)).toEqual([QUARANTINED]);
    expect(readFileSync(rulesPath, 'utf8')).toBe(before);
    expect(store.changesSinceStart(LOCAL_TENANT)).toBeNull();
    // The next write holds them still.
    disk.full = false;
    const rule = store.deploy(LOCAL_TENANT, { ...deployInput, name: 'other', definition: { ...deployInput.definition, name: 'other' } });
    expect((JSON.parse(readFileSync(rulesPath, 'utf8')) as { rules: Array<{ id: string }> }).rules.map((r) => r.id)).toEqual(['rule-old', rule.id, 'rule-q1']);
  });

  it('is answered, each as it was found', () => {
    const store = createCustomRuleStore({ pathFor: () => rulesPath, auditPath: join(dir, 'audit.log') });
    const { rule, replaced } = store.deployReplacing(LOCAL_TENANT, { ...deployInput, replace: true });
    expect(replaced).toEqual([
      { id: 'rule-old', evalType: 'custom', severity: 'high' },
      { id: 'rule-q1', evalType: 'custom', severity: 'high', quarantined: true },
    ]);
    expect(store.list(LOCAL_TENANT).map((r) => r.id)).toEqual([rule.id]);
  });

  it('is not what another process deleted since this store last read the file', () => {
    const store = createCustomRuleStore({ pathFor: () => rulesPath, auditPath: join(dir, 'audit.log') });
    expect(store.list(LOCAL_TENANT).map((r) => r.id)).toEqual(['rule-old']);
    // Another process, on the same file, deletes the enforced rule.
    expect(createCustomRuleStore({ pathFor: () => rulesPath, auditPath: join(dir, 'audit.log') }).delete(LOCAL_TENANT, 'rule-old')).toBe(true);
    const { rule, replaced } = store.deployReplacing(LOCAL_TENANT, { ...deployInput, replace: true });
    expect(replaced).toEqual([{ id: 'rule-q1', evalType: 'custom', severity: 'high', quarantined: true }]);
    expect(store.list(LOCAL_TENANT).map((r) => r.id)).toEqual([rule.id]);
    expect(store.quarantined(LOCAL_TENANT)).toEqual([]);
    // The rule.deploy row records what this deploy deleted, as the answer does.
    const deployRow = readFileSync(join(dir, 'audit.log'), 'utf8')
      .trim()
      .split('\n')
      .map((line) => JSON.parse(line) as { action: string; details: { replaces?: string[] } })
      .find((row) => row.action === 'rule.deploy');
    expect(deployRow?.details.replaces).toEqual(['rule-q1']);
  });

  it('is deleted as a rule, and leaves the engine, where it was in quarantine when last read and the deploy finds it enforced', () => {
    const store = createCustomRuleStore({ pathFor: () => rulesPath, auditPath: join(dir, 'audit.log') });
    expect(store.quarantined(LOCAL_TENANT)).toEqual([QUARANTINED]);
    // The deploy's read finds rule-q1 enforced: another process wrote it again with an ordinary pattern.
    const fixed = { ...QUARANTINED, definition: { ...QUARANTINED.definition, config: { pattern: '^fixed$' } } };
    writeFileSync(rulesPath, JSON.stringify({ version: 1, rules: [ENFORCED, fixed] }));
    const engine = new EvalEngine(0.7);
    for (const r of store.enabledRules(LOCAL_TENANT)) engine.registerRule(r.evalType, createCustomRule(r.definition, r.severity), r.id);
    expect(engine.hasRule('rule-q1')).toBe(true);
    const { rule, replaced } = store.deployReplacing(LOCAL_TENANT, { ...deployInput, replace: true });
    expect(replaced).toEqual([
      { id: 'rule-old', evalType: 'custom', severity: 'high' },
      { id: 'rule-q1', evalType: 'custom', severity: 'high' },
    ]);
    // One rule of the name, in the file and in the engine.
    expect(store.list(LOCAL_TENANT).map((r) => r.id)).toEqual([rule.id]);
    unregisterReplaced(engine, store, LOCAL_TENANT, replaced);
    expect(engine.hasRule('rule-q1')).toBe(false);
    expect(engine.hasRule('rule-old')).toBe(false);
  });

  it('is not an entry in quarantine of another name that shares a replaced rule\'s id', () => {
    // The enforced `shape` and an entry in quarantine named `other` share one id; a replace of `shape` deletes only the rule.
    const OTHER_ENTRY = { ...QUARANTINED, id: 'rule-old', name: 'other', definition: { ...QUARANTINED.definition, name: 'other' } };
    writeFileSync(rulesPath, JSON.stringify({ version: 1, rules: [ENFORCED, OTHER_ENTRY] }));
    const store = createCustomRuleStore({ pathFor: () => rulesPath, auditPath: join(dir, 'audit.log') });
    const { rule, replaced } = store.deployReplacing(LOCAL_TENANT, { ...deployInput, replace: true });
    expect(replaced).toEqual([{ id: 'rule-old', evalType: 'custom', severity: 'high' }]);
    expect(store.list(LOCAL_TENANT).map((r) => r.id)).toEqual([rule.id]);
    expect(store.quarantined(LOCAL_TENANT)).toEqual([OTHER_ENTRY]);
  });

  it('is nothing where the name is free', () => {
    const store = createCustomRuleStore({ pathFor: () => rulesPath, auditPath: join(dir, 'audit.log') });
    const { rule, replaced } = store.deployReplacing(LOCAL_TENANT, { ...deployInput, name: 'other', definition: { ...deployInput.definition, name: 'other' }, replace: true });
    expect(replaced).toEqual([]);
    expect(store.list(LOCAL_TENANT).map((r) => r.id)).toEqual(['rule-old', rule.id]);
    expect(store.quarantined(LOCAL_TENANT)).toEqual([QUARANTINED]);
  });
});

describe('a deploy with replace: false', () => {
  const refusedBy = (store: ReturnType<typeof createCustomRuleStore>, input: Parameters<typeof store.deploy>[1]): { ids: string[]; quarantined: string[] } => {
    try {
      store.deploy(LOCAL_TENANT, input);
    } catch (err) {
      if (!(err instanceof DuplicateRuleNameError)) throw err;
      return { ids: err.existing.map((r) => r.id), quarantined: err.quarantined.map((q) => q.id) };
    }
    throw new Error('it was deployed');
  };

  it('of a taken name is refused before its checks, which would refuse it for the pattern, and names each rule and entry of the name', () => {
    const store = createCustomRuleStore({ pathFor: () => rulesPath, auditPath: join(dir, 'audit.log') });
    const broken = { ...deployInput, definition: { ...deployInput.definition, config: { pattern: '(a+)+$' } }, replace: false };
    expect(refusedBy(store, broken)).toEqual({ ids: ['rule-old'], quarantined: ['rule-q1'] });
  });

  it('of a name only an entry in quarantine has is refused too: a later read that passes the entry would run it', () => {
    writeFileSync(rulesPath, JSON.stringify({ version: 1, rules: [QUARANTINED] }));
    const store = createCustomRuleStore({ pathFor: () => rulesPath, auditPath: join(dir, 'audit.log') });
    expect(refusedBy(store, { ...deployInput, replace: false })).toEqual({ ids: [], quarantined: ['rule-q1'] });
  });

  it('of a name free when this store last read the file, and taken since, is refused, with nothing written', () => {
    writeFileSync(rulesPath, JSON.stringify({ version: 1, rules: [] }));
    const store = createCustomRuleStore({ pathFor: () => rulesPath, auditPath: join(dir, 'audit.log') });
    expect(store.list(LOCAL_TENANT)).toEqual([]);
    const taken = JSON.stringify({ version: 1, rules: [ENFORCED, QUARANTINED] });
    writeFileSync(rulesPath, taken);
    expect(refusedBy(store, { ...deployInput, replace: false })).toEqual({ ids: ['rule-old'], quarantined: ['rule-q1'] });
    expect(readFileSync(rulesPath, 'utf8')).toBe(taken);
    expect(existsSync(join(dir, 'audit.log'))).toBe(false);
  });
});
