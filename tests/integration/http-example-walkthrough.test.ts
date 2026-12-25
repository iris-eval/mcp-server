/*
 * The HTTP transport walkthrough (examples/http-transport/README.md) runs as written.
 *
 * The test reads its input from the README itself: every ```bash block that runs curl,
 * in order, in one bash process, against a real server started from src/ the way the
 * README's first block starts it. A change to the page that the server does not answer,
 * or a change to the server that the page does not follow, fails here. The page's
 * JavaScript SDK snippet and client.ts (its Option B) each run against a server of
 * their own as well. client.ts also runs as Option A, starting Iris itself, and once more
 * with the ports already taken, where it must start nothing. client.py runs the same two
 * cases in tests/http-example-python, under a CI job that installs the MCP Python SDK.
 *
 * What the test changes, and nothing else: ports 3000 and 6920 become free ones, so
 * runs never collide; `npx @iris-eval/mcp-server` becomes this checkout's src/index.ts
 * (for Option A, through a stand-in npx first on PATH); the snippet's SDK import resolves
 * to this checkout's copy; and curl is wrapped only to report each answer's HTTP status.
 * Everything runs on 127.0.0.1, with the key the README's own openssl line makes in a
 * scratch directory.
 *
 * No process this test starts can reach the reader's own Iris home. Each case runs in a
 * scratch directory that stands for the reader's, from a shell like the reader's: it
 * exports IRIS_HOME and IRIS_DB_PATH naming an Iris home and database of the reader's
 * own, both in scratch, and HOME and USERPROFILE name an empty stand-in for the user's
 * home directory, so a child that ignored every setting would still land in scratch.
 * Each case then checks that the walkthrough's own settings won: the server wrote its
 * database and its runtime.json under the walkthrough's home, nothing appeared at the
 * reader's own home or database, and nothing made an .iris under the stand-in, which is
 * where `homedir()/.iris` resolves for every child. The test itself never resolves the
 * reader's home directory: it neither opens nor reads anything there.
 */
import { describe, it, expect, afterEach } from 'vitest';
import { spawnSync } from 'node:child_process';
import { createRequire } from 'node:module';
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import Database from 'better-sqlite3';
import {
  cleanUp,
  clientTs,
  expectContained,
  onPorts,
  optionACases,
  PATH_SETTINGS,
  readmeBlocks,
  readmeStart,
  repoRoot,
  run,
  startAsTheReadmeDoes,
  tsxLoader,
} from '../helpers/http-walkthrough.js';

/**
 * bash, curl and openssl: what a reader of the page needs. CI runners have all three; a machine without them skips.
 * This one child runs `command -v` and opens nothing; it has the worker's environment, whose IRIS_HOME
 * tests/setup/iris-home.ts has already pointed at a scratch directory.
 */
const toolsPresent = spawnSync('bash', ['-c', 'command -v curl && command -v openssl'], { stdio: 'ignore' }).status === 0;

afterEach(cleanUp);

describe('the HTTP transport walkthrough, its environment-variable form', () => {
  it('names the same home, database and key file as the command it stands for', () => {
    const { env: startEnv } = readmeStart();
    const block = readmeBlocks().find((b) => b.lang === 'bash' && /^export IRIS_TRANSPORT=/m.test(b.body));
    expect(block, 'a bash block configures Iris with exports').toBeDefined();
    const exported = Object.fromEntries([...block!.body.matchAll(/^export ([A-Z_][A-Z0-9_]*)=(.*)$/gm)].map((m) => [m[1], m[2].replace(/^"(.*)"$/, '$1')]));
    for (const name of PATH_SETTINGS) {
      expect(startEnv[name], `the command sets ${name}`).toBeDefined();
      expect(exported[name], `the environment-variable form sets ${name} as the command does`).toBe(startEnv[name]);
    }
    expect(block!.body.trim().split('\n').at(-1)).toBe('npx @iris-eval/mcp-server');
  });
});

