/*
 * What the HTTP transport walkthrough's tests share (examples/http-transport): the README
 * read as its reader reads it, a scratch directory that stands for the reader's, Iris
 * started the way the README starts it, the stand-in npx a client's Option A runs, and the
 * two Option A cases every client runs. tests/integration/http-example-walkthrough.test.ts
 * says what the tests change and what they guarantee; client.py's cases run in
 * tests/http-example-python, under a CI job that installs the MCP Python SDK.
 */
import { it, expect } from 'vitest';
import { spawn, spawnSync, type ChildProcess } from 'node:child_process';
import { connect, createServer } from 'node:net';
import { once } from 'node:events';
import { createRequire } from 'node:module';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { delimiter, dirname, isAbsolute, join, relative, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import Database from 'better-sqlite3';

export const repoRoot = resolve(import.meta.dirname, '../..');
const entryPoint = join(repoRoot, 'src', 'index.ts');
const readmePath = join(repoRoot, 'examples', 'http-transport', 'README.md');
export const clientTs = join(repoRoot, 'examples', 'http-transport', 'client.ts');
export const clientPy = join(repoRoot, 'examples', 'http-transport', 'client.py');
/** tsx's loader as a file URL, for a process whose working directory has no node_modules of its own. */
export const tsxLoader = pathToFileURL(createRequire(import.meta.url).resolve('tsx')).href;
const BOOT_MS = 50_000;
const RUN_MS = 60_000;

export interface Block {
  lang: string;
  body: string;
  heading: string;
}

/** The README's fenced blocks, in order, each with the nearest heading above it. */
export function readmeBlocks(): Block[] {
  const text = readFileSync(readmePath, 'utf8').replace(/\r\n/g, '\n');
  const blocks: Block[] = [];
  let heading = '';
  const lines = text.split('\n');
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    if (/^#{1,6} /.test(line)) heading = line;
    const fence = /^```(\w*)$/.exec(line);
    if (!fence) continue;
    const body: string[] = [];
    for (i++; i < lines.length && lines[i] !== '```'; i++) body.push(lines[i]);
    blocks.push({ lang: fence[1], body: body.join('\n'), heading });
  }
  return blocks;
}

/** The README's first block and its command that starts Iris: that command's environment assignments and the arguments after the package name. */
export function readmeStart(): { block: Block; env: Record<string, string>; args: string[] } {
  const block = readmeBlocks().find((b) => b.lang === 'bash' && b.body.includes('openssl rand'));
  expect(block, 'a bash block makes the key with openssl').toBeDefined();
  const line = block!.body.split('\n').find((l) => l.includes('npx @iris-eval/mcp-server'));
  expect(line, 'the first block starts Iris with npx').toBeDefined();
  const words = line!.split('#')[0].trim().split(/\s+/);
  const env: Record<string, string> = {};
  while (/^[A-Z_][A-Z0-9_]*=/.test(words[0])) {
    const [name, ...value] = words.shift()!.split('=');
    env[name] = value.join('=');
  }
  expect(words.slice(0, 2)).toEqual(['npx', '@iris-eval/mcp-server']);
  expect(env.IRIS_HOME, 'the walkthrough starts Iris in a home of its own').toBeDefined();
  return { block: block!, env, args: words.slice(2) };
}

/** The README's settings that name a file or folder: each is resolved from the reader's directory. */
export const PATH_SETTINGS = ['IRIS_HOME', 'IRIS_DB_PATH', 'IRIS_API_KEY_FILE'];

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

/** Whether something accepts connections on 127.0.0.1 at this port. */
function answers(port: number): Promise<boolean> {
  return new Promise((resolveAnswer) => {
    const socket = connect({ host: '127.0.0.1', port });
    const settle = (answered: boolean) => {
      socket.destroy();
      resolveAnswer(answered);
    };
    socket.setTimeout(1000, () => settle(false));
    socket.once('connect', () => settle(true));
    socket.once('error', () => settle(false));
  });
}

let dirs: string[] = [];
let servers: ChildProcess[] = [];
/** What an Option A run may have left: the ports its Iris took and the file where the stand-in npx wrote its own pid and Iris's. */
let leftovers: Array<{ ports: number[]; pidsFile: string }> = [];

/** What each test file runs after each case: stop what the case started, and delete its scratch directories. */
export async function cleanUp(): Promise<void> {
  for (const proc of servers) {
    if (proc.exitCode === null && proc.signalCode === null) {
      proc.kill('SIGKILL');
      await once(proc, 'exit');
    }
  }
  servers = [];
  // A client stopped mid-run leaves its Iris running. Only while one of its ports still answers is that Iris
  // alive, and so are the pids the stand-in recorded for it and for itself: stop those, and nothing else.
  for (const { ports, pidsFile } of leftovers) {
    if (!existsSync(pidsFile) || !(await Promise.all(ports.map(answers))).some(Boolean)) continue;
    for (const pid of readFileSync(pidsFile, 'utf8').split('\n').filter(Boolean).map(Number)) {
      try {
        process.kill(pid, 'SIGKILL');
      } catch {
        // already gone
      }
    }
  }
  leftovers = [];
  // Windows keeps the SQLite file busy for a moment after the process dies.
  for (const dir of dirs) rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
  dirs = [];
}

/** Where one case runs. Every process the case starts gets `env`. */
export interface Scratch {
  root: string;
  /** The reader's directory: the README's commands run here. */
  work: string;
  /** The walkthrough's IRIS_HOME, the README's own, inside the reader's directory. Not made here: Iris makes it at startup. */
  home: string;
  /** HOME and USERPROFILE: an empty stand-in for the user's home directory, where Iris would look without IRIS_HOME. */
  userHome: string;
  /** The reader's own Iris home and database, as the reader's shell exports them in IRIS_HOME and IRIS_DB_PATH. Not made here: nothing the walkthrough starts may make either. */
  ownHome: string;
  ownDb: string;
  env: NodeJS.ProcessEnv;
}

/** A path the README gives from the reader's directory, resolved there, as the reader's own Iris resolves it. */
function readerPath(work: string, name: string, value: string): string {
  // A path the reader's shell would expand ($HOME, ~), or an absolute one, could be the reader's own: the walkthrough's are beside the key.
  expect(value, `${name} is a path beside the key`).not.toMatch(/[$~]/);
  expect(isAbsolute(value), `${name} is a relative path`).toBe(false);
  const path = join(work, value);
  const inside = relative(work, path);
  expect(inside !== '' && !inside.startsWith('..') && !isAbsolute(inside), `${name}=${value} is inside the reader's directory`).toBe(true);
  return path;
}

/** `readmeHome`: the IRIS_HOME the README starts Iris with, which the reader's Iris resolves from the reader's directory. */
function makeScratch(readmeHome: string): Scratch {
  const root = mkdtempSync(join(tmpdir(), 'iris-http-walk-'));
  dirs.push(root);
  const [work, userHome, ownHome, ownDb] = [join(root, 'reader'), join(root, 'user-home'), join(root, 'own-home'), join(root, 'own-db', 'iris.db')];
  const home = readerPath(work, 'IRIS_HOME', readmeHome);
  mkdirSync(work);
  mkdirSync(userHome);
  // Every IRIS_* setting from the caller's shell goes, and so does the home directory, whatever the case of the name: Windows reads them case-blind.
  const env: NodeJS.ProcessEnv = Object.fromEntries(Object.entries(process.env).filter(([name]) => !/^(iris_|home$|userprofile$)/i.test(name)));
  // In their place, a shell like a reader's who runs Iris of their own: it exports that Iris's home and database.
  Object.assign(env, { IRIS_HOME: ownHome, IRIS_DB_PATH: ownDb, HOME: userHome, USERPROFILE: userHome });
  // A child of this environment takes the stand-in for its home directory, so `homedir()/.iris` is never the reader's own.
  const seen = spawnSync(process.execPath, ['-e', 'process.stdout.write(require("node:os").homedir())'], { env, encoding: 'utf8' });
  expect(seen.stdout, 'a child resolves its home directory to the stand-in').toBe(userHome);
  return { root, work, home, userHome, ownHome, ownDb, env };
}

/**
 * The walkthrough's settings won. The server wrote runtime.json, which Iris puts under
 * its home, naming its own pid, and its database, under the walkthrough's home; nothing
 * appeared at the home or database the reader's shell exports; and nothing made an .iris
 * under the stand-in home directory, where `homedir()/.iris` resolves for every child
 * (makeScratch checks that). Iris makes each directory before it opens anything in it, so
 * a child that resolved one would leave it behind. Each check is reported on its own, so
 * a failure names every way the walkthrough's settings were lost.
 */
export function expectContained(scratch: Scratch, serverPid: number | undefined): void {
  const runtime = join(scratch.home, 'runtime.json');
  const namesServer = serverPid !== undefined && existsSync(runtime) && new RegExp(`"pid":\\s*${serverPid}\\b`).test(readFileSync(runtime, 'utf8'));
  expect.soft(namesServer, "runtime.json under the walkthrough's home names the server").toBe(true);
  expect.soft(existsSync(join(scratch.home, 'iris.db')), "the database is in the walkthrough's home").toBe(true);
  expect.soft(existsSync(scratch.ownHome), "nothing appeared in the IRIS_HOME the reader's shell exports").toBe(false);
  expect.soft(existsSync(dirname(scratch.ownDb)), "nothing appeared at the IRIS_DB_PATH the reader's shell exports").toBe(false);
  expect.soft(readdirSync(scratch.userHome), 'nothing resolved homedir()/.iris: no .iris under the home directory every child sees').not.toContain('.iris');
}

/** Start this checkout's Iris with these arguments and environment, and wait until both its servers answer /health. */
async function startServer(env: NodeJS.ProcessEnv, args: string[], mcpPort: number, dashPort: number): Promise<ChildProcess> {
  const proc = spawn(process.execPath, ['--import', 'tsx', entryPoint, ...args], {
    cwd: repoRoot,
    env: { ...env, IRIS_NO_AUTO_LAUNCH: '1', IRIS_LOG_LEVEL: 'info' },
    stdio: ['ignore', 'pipe', 'pipe'],
    windowsHide: true,
  });
  servers.push(proc);
  let log = '';
  proc.stdout!.on('data', (c: Buffer) => (log += c.toString()));
  proc.stderr!.on('data', (c: Buffer) => (log += c.toString()));
  const deadline = Date.now() + BOOT_MS;
  for (;;) {
    if (proc.exitCode !== null) throw new Error(`Iris exited early (${proc.exitCode}):\n${log}`);
    const up = await Promise.all([
      fetch(`http://127.0.0.1:${mcpPort}/health`).then((r) => r.ok, () => false),
      fetch(`http://127.0.0.1:${dashPort}/api/v1/health`).then((r) => r.ok, () => false),
    ]);
    if (up.every(Boolean)) return proc;
    if (Date.now() > deadline) throw new Error(`Iris never answered on ${mcpPort} and ${dashPort}:\n${log}`);
    await new Promise((r) => setTimeout(r, 200));
  }
}

/**
 * Do what the README's first block does, in a scratch directory that stands for the
 * reader's: make the key with its openssl line, then start Iris with its command, on
 * free ports and from this checkout's source.
 */
export async function startAsTheReadmeDoes(): Promise<{ scratch: Scratch; server: ChildProcess; mcpPort: number; dashPort: number; key: string }> {
  const { block, env: startEnv, args } = readmeStart();
  const scratch = makeScratch(startEnv.IRIS_HOME);
  const { work } = scratch;
  const keyLine = block.body.split('\n').find((l) => l.includes('openssl rand'))!;
  const made = spawnSync('bash', ['-c', keyLine], { cwd: work, env: scratch.env, encoding: 'utf8' });
  expect(made.status, made.stderr).toBe(0);

  const keyFile = startEnv.IRIS_API_KEY_FILE;
  expect(keyFile, 'Iris is started with IRIS_API_KEY_FILE').toBeDefined();
  const key = readFileSync(join(work, keyFile), 'utf8').trim();
  expect(key).toMatch(/^[0-9a-f]{64}$/);

  const [mcpPort, dashPort] = await freePorts(2);
  const portAt = args.indexOf('--port');
  expect(args[portAt + 1]).toBe('3000');
  expect(args).toContain('--dashboard');
  expect(args).not.toContain('--dashboard-port');
  const runArgs = [...args];
  runArgs[portAt + 1] = String(mcpPort);
  runArgs.push('--dashboard-port', String(dashPort));

  expect(existsSync(scratch.home), 'Iris makes its home itself').toBe(false);
  // The README's assignments, over what the reader's shell exports, as in the reader's shell. The reader's Iris runs
  // in the reader's directory and reads each relative path from there, so this one does too.
  const env: NodeJS.ProcessEnv = { ...scratch.env };
  for (const [name, value] of Object.entries(startEnv)) env[name] = PATH_SETTINGS.includes(name) ? readerPath(work, name, value) : value;
  const server = await startServer(env, runArgs, mcpPort, dashPort);
  return { scratch, server, mcpPort, dashPort, key };
}

/**
 * Put a stand-in for npx first on PATH, for a client's Option A. Where a client asks npx for the
 * published package, it runs this checkout's src/index.ts in the caller's directory, as npx does;
 * it starts nothing for a home directory other than the stand-in. It records its own pid and Iris's.
 */
function withStandInNpx(scratch: Scratch, extra: NodeJS.ProcessEnv): { env: NodeJS.ProcessEnv; pidsFile: string } {
  const bin = join(scratch.root, 'bin');
  mkdirSync(bin);
  const pidsFile = join(scratch.root, 'stand-in-pids.txt');
  const script = join(bin, 'npx.mjs');
  writeFileSync(
    script,
    [
      "import { spawn } from 'node:child_process';",
      "import { appendFileSync } from 'node:fs';",
      "import { homedir } from 'node:os';",
      'const [pkg, ...args] = process.argv.slice(2);',
      "if (pkg !== '@iris-eval/mcp-server') { console.error('stand-in npx: asked for ' + pkg); process.exit(2); }",
      `if (homedir() !== ${JSON.stringify(scratch.userHome)}) { console.error('stand-in npx: the home directory is not the stand-in'); process.exit(3); }`,
      `const iris = spawn(process.execPath, ['--import', ${JSON.stringify(tsxLoader)}, ${JSON.stringify(entryPoint)}, ...args], { stdio: 'inherit' });`,
      `appendFileSync(${JSON.stringify(pidsFile)}, process.pid + '\\n' + iris.pid + '\\n');`,
      "iris.on('exit', (code) => process.exit(code ?? 1));",
    ].join('\n'),
  );
  if (process.platform === 'win32') {
    writeFileSync(join(bin, 'npx.cmd'), `@"${process.execPath}" "${script}" %*\r\n`);
  } else {
    writeFileSync(join(bin, 'npx'), `#!/bin/sh\nexec "${process.execPath}" "${script}" "$@"\n`);
    chmodSync(join(bin, 'npx'), 0o755);
  }
  const env: NodeJS.ProcessEnv = { ...scratch.env, ...extra };
  // Windows names it Path, and a second spelling beside it would leave which one wins to chance.
  const pathName = Object.keys(env).find((name) => name.toUpperCase() === 'PATH') ?? 'PATH';
  env[pathName] = `${bin}${delimiter}${env[pathName] ?? ''}`;
  return { env, pidsFile };
}

/** Wait until neither port answers, for up to five seconds. */
async function portsFreed(ports: number[]): Promise<boolean> {
  for (let i = 0; i < 25; i++) {
    if (!(await Promise.all(ports.map(answers))).some(Boolean)) return true;
    await new Promise((r) => setTimeout(r, 200));
  }
  return false;
}

/** The README's two base URLs, moved to this run's ports. */
export function onPorts(text: string, mcpPort: number, dashPort: number): string {
  return text.replaceAll('http://127.0.0.1:3000', `http://127.0.0.1:${mcpPort}`).replaceAll('http://127.0.0.1:6920', `http://127.0.0.1:${dashPort}`);
}

export function run(command: string, args: string[], cwd: string, env: NodeJS.ProcessEnv): Promise<{ code: number | null; out: string }> {
  return new Promise((resolvePromise, rejectPromise) => {
    const proc = spawn(command, args, { cwd, env, stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true });
    let out = '';
    proc.stdout.on('data', (c: Buffer) => (out += c.toString()));
    proc.stderr.on('data', (c: Buffer) => (out += c.toString()));
    const timer = setTimeout(() => {
      proc.kill('SIGKILL');
      rejectPromise(new Error(`${command} ${args.join(' ')} ran past ${RUN_MS} ms:\n${out}`));
    }, RUN_MS);
    proc.on('error', rejectPromise);
    proc.on('exit', (code) => {
      clearTimeout(timer);
      resolvePromise({ code, out });
    });
  });
}

/** A client, and how its reader runs it: the command and its arguments. */
export interface WalkthroughClient {
  name: string;
  command: string;
  args: string[];
}

/** A client's two Option A cases, each run from the reader's directory as the reader runs it. */
export function optionACases(client: WalkthroughClient): void {
  it(`${client.name} starts Iris itself, keeps the walkthrough's data in the walkthrough's home, and stops it (Option A)`, async () => {
    const scratch = makeScratch(readmeStart().env.IRIS_HOME);
    const [mcpPort, dashPort] = await freePorts(2);
    const { env, pidsFile } = withStandInNpx(scratch, { IRIS_PORT: String(mcpPort), IRIS_DASHBOARD_PORT: String(dashPort), IRIS_NO_AUTO_LAUNCH: '1' });
    leftovers.push({ ports: [mcpPort, dashPort], pidsFile });
    const { code, out } = await run(client.command, client.args, scratch.work, env);
    expect(code, out).toBe(0);
    expect(out).toMatch(/^Logged trace: [0-9a-f]{32} \(status: stored\)/m);
    expect(out).toContain('Session ended. Done!');
    expect(await portsFreed([mcpPort, dashPort]), 'the Iris the client started is stopped once the client ends').toBe(true);
    const db = new Database(join(scratch.home, 'iris.db'), { readonly: true, fileMustExist: true });
    try {
      expect(db.prepare('SELECT COUNT(*) AS n FROM traces').get()).toEqual({ n: 1 });
    } finally {
      db.close();
    }
    const irisPid = Number(readFileSync(pidsFile, 'utf8').split('\n')[1]);
    expectContained(scratch, irisPid);
  }, 120_000);

  it(`${client.name} starts nothing, and writes nowhere, when its ports already answer (Option A)`, async () => {
    const scratch = makeScratch(readmeStart().env.IRIS_HOME);
    const [mcpPort, dashPort] = await freePorts(2);
    // The reader's own Iris, started without a key, in the home and database the reader's shell exports, on both ports.
    await startServer(scratch.env, ['--transport', 'http', '--port', String(mcpPort), '--dashboard', '--dashboard-port', String(dashPort)], mcpPort, dashPort);
    const { env, pidsFile } = withStandInNpx(scratch, { IRIS_PORT: String(mcpPort), IRIS_DASHBOARD_PORT: String(dashPort), IRIS_NO_AUTO_LAUNCH: '1' });
    leftovers.push({ ports: [mcpPort, dashPort], pidsFile });
    const { code, out } = await run(client.command, client.args, scratch.work, env);
    expect(code, out).toBe(1);
    expect(out).toContain(`port ${mcpPort} (IRIS_PORT) and ${dashPort} (IRIS_DASHBOARD_PORT)`);
    expect(existsSync(pidsFile), 'the client started no Iris').toBe(false);
    expect(existsSync(scratch.home), "nothing made the walkthrough's home").toBe(false);
    // The reader's own Iris holds what it held before: nothing.
    const total = async (path: string) => ((await (await fetch(`http://127.0.0.1:${dashPort}/api/v1${path}`)).json()) as { total: number }).total;
    expect({ traces: await total('/traces'), evaluations: await total('/evaluations') }).toEqual({ traces: 0, evaluations: 0 });
  }, 120_000);
}
