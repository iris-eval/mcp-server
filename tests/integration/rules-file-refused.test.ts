/*
 * A rule change where the lock file beside the rules file
 * (custom-rule-store.ts, withFileLock) cannot be made, or is not a file, made
 * so by the file system itself. Each case runs on every platform and asserts
 * what that platform's file system gives.
 *
 * A folder refuses new files by its mode on Linux and macOS, and by an ACL
 * set with icacls on Windows. A mode answers EACCES, and the change is
 * refused at once. An ACL answers EPERM, which is also what a lock being
 * deleted by the process that held it gives there, so the change waits out
 * the lock's time (5 s) for a lock file, then is refused as the file that
 * could not be written: the same error, and the same answer over MCP and on
 * the dashboard, as the EACCES. Under an ACL, a refusal that lasts a moment
 * ends in a change made as usual; under a mode, the change is refused before
 * it ends. A stale lock this process may not remove is waited out as a held
 * lock. Root passes a mode, and an account with the privileges to pass an
 * ACL passes it (CI's Windows runner runs the tests as the built-in
 * Administrator): for them each of these changes is made.
 *
 * A link to nothing at the lock's path, which the exclusive open finds and a
 * stat does not, is waited out as a held lock on Linux and macOS; one left
 * over 30 seconds ago is taken over as a stale lock is. On Windows the link
 * is a junction, and the change is refused as a write that failed, whatever
 * the link's age: nothing is written, and the link is taken away.
 *
 * The same refusals are given through a mock of node:fs, on every platform,
 * in tests/unit/custom-rule-store-lock-refused.test.ts. Here each change runs
 * in a process of its own (tests/fixtures/deploy-once.ts) with a time limit,
 * so a wait that does not end is killed rather than holding this one. The
 * ACLs refuse the account the tests run as, on a folder the test made, and
 * the tests take off the entries they added and no others.
 */
