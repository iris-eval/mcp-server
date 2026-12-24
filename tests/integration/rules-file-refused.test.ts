/*
 * A rule change where the lock file beside the rules file
 * (custom-rule-store.ts, withFileLock) cannot be made, or is not a file.
 *
 * On Linux and macOS a folder that refuses new files answers EACCES, and the
 * change is refused at once. On Windows the same refusal comes as EPERM,
 * which is also what a lock being deleted by the process that held it gives
 * there, so the change waits out the lock's time (5 s) for a lock file, then
 * is refused as the file that could not be written: the same error, and the
 * same answer over MCP and on the dashboard, as the EACCES. A refusal that
 * lasts a moment ends in a change made as usual. A lock file left by a
 * process that died, and that this process may not remove, is waited out as
 * a held lock. So is a link to nothing at the lock's path, which the
 * exclusive open finds and a stat does not; one left over 30 seconds ago is
 * taken over as a stale lock is.
 *
 * Each change runs in a process of its own (tests/fixtures/deploy-once.ts)
 * with a time limit, so a wait that does not end is killed rather than
 * holding this one. Windows' EPERM is given to that process through node:fs
 * on every platform, and on Windows by a real ACL (icacls) on the folder each
 * test made, where the ACL refuses the account the tests run as; each test
 * takes off what it added before the folder is deleted.
 */
import { execFile, execFileSync, spawn } from 'node:child_process';
import { chmodSync, closeSync, existsSync, lstatSync, lutimesSync, mkdtempSync, openSync, rmSync, symlinkSync, utimesSync, writeFileSync } from 'node:fs';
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
/** The age at which a lock is taken over as stale (LOCK_STALE_MS). */
const LOCK_STALE_MS = 30_000;

