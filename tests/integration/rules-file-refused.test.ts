/*
 * A rule change where the rules file's folder refuses new files, so the
 * lock file (custom-rule-store.ts, withFileLock) cannot be made.
 *
 * On Linux and macOS the folder's EACCES refuses the change at once. On
 * Windows the same refusal comes as EPERM, which is also what a lock being
 * deleted by the process that held it gives there, so the change waits out
 * the lock's time (5 s) for a lock file, then is refused as the file that
 * could not be written: the same error, and the same answer over MCP and on
 * the dashboard, as the EACCES. A folder that refuses new files for a
 * moment ends in a change made as usual. A lock file left by a process that
 * died, and that this process may not remove, is waited out as a held lock.
 *
 * Each change runs in a process of its own (tests/fixtures/deploy-once.ts)
 * with a time limit, so a wait that does not end is killed rather than
 * holding this one. The Windows tests set a real ACL with icacls on the
 * folder each made, and take off what they added before deleting it.
 */
import { execFile, execFileSync, spawn } from 'node:child_process';
import { chmodSync, mkdtempSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { createCustomRuleStore } from '../../src/custom-rule-store.js';
import { LOCAL_TENANT } from '../../src/types/tenant.js';
import { filesNow, lockOf } from '../helpers/held-rules-file.js';
import { answersTo } from '../helpers/rule-change-answers.js';

const WINDOWS = process.platform === 'win32';
const FIXTURE = resolve(import.meta.dirname, '../fixtures/deploy-once.ts');
/** The time the store waits for the lock (LOCK_WAIT_MS). */
const LOCK_WAIT_MS = 5_000;

/** Windows' own tools, by full path: a shell's PATH can put another whoami first. */
const system32 = (exe: string) => join(process.env.SystemRoot ?? 'C:\\Windows', 'System32', exe);
const sid = (): string => {
  const line = execFileSync(system32('whoami.exe'), ['/user', '/fo', 'csv', '/nh'], { encoding: 'utf8' }).trim();
  return line.split(',').at(-1)!.replace(/"/g, '');
};

/** What each test made, and the ACL entries it added: taken off before the folder is deleted. */
const dirs: string[] = [];
const denied: string[] = [];
/** Take off the ACL entries this test added. */
function undeny(): void {
  for (const path of denied.splice(0)) execFileSync(system32('icacls.exe'), [path, '/remove:d', `*${sid()}`]);
}
afterEach(() => {
  undeny();
  for (const d of dirs.splice(0)) {
    if (!WINDOWS) chmodSync(d, 0o700);
    rmSync(d, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  }
});

/** A folder holding a rules file and an audit log with one rule deployed, as a home that has been used. */
function usedHome(): { dir: string; rulesPath: string; auditPath: string } {
  const dir = mkdtempSync(join(tmpdir(), 'iris-rules-refused-'));
  dirs.push(dir);
  const rulesPath = join(dir, 'custom-rules.json');
  const auditPath = join(dir, 'audit.log');
  createCustomRuleStore({ pathFor: () => rulesPath, auditPath }).deploy(LOCAL_TENANT, {
    name: 'stored',
    evalType: 'custom',
    severity: 'low',
    definition: { name: 'stored', type: 'regex_no_match', config: { pattern: 'Acme' } },
  });
  return { dir, rulesPath, auditPath };
}

/** Deny the current user `rights` on `path` (icacls); taken off after the test. */
function deny(path: string, rights: string): void {
  execFileSync(system32('icacls.exe'), [path, '/deny', `*${sid()}:(${rights})`]);
  denied.push(path);
}

type Outcome =
  | { ok: true; ms: number }
  | { ok: false; ms: number; name: string; code?: string; syscall?: string; path?: string; message: string; answers: ReturnType<typeof answersTo> };

/** One deploy in a process of its own, killed after `limitMs`; `whenStarting` runs once the deploy is about to begin. */
function deployInAnotherProcess(rulesPath: string, auditPath: string, limitMs: number, whenStarting?: () => void): Promise<Outcome> {
  return new Promise((done, failed) => {
    const child = spawn(process.execPath, ['--import', 'tsx', FIXTURE, rulesPath, auditPath, 'no-competitor'], { stdio: ['ignore', 'pipe', 'inherit'] });
    const timer = setTimeout(() => child.kill(), limitMs);
    let said = '';
    child.stdout.on('data', (chunk: Buffer) => {
      const before = said;
      said += chunk.toString('utf8');
      if (!before.includes('starting\n') && said.includes('starting\n')) whenStarting?.();
    });
    child.once('error', failed);
    child.once('exit', (code, signal) => {
      clearTimeout(timer);
      const line = said.split('\n').find((l) => l.startsWith('{'));
      if (line === undefined) failed(new Error(`the deploy did not answer within ${limitMs} ms (exit ${code}, ${signal})`));
      else done(JSON.parse(line) as Outcome);
    });
  });
}

/** The answer a POSIX folder's EACCES gets, from an error as Node gives it: a file that could not be written. */
function answerToEacces(lock: string): ReturnType<typeof answersTo> {
  return answersTo(Object.assign(new Error(`EACCES: permission denied, open '${lock}'`), { errno: -13, code: 'EACCES', syscall: 'open', path: lock }));
}

describe('a rule change where the rules file\'s folder refuses new files', () => {
  it.skipIf(WINDOWS || process.getuid?.() === 0)('on Linux and macOS (not as root, whom a mode does not stop), it is refused at once as a file that could not be written, and nothing is written', async () => {
    const { dir, rulesPath, auditPath } = usedHome();
    const before = filesNow(rulesPath, auditPath);
    chmodSync(dir, 0o500);
    const r = await deployInAnotherProcess(rulesPath, auditPath, 15_000);
    expect(r.ok).toBe(false);
    if (r.ok) return;
    expect(r).toMatchObject({ name: 'Error', code: 'EACCES', syscall: 'open', path: lockOf(rulesPath) });
    expect(r.ms).toBeLessThan(2_000);
    expect(r.answers).toEqual(answerToEacces(lockOf(rulesPath)));
    expect(filesNow(rulesPath, auditPath)).toEqual(before);
  }, 30_000);

  it.skipIf(!WINDOWS)('on Windows, it is refused once the lock\'s wait is out, as the same file that could not be written, with the same answer, and nothing is written', async () => {
    const { dir, rulesPath, auditPath } = usedHome();
    const before = filesNow(rulesPath, auditPath);
    deny(dir, 'WD');
    const r = await deployInAnotherProcess(rulesPath, auditPath, 15_000);
    expect(r.ok).toBe(false);
    if (r.ok) return;
    expect(r).toMatchObject({ name: 'Error', code: 'EPERM', syscall: 'open', path: lockOf(rulesPath) });
    expect(r.ms).toBeGreaterThanOrEqual(LOCK_WAIT_MS);
    expect(r.ms).toBeLessThan(LOCK_WAIT_MS + 3_000);
    // Answered as EACCES is: over MCP the internal error, not the held lock's retryable one; on the dashboard a 500 that names no path.
    expect(r.answers).toEqual(answerToEacces(lockOf(rulesPath)));
    expect(r.answers.mcp.code).toBe('IRIS_INTERNAL_ERROR');
    expect(r.answers.mcp.retryable).toBe(false);
    expect(r.answers.http).toEqual({ status: 500, body: { error: 'Internal server error' } });
    expect(filesNow(rulesPath, auditPath)).toEqual(before);
  }, 30_000);

  it.skipIf(!WINDOWS)('on Windows, while it refuses new files for a moment, the change waits, then takes the lock and is made as usual', async () => {
    const { dir, rulesPath, auditPath } = usedHome();
    deny(dir, 'WD');
    const account = sid();
    // The refusal is taken off from outside the deploy's process, 500 ms after the deploy begins.
    const r = await deployInAnotherProcess(rulesPath, auditPath, 15_000, () => {
      setTimeout(() => execFile(system32('icacls.exe'), [dir, '/remove:d', `*${account}`]), 500);
    });
    expect(r).toMatchObject({ ok: true });
    expect(r.ms).toBeGreaterThanOrEqual(400);
    expect(r.ms).toBeLessThan(LOCK_WAIT_MS);
    const after = filesNow(rulesPath, auditPath);
    expect(after.lock).toBeNull();
    expect(JSON.parse(after.rules!).rules.map((rule: { name: string }) => rule.name).sort()).toEqual(['no-competitor', 'stored']);
  }, 30_000);

  it.skipIf(!WINDOWS)('on Windows, a lock file a stopped process left, that this process may not remove, is waited out as a held lock, and nothing is written', async () => {
    const { dir, rulesPath, auditPath } = usedHome();
    const lock = lockOf(rulesPath);
    writeFileSync(lock, '1 2026-01-01T00:00:00.000Z\n');
    const old = new Date(Date.now() - 60_000);
    utimesSync(lock, old, old);
    const before = filesNow(rulesPath, auditPath);
    // Removing a file takes the right to delete it or the folder's right to delete what it holds: both denied. (Node then cannot open the file to read it either.)
    deny(lock, 'D');
    deny(dir, 'DC');
    const r = await deployInAnotherProcess(rulesPath, auditPath, 15_000);
    undeny();
    expect(r.ok).toBe(false);
    if (r.ok) return;
    expect(r.name).toBe('RulesFileLockedError');
    expect(r.ms).toBeGreaterThanOrEqual(LOCK_WAIT_MS);
    expect(r.ms).toBeLessThan(LOCK_WAIT_MS + 3_000);
    expect(r.answers.mcp).toMatchObject({ code: 'IRIS_STORAGE_ERROR', retryable: true });
    expect(filesNow(rulesPath, auditPath)).toEqual(before);
  }, 30_000);
});
