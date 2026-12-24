/*
 * The audit log records a rule change as made only once the rules file holds
 * it (custom-rule-store.ts, commit).
 *
 * The rows were written first. A rules file that could not be written then
 * left rows for a deploy, a replace, a delete or a toggle that was not made,
 * and nothing in the log said it was not.
 *
 * Each change here is made while one write fails in turn: the rules file's
 * (at the rename that makes it the file), the audit log's open (a path no
 * file can be made at), the audit rows' after the file (part of them written,
 * then ENOSPC), and, for the store, the rows' and the file's put-back both.
 * After each, the rows written since the change began, replayed onto what the
 * file held before it, must give what the file holds now. The store is
 * checked on its own, and through the MCP tools and the dashboard's routes.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Server } from 'node:http';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { AuditWriteError, createCustomRuleStore, type CustomRuleStore } from '../../src/custom-rule-store.js';
import { readAuditLog } from '../../src/audit-log-reader.js';
import { createIrisServer } from '../../src/server.js';
import { createDashboardServer } from '../../src/dashboard/server.js';
import { EvalEngine } from '../../src/eval/engine.js';
import { ruleContentHash } from '../../src/eval/rules/custom.js';
import { defaultConfig } from '../../src/config/defaults.js';
import { SqliteAdapter } from '../../src/storage/sqlite-adapter.js';
import { errorEnvelopeSchema } from '../../src/tools/respond.js';
import { LOCAL_TENANT } from '../../src/types/tenant.js';
import type { IrisConfig } from '../../src/types/config.js';
import type { CustomRuleDefinition } from '../../src/types/eval.js';
import { textOf, type ToolResult } from '../helpers/mcp-results.js';

/** The writes made to fail, and what was renamed onto what. Reset before each test. */
const fault = vi.hoisted(() => ({
  /** A rename onto this path fails with ENOSPC once `renamesLeft` more have gone through. */
  renameOnto: undefined as string | undefined,
  renamesLeft: 0,
  /** An unlink of this path fails. */
  unlinkOf: undefined as string | undefined,
  /** Writes to a handle open on this path take `bytes` and say so, as a disk does when it fills, then fail with ENOSPC. */
  writesTo: undefined as { path: string; bytes: number } | undefined,
  handles: new Set<number>(),
  renamedOnto: [] as string[],
}));

vi.mock('node:fs', async (importOriginal) => {
  const fs = await importOriginal<typeof import('node:fs')>();
  const enospc = (syscall: string, path: string): Error => Object.assign(new Error(`ENOSPC: no space left on device, ${syscall} '${path}'`), { code: 'ENOSPC', errno: -28, syscall, path });
  return {
    ...fs,
    renameSync: (from: import('node:fs').PathLike, to: import('node:fs').PathLike): void => {
      fault.renamedOnto.push(String(to));
      if (fault.renameOnto !== undefined && String(to) === fault.renameOnto) {
        if (fault.renamesLeft > 0) fault.renamesLeft -= 1;
        else throw enospc('rename', String(to));
      }
      fs.renameSync(from, to);
    },
    unlinkSync: (path: import('node:fs').PathLike): void => {
      if (fault.unlinkOf !== undefined && String(path) === fault.unlinkOf) throw enospc('unlink', String(path));
      fs.unlinkSync(path);
    },
    openSync: (...args: Parameters<typeof fs.openSync>): number => {
      const fd = fs.openSync(...args);
      if (fault.writesTo !== undefined && String(args[0]) === fault.writesTo.path) fault.handles.add(fd);
      return fd;
    },
    writeSync: (fd: number, data: string | NodeJS.ArrayBufferView, ...rest: unknown[]): number => {
      if (fault.writesTo !== undefined && fault.handles.has(fd)) {
        const offset = typeof rest[0] === 'number' && typeof data !== 'string' ? rest[0] : 0;
        const length = typeof rest[1] === 'number' && typeof data !== 'string' ? rest[1] : undefined;
        const whole = typeof data === 'string' ? Buffer.from(data, 'utf-8') : Buffer.from(data.buffer, data.byteOffset, data.byteLength);
        const asked = whole.subarray(offset, length === undefined ? undefined : offset + length);
        const part = asked.subarray(0, fault.writesTo.bytes);
        fault.writesTo.bytes -= part.length;
        if (part.length === 0) throw enospc('write', fault.writesTo.path);
        return fs.writeSync(fd, part);
      }
      return (fs.writeSync as (...a: unknown[]) => number)(fd, data, ...rest);
    },
    closeSync: (fd: number): void => {
      fault.handles.delete(fd);
      fs.closeSync(fd);
    },
  };
});