describe.skipIf(!toolsPresent && !process.env.CI)('the HTTP transport walkthrough, run from its README', () => {
  it('every curl block answers 2xx in order: a session opens, a trace is logged, evaluated and read back, and the session ends', async () => {
    const curlBlocks = readmeBlocks().filter((b) => b.lang === 'bash' && /(^|[\s(])curl /m.test(b.body));
    expect(curlBlocks.length).toBeGreaterThanOrEqual(10);
    // Every URL the page sends a request to is one of the two servers on 127.0.0.1, so the port move below reaches them all.
    for (const block of curlBlocks) {
      for (const url of block.body.match(/https?:\/\/[^\s"'\\]+/g) ?? []) {
        expect(url, `${block.heading}: ${url}`).toMatch(/^http:\/\/127\.0\.0\.1:(3000|6920)\//);
      }
    }

    const { scratch, server, mcpPort, dashPort, key } = await startAsTheReadmeDoes();
    const { work } = scratch;
    const script = [
      'set -u',
      'STATUSES="$PWD/statuses.txt"',
      // Each answer's HTTP status, on curl's stderr into a file of its own: a pipe the README sends the body through never
      // sees it, and curl, which can write the status in pieces, never writes it into a body that pipe prints.
      `curl() { command curl -sS -w '%{stderr}@@status %{http_code}\\n' "$@" 2>>"$STATUSES"; }`,
      'exec 2>&1',
      // A body can end without a line break, so each marker starts a line of its own.
      ...curlBlocks.map((b, i) => `printf '\\n@@block ${i}\\n'\necho "@@block ${i}" >> "$STATUSES"\n${onPorts(b.body, mcpPort, dashPort)}`),
      "printf '\\n@@end\\n'",
    ].join('\n');
    writeFileSync(join(work, 'walkthrough.sh'), script);
    const { code, out } = await run('bash', ['walkthrough.sh'], work, scratch.env);
    expect(code, out).toBe(0);
    expect(out).toContain('@@end');

    const outputs = out.split(/^@@block \d+\r?$/m).slice(1);
    expect(outputs).toHaveLength(curlBlocks.length);
    const statusParts = readFileSync(join(work, 'statuses.txt'), 'utf8').split(/^@@block \d+\r?$/m).slice(1);
    expect(statusParts).toHaveLength(curlBlocks.length);
    let traceId = '';
    curlBlocks.forEach((block, i) => {
      const output = outputs[i];
      const where = `${block.heading}\n${output}\n${statusParts[i]}`;
      const calls = block.body.split('\n').filter((l) => !l.trim().startsWith('#') && /(^|[\s(])curl /.test(l)).length;
      const statuses = [...statusParts[i].matchAll(/^@@status (\d{3})\r?$/gm)].map((m) => Number(m[1]));
      expect(statuses, where).toHaveLength(calls);
      for (const status of statuses) expect([200, 202], where).toContain(status);
      expect(output, where).not.toMatch(/"isError":true|"error":\{"code"|"error":"/);

      if (block.body.includes('"method": "initialize"')) {
        expect(output, where).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\r?$/m);
        expect(statuses, where).toEqual([200, 202]);
      }
      if (block.body.includes('"name": "log_trace"')) {
        expect(output, where).toContain('event: message');
        expect(output, where).toContain('"status":"stored"');
        traceId = /^([0-9a-f]{32})\r?$/m.exec(output)?.[1] ?? '';
        expect(traceId, where).not.toBe('');
      }
      if (block.body.includes('"name": "evaluate_output"')) {
        // The tool's result read as JSON, by its keys and not their order: the response opens with the verdict.
        const line = output.split('\n').find((l) => l.trim().startsWith('{') && l.includes('"structuredContent"'));
        const result = (JSON.parse(line ?? '{}') as { result?: { structuredContent?: { id?: unknown; passed?: unknown; verdict?: { state?: unknown } } } }).result?.structuredContent;
        expect(Object.keys(result ?? {})[0], where).toBe('verdict');
        expect(typeof result?.id, where).toBe('string');
        expect(typeof result?.passed, where).toBe('boolean');
        expect(typeof result?.verdict?.state, where).toBe('string');
      }
      if (block.body.includes('"name": "get_traces"')) expect(output, where).toContain(`"trace_id":"${traceId}"`);
      if (block.body.includes('/api/v1/traces/$TRACE_ID')) expect(output, where).toContain(`{"trace":{"trace_id":"${traceId}"`);
    });

    // What the walkthrough wrote is on this server: one trace, two evaluations, one of them linked to it.
    const auth = { authorization: `Bearer ${key}` };
    const traces = (await (await fetch(`http://127.0.0.1:${dashPort}/api/v1/traces`, { headers: auth })).json()) as { total: number; traces: Array<{ trace_id: string }> };
    expect(traces.total).toBe(1);
    expect(traces.traces[0].trace_id).toBe(traceId);
    const evaluations = (await (await fetch(`http://127.0.0.1:${dashPort}/api/v1/evaluations`, { headers: auth })).json()) as { total: number; results: Array<{ reference_trace_id: string | null }> };
    expect(evaluations.total).toBe(2);
    expect(evaluations.results.filter((e) => e.reference_trace_id === traceId)).toHaveLength(1);

    // And it is in the database in the walkthrough's home, which this read opens and never writes.
    const db = new Database(join(scratch.home, 'iris.db'), { readonly: true, fileMustExist: true });
    try {
      expect(db.prepare('SELECT trace_id FROM traces').all()).toEqual([{ trace_id: traceId }]);
    } finally {
      db.close();
    }
    expectContained(scratch, server.pid);
  }, 120_000);

  it('the JavaScript SDK snippet logs a trace', async () => {
    const snippet = readmeBlocks().find((b) => b.lang === 'javascript' && b.body.includes('StreamableHTTPClientTransport'));
    expect(snippet, 'a javascript block uses the SDK transport').toBeDefined();
    const { scratch, server, mcpPort, dashPort } = await startAsTheReadmeDoes();
    // The SDK import, from this checkout's node_modules: the scratch directory has none of its own.
    const requireHere = createRequire(import.meta.url);
    const source = onPorts(snippet!.body, mcpPort, dashPort).replace(/from "(@modelcontextprotocol\/sdk\/[^"]+)"/g, (_m, spec: string) => `from "${pathToFileURL(requireHere.resolve(spec)).href}"`);
    expect(source).not.toContain('from "@modelcontextprotocol');
    writeFileSync(join(scratch.work, 'log-trace.mjs'), source);
    const { code, out } = await run(process.execPath, ['log-trace.mjs'], scratch.work, scratch.env);
    expect(code, out).toBe(0);
    expect(out).toMatch(/trace_id: '[0-9a-f]{32}'/);
    expect(out).toContain("status: 'stored'");
    expectContained(scratch, server.pid);
  }, 120_000);

  it('client.ts runs its whole workflow against an Iris already running (Option B)', async () => {
    const { scratch, server, mcpPort, dashPort } = await startAsTheReadmeDoes();
    const env: NodeJS.ProcessEnv = {
      ...scratch.env,
      IRIS_ALREADY_RUNNING: '1',
      IRIS_PORT: String(mcpPort),
      IRIS_DASHBOARD_PORT: String(dashPort),
      IRIS_API_KEY_FILE: join(scratch.work, 'iris-example.key'),
    };
    const { code, out } = await run(process.execPath, ['--import', 'tsx', join('examples', 'http-transport', 'client.ts')], repoRoot, env);
    expect(code, out).toBe(0);
    expect(out).toMatch(/^Session [0-9a-f-]{36} open with iris-eval /m);
    expect(out).toMatch(/^Logged trace: [0-9a-f]{32} \(status: stored\)/m);
    expect(out).toMatch(/^Trace detail: [0-9a-f]{32}, 1 span\(s\), 1 eval\(s\)/m);
    expect(out).toContain('Session ended. Done!');
    expectContained(scratch, server.pid);
  }, 120_000);

  // client.ts as Option A, run from the reader's directory as the reader runs it. client.py's same two cases: tests/http-example-python.
  optionACases({ name: 'client.ts', command: process.execPath, args: ['--import', tsxLoader, clientTs] });
});
