/*
 * The rules file's lock (custom-rule-store.ts, withFileLock) under the
 * refusals a file system gives on one platform or another, given here by a
 * mock of node:fs for the lock's path alone, so every platform and every CI
 * cell runs them. Every other call is the real one, on a folder each test
 * made.
 *
 * - EPERM at the lock's exclusive open, as Windows gives it in a folder that
 *   refuses new files, and while a holder deletes the lock it just released.
 *   Refused for good, the change waits out the lock's time (5 s), then is
 *   refused as the file that could not be written, with the answers a POSIX
 *   folder's EACCES gets. Refused for a few tries, it takes the lock.
 * - A stale lock file this process may not remove (EPERM at the unlink):
 *   waited out as a held lock.
 * - A link to nothing at the lock's path, as Linux and macOS have it: the
 *   exclusive open finds it (EEXIST), a stat follows it to nothing (ENOENT),
 *   an lstat sees the link. Waited out as a held lock; taken over once it is
 *   older than a stale lock.
 *
 * The loop is synchronous, so a version of it that goes round without
 * sleeping would hold the test for good. The mock counts the lock's opens
 * and answers past MAX_TRIES with an error of its own, which the loop
 * throws: such a version fails here in milliseconds.
 */
import { mkdtempSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createCustomRuleStore } from '../../src/custom-rule-store.js';
import { LOCAL_TENANT } from '../../src/types/tenant.js';
import { filesNow } from '../helpers/held-rules-file.js';
import { answersTo, unwritableAnswers } from '../helpers/rule-change-answers.js';

const fsState = vi.hoisted(() => ({
  /** The lock's path; no call is changed while it is empty. */
  lock: '',
  /** The code the lock's exclusive open answers on try `n` (from 1), or undefined for the real open. */
  open: (_n: number): string | undefined => undefined,
  /** The lock's path is a link to nothing, this old. */
  link: undefined as undefined | { ageMs: number },
  /** Removing the lock's path answers EPERM. */
  unlinkRefused: false,
  /** The lock's exclusive opens so far. */
  tries: 0,
}));

/** More opens than a wait of 5 s at one try per 15 ms makes (about 330). */
const MAX_TRIES = vi.hoisted(() => 2_000);

vi.mock('node:fs', async (importOriginal) => {
  const real = await importOriginal<typeof import('node:fs')>();
  const { getSystemErrorMap } = await import('node:util');
  /** The error Node gives for `code` on this platform, with its errno and words. */
  const failure = (code: string, syscall: string, path: string) => {
    const [errno, [, words]] = [...getSystemErrorMap()].find(([, [name]]) => name === code)!;
    return Object.assign(new Error(`${code}: ${words}, ${syscall} '${path}'`), { errno, code, syscall, path });
  };
  const isLock = (path: unknown) => fsState.lock !== '' && path === fsState.lock;
  return {
    ...real,
    openSync: (path: import('node:fs').PathLike, flags: import('node:fs').OpenMode, mode?: import('node:fs').Mode | null) => {
      if (isLock(path) && flags === 'wx') {
        fsState.tries += 1;
        if (fsState.tries > MAX_TRIES) throw new Error(`the lock was opened ${MAX_TRIES} times: the wait goes round without sleeping`);
        if (fsState.link) throw failure('EEXIST', 'open', String(path));
        const code = fsState.open(fsState.tries);
        if (code !== undefined) throw failure(code, 'open', String(path));
      }
      return real.openSync(path, flags, mode);
    },
    statSync: ((path: import('node:fs').PathLike, options?: import('node:fs').StatSyncOptions) => {
      if (isLock(path) && fsState.link) throw failure('ENOENT', 'stat', String(path));
      return real.statSync(path, options);
    }) as typeof real.statSync,
    lstatSync: ((path: import('node:fs').PathLike, options?: import('node:fs').StatSyncOptions) => {
      if (isLock(path) && fsState.link) return { mtimeMs: Date.now() - fsState.link.ageMs, isSymbolicLink: () => true };
      return real.lstatSync(path, options);
    }) as typeof real.lstatSync,
    unlinkSync: (path: import('node:fs').PathLike) => {
      if (isLock(path) && fsState.unlinkRefused) throw failure('EPERM', 'unlink', String(path));
      if (isLock(path) && fsState.link) {
        fsState.link = undefined;
        return;
      }
      real.unlinkSync(path);
    },
  };
});

/** The time the store waits for the lock (LOCK_WAIT_MS). */
const LOCK_WAIT_MS = 5_000;
/** The age at which a lock is taken over as stale (LOCK_STALE_MS). */
const LOCK_STALE_MS = 30_000;

let dir: string;
let rulesPath: string;
let auditPath: string;
let lock: string;

const store = () => createCustomRuleStore({ pathFor: () => rulesPath, auditPath });
const rule = (name: string) => ({ name, evalType: 'custom' as const, severity: 'low' as const, definition: { name, type: 'min_length' as const, config: { min_length: 10 } } });

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'iris-lock-refused-'));
  rulesPath = join(dir, 'custom-rules.json');
  auditPath = join(dir, 'audit.log');
  lock = `${rulesPath}.lock`;
  store().deploy(LOCAL_TENANT, rule('stored'));
  Object.assign(fsState, { lock, open: () => undefined, link: undefined, unlinkRefused: false, tries: 0 });
});

