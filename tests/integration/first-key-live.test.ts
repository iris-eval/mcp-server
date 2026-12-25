/*
 * The first key on a server that started without one: from the next
 * request on, every surface requires it, and the server never opens again.
 *
 * Through the REAL CLI entry point, on both of its HTTP servers, bound to
 * loopback with no key: the MCP transport (`--transport http`), and the
 * dashboard with its API, OTLP ingest (`POST /v1/traces`) and browser
 * pages. With the server up and answering keyless, config.json is written
 * with one key, as an operator would, and the very next requests are
 * checked:
 *   - without the key: 401 on /mcp, the API and OTLP ingest, and a page
 *     answers 401 with the sign-in form;
 *   - with the key: answered on both ports, and a browser signs in.
 * Then the key is removed again: every request is refused, none is let
 * through without a key. The startup log says when a server starts
 * requiring a key, and names a key shorter than 32 characters.
 *
 * The bind policy is unchanged: a network bind with no key is refused at
 * startup (tests/integration/unauthenticated-bind.test.ts, and below for
 * the factory the CLI passes this live ring to).
 */
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { spawn, type ChildProcess } from 'node:child_process';
import { createServer } from 'node:net';
import { once } from 'node:events';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { sha256Hex } from '../../src/security/keys.js';
import { createLiveKeyRing } from '../../src/security/live-key-ring.js';
import { createHttpTransport } from '../../src/transport/http.js';
import { createDashboardServer } from '../../src/dashboard/server.js';
import { defaultConfig } from '../../src/config/defaults.js';
import type { IStorageAdapter } from '../../src/types/query.js';
import type { IrisConfig } from '../../src/types/config.js';

const repoRoot = resolve(import.meta.dirname, '../..');
const entryPoint = join(repoRoot, 'src', 'index.ts');
const BOOT_MS = 50_000;
const HTML = { accept: 'text/html,application/xhtml+xml' };
const KEY = 'c0ffee5e4d3c2b1a0f9e8d7c6b5a49382716f5e4d3c2b1a0f9e8d7c6b5a49382';

let home: string;
let child: ChildProcess | undefined;
let output = '';

beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), 'iris-first-key-'));
  output = '';
});