const at = '2026-12-01T00:00:00.000Z';
/** An entry this version puts in quarantine on sight (nested quantifiers), with an id and a name. */
const QUARANTINED = {
  id: 'rule-q1',
  name: 'shape',
  description: '',
  evalType: 'custom',
  severity: 'high',
  definition: { name: 'shape', type: 'regex_match', config: { pattern: '(a+)+$' } },
  enabled: true,
  createdAt: at,
  updatedAt: at,
  version: 1,
};
const definition = (name: string, pattern = 'Acme'): CustomRuleDefinition => ({ name, type: 'regex_no_match', config: { pattern } });
const input = (name: string, pattern?: string) => ({ name, evalType: 'custom' as const, severity: 'high' as const, definition: definition(name, pattern) });

let dir: string;
let rulesPath: string;
let auditPath: string;
/** A path no file can be made at: its parent is a regular file. */
let unwritable: string;
/** The deployed rule a replace, a delete or a toggle is sent for. */
let storedId: string;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'iris-audit-follows-'));
  rulesPath = join(dir, 'custom-rules.json');
  auditPath = join(dir, 'audit.log');
  writeFileSync(join(dir, 'a-file'), 'not a directory');
  unwritable = join(dir, 'a-file', 'audit.log');
  writeFileSync(rulesPath, JSON.stringify({ version: 1, rules: [QUARANTINED] }));
  storedId = createCustomRuleStore({ pathFor: () => rulesPath, auditPath }).deploy(LOCAL_TENANT, input('stored')).id;
  Object.assign(fault, { renameOnto: undefined, renamesLeft: 0, unlinkOf: undefined, writesTo: undefined, renamedOnto: [] });
  fault.handles.clear();
});

afterEach(() => {
  Object.assign(fault, { renameOnto: undefined, unlinkOf: undefined, writesTo: undefined });
  rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
});

/** What the rules file holds: each entry's id, the hash of what it is, and whether it is on. */
function heldByFile(): Map<string, string> {
  const held = new Map<string, string>();
  if (!existsSync(rulesPath)) return held;
  const file = JSON.parse(readFileSync(rulesPath, 'utf-8')) as { rules: Array<{ id: string; definition: unknown; severity: string; enabled?: boolean }> };
  for (const r of file.rules) held.set(r.id, `${ruleContentHash(r.definition as CustomRuleDefinition, r.severity as 'high')}:${r.enabled !== false}`);
  return held;
}

/** What the store holds, read through it, in the same terms: its deployed rules and its entries in quarantine. */
function heldByStore(store: CustomRuleStore): Map<string, string> {
  const held = new Map<string, string>();
  const entries = [...store.list(LOCAL_TENANT), ...(store.quarantined(LOCAL_TENANT) as Array<{ id: string; definition: unknown; severity: string; enabled?: boolean }>)];
  for (const r of entries) held.set(r.id, `${ruleContentHash(r.definition as CustomRuleDefinition, r.severity as 'high')}:${r.enabled !== false}`);
  return held;
}

type Row = { action: string; ruleId?: string; details?: { contentSha256?: string; enabled?: boolean } };

/** The audit log as it is before a change: its bytes, and what the file holds. */
function before(): { log: string; file: string; held: Map<string, string> } {
  return { log: readFileSync(auditPath, 'utf-8'), file: readFileSync(rulesPath, 'utf-8'), held: heldByFile() };
}

/** The rows written since `then`, and any line among them that is not a whole row. */
function rowsSince(then: { log: string }): { rows: Row[]; torn: string[] } {
  const now = existsSync(auditPath) ? readFileSync(auditPath, 'utf-8') : '';
  expect(now.startsWith(then.log), 'the audit log only grows').toBe(true);
  const rows: Row[] = [];
  const torn: string[] = [];
  for (const line of now.slice(then.log.length).split('\n').filter((l) => l !== '')) {
    try {
      rows.push(JSON.parse(line) as Row);
    } catch {
      torn.push(line);
    }
  }
  return { rows, torn };
}

/** What the log says the file holds: the rows replayed onto what it held before. */
function replayed(held: Map<string, string>, rows: Row[]): Map<string, string> {
  const out = new Map(held);
  for (const row of rows) {
    if (row.ruleId === undefined) continue;
    if (row.action === 'rule.deploy') out.set(row.ruleId, `${row.details?.contentSha256}:true`);
    else if (row.action === 'rule.toggle') out.set(row.ruleId, `${row.details?.contentSha256}:${row.details?.enabled}`);
    else if (row.action === 'rule.delete') out.delete(row.ruleId);
  }
  return out;
}

