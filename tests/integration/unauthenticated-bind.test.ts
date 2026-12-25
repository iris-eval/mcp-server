/*
 * A non-loopback bind without an API key is refused at boot — through
 * the REAL CLI entry point, the way `docker run` reaches it (the image sets
 * IRIS_HOST=0.0.0.0 and IRIS_DASHBOARD_HOST=0.0.0.0).
 *
 * What each test checks, precisely:
 *   - http transport on 0.0.0.0, no key → the process exits non-zero before
 *     any bind, and the sentence names IRIS_API_KEY and
 *     IRIS_ALLOW_UNAUTHENTICATED;
 *   - the dashboard alone on 0.0.0.0 under stdio, no key → same;
 *   - http transport on ::ffff:127.0.0.1, no key → the same refusal, so the
 *     bind policy counts that host as beyond loopback;
 *   - the same host with IRIS_ALLOW_UNAUTHENTICATED=1 → no refusal, and the
 *     transport goes on to bind: its own "listening" line naming the host
 *     (then killed), or, on an OS that cannot bind that address, the
 *     transport's own bind failure naming it, with the OS's error code. The
 *     test records which of the two it saw.
 *
 * The case with the variable uses ::ffff:127.0.0.1, 127.0.0.1 written as an
 * IPv4-mapped IPv6 address, rather than 0.0.0.0: the policy refuses it like
 * any host it does not name as loopback, and a server bound to it answers
 * this machine and no other, so the suite opens nothing to the network.
 *
 * A boot where a refusal was expected is caught by the race below: the
 * process is killed once it announces a bind, and that is the failure.
 */
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { spawn, type ChildProcess } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { once } from 'node:events';

const repoRoot = resolve(import.meta.dirname, '../..');
const entryPoint = join(repoRoot, 'src', 'index.ts');

let home: string;
const children: ChildProcess[] = [];

beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), 'iris-unauth-bind-'));
});

