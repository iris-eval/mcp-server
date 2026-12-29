/*
 * `iris-eval backup` and `iris-eval restore` (0.26.0) through the REAL CLI
 * entry point, each process in its own scratch IRIS_HOME: the verbs
 * dispatch before the server's flags, a backup in the default place comes
 * back with restore, restore refuses while a server has the database open,
 * `--purge` deletes every copy of the database that holds stored text, the
 * person's own backups by name, and two databases with one file name in one
 * Iris home each reach only their own backups.
 */
import { spawn, type ChildProcess } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { SqliteAdapter } from '../../src/storage/sqlite-adapter.js';
import { openDriver } from '../../src/storage/driver.js';
import { backupPath, restoreCopyPath, stamp } from '../../src/storage/backup.js';
import { LOCAL_TENANT } from '../../src/types/tenant.js';
import type { Trace } from '../../src/types/trace.js';

const repoRoot = resolve(import.meta.dirname, '..', '..');
const entryPoint = resolve(repoRoot, 'src', 'index.ts');
let home: string;
let db: string;
const children: ChildProcess[] = [];

beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), 'iris-cli-backup-'));
  db = join(home, 'iris.db');
});
afterEach(async () => {
  for (const c of children.splice(0)) {
    if (c.exitCode === null && c.signalCode === null) {
      c.kill('SIGKILL');
      await new Promise((r) => c.once('exit', r));
    }
  }
  rmSync(home, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
});

function run(args: string[]): Promise<{ code: number | null; stdout: string; stderr: string }> {
  return new Promise((resolvePromise, rejectPromise) => {
    const child = spawn(process.execPath, ['--import', 'tsx', entryPoint, ...args], {
      cwd: repoRoot,
      env: { ...process.env, IRIS_HOME: home, IRIS_DB_PATH: db, IRIS_NO_AUTO_LAUNCH: '1' },
      stdio: ['ignore', 'pipe', 'pipe'],
      windowsHide: true,
    });
    let stdout = '';
    let stderr = '';
    child.stdout!.on('data', (c: Buffer) => (stdout += c.toString()));
    child.stderr!.on('data', (c: Buffer) => (stderr += c.toString()));
    child.once('error', rejectPromise);
    child.once('close', (code) => resolvePromise({ code, stdout, stderr }));
  });
}

async function store(ids: string[], path = db): Promise<void> {
  const s = new SqliteAdapter(path);
  await s.initialize();
  for (const id of ids) await s.insertTrace(LOCAL_TENANT, { trace_id: id, agent_name: 'agent', output: `the output of ${id}`, timestamp: new Date().toISOString() } as Trace);
  await s.close();
}

function traceIds(): string[] {
  const d = openDriver(db, { fileMustExist: true });
  try {
    return (d.prepare('SELECT trace_id FROM traces ORDER BY trace_id').all() as Array<{ trace_id: string }>).map((r) => r.trace_id);
  } finally {
    d.close();
  }
}

describe('iris-eval backup and restore', () => {
  it('dispatch as verbs: --help exits 0, after a server flag each is refused with a pointer, and restore needs a file', async () => {
    for (const verb of ['backup', 'restore']) {
      const help = await run([verb, '--help']);
      expect(help.code, help.stderr).toBe(0);
      expect(help.stdout).toContain(`Usage: iris-eval ${verb}`);
      const late = await run(['--dashboard', verb]);
      expect(late.code).toBe(2);
      expect(late.stderr).toContain(`${verb} comes first and takes no server flags`);
    }
    const none = await run(['restore']);
    expect(none.code).toBe(2);
    expect(none.stderr).toContain('name the backup to restore.');
    const help = await run(['--help']);
    expect(help.stderr).toMatch(/iris-eval backup \[<file>\] \[--force\]/);
    expect(help.stderr).toMatch(/iris-eval restore <file> \| --list/);
  }, 90_000);

  it('a backup in the default place, the backups folder in the Iris home, comes back with restore; the copy restore keeps undoes it', async () => {
    await store(['a', 'b']);
    const b = await run(['backup']);
    expect(b.code, b.stderr).toBe(0);
    const folder = join(home, 'backups');
    const [name] = readdirSync(folder);
    expect(name).toMatch(/^iris-backup-\d{8}T\d{6}Z\.db$/);
    expect(b.stdout).toContain(`wrote ${join(folder, name)} (`);
    expect(b.stdout).toContain('a copy on another disk or machine is what protects against losing this one');

    await store(['c']);
    const r = await run(['restore', join(folder, name)]);
    expect(r.code, r.stderr).toBe(0);
    expect(traceIds()).toEqual(['a', 'b']);
    const kept = readdirSync(home).find((n) => n.includes('-before-restore.'));
    expect(kept).toBeDefined();

    const list = await run(['restore', '--list']);
    expect(list.code, list.stderr).toBe(0);
    expect(list.stdout).toContain('your backup');
    expect(list.stdout).toContain('taken before a restore');

    const undo = await run(['restore', join(home, kept!)]);
    expect(undo.code, undo.stderr).toBe(0);
    expect(traceIds()).toEqual(['a', 'b', 'c']);
  }, 90_000);

  it('restore refuses while an Iris server has the database open, exit 1, and changes nothing', async () => {
    await store(['old-1']);
    expect((await run(['backup', join(home, 'copy.db')])).code).toBe(0);
    await store(['old-2']);
    // A server as an MCP client starts one: stdio transport, waiting on its client.
    const server = spawn(process.execPath, ['--import', 'tsx', entryPoint], {
      cwd: repoRoot,
      env: { ...process.env, IRIS_HOME: home, IRIS_DB_PATH: db, IRIS_NO_AUTO_LAUNCH: '1' },
      stdio: ['pipe', 'pipe', 'pipe'],
      windowsHide: true,
    });
    children.push(server);
    let serverErr = '';
    server.stderr!.on('data', (c: Buffer) => (serverErr += c.toString()));
    // Ready when it has opened the store: a first request answered.
    server.stdin!.write(`${JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'test', version: '1' } } })}\n`);
    await new Promise<void>((ready, failed) => {
      const timer = setTimeout(() => failed(new Error(`the server did not answer: ${serverErr}`)), 60_000);
      server.stdout!.on('data', (c: Buffer) => {
        if (c.toString().includes('"id":1')) {
          clearTimeout(timer);
          ready();
        }
      });
    });

    const r = await run(['restore', join(home, 'copy.db')]);
    expect(r.code).toBe(1);
    expect(r.stderr).toContain(`iris-eval restore: ${db} is open in another process`);
    expect(r.stderr).toContain('Nothing was changed.');
    server.stdin!.end();
    await new Promise((r2) => server.once('exit', r2));
    expect(traceIds()).toEqual(['old-1', 'old-2']);
    expect(readdirSync(home).filter((n) => n.includes('.restoring-') || n.includes('-before-restore.'))).toEqual([]);
  }, 120_000);

  it('--purge deletes the copies taken before an upgrade or a restore, what a killed restore left, and the backups in the Iris home, naming each backup', async () => {
    await store(['a']);
    const at = new Date();
    const upgrade = backupPath(db, '0.19.0', '0.20.0', at);
    const before = restoreCopyPath(db, '0.24.0', at);
    const staged = `${db}.restoring-${stamp(at)}-0a1b2c3d`;
    for (const p of [upgrade, before, staged, `${staged}-journal`]) writeFileSync(p, 'x');
    expect((await run(['backup'])).code).toBe(0);
    const mine = join(home, 'backups', readdirSync(join(home, 'backups'))[0]);
    const elsewhere = join(home, 'elsewhere.db');
    expect((await run(['backup', elsewhere])).code).toBe(0);

    const { code, stderr } = await run(['--purge']);
    expect(code, stderr).toBe(0);
    expect(stderr).toContain('1 copy(ies) of it taken before an upgrade deleted');
    expect(stderr).toContain('1 copy(ies) of it taken before a restore deleted');
    expect(stderr).toContain('1 file(s) a stopped restore or copy left beside it deleted');
    expect(stderr).toContain(`1 backup(s) of it deleted: ${mine}`);
    expect(stderr).toContain("Kept: deployed rules, the audit log, preferences, labels with their notes, datasets, runs and the pinned baseline, and what judge calls have spent of each day's budget. So is any backup you wrote to a file you named.");
    for (const p of [upgrade, before, staged, `${staged}-journal`, mine]) expect(existsSync(p), p).toBe(false);
    // A file the person named is theirs, and the purge says it is kept.
    expect(existsSync(elsewhere)).toBe(true);
  }, 90_000);

  it('of two databases named iris.db in one Iris home, --purge and restore --list on each reach only its own backups', async () => {
    const project = join(home, 'project-a', 'iris.db');
    mkdirSync(dirname(project));
    await store(['main-1']);
    await store(['proj-1'], project);
    expect((await run(['backup'])).code).toBe(0);
    expect((await run(['backup', '--db-path', project])).code).toBe(0);
    const folder = join(home, 'backups');
    const names = readdirSync(folder);
    expect(names).toHaveLength(2);
    const mainBackup = join(folder, names.find((n) => /^iris-backup-\d{8}T\d{6}Z\.db$/.test(n))!);
    const projectBackup = join(folder, names.find((n) => /^iris-[0-9a-f]{8}-backup-\d{8}T\d{6}Z\.db$/.test(n))!);

    const list = await run(['restore', '--list', '--db-path', project]);
    expect(list.code, list.stderr).toBe(0);
    const [own, others] = list.stdout.split('\nAlso in ');
    expect(own).toContain(projectBackup);
    expect(own).not.toContain(mainBackup);
    expect(others).toContain(mainBackup);

    const purged = await run(['--purge', '--db-path', project]);
    expect(purged.code, purged.stderr).toBe(0);
    expect(purged.stderr).toContain(`1 backup(s) of it deleted: ${projectBackup}`);
    expect(purged.stderr).toContain(`1 backup(s) in ${folder} of another database, or of this one when it was at another path, were kept`);
    expect([existsSync(mainBackup), existsSync(projectBackup)]).toEqual([true, false]);
    expect(traceIds()).toEqual(['main-1']);

    const purgedMain = await run(['--purge']);
    expect(purgedMain.code, purgedMain.stderr).toBe(0);
    expect(purgedMain.stderr).toContain(`1 backup(s) of it deleted: ${mainBackup}`);
    expect(existsSync(mainBackup)).toBe(false);
  }, 120_000);
});
