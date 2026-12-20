/*
 * `iris-eval --demo` / `--demo-clear` — through the REAL CLI entry point.
 *
 * These tests spawn src/index.ts the way a user runs it, so they cover the
 * flag parsing, the demo-vs-real isolation, and the served dashboard in one
 * pass. Every spawned process gets its own scratch IRIS_HOME (the same
 * isolation contract as the stdio transport test) and IRIS_NO_AUTO_LAUNCH=1
 * so CI never opens a browser.
 *
 * The forged-Host request uses node:http, not fetch: Host is a forbidden
 * header name, so fetch silently drops the override and the guard would
 * pass for the wrong reason (see http-transport.test.ts).
 */
import { describe, it, expect, beforeEach, afterEach, beforeAll, afterAll } from 'vitest';
import { spawn, type ChildProcess } from 'node:child_process';
import { request as httpRequest } from 'node:http';
import { createServer } from 'node:net';
import { mkdtempSync, rmSync, existsSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';

const repoRoot = resolve(import.meta.dirname, '../..');
const entryPoint = join(repoRoot, 'src', 'index.ts');

let home: string;
let child: ChildProcess | undefined;

beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), 'iris-demo-cli-test-'));
});

afterEach(async () => {
  if (child && child.exitCode === null) {
    child.kill();
    await new Promise((r) => child!.once('exit', r));
  }
  child = undefined;
  rmSync(home, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
});

function spawnCli(args: string[]): ChildProcess {
  // node --import tsx runs the TypeScript entry directly, matching how the
  // rest of the integration suite boots the server from source.
  const proc = spawn(process.execPath, ['--import', 'tsx', entryPoint, ...args], {
    cwd: repoRoot,
    env: { ...process.env, IRIS_HOME: home, IRIS_NO_AUTO_LAUNCH: '1' },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  child = proc;
  return proc;
}

function collectUntilExit(proc: ChildProcess): Promise<{ code: number | null; stderr: string }> {
  return new Promise((resolvePromise, rejectPromise) => {
    let stderr = '';
    proc.stderr!.on('data', (chunk: Buffer) => {
      stderr += chunk.toString();
    });
    proc.on('error', rejectPromise);
    proc.on('exit', (code) => resolvePromise({ code, stderr }));
  });
}

/*
 * The CLI (correctly) refuses --dashboard-port 0, so ask the OS for a free
 * port up front. Small TOCTOU window, but the port is handed straight to
 * the spawned server.
 */
function freePort(): Promise<number> {
  return new Promise((resolvePromise, rejectPromise) => {
    const server = createServer();
    server.on('error', rejectPromise);
    server.listen(0, '127.0.0.1', () => {
      const addr = server.address();
      const port = typeof addr === 'object' && addr ? addr.port : 0;
      server.close(() => resolvePromise(port));
    });
  });
}

function get(port: number, path: string, hostHeader: string): Promise<{ status: number; body: string }> {
  return new Promise((resolvePromise, rejectPromise) => {
    const req = httpRequest(
      {
        host: '127.0.0.1',
        port,
        path,
        method: 'GET',
        headers: { host: hostHeader },
      },
      (res) => {
        let body = '';
        res.on('data', (chunk: Buffer) => {
          body += chunk.toString();
        });
        res.on('end', () => resolvePromise({ status: res.statusCode ?? 0, body }));
      },
    );
    req.on('error', rejectPromise);
    req.end();
  });
}

/*
 * One demo server for the tests that need one running. Each used to spawn
 * and seed its own, and the seed judges ~225 traces with the real engine.
 * Started once, in beforeAll, and ready when it says so on stderr, never
 * after a fixed sleep.
 *
 * The start measured 5.8-8.7 s with this file alone and 26-33 s with 20
 * busy-loop processes on a 20-core machine; inside the full suite under the
 * same load the old 50 s deadline was missed in 3 of 10 runs. The budget is
 * a little under four times the isolated loaded maximum.
 */
const DEMO_START_BUDGET_MS = 120_000;

describe('--demo, against one running demo server', () => {
  let demoHome = '';
  let proc: ChildProcess | undefined;
  let port = 0;
  let stderr = '';

  beforeAll(async () => {
    demoHome = mkdtempSync(join(tmpdir(), 'iris-demo-cli-test-'));
    const dashboardPort = await freePort();
    proc = spawn(process.execPath, ['--import', 'tsx', entryPoint, '--demo', '--dashboard-port', String(dashboardPort)], {
      cwd: repoRoot,
      env: { ...process.env, IRIS_HOME: demoHome, IRIS_NO_AUTO_LAUNCH: '1' },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    const started = Date.now();
    port = await new Promise<number>((resolvePromise, rejectPromise) => {
      const timer = setTimeout(
        () => rejectPromise(new Error(`Dashboard never came up within ${DEMO_START_BUDGET_MS} ms. stderr so far:\n${stderr}`)),
        DEMO_START_BUDGET_MS,
      );
      proc!.stderr!.on('data', (chunk: Buffer) => {
        stderr += chunk.toString();
        const m = stderr.match(/Dashboard available at http:\/\/localhost:(\d+)/);
        if (m) {
          clearTimeout(timer);
          resolvePromise(Number(m[1]));
        }
      });
      proc!.on('exit', (code) => {
        clearTimeout(timer);
        rejectPromise(new Error(`CLI exited early with code ${code} after ${Date.now() - started} ms. stderr:\n${stderr}`));
      });
    });
    // The banner is printed right after the line matched above.
    await new Promise<void>((resolvePromise) => {
      const check = () => (stderr.includes('--demo-clear') ? resolvePromise() : setTimeout(check, 100));
      check();
    });
  }, DEMO_START_BUDGET_MS + 10_000);

  afterAll(async () => {
    if (proc && proc.exitCode === null) {
      proc.kill();
      await new Promise((r) => proc!.once('exit', r));
    }
    rmSync(demoHome, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
  });

  it('seeds the demo db and serves the dashboard against it, real store untouched', async () => {
    // The seeded data is served — this is the "first value moment".
    const summary = await get(port, '/api/v1/summary?hours=720', `127.0.0.1:${port}`);
    expect(summary.status).toBe(200);
    const data = JSON.parse(summary.body) as { total_traces: number };
    expect(data.total_traces).toBeGreaterThan(0);

    // The DNS-rebinding guard stays intact in demo mode.
    const forged = await get(port, '/api/v1/summary', 'evil.example.com');
    expect(forged.status).toBe(403);

    // The server knows it is the demo: health and capabilities
    // both say so, which is what the dashboard's DEMO chip reads. Until this
    // assertion existed the CLI never passed the mode through, and a --demo
    // server reported itself as real on both surfaces.
    const health = JSON.parse((await get(port, '/api/v1/health', `127.0.0.1:${port}`)).body) as { mode?: string };
    expect(health.mode).toBe('demo');
    const capabilities = JSON.parse((await get(port, '/api/v1/capabilities', `127.0.0.1:${port}`)).body) as {
      dashboard?: { mode?: string };
    };
    expect(capabilities.dashboard?.mode).toBe('demo');

    // The banner says what this is and how to remove it.
    expect(stderr).toContain('IRIS DEMO MODE');
    expect(stderr).toContain('npx @iris-eval/mcp-server --demo-clear');
    // The demo db path is printed quoted — an unquoted Windows path pasted
    // into bash mangles into a stray "C:Users..." file.
    expect(stderr).toContain(`"${join(demoHome, 'demo.db')}"`);

    // Demo data landed in demo.db; no real store was created or touched.
    expect(existsSync(join(demoHome, 'demo.db'))).toBe(true);
    expect(existsSync(join(demoHome, 'iris.db'))).toBe(false);
  });

  it('refuses trace ingest into demo.db with a clear 403 — --demo-clear would have deleted it (#372 / backlog)', async () => {
    const before = JSON.parse((await get(port, '/api/v1/summary?hours=720', `127.0.0.1:${port}`)).body) as { total_traces: number };
    expect(before.total_traces).toBeGreaterThan(0);

    const res = await fetch(`http://127.0.0.1:${port}/api/v1/traces`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ agent_name: 'real-agent', output: 'a real trace that must not land in demo.db' }),
    });
    expect(res.status).toBe(403);
    const body = (await res.json()) as { error: string };
    expect(body.error).toContain('Demo mode does not accept trace ingest');
    expect(body.error).toContain('--demo-clear');
    expect(body.error).toContain('iris-eval --dashboard');

    // Nothing landed: the demo database holds exactly what it held before.
    const after = JSON.parse((await get(port, '/api/v1/summary?hours=720', `127.0.0.1:${port}`)).body) as { total_traces: number };
    expect(after.total_traces).toBe(before.total_traces);
    const listed = JSON.parse((await get(port, '/api/v1/traces?agent_name=real-agent', `127.0.0.1:${port}`)).body) as { total: number };
    expect(listed.total).toBe(0);

    // The banner says so up front.
    expect(stderr).toContain('Trace ingest (POST /api/v1/traces) is refused in demo mode');
  });
});

describe('--demo', () => {
  it('refuses --demo combined with --db-path', async () => {
    const proc = spawnCli(['--demo', '--db-path', join(home, 'other.db')]);
    const { code, stderr } = await collectUntilExit(proc);
    expect(code).toBe(2);
    expect(stderr).toContain('--db-path');
  }, 30_000);

  it('refuses --demo combined with --demo-clear', async () => {
    const proc = spawnCli(['--demo', '--demo-clear']);
    const { code, stderr } = await collectUntilExit(proc);
    expect(code).toBe(2);
    expect(stderr).toContain('cannot be combined');
  }, 30_000);
});

describe('--demo-clear', () => {
  it('deletes the demo db and confirms, leaving the real store alone', async () => {
    const demoDb = join(home, 'demo.db');
    const realDb = join(home, 'iris.db');
    writeFileSync(demoDb, 'demo-bytes', 'utf-8');
    writeFileSync(realDb, 'real-bytes', 'utf-8');

    const proc = spawnCli(['--demo-clear']);
    const { code, stderr } = await collectUntilExit(proc);

    expect(code).toBe(0);
    expect(stderr).toContain('removed');
    expect(stderr).toContain('demo data cleared');
    expect(existsSync(demoDb)).toBe(false);
    expect(existsSync(realDb)).toBe(true);
  }, 30_000);

  it('exits 0 with a clear message when there is nothing to remove', async () => {
    const proc = spawnCli(['--demo-clear']);
    const { code, stderr } = await collectUntilExit(proc);
    expect(code).toBe(0);
    expect(stderr).toContain('nothing to remove');
  }, 30_000);
});

/*
 * The one path every other spawn in this file switches off: opening the
 * dashboard in a browser. With IRIS_NO_AUTO_LAUNCH=1 everywhere, nothing
 * ran it, and on a Linux machine with no xdg-open (a container, a server)
 * `--demo` printed its address and exited: spawn() reports a missing
 * command as an 'error' event on the child, after it has returned.
 *
 * The opener can be missing on Linux, and there the launch is attempted: CI
 * is unset, and PATH is cut down to node's own directory so xdg-open is not
 * found whatever the runner has installed. On Windows and macOS that would
 * open a real browser on the machine that runs the suite, so the launch is
 * turned off there, and what is held is that the demo serves without one.
 */
describe('--demo on a machine with no browser opener', () => {
  it('prints its address and keeps serving', async () => {
    const dashboardPort = await freePort();
    const env: NodeJS.ProcessEnv = { ...process.env, IRIS_HOME: home, PATH: resolve(process.execPath, '..') };
    if (process.platform === 'linux') {
      delete env.CI;
      delete env.IRIS_NO_AUTO_LAUNCH;
    } else env.IRIS_NO_AUTO_LAUNCH = '1';
    const proc = spawn(process.execPath, ['--import', 'tsx', entryPoint, '--demo', '--dashboard-port', String(dashboardPort)], {
      cwd: repoRoot,
      env,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    child = proc;
    let stderr = '';
    const port = await new Promise<number>((resolvePromise, rejectPromise) => {
      const timer = setTimeout(() => rejectPromise(new Error(`Dashboard never came up within ${DEMO_START_BUDGET_MS} ms. stderr so far:\n${stderr}`)), DEMO_START_BUDGET_MS);
      proc.stderr!.on('data', (chunk: Buffer) => {
        stderr += chunk.toString();
        const m = stderr.match(/Dashboard available at http:\/\/localhost:(\d+)/);
        if (m) {
          clearTimeout(timer);
          resolvePromise(Number(m[1]));
        }
      });
    });
    // The missing opener is reported on a later tick than the line above: give it time to arrive.
    await new Promise((r) => setTimeout(r, 2000));
    expect(stderr).not.toContain('xdg-open');
    expect(proc.exitCode, `the demo exited. stderr:\n${stderr.slice(-2000)}`).toBeNull();
    const summary = await get(port, '/api/v1/summary?hours=720', `127.0.0.1:${port}`);
    expect(summary.status).toBe(200);
  }, DEMO_START_BUDGET_MS + 20_000);
});