/** Windows' own tools, by full path: a shell's PATH can put another whoami first. */
const system32 = (exe: string) => join(process.env.SystemRoot ?? 'C:\\Windows', 'System32', exe);
const sid = (): string => {
  const line = execFileSync(system32('whoami.exe'), ['/user', '/fo', 'csv', '/nh'], { encoding: 'utf8' }).trim();
  return line.split(',').at(-1)!.replace(/"/g, '');
};

/** What each test made, and the ACL entries it added: taken off before the folder is deleted. */
const dirs: string[] = [];
const denied: string[] = [];
/** Take off the ACL entries this test added, from each path still there. */
function undeny(): void {
  for (const path of denied.splice(0)) if (existsSync(path)) execFileSync(system32('icacls.exe'), [path, '/remove:d', `*${sid()}`]);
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

/**
 * Undefined where an ACL that denies this account creating files refuses
 * it; otherwise why not, for the skip. CI's Windows runner runs the tests as
 * the built-in Administrator, and a deploy there was made through such an
 * ACL. The note names the account's enabled privileges.
 */
function aclLetsThisAccountPast(): string | undefined {
  const dir = mkdtempSync(join(tmpdir(), 'iris-acl-check-'));
  dirs.push(dir);
  deny(dir, 'WD');
  try {
    closeSync(openSync(join(dir, 'check'), 'wx'));
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'EPERM') return undefined;
    throw err;
  }
  const enabled = execFileSync(system32('whoami.exe'), ['/priv', '/fo', 'csv', '/nh'], { encoding: 'utf8' })
    .split(/\r?\n/)
    .filter((line) => /"Enabled"\s*$/.test(line))
    .map((line) => line.split(',')[0]!.replace(/"/g, ''));
  return `an ACL that denies this account creating files did not refuse it here (a file was made in the denied folder; enabled privileges: ${enabled.join(', ') || 'none'}). The same EPERM is given through node:fs in the first block.`;
}

type Outcome =
  | { ok: true; ms: number }
  | { ok: false; ms: number; name: string; code?: string; syscall?: string; path?: string; message: string; answers: ReturnType<typeof answersTo> };

/**
 * One deploy in a process of its own, killed after `limitMs`. `refusals` is
 * the fixture's (tests/fixtures/deploy-once.ts); `whenStarting` runs once the
 * deploy is about to begin.
 */
function deployInAnotherProcess(rulesPath: string, auditPath: string, limitMs: number, options: { refusals?: string; whenStarting?: () => void } = {}): Promise<Outcome> {
  return new Promise((done, failed) => {
    const args = ['--import', 'tsx', FIXTURE, rulesPath, auditPath, 'no-competitor', ...(options.refusals ? [options.refusals] : [])];
    const child = spawn(process.execPath, args, { stdio: ['ignore', 'pipe', 'inherit'] });
    const timer = setTimeout(() => child.kill(), limitMs);
    let said = '';
    child.stdout.on('data', (chunk: Buffer) => {
      const before = said;
      said += chunk.toString('utf8');
      if (!before.includes('starting\n') && said.includes('starting\n')) options.whenStarting?.();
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

/** A refusal of the lock's creation once the wait is out: the open's EPERM, answered as the EACCES is. */
function expectRefusedAsUnwritable(r: Outcome, lock: string): void {
  expect(r.ok).toBe(false);
  if (r.ok) return;
  expect(r).toMatchObject({ name: 'Error', code: 'EPERM', syscall: 'open', path: lock });
  expect(r.ms).toBeGreaterThanOrEqual(LOCK_WAIT_MS);
  expect(r.ms).toBeLessThan(LOCK_WAIT_MS + 3_000);
  // Answered as EACCES is: over MCP the internal error, not the held lock's retryable one; on the dashboard a 500 that names no path.
  expect(r.answers).toEqual(answerToEacces(lock));
  expect(r.answers.mcp.code).toBe('IRIS_INTERNAL_ERROR');
  expect(r.answers.mcp.retryable).toBe(false);
  expect(r.answers.http).toEqual({ status: 500, body: { error: 'Internal server error' } });
}

/** A refusal for a held lock, once the wait is out: retryable. */
function expectHeld(r: Outcome): void {
  expect(r.ok).toBe(false);
  if (r.ok) return;
  expect(r.name).toBe('RulesFileLockedError');
  expect(r.ms).toBeGreaterThanOrEqual(LOCK_WAIT_MS);
  expect(r.ms).toBeLessThan(LOCK_WAIT_MS + 3_000);
  expect(r.answers.mcp).toMatchObject({ code: 'IRIS_STORAGE_ERROR', retryable: true });
}

/** A change made after a wait of about `waitedMs`: the lock taken, then released. */
function expectMadeAfter(r: Outcome, waitedMs: number, rulesPath: string, auditPath: string): void {
  expect(r).toMatchObject({ ok: true });
  expect(r.ms).toBeGreaterThanOrEqual(waitedMs - 100);
  expect(r.ms).toBeLessThan(LOCK_WAIT_MS);
  const after = filesNow(rulesPath, auditPath);
  expect(after.lock).toBeNull();
  expect(JSON.parse(after.rules!).rules.map((rule: { name: string }) => rule.name).sort()).toEqual(['no-competitor', 'stored']);
}

describe('a rule change whose lock file the system refuses with EPERM, as Windows does (given to the deploy\'s process through node:fs, on every platform)', () => {
  it('refused for good, it is refused once the lock\'s wait is out, as a file that could not be written, with the answer EACCES gets, and nothing is written', async () => {
    const { rulesPath, auditPath } = usedHome();
    const before = filesNow(rulesPath, auditPath);
    expectRefusedAsUnwritable(await deployInAnotherProcess(rulesPath, auditPath, 15_000, { refusals: 'open:all' }), lockOf(rulesPath));
    expect(filesNow(rulesPath, auditPath)).toEqual(before);
  }, 30_000);

  it('refused for a moment, as while a holder deletes the lock it released, the change waits, then takes the lock and is made as usual', async () => {
    const { rulesPath, auditPath } = usedHome();
    expectMadeAfter(await deployInAnotherProcess(rulesPath, auditPath, 15_000, { refusals: 'open:500' }), 500, rulesPath, auditPath);
  }, 30_000);

  it('a lock file a stopped process left, that this process may not remove, is waited out as a held lock, and nothing is written', async () => {
    const { rulesPath, auditPath } = usedHome();
    const lock = lockOf(rulesPath);
    writeFileSync(lock, '1 2026-01-01T00:00:00.000Z\n');
    const old = new Date(Date.now() - 2 * LOCK_STALE_MS);
    utimesSync(lock, old, old);
    const before = filesNow(rulesPath, auditPath);
    expectHeld(await deployInAnotherProcess(rulesPath, auditPath, 15_000, { refusals: 'unlink' }));
    expect(filesNow(rulesPath, auditPath)).toEqual(before);
  }, 30_000);
});

describe.skipIf(WINDOWS)('a rule change on Linux and macOS (skipped on Windows: a folder there refuses with EPERM, and a file symlink takes a privilege; the Windows block below)', () => {
  it.skipIf(process.getuid?.() === 0)('in a folder that refuses new files, it is refused at once as a file that could not be written, and nothing is written (skipped as root, whom a mode does not stop)', async () => {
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

  it('with a link to nothing at the lock\'s path, it is waited out as a held lock, and nothing is written', async () => {
    const { dir, rulesPath, auditPath } = usedHome();
    const lock = lockOf(rulesPath);
    symlinkSync(join(dir, 'nowhere'), lock);
    const before = filesNow(rulesPath, auditPath);
    expectHeld(await deployInAnotherProcess(rulesPath, auditPath, 15_000));
    expect(filesNow(rulesPath, auditPath)).toEqual(before);
    expect(lstatSync(lock).isSymbolicLink()).toBe(true);
    expect(existsSync(join(dir, 'nowhere'))).toBe(false);
  }, 30_000);

  it('with a link to nothing at the lock\'s path left over 30 seconds ago, it is taken over as a stale lock and the change is made', async () => {
    const { dir, rulesPath, auditPath } = usedHome();
    const lock = lockOf(rulesPath);
    symlinkSync(join(dir, 'nowhere'), lock);
    const old = new Date(Date.now() - 2 * LOCK_STALE_MS);
    lutimesSync(lock, old, old);
    const r = await deployInAnotherProcess(rulesPath, auditPath, 15_000);
    expect(r).toMatchObject({ ok: true });
    expect(r.ms).toBeLessThan(LOCK_WAIT_MS);
    const after = filesNow(rulesPath, auditPath);
    expect(JSON.parse(after.rules!).rules.map((rule: { name: string }) => rule.name).sort()).toEqual(['no-competitor', 'stored']);
    expect(() => lstatSync(lock)).toThrow(expect.objectContaining({ code: 'ENOENT' }));
    expect(existsSync(join(dir, 'nowhere'))).toBe(false);
  }, 30_000);
});

describe.skipIf(!WINDOWS)('a rule change on Windows, with a real ACL set by icacls (skipped on Linux and macOS: a folder there refuses with EACCES at once; the block above)', () => {
  it('in a folder that refuses new files, it is refused once the lock\'s wait is out, as the same file that could not be written, with the same answer, and nothing is written', async ({ skip }) => {
    const past = aclLetsThisAccountPast();
    if (past !== undefined) skip(past);
    const { dir, rulesPath, auditPath } = usedHome();
    const before = filesNow(rulesPath, auditPath);
    deny(dir, 'WD');
    expectRefusedAsUnwritable(await deployInAnotherProcess(rulesPath, auditPath, 15_000), lockOf(rulesPath));
    expect(filesNow(rulesPath, auditPath)).toEqual(before);
  }, 30_000);

  it('in a folder that refuses new files for a moment, the change waits, then takes the lock and is made as usual', async ({ skip }) => {
    const past = aclLetsThisAccountPast();
    if (past !== undefined) skip(past);
    const { dir, rulesPath, auditPath } = usedHome();
    deny(dir, 'WD');
    const account = sid();
    // The refusal is taken off from outside the deploy's process, 500 ms after the deploy begins.
    const r = await deployInAnotherProcess(rulesPath, auditPath, 15_000, {
      whenStarting: () => setTimeout(() => execFile(system32('icacls.exe'), [dir, '/remove:d', `*${account}`]), 500),
    });
    expectMadeAfter(r, 500, rulesPath, auditPath);
  }, 30_000);

  it('a lock file a stopped process left, that this process may not remove, is waited out as a held lock, and nothing is written', async ({ skip }) => {
    const past = aclLetsThisAccountPast();
    if (past !== undefined) skip(past);
    const { dir, rulesPath, auditPath } = usedHome();
    const lock = lockOf(rulesPath);
    writeFileSync(lock, '1 2026-01-01T00:00:00.000Z\n');
    const old = new Date(Date.now() - 2 * LOCK_STALE_MS);
    utimesSync(lock, old, old);
    const before = filesNow(rulesPath, auditPath);
    // Removing a file takes the right to delete it or the folder's right to delete what it holds: both denied. (A read of the file is refused then too, measured: EPERM.)
    deny(lock, 'D');
    deny(dir, 'DC');
    const r = await deployInAnotherProcess(rulesPath, auditPath, 15_000);
    undeny();
    expectHeld(r);
    expect(filesNow(rulesPath, auditPath)).toEqual(before);
  }, 30_000);
});