afterEach(async () => {
  for (const c of children.splice(0)) {
    if (c.exitCode === null && c.signalCode === null) {
      c.kill('SIGKILL');
      await once(c, 'exit');
    }
  }
  // Windows keeps the SQLite file busy for a moment after the process dies.
  rmSync(home, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
});

interface Outcome {
  exited: boolean;
  code: number | null;
  output: string;
}

/**
 * Runs the CLI and resolves on exit, or — if the process announces a bound
 * port — kills it and resolves with `exited: false`. `listeningPattern` is
 * the line the server logs once it is serving; seeing it means the policy
 * did NOT refuse.
 */
function runCli(args: string[], env: Record<string, string>, listeningPattern: RegExp): Promise<Outcome> {
  return new Promise((resolvePromise, rejectPromise) => {
    const child = spawn(process.execPath, ['--import', 'tsx', entryPoint, ...args], {
      cwd: repoRoot,
      env: {
        ...process.env,
        IRIS_HOME: home,
        IRIS_NO_AUTO_LAUNCH: '1',
        IRIS_LOG_LEVEL: 'info',
        // Scrubbed so the ambient shell cannot decide this test's outcome.
        IRIS_API_KEY: '',
        IRIS_ALLOW_UNAUTHENTICATED: '',
        ...env,
      },
      stdio: ['ignore', 'pipe', 'pipe'],
      windowsHide: true,
    });
    children.push(child);
    let output = '';
    let settled = false;
    const onData = (c: Buffer) => {
      output += c.toString();
      if (!settled && listeningPattern.test(output)) {
        settled = true;
        child.kill('SIGKILL');
        resolvePromise({ exited: false, code: null, output });
      }
    };
    child.stdout!.on('data', onData);
    child.stderr!.on('data', onData);
    child.once('error', rejectPromise);
    child.once('close', (code) => {
      if (settled) return;
      settled = true;
      resolvePromise({ exited: true, code, output });
    });
  });
}

const LISTENING = /listening on|Dashboard available at/;

/** 127.0.0.1 as an IPv4-mapped IPv6 address: beyond loopback to the bind policy, on this machine to the network. */
const MAPPED_LOOPBACK = '::ffff:127.0.0.1';

/** A high port for the one case that actually binds; the refusal cases never reach a bind. */
function freePort(): number {
  return 20_000 + Math.floor(Math.random() * 20_000);
}

describe('binding beyond loopback without an API key', () => {
  it('http transport on 0.0.0.0 with no key exits non-zero naming IRIS_API_KEY and IRIS_ALLOW_UNAUTHENTICATED, before any bind', async () => {
    const out = await runCli([], { IRIS_TRANSPORT: 'http', IRIS_HOST: '0.0.0.0', IRIS_PORT: String(freePort()), IRIS_DASHBOARD: 'false' }, LISTENING);
    expect(out.exited, `expected a refusal, got a running server:\n${out.output}`).toBe(true);
    expect(out.code).not.toBe(0);
    expect(out.output).toContain('IRIS_API_KEY');
    expect(out.output).toContain('IRIS_ALLOW_UNAUTHENTICATED');
    expect(out.output).toContain('0.0.0.0');
    expect(out.output).not.toMatch(LISTENING);
  }, 45_000);

  it('the dashboard alone on 0.0.0.0 under stdio with no key is refused the same way', async () => {
    const out = await runCli(
      ['--dashboard'],
      { IRIS_TRANSPORT: 'stdio', IRIS_DASHBOARD_HOST: '0.0.0.0', IRIS_DASHBOARD_PORT: String(freePort()) },
      LISTENING,
    );
    expect(out.exited, `expected a refusal, got a running server:\n${out.output}`).toBe(true);
    expect(out.code).not.toBe(0);
    expect(out.output).toContain('IRIS_API_KEY');
    expect(out.output).toContain('dashboard');
  }, 45_000);

  it(`http transport on ${MAPPED_LOOPBACK} with no key is refused the same way: the policy counts it as beyond loopback`, async () => {
    const out = await runCli([], { IRIS_TRANSPORT: 'http', IRIS_HOST: MAPPED_LOOPBACK, IRIS_PORT: String(freePort()), IRIS_DASHBOARD: 'false' }, LISTENING);
    expect(out.exited, `expected a refusal, got a running server:\n${out.output}`).toBe(true);
    expect(out.code).not.toBe(0);
    expect(out.output).toContain(`Refusing to bind the HTTP transport to ${MAPPED_LOOPBACK} without an API key`);
    expect(out.output).toContain('IRIS_ALLOW_UNAUTHENTICATED');
    expect(out.output).not.toMatch(LISTENING);
  }, 45_000);

  it('IRIS_ALLOW_UNAUTHENTICATED=1 lifts the refusal on purpose: the transport goes on to bind', async ({ annotate }) => {
    const port = freePort();
    const out = await runCli(
      [],
      { IRIS_TRANSPORT: 'http', IRIS_HOST: MAPPED_LOOPBACK, IRIS_PORT: String(port), IRIS_DASHBOARD: 'false', IRIS_ALLOW_UNAUTHENTICATED: '1' },
      LISTENING,
    );
    expect(out.output, `the policy refused a bind the variable allows:\n${out.output}`).not.toContain('Refusing to bind');
    // Either outcome below counts: what is under test is the policy letting the bind through, not whether this OS can bind an IPv4-mapped address.
    const listened = !out.exited && out.output.includes(`HTTP transport listening on ${MAPPED_LOOPBACK}:${port}`);
    const failure = out.output.match(/HTTP transport failed to bind (\S+): listen (E[A-Z]+)/);
    const bindCode = failure && failure[1] === `${MAPPED_LOOPBACK}:${port}` ? failure[2] : undefined;
    const bindFailed = out.exited && out.code !== 0 && out.code !== null && bindCode !== undefined;
    const outcome = listened ? `listened on ${MAPPED_LOOPBACK}` : bindFailed ? `the transport's own bind failed with ${bindCode}` : out.exited ? `exit ${out.code}` : 'a running server with no listening line for this host';
    expect(listened || bindFailed, `expected a listen on ${MAPPED_LOOPBACK}:${port} or the transport's own bind failure for it; got ${outcome}:\n${out.output}`).toBe(true);
    await annotate(`with IRIS_ALLOW_UNAUTHENTICATED=1 on ${MAPPED_LOOPBACK}: ${outcome}`);
  }, 45_000);
});