/** The log matches the file: its rows since `then`, replayed onto what the file held then, are what it holds now, with no part of a row. */
function expectLogMatchesFile(then: { log: string; held: Map<string, string> }): Row[] {
  const { rows, torn } = rowsSince(then);
  expect(torn).toEqual([]);
  expect(replayed(then.held, rows)).toEqual(heldByFile());
  return rows;
}

/** Each failure, set up for one change. */
const FAULTS = {
  'the rules file cannot be written': () => {
    fault.renameOnto = rulesPath;
  },
  'the audit log cannot be opened': () => {
    // The store under test is given `unwritable` for its log (logFor).
  },
  'the audit rows cannot be written after the file': () => {
    fault.writesTo = { path: auditPath, bytes: 10 };
  },
} as const;
type Fault = keyof typeof FAULTS;
const logFor = (f: Fault | 'none'): string => (f === 'the audit log cannot be opened' ? unwritable : auditPath);

/** Every change the store makes, as the store is called for it. */
const CHANGES: Record<string, (store: CustomRuleStore) => unknown> = {
  deploy: (s) => s.deploy(LOCAL_TENANT, input('fresh')),
  'deploy in place of a deployed rule': (s) => s.deployReplacing(LOCAL_TENANT, { ...input('stored', 'Other'), replace: true }),
  'deploy in place of an entry in quarantine': (s) => s.deployReplacing(LOCAL_TENANT, { ...input('shape', '^shape$'), replace: true }),
  delete: (s) => s.delete(LOCAL_TENANT, storedId),
  'delete of an entry in quarantine': (s) => s.delete(LOCAL_TENANT, QUARANTINED.id),
  toggle: (s) => s.setEnabled(LOCAL_TENANT, storedId, false),
};

describe('the store: the log records a change only once the file holds it', () => {
  for (const [change, make] of Object.entries(CHANGES)) {
    it(`${change}, with every write working: rows for exactly what the file now holds`, () => {
      const then = before();
      make(createCustomRuleStore({ pathFor: () => rulesPath, auditPath }));
      expect(expectLogMatchesFile(then).length).toBeGreaterThan(0);
      expect(heldByFile()).not.toEqual(then.held);
    });

    for (const [name, arrange] of Object.entries(FAULTS) as Array<[Fault, () => void]>) {
      it(`${change}, when ${name}: refused, with no row and the file as it was`, () => {
        const then = before();
        const store = createCustomRuleStore({ pathFor: () => rulesPath, auditPath: logFor(name) });
        store.list(LOCAL_TENANT);
        fault.renamedOnto.length = 0;
        arrange();
        expect(() => make(store)).toThrow(name === 'the rules file cannot be written' ? /ENOSPC/ : AuditWriteError);
        fault.writesTo = undefined;
        fault.renameOnto = undefined;
        expect(readFileSync(rulesPath, 'utf-8')).toBe(then.file);
        expect(readFileSync(auditPath, 'utf-8')).toBe(then.log);
        expect(expectLogMatchesFile(then)).toEqual([]);
        // What the store answers with before its next change is the file, not the change it refused.
        expect(heldByStore(store)).toEqual(then.held);
        // The log is opened before the file is touched: one that cannot be opened leaves the file unwritten.
        if (name === 'the audit log cannot be opened') expect(fault.renamedOnto.filter((p) => p === rulesPath)).toEqual([]);
        // What the store holds is the file: once the write works again, the same change through it is made and recorded.
        if (name !== 'the audit log cannot be opened') {
          const again = before();
          make(store);
          expect(expectLogMatchesFile(again).length).toBeGreaterThan(0);
          expect(heldByFile()).not.toEqual(again.held);
        }
      });
    }

    it(`${change}, when the rows cannot be written and the file cannot be put back: the error says the change stands with no row`, () => {
      const then = before();
      const store = createCustomRuleStore({ pathFor: () => rulesPath, auditPath });
      store.list(LOCAL_TENANT);
      fault.writesTo = { path: auditPath, bytes: 0 };
      // The change's own rename goes through; the put-back's does not.
      fault.renameOnto = rulesPath;
      fault.renamesLeft = 1;
      let thrown: unknown;
      try {
        make(store);
      } catch (err) {
        thrown = err;
      }
      fault.writesTo = undefined;
      fault.renameOnto = undefined;
      expect(thrown).toBeInstanceOf(AuditWriteError);
      expect((thrown as AuditWriteError).changeStands).toBe(true);
      expect((thrown as Error).message).toMatch(/The change is in the rules file and has no audit entry/);
      expect(readFileSync(auditPath, 'utf-8')).toBe(then.log);
      expect(heldByFile()).not.toEqual(then.held);
      expect(heldByStore(store)).toEqual(heldByFile());
    });
  }

  it("a log a stopped write left mid-line: the next change's rows are on a line of their own, and read back", () => {
    writeFileSync(auditPath, `${readFileSync(auditPath, 'utf-8')}{"ts":"2026-12`);
    const then = before();
    const fresh = createCustomRuleStore({ pathFor: () => rulesPath, auditPath }).deploy(LOCAL_TENANT, input('fresh'));
    expect(expectLogMatchesFile(then).map((row) => row.action)).toEqual(['rule.deploy']);
    expect(readAuditLog({ limit: 10, filePath: auditPath }).entries[0]).toMatchObject({ action: 'rule.deploy', ruleId: fresh.id, ruleName: 'fresh' });
  });

  it('a first deploy into a home with no rules file, when the rows cannot be written: no rules file is left', () => {
    rmSync(rulesPath);
    const log = readFileSync(auditPath, 'utf-8');
    const store = createCustomRuleStore({ pathFor: () => rulesPath, auditPath });
    fault.writesTo = { path: auditPath, bytes: 10 };
    expect(() => store.deploy(LOCAL_TENANT, input('first'))).toThrow(AuditWriteError);
    fault.writesTo = undefined;
    expect(existsSync(rulesPath)).toBe(false);
    expect(readFileSync(auditPath, 'utf-8')).toBe(log);
    expect(store.list(LOCAL_TENANT)).toEqual([]);
  });

  it('a first deploy into a home with no rules file, when the rows cannot be written and the file cannot be removed: the change stands, and says so', () => {
    rmSync(rulesPath);
    const store = createCustomRuleStore({ pathFor: () => rulesPath, auditPath });
    fault.writesTo = { path: auditPath, bytes: 10 };
    fault.unlinkOf = rulesPath;
    expect(() => store.deploy(LOCAL_TENANT, input('first'))).toThrow(/The change is in the rules file and has no audit entry/);
    fault.writesTo = undefined;
    fault.unlinkOf = undefined;
    expect(existsSync(rulesPath)).toBe(true);
  });
});