afterEach(async () => {
  if (child && child.exitCode === null && child.signalCode === null) {
    child.kill('SIGKILL');
    await once(child, 'exit');
  }
  child = undefined;
  // Windows keeps the SQLite file busy for a moment after the process dies.
  rmSync(home, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
});

async function freePorts(count: number): Promise<number[]> {
  const servers = Array.from({ length: count }, () => createServer());
  for (const s of servers) {
    s.listen(0, '127.0.0.1');
    await once(s, 'listening');
  }
  const ports = servers.map((s) => (s.address() as { port: number }).port);
  for (const s of servers) await new Promise<void>((r) => s.close(() => r()));
  return ports;
}

function start(args: string[], env: Record<string, string> = {}): ChildProcess {
  const proc = spawn(process.execPath, ['--import', 'tsx', entryPoint, ...args], {
    cwd: repoRoot,
    env: { ...process.env, IRIS_HOME: home, IRIS_NO_AUTO_LAUNCH: '1', IRIS_LOG_LEVEL: 'info', IRIS_API_KEY: '', IRIS_API_KEY_FILE: '', IRIS_ALLOW_UNAUTHENTICATED: '', IRIS_TRUST_PROXY: '', ...env },
    stdio: ['pipe', 'pipe', 'pipe'],
    windowsHide: true,
  });
  const collect = (chunk: Buffer) => {
    output += chunk.toString();
  };
  proc.stderr!.on('data', collect);
  proc.stdout!.on('data', collect);
  return proc;
}

/** What the server logged, one message a line: the log is JSON lines, read for their `msg`. */
function logged(): string {
  return output
    .split(/\r?\n/)
    .map((line) => {
      try {
        return String((JSON.parse(line) as { msg?: unknown }).msg ?? line);
      } catch {
        return line;
      }
    })
    .join('\n');
}

function waitForLog(proc: ChildProcess, pattern: RegExp): Promise<void> {
  return new Promise((resolvePromise, rejectPromise) => {
    const timer = setTimeout(() => rejectPromise(new Error(`never logged ${pattern}:\n${output}`)), BOOT_MS);
    const check = () => {
      if (pattern.test(logged())) {
        clearTimeout(timer);
        resolvePromise();
      }
    };
    proc.stderr!.on('data', check);
    proc.stdout!.on('data', check);
    proc.once('exit', (code) => {
      clearTimeout(timer);
      rejectPromise(new Error(`CLI exited early with code ${code}:\n${output}`));
    });
    check();
  });
}

describe('the first key on a running server that started without one', () => {
  it('is required from the next request on every surface, a browser signs in, and removing it never opens the server', async () => {
    const configPath = join(home, 'config.json');
    const [mcpPort, dashPort] = await freePorts(2);
    child = start(['--transport', 'http', '--port', String(mcpPort), '--dashboard', '--dashboard-port', String(dashPort)]);
    await waitForLog(child, /Dashboard available at/);
    const dash = `http://127.0.0.1:${dashPort}`;
    const mcp = `http://127.0.0.1:${mcpPort}`;
    for (let i = 0; i < 100; i++) {
      if ((await fetch(`${dash}/api/v1/health`).catch(() => null))?.ok) break;
      await new Promise((r) => setTimeout(r, 100));
    }

    const auth = (key?: string): Record<string, string> => (key ? { authorization: `Bearer ${key}` } : {});
    const mcpCall = (key?: string) =>
      fetch(`${mcp}/mcp`, { method: 'POST', headers: { 'content-type': 'application/json', ...auth(key) }, body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' }) });
    const api = (key?: string, cookie?: string) => fetch(`${dash}/api/v1/summary`, { headers: { ...auth(key), ...(cookie ? { cookie } : {}) } });
    const otlp = (key?: string) =>
      fetch(`${dash}/v1/traces`, { method: 'POST', headers: { 'content-type': 'application/json', ...auth(key) }, body: JSON.stringify({ resourceSpans: [] }) });
    // Any answer but 401 or 403 means the key layer let the request through to the route.
    const answered = (status: number) => status !== 401 && status !== 403;
    const page = (cookie?: string) => fetch(`${dash}/traces`, { headers: { ...HTML, ...(cookie ? { cookie } : {}) }, redirect: 'manual' });

    // Keyless on loopback: every surface answers without a key. (/mcp with no session answers 400 from the MCP layer.)
    expect((await mcpCall()).status).toBe(400);
    expect((await api()).status).toBe(200);
    expect(answered((await otlp()).status)).toBe(true);
    expect((await page()).status).not.toBe(401);

    // The operator adds the first key. No restart, no signal.
    writeFileSync(configPath, JSON.stringify({ security: { apiKeys: [{ id: 'first', keyHash: sha256Hex(KEY) }] } }));

    // Without it, the very next request on each surface is refused.
    expect((await mcpCall()).status).toBe(401);
    expect((await api()).status).toBe(401);
    expect((await otlp()).status).toBe(401);
    const signInPage = await page();
    expect(signInPage.status).toBe(401);
    expect(await signInPage.text()).toContain('<form');
    // A wrong key is a wrong key.
    expect((await api('not-the-key')).status).toBe(403);
    expect((await mcpCall('not-the-key')).status).toBe(403);

    // With it, both ports answer, and a browser signs in.
    expect((await mcpCall(KEY)).status).toBe(400);
    expect((await api(KEY)).status).toBe(200);
    expect(answered((await otlp(KEY)).status)).toBe(true);
    const signIn = await fetch(`${dash}/traces?key=${KEY}`, { headers: HTML, redirect: 'manual' });
    expect(signIn.status).toBe(302);
    const cookie = (signIn.headers.get('set-cookie') ?? '').split(';')[0];
    expect((await api(undefined, cookie)).status).toBe(200);
    expect((await page(cookie)).status).not.toBe(401);
    expect(logged()).toContain('A key was added to a server that started without one: from this request on, every request needs a key, and a browser signs in.');

    // The key removed again: refused everywhere, with or without it. The server does not open.
    writeFileSync(configPath, JSON.stringify({ security: { apiKeys: [] } }));
    expect((await mcpCall()).status).toBe(401);
    expect((await mcpCall(KEY)).status).toBe(403);
    expect((await api()).status).toBe(401);
    expect((await api(KEY)).status).toBe(403);
    expect((await otlp()).status).toBe(401);
    expect((await api(undefined, cookie)).status).toBe(401);
    expect((await page(cookie)).status).toBe(401);
    expect((await page()).status).toBe(401);
  }, 90_000);

  it('a reload that fails before any key has loaded leaves the server open, and the log says so and why', async () => {
    const configPath = join(home, 'config.json');
    const [mcpPort] = await freePorts(1);
    child = start(['--transport', 'http', '--port', String(mcpPort)]);
    await waitForLog(child, /listening/i);
    const mcpCall = () =>
      fetch(`http://127.0.0.1:${mcpPort}/mcp`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' }) });
    expect((await mcpCall()).status).toBe(400);

    // The operator starts adding a key, and the file does not parse yet.
    writeFileSync(configPath, '{ "security": { "apiKeys": [ ');
    // Still answered without a key (400 is the MCP layer: no session), as before the edit.
    expect((await mcpCall()).status).toBe(400);
    await waitForLog(child, /API keys could not be reloaded/);
    expect(logged()).toMatch(/API keys could not be reloaded: .+\. This server is still open, and no key is required: it started without a key, and no key has loaded since\./);
    expect(logged()).not.toContain('only a key from IRIS_API_KEY or --api-key is accepted');
  }, 90_000);

  it('a key shorter than 32 characters is accepted and named in the startup log, with how to make one', async () => {
    child = start([], { IRIS_API_KEY: 'short-key-2c9d' });
    await waitForLog(child, /API key "primary" is shorter than 32 characters/);
    expect(logged()).toContain('API key "primary" is shorter than 32 characters, short enough to guess. Make one with: openssl rand -hex 32.');
    expect(logged()).not.toContain('refuses a shorter key');
    expect(logged()).toContain('API key authentication enabled: 1 key(s) (primary)');
    // The key itself is never written to the log.
    expect(output).not.toContain('short-key-2c9d');
  }, 90_000);

  it('the bind policy is as it was: a network bind with no key refuses to start, live ring or not', async () => {
    const security = { ...defaultConfig.security };
    const ring = createLiveKeyRing(security, { load: () => security, configPath: join(home, 'config.json') });
    const network: IrisConfig = {
      ...defaultConfig,
      transport: { ...defaultConfig.transport, host: '0.0.0.0', port: 0 },
      dashboard: { ...defaultConfig.dashboard, host: '0.0.0.0', port: 0 },
    };
    const logger = { debug() {}, info() {}, warn() {}, error() {} };
    await expect(createHttpTransport(new McpServer({ name: 'iris-eval-test', version: '0.0.0' }), network, logger, {}, ring)).rejects.toThrow(/without an API key/);
    expect(() => createDashboardServer({} as IStorageAdapter, network, logger, { keyRing: ring })).toThrow(/without an API key/);
  });
});