import { execFile, execFileSync, spawn } from 'node:child_process';
import { chmodSync, closeSync, existsSync, lstatSync, lutimesSync, mkdtempSync, openSync, readdirSync, rmSync, symlinkSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { createCustomRuleStore } from '../../src/custom-rule-store.js';
import { LOCAL_TENANT } from '../../src/types/tenant.js';
import { filesNow, lockOf } from '../helpers/held-rules-file.js';
import { answersTo, unwritableAnswers } from '../helpers/rule-change-answers.js';

const WINDOWS = process.platform === 'win32';
const FIXTURE = resolve(import.meta.dirname, '../fixtures/deploy-once.ts');
/** The time the store waits for the lock (LOCK_WAIT_MS). */
const LOCK_WAIT_MS = 5_000;
/** The age at which a lock is taken over as stale (LOCK_STALE_MS). */
const LOCK_STALE_MS = 30_000;

/** Windows' own tools, by full path: a shell's PATH can put another whoami first. */
const system32 = (exe: string) => join(process.env.SystemRoot ?? 'C:\\Windows', 'System32', exe);
let account: string | undefined;
const sid = (): string => {
  account ??= execFileSync(system32('whoami.exe'), ['/user', '/fo', 'csv', '/nh'], { encoding: 'utf8' }).trim().split(',').at(-1)!.replace(/"/g, '');
  return account;
};

/** The folders the tests made, and the paths in them they added an ACL entry to. */
const dirs: string[] = [];
const denied: string[] = [];
/** Take off the ACL entries the test added, from each path still there. Never throws: what it could not do, it says. */
function undeny(): void {
  for (const path of denied.splice(0)) {
    if (!existsSync(path)) continue;
    try {
      execFileSync(system32('icacls.exe'), [path, '/remove:d', `*${sid()}`], { stdio: 'pipe' });
    } catch (err) {
      process.stderr.write(`could not take the test's ACL entry off ${path}: ${(err as Error).message}\n`);
    }
  }
}
afterEach(() => {
  undeny();
  for (const d of dirs.splice(0)) {
    try {
      if (!WINDOWS) chmodSync(d, 0o700);
      rmSync(d, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
    } catch (err) {
      process.stderr.write(`could not remove the test's folder ${d}: ${(err as Error).message}\n`);
    }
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
  execFileSync(system32('icacls.exe'), [path, '/deny', `*${sid()}:(${rights})`], { stdio: 'pipe' });
  denied.push(path);
}

let aclCheck: { binds: boolean } | undefined;
/**
 * Whether an ACL that denies this account creating files refuses it.
 * Checked once, on a folder of its own: after the deny, a file is made in
 * it. CI's Windows runner runs the tests as the built-in Administrator, and
 * a deploy there was made through each of these ACLs.
 */
function aclBindsThisAccount(): boolean {
  if (aclCheck !== undefined) return aclCheck.binds;
  const dir = mkdtempSync(join(tmpdir(), 'iris-acl-check-'));
  dirs.push(dir);
  deny(dir, 'WD');
  let binds = false;
  try {
    closeSync(openSync(join(dir, 'check'), 'wx'));
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== 'EPERM') throw err;
    binds = true;
  }
  undeny();
  aclCheck = { binds };
  return binds;
}

/**
 * Whether a folder's refusal of new files stops this account: a mode stops
 * any account but root, an ACL an account it binds. Asked before a test sets
 * a refusal of its own, which the ACL check would take off.
 */
const refusalBinds = (): boolean => (WINDOWS ? aclBindsThisAccount() : process.getuid?.() !== 0);

/** Refuse this account new files in `dir`: by its mode on Linux and macOS, by an ACL on Windows. */
function refuseNewFiles(dir: string): void {
  if (WINDOWS) deny(dir, 'WD');
  else chmodSync(dir, 0o500);
}

/** A link at `lock` to a path where nothing is: a symbolic link on Linux and macOS, a junction on Windows. */
function linkToNothing(dir: string, lock: string): string {
  const nowhere = join(dir, 'nowhere');
  symlinkSync(nowhere, lock, WINDOWS ? 'junction' : undefined);
  return nowhere;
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

/** A refusal for a held lock, once the wait is out: retryable. */
function expectHeld(r: Outcome): void {
  expect(r.ok).toBe(false);
  if (r.ok) return;
  expect(r.name).toBe('RulesFileLockedError');
  expect(r.ms).toBeGreaterThanOrEqual(LOCK_WAIT_MS);
  expect(r.ms).toBeLessThan(LOCK_WAIT_MS + 3_000);
  expect(r.answers.mcp).toMatchObject({ code: 'IRIS_STORAGE_ERROR', retryable: true });
}

/** Made: the lock taken and released, both rules in the file. */
function expectMade(r: Outcome, rulesPath: string, auditPath: string): void {
  expect(r).toMatchObject({ ok: true });
  expect(r.ms).toBeLessThan(LOCK_WAIT_MS);
  const after = filesNow(rulesPath, auditPath);
  expect(after.lock).toBeNull();
  expect(JSON.parse(after.rules!).rules.map((rule: { name: string }) => rule.name).sort()).toEqual(['no-competitor', 'stored']);
}

/** Refused as the file that could not be written: EACCES at once under a mode; EPERM under an ACL, once the lock's wait is out, answered as the EACCES is. */
function expectUnwritable(r: Outcome, lock: string): void {
  expect(r.ok).toBe(false);
  if (r.ok) return;
  expect(r).toMatchObject({ name: 'Error', code: WINDOWS ? 'EPERM' : 'EACCES', syscall: 'open', path: lock });
  if (WINDOWS) {
    expect(r.ms).toBeGreaterThanOrEqual(LOCK_WAIT_MS);
    expect(r.ms).toBeLessThan(LOCK_WAIT_MS + 3_000);
  } else {
    expect(r.ms).toBeLessThan(2_000);
  }
  // Over MCP the internal error, not the held lock's retryable one; on the dashboard a 500 that names no path.
  expect(r.answers).toEqual(unwritableAnswers(lock));
  expect(r.answers.mcp).toMatchObject({ code: 'IRIS_INTERNAL_ERROR', retryable: false });
  expect(r.answers.http).toEqual({ status: 500, body: { error: 'Internal server error' } });
}

/** Windows: the change is refused as a write that failed, and the link is taken away. */
function expectWriteFailed(r: Outcome, lock: string, nowhere: string): void {
  expect(r).toMatchObject({ ok: false, name: 'Error', code: 'EISDIR', syscall: 'write' });
  if (r.ok) return;
  expect(r.answers.mcp).toMatchObject({ code: 'IRIS_INTERNAL_ERROR', retryable: false });
  expect(() => lstatSync(lock)).toThrow(expect.objectContaining({ code: 'ENOENT' }));
  expect(readdirSync(nowhere)).toEqual([]);
}

describe('a rule change the file system refuses, on each platform', () => {
  it('a folder that refuses new files: refused, nothing written (at once by a mode, after the lock\'s wait by an ACL); made where the refusal does not bind', async () => {
    const binds = refusalBinds();
    const { dir, rulesPath, auditPath } = usedHome();
    const before = filesNow(rulesPath, auditPath);
    refuseNewFiles(dir);
    const r = await deployInAnotherProcess(rulesPath, auditPath, 15_000);
    if (binds) {
      expectUnwritable(r, lockOf(rulesPath));
      expect(filesNow(rulesPath, auditPath)).toEqual(before);
    } else {
      expectMade(r, rulesPath, auditPath);
    }
  }, 30_000);

  it('a folder that refuses new files for a moment: made once it ends under an ACL, refused at once by a mode; made where the refusal does not bind', async () => {
    const binds = refusalBinds();
    const { dir, rulesPath, auditPath } = usedHome();
    const before = filesNow(rulesPath, auditPath);
    refuseNewFiles(dir);
    const who = WINDOWS ? sid() : '';
    // The refusal is taken off from outside the deploy's process, 500 ms after the deploy begins.
    let lifted: Promise<void> | undefined;
    const r = await deployInAnotherProcess(rulesPath, auditPath, 15_000, () => {
      lifted = new Promise((done, failed) =>
        setTimeout(() => {
          if (WINDOWS) execFile(system32('icacls.exe'), [dir, '/remove:d', `*${who}`], (err) => (err ? failed(err) : done()));
          else {
            chmodSync(dir, 0o700);
            done();
          }
        }, 500),
      );
    });
    await lifted;
    if (!binds) {
      expectMade(r, rulesPath, auditPath);
    } else if (WINDOWS) {
      expectMade(r, rulesPath, auditPath);
      expect(r.ms).toBeGreaterThanOrEqual(400);
    } else {
      expectUnwritable(r, lockOf(rulesPath));
      expect(filesNow(rulesPath, auditPath)).toEqual(before);
    }
  }, 30_000);

  it('a stale lock this process may not remove: waited out as a held lock, nothing written; taken over and made where the refusal does not bind', async () => {
    const binds = refusalBinds();
    const { dir, rulesPath, auditPath } = usedHome();
    const lock = lockOf(rulesPath);
    writeFileSync(lock, '1 2026-01-01T00:00:00.000Z\n');
    const old = new Date(Date.now() - 2 * LOCK_STALE_MS);
    utimesSync(lock, old, old);
    const before = filesNow(rulesPath, auditPath);
    // On Windows removing a file takes the right to delete it or the folder's right to delete what it holds: both denied (a read of the file is refused then too, measured: EPERM). On Linux and macOS it takes the folder's write permission, which its mode takes away.
    if (WINDOWS) {
      deny(lock, 'D');
      deny(dir, 'DC');
    } else {
      chmodSync(dir, 0o500);
    }
    const r = await deployInAnotherProcess(rulesPath, auditPath, 15_000);
    undeny();
    if (binds) {
      expectHeld(r);
      expect(filesNow(rulesPath, auditPath)).toEqual(before);
    } else {
      expectMade(r, rulesPath, auditPath);
    }
  }, 30_000);

  it('a link to nothing at the lock\'s path: waited out as a held lock on Linux and macOS, refused as a write that failed on Windows; nothing written', async () => {
    const { dir, rulesPath, auditPath } = usedHome();
    const lock = lockOf(rulesPath);
    const nowhere = linkToNothing(dir, lock);
    const before = filesNow(rulesPath, auditPath);
    const r = await deployInAnotherProcess(rulesPath, auditPath, 15_000);
    if (WINDOWS) {
      expectWriteFailed(r, lock, nowhere);
    } else {
      expectHeld(r);
      expect(lstatSync(lock).isSymbolicLink()).toBe(true);
      expect(existsSync(nowhere)).toBe(false);
    }
    expect(filesNow(rulesPath, auditPath)).toEqual(before);
  }, 30_000);

  it('a link to nothing left over 30 seconds ago: taken over and made on Linux and macOS; refused on Windows, as a new one is', async () => {
    const { dir, rulesPath, auditPath } = usedHome();
    const lock = lockOf(rulesPath);
    const nowhere = linkToNothing(dir, lock);
    const old = new Date(Date.now() - 2 * LOCK_STALE_MS);
    lutimesSync(lock, old, old);
    const before = filesNow(rulesPath, auditPath);
    const r = await deployInAnotherProcess(rulesPath, auditPath, 15_000);
    if (WINDOWS) {
      expectWriteFailed(r, lock, nowhere);
      expect(filesNow(rulesPath, auditPath)).toEqual(before);
    } else {
      expectMade(r, rulesPath, auditPath);
      expect(() => lstatSync(lock)).toThrow(expect.objectContaining({ code: 'ENOENT' }));
      expect(existsSync(nowhere)).toBe(false);
    }
  }, 30_000);
});