/** The error envelope of a refused tool call. */
function refusal(r: ToolResult) {
  expect(r.isError).toBe(true);
  const parsed = errorEnvelopeSchema.safeParse(JSON.parse(textOf(r)));
  expect(parsed.success, textOf(r)).toBe(true);
  return parsed.success ? parsed.data.error : (undefined as never);
}

const DEPLOY_ARGS = (name: string, replace?: boolean) => ({ name, eval_type: 'custom', severity: 'high', definition: { type: 'regex_no_match', config: { pattern: 'Other' } }, ...(replace ? { replace } : {}) });

describe('over the MCP tools: the log records a change only once the file holds it', () => {
  const CALLS: Record<string, () => { name: string; arguments: Record<string, unknown> }> = {
    deploy_rule: () => ({ name: 'deploy_rule', arguments: DEPLOY_ARGS('fresh') }),
    'deploy_rule with replace': () => ({ name: 'deploy_rule', arguments: DEPLOY_ARGS('stored', true) }),
    delete_rule: () => ({ name: 'delete_rule', arguments: { rule_id: storedId } }),
    'delete_rule with enabled': () => ({ name: 'delete_rule', arguments: { rule_id: storedId, enabled: false } }),
  };

  async function connect(log: string): Promise<{ client: Client; close: () => Promise<void> }> {
    const storage = new SqliteAdapter(':memory:');
    await storage.initialize();
    const { mcpServer } = createIrisServer(defaultConfig, storage, createCustomRuleStore({ pathFor: () => rulesPath, auditPath: log }));
    const [c, s] = InMemoryTransport.createLinkedPair();
    await mcpServer.connect(s);
    const client = new Client({ name: 'audit-follows', version: '0.1.0' });
    await client.connect(c);
    return {
      client,
      close: async () => {
        await client.close();
        await storage.close();
      },
    };
  }

  for (const [door, call] of Object.entries(CALLS)) {
    for (const [name, arrange] of Object.entries(FAULTS) as Array<[Fault, () => void]>) {
      it(`${door}, when ${name}: refused, with no row and the file as it was`, async () => {
        const { client, close } = await connect(logFor(name));
        try {
          const then = before();
          arrange();
          const error = refusal(await client.callTool(call()));
          fault.writesTo = undefined;
          fault.renameOnto = undefined;
          if (name !== 'the rules file cannot be written') {
            expect(error.code).toBe('IRIS_STORAGE_ERROR');
            expect(error.recovery.join(' ')).toMatch(/^Nothing was changed\./);
          }
          expect(readFileSync(rulesPath, 'utf-8')).toBe(then.file);
          expect(expectLogMatchesFile(then)).toEqual([]);
        } finally {
          await close();
        }
      });
    }
  }

  it('deploy_rule, when the rows cannot be written and the file cannot be put back: the recovery says the change stands', async () => {
    const { client, close } = await connect(auditPath);
    try {
      fault.writesTo = { path: auditPath, bytes: 0 };
      fault.renameOnto = rulesPath;
      fault.renamesLeft = 1;
      const error = refusal(await client.callTool(CALLS.deploy_rule()));
      fault.writesTo = undefined;
      fault.renameOnto = undefined;
      expect(error.code).toBe('IRIS_STORAGE_ERROR');
      expect(error.recovery.join(' ')).toMatch(/^The change is in the rules file and has no audit entry/);
    } finally {
      await close();
    }
  });
});

