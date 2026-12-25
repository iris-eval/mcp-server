/*
 * A rules file whose lock another Iris process holds, and what the files
 * hold around a change refused for it.
 *
 * The lock is the store's own (custom-rule-store.ts, withFileLock): a file
 * next to the rules file, created with the exclusive flag, holding the
 * holder's pid and the time. It is held here as a process holds it, from a
 * second handle in this one or from a second process, and released by the
 * one that made it.
 */
import { spawn } from 'node:child_process';
import { closeSync, existsSync, openSync, readFileSync, unlinkSync, writeSync } from 'node:fs';

export const lockOf = (rulesPath: string): string => `${rulesPath}.lock`;

/** Holds the lock from a second handle in this process; the returned function releases it. */
export function holdHere(rulesPath: string): () => void {
  const lock = lockOf(rulesPath);
  const fd = openSync(lock, 'wx', 0o600);
  try {
    writeSync(fd, `${process.pid} ${new Date().toISOString()}\n`);
  } finally {
    closeSync(fd);
  }
  return () => unlinkSync(lock);
}

/** The holder: takes the lock, says so, and releases it when its stdin closes. */
const HOLDER = `
const fs = require('node:fs');
const lock = process.argv[process.argv.length - 1];
const fd = fs.openSync(lock, 'wx', 0o600);
fs.writeSync(fd, process.pid + ' ' + new Date().toISOString() + '\\n');
fs.closeSync(fd);
process.stdout.write('held\\n');
process.stdin.on('end', () => { fs.unlinkSync(lock); process.exit(0); });
process.stdin.resume();
`;

/** Holds the lock from a second process; resolves once it is held, to a function that releases it and waits for the process to end. */
export async function holdFromAnotherProcess(rulesPath: string): Promise<{ pid: number; release: () => Promise<void> }> {
  const child = spawn(process.execPath, ['-e', HOLDER, lockOf(rulesPath)], { stdio: ['pipe', 'pipe', 'inherit'] });
  await new Promise<void>((held, failed) => {
    let said = '';
    child.stdout.on('data', (chunk: Buffer) => {
      said += chunk.toString('utf8');
      if (said.includes('held\n')) held();
    });
    child.once('error', failed);
    child.once('exit', (code) => failed(new Error(`the holder exited (${code}) before it held the lock`)));
  });
  const ended = new Promise<void>((done) => child.once('exit', () => done()));
  return {
    pid: child.pid as number,
    release: async () => {
      child.stdin.end();
      await ended;
    },
  };
}

/** What the rules file, the audit log and the lock hold now: null for a file that is not there. */
export function filesNow(rulesPath: string, auditPath: string): { rules: string | null; audit: string | null; lock: string | null } {
  const read = (path: string): string | null => (existsSync(path) ? readFileSync(path, 'utf8') : null);
  return { rules: read(rulesPath), audit: read(auditPath), lock: read(lockOf(rulesPath)) };
}