afterEach(() => {
  Object.assign(fsState, { lock: '', open: () => undefined, link: undefined, unlinkRefused: false, tries: 0 });
  rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
});

/** One deploy, timed: what it threw, if it threw. */
function deploy(): { ms: number; thrown?: unknown } {
  const started = Date.now();
  try {
    store().deploy(LOCAL_TENANT, rule('no-competitor'));
    return { ms: Date.now() - started };
  } catch (thrown) {
    return { ms: Date.now() - started, thrown };
  }
}

/** Refused once the lock's wait is out, as a held lock: retryable, 503. */
function expectHeld(r: { ms: number; thrown?: unknown }): void {
  expect((r.thrown as Error | undefined)?.name).toBe('RulesFileLockedError');
  expect(r.ms).toBeGreaterThanOrEqual(LOCK_WAIT_MS);
  expect(r.ms).toBeLessThan(LOCK_WAIT_MS + 3_000);
  const answers = answersTo(r.thrown);
  expect(answers.mcp).toMatchObject({ code: 'IRIS_STORAGE_ERROR', retryable: true });
  expect(answers.http.status).toBe(503);
}

/** Made: the lock taken and released, both rules in the file. */
function expectMade(r: { ms: number; thrown?: unknown }): void {
  expect(r.thrown).toBeUndefined();
  const after = filesNow(rulesPath, auditPath);
  expect(after.lock).toBeNull();
  expect(JSON.parse(after.rules!).rules.map((x: { name: string }) => x.name).sort()).toEqual(['no-competitor', 'stored']);
}

describe('the rules file\'s lock when its creation is refused with EPERM, as Windows refuses it', () => {
  it('refused for good, the change waits out the lock\'s time, then is refused as a file that could not be written, with the answers EACCES gets, and nothing is written', () => {
    fsState.open = () => 'EPERM';
    const before = filesNow(rulesPath, auditPath);
    const r = deploy();
    expect(r.thrown).toMatchObject({ name: 'Error', code: 'EPERM', syscall: 'open', path: lock });
    expect(r.ms).toBeGreaterThanOrEqual(LOCK_WAIT_MS);
    expect(r.ms).toBeLessThan(LOCK_WAIT_MS + 3_000);
    // It waited, trying again, rather than answering at the first refusal.
    expect(fsState.tries).toBeGreaterThan(50);
    // Answered as EACCES is: over MCP the internal error, not the held lock's retryable one; on the dashboard a 500 that names no path.
    expect(answersTo(r.thrown)).toEqual(unwritableAnswers(lock));
    expect(answersTo(r.thrown).mcp).toMatchObject({ code: 'IRIS_INTERNAL_ERROR', retryable: false });
    expect(answersTo(r.thrown).http).toEqual({ status: 500, body: { error: 'Internal server error' } });
    expect(filesNow(rulesPath, auditPath)).toEqual(before);
  }, 20_000);

  it('refused for the first 20 tries, as while a holder deletes the lock it released, the change waits, then takes the lock and is made', () => {
    fsState.open = (n) => (n <= 20 ? 'EPERM' : undefined);
    const r = deploy();
    expectMade(r);
    expect(fsState.tries).toBe(21);
    // Twenty waits of 15 ms between the tries.
    expect(r.ms).toBeGreaterThanOrEqual(19 * 15);
    expect(r.ms).toBeLessThan(LOCK_WAIT_MS);
  }, 20_000);
});

describe('a stale lock file this process may not remove (EPERM at the unlink)', () => {
  it('is waited out as a held lock, and nothing is written', () => {
    writeFileSync(lock, '1 2026-01-01T00:00:00.000Z\n');
    const old = new Date(Date.now() - 2 * LOCK_STALE_MS);
    utimesSync(lock, old, old);
    fsState.unlinkRefused = true;
    const before = filesNow(rulesPath, auditPath);
    expectHeld(deploy());
    expect(filesNow(rulesPath, auditPath)).toEqual(before);
  }, 20_000);
});

describe('a link to nothing at the lock\'s path, as Linux and macOS have it (the open finds it, a stat does not, an lstat does)', () => {
  it('is waited out as a held lock, and nothing is written', () => {
    fsState.link = { ageMs: 0 };
    const before = filesNow(rulesPath, auditPath);
    expectHeld(deploy());
    expect(filesNow(rulesPath, auditPath)).toEqual(before);
    expect(fsState.link).toBeDefined();
  }, 20_000);

  it('older than a stale lock, it is taken over: the link is removed and the change is made', () => {
    fsState.link = { ageMs: 2 * LOCK_STALE_MS };
    const r = deploy();
    expectMade(r);
    expect(fsState.link).toBeUndefined();
    expect(fsState.tries).toBe(2);
    expect(r.ms).toBeLessThan(LOCK_WAIT_MS);
  }, 20_000);
});