describe("over the dashboard's routes: the log records a change only once the file holds it", () => {
  const REQUESTS: Record<string, () => { path: string; init: RequestInit }> = {
    POST: () => ({ path: '', init: { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ name: 'fresh', evalType: 'custom', severity: 'high', definition: { type: 'regex_no_match', config: { pattern: 'Other' } } }) } }),
    'POST with replace': () => ({ path: '', init: { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ name: 'stored', evalType: 'custom', severity: 'high', replace: true, definition: { type: 'regex_no_match', config: { pattern: 'Other' } } }) } }),
    PATCH: () => ({ path: `/${storedId}`, init: { method: 'PATCH', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ enabled: false }) } }),
    DELETE: () => ({ path: `/${storedId}`, init: { method: 'DELETE' } }),
  };

  async function serve(log: string): Promise<{ base: string; close: () => Promise<void> }> {
    const storage = new SqliteAdapter(':memory:');
    await storage.initialize();
    const config: IrisConfig = { ...defaultConfig, dashboard: { ...defaultConfig.dashboard, host: '127.0.0.1', port: 0 } };
    const engine = new EvalEngine(config.eval.defaultThreshold, config.eval.ruleThresholds, config.eval);
    const quiet = { debug: () => {}, info: () => {}, warn: () => {}, error: () => {} };
    const server: Server = createDashboardServer(storage, config, quiet, { evalEngine: engine, customRuleStore: createCustomRuleStore({ pathFor: () => rulesPath, auditPath: log }) }).start();
    await new Promise((r) => server.once('listening', r));
    return {
      base: `http://127.0.0.1:${(server.address() as { port: number }).port}/api/v1/rules/custom`,
      close: async () => {
        await new Promise((r) => server.close(r));
        await storage.close();
      },
    };
  }

  for (const [door, request] of Object.entries(REQUESTS)) {
    for (const [name, arrange] of Object.entries(FAULTS) as Array<[Fault, () => void]>) {
      it(`${door}, when ${name}: refused, with no row and the file as it was`, async () => {
        const { base, close } = await serve(logFor(name));
        try {
          const then = before();
          const { path, init } = request();
          arrange();
          const r = await fetch(`${base}${path}`, init);
          fault.writesTo = undefined;
          fault.renameOnto = undefined;
          if (name === 'the rules file cannot be written') {
            expect(r.status).toBe(500);
          } else {
            expect(r.status).toBe(503);
            expect(await r.json()).toEqual({ error: 'The audit log could not be written, so the change was refused. Nothing was changed. The server log names the file and the cause.', code: 'IRIS_STORAGE_ERROR' });
          }
          expect(readFileSync(rulesPath, 'utf-8')).toBe(then.file);
          expect(expectLogMatchesFile(then)).toEqual([]);
        } finally {
          await close();
        }
      });
    }
  }

  it('POST, when the rows cannot be written and the file cannot be put back: the body says the change stands', async () => {
    const { base, close } = await serve(auditPath);
    try {
      const { init } = REQUESTS.POST();
      fault.writesTo = { path: auditPath, bytes: 0 };
      fault.renameOnto = rulesPath;
      fault.renamesLeft = 1;
      const r = await fetch(base, init);
      fault.writesTo = undefined;
      fault.renameOnto = undefined;
      expect(r.status).toBe(503);
      expect(((await r.json()) as { error: string }).error).toMatch(/the change is in the rules file and has no audit entry/);
    } finally {
      await close();
    }
  });
});
