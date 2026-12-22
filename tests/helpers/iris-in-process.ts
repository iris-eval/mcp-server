/*
 * One Iris server over a store, in this process: its tools over an in-memory
 * transport and the dashboard's doors over HTTP, all with one engine and one
 * set of deployed rules, as `iris-mcp --dashboard` runs them. And the command
 * line beside it, over the same files.
 */
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import type { Server } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Readable, Writable } from 'node:stream';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { runIngest, type IngestOptions } from '../../src/cli/ingest.js';
import { createCustomRuleStore } from '../../src/custom-rule-store.js';
import { defaultConfig } from '../../src/config/defaults.js';
import { createDashboardServer } from '../../src/dashboard/server.js';
import type { EvalEngine } from '../../src/eval/engine.js';
import { keepInStep } from '../../src/eval/shared-state.js';
import { createIrisServer } from '../../src/server.js';
import type { SqliteAdapter } from '../../src/storage/sqlite-adapter.js';
import type { IrisConfig } from '../../src/types/config.js';
import { LOCAL_TENANT } from '../../src/types/tenant.js';

const quiet = { debug: () => {}, info: () => {}, warn: () => {}, error: () => {} };
const at = '2026-01-01T00:00:00.000Z';

/** A deployed rule as its file holds it. */
export const deployed = (name: string, definition: Record<string, unknown>, { evalType = 'custom', severity = 'high' } = {}): Record<string, unknown> => ({
  id: `rule-${name}`,
  name,
  description: '',
  evalType,
  severity,
  definition: { name, ...definition },
  enabled: true,
  createdAt: at,
  updatedAt: at,
  version: 1,
});

export interface InProcess {
  engine: EvalEngine;
  /** What a tool answers. An error is thrown. */
  call: <T = Record<string, unknown>>(name: string, args: Record<string, unknown>) => Promise<T>;
  /** What a POST to a door of the dashboard's server answers. */
  post: (path: string, body: unknown) => Promise<Record<string, unknown>>;
  /** And a GET. */
  get: <T = Record<string, unknown>>(path: string) => Promise<T>;
  close: () => Promise<void>;
}

/** `home`: a directory of the test's own for its files, which it takes away itself; without one, the server's own, gone when it closes. */
export async function irisInProcess(storage: SqliteAdapter, rules: unknown[] = [], evalConfig: Partial<IrisConfig['eval']> = {}, home?: string): Promise<InProcess> {
  const dir = home ?? mkdtempSync(join(tmpdir(), 'iris-in-process-'));
  const path = join(dir, 'custom-rules.json');
  writeFileSync(path, JSON.stringify({ version: 1, rules }));
  const config: IrisConfig = { ...defaultConfig, eval: { ...defaultConfig.eval, ...evalConfig }, dashboard: { ...defaultConfig.dashboard, port: 0 } };
  const customRuleStore = createCustomRuleStore({ pathFor: () => path, auditPath: join(dir, 'audit.log') });
  const { mcpServer, evalEngine } = createIrisServer(config, storage, customRuleStore, { warn: () => {} });
  keepInStep(evalEngine, customRuleStore, storage, LOCAL_TENANT, 0)();
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  await mcpServer.connect(serverTransport);
  const client = new Client({ name: 'in-process', version: '0.1.0' });
  await client.connect(clientTransport);
  let listening: Promise<Server> | undefined;
  const open = async (): Promise<Server> => {
    const doors = createDashboardServer(storage, config, quiet as never, { evalEngine, customRuleStore }).start();
    await new Promise((r) => doors.once('listening', r));
    return doors;
  };
  const ask = async (pathname: string, init?: RequestInit): Promise<Record<string, unknown>> => {
    const doors = await (listening ??= open());
    const res = await fetch(`http://127.0.0.1:${(doors.address() as { port: number }).port}${pathname}`, init);
    const answer = (await res.json()) as Record<string, unknown>;
    if (!res.ok) throw new Error(`${pathname}: ${res.status} ${JSON.stringify(answer)}`);
    return answer;
  };
  return {
    engine: evalEngine,
    call: async <T>(name: string, args: Record<string, unknown>) => {
      const answer = (await client.callTool({ name, arguments: args }, undefined, { timeout: 300_000 })) as { isError?: boolean; content: Array<{ text?: string }>; structuredContent?: unknown };
      if (answer.isError || answer.structuredContent === undefined) throw new Error(`${name}: ${answer.content[0]?.text}`);
      return answer.structuredContent as T;
    },
    post: (pathname, body) => ask(pathname, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) }),
    get: async <T>(pathname: string) => (await ask(pathname)) as T,
    close: async () => {
      await client.close();
      if (listening !== undefined) {
        const doors = await listening;
        doors.closeAllConnections?.();
        await new Promise((r) => doors.close(r));
      }
      if (home === undefined) rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
    },
  };
}

/**
 * `iris-eval ingest --evaluate` over these traces, in the home a server is
 * run in and under the same settings: a store of its own over the same
 * database file, `iris.db` there, and an engine that reads no labels. The ids
 * of the traces, in order. `stored` is called once each one is.
 */
export async function ingestInProcess(home: string, traces: Array<Record<string, unknown>>, options: Pick<IngestOptions, 'redact'> & { evalConfig?: Record<string, unknown>; stored?: () => void } = {}): Promise<string[]> {
  const { evalConfig = {}, stored, ...rest } = options;
  writeFileSync(join(home, 'config.json'), JSON.stringify({ eval: evalConfig }));
  const written: string[] = [];
  const sink = (to: string[], then?: () => void): Writable => new Writable({ write: (chunk, _encoding, done) => (to.push(String(chunk)), then?.(), done()) });
  const before = process.env.IRIS_HOME;
  process.env.IRIS_HOME = home;
  try {
    const said: string[] = [];
    const code = await runIngest({ cliArgs: { dbPath: join(home, 'iris.db') }, evaluate: true, source: 'cli', stdin: Readable.from(traces.map((t) => `${JSON.stringify(t)}\n`)), stdout: sink(written, stored), stderr: sink(said), ...rest });
    if (code !== 0) throw new Error(said.join(''));
  } finally {
    if (before === undefined) delete process.env.IRIS_HOME;
    else process.env.IRIS_HOME = before;
  }
  return written.join('').trim().split('\n').map((line) => (JSON.parse(line) as { trace_id: string }).trace_id);
}
