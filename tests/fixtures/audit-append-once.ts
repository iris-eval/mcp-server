/*
 * One write to the audit log from a process of its own, as another Iris
 * process makes it, timed, as one line of JSON.
 * tests/integration/audit-records-a-change-not-made.test.ts runs it while
 * the test's own process is part way through an append, holding the log's
 * lock.
 *
 *   node --import tsx tests/fixtures/audit-append-once.ts <what> <ready> <audit.log> [<rules.json> <name>]
 *
 * `what` is one of:
 *   trace    appends a trace.delete entry, as delete_trace writes it before it deletes
 *   deploy   deploys the rule <name> through the store: its rules file's lock, its entry, the file
 *   cut      appends a trace.delete entry with the disk full one byte before its newline, in a log
 *            that cannot be cut back, as one that may only be appended to is
 *
 * It creates the file <ready> just before the write, which is synchronous
 * from there, so the process holding the lock can wait for this one to be
 * waiting for it. `cut` is set on node:fs's own exports, which the store's
 * named imports read once they are synced (module.syncBuiltinESMExports);
 * every other call is the real one.
 */
import type { Mode, OpenMode, PathLike } from 'node:fs';
import { createRequire, syncBuiltinESMExports } from 'node:module';
import { appendAuditEntry, createCustomRuleStore } from '../../src/custom-rule-store.js';
import { LOCAL_TENANT } from '../../src/types/tenant.js';

const [what, ready, auditPath, rulesPath, name] = process.argv.slice(2);
const fs = createRequire(import.meta.url)('node:fs') as typeof import('node:fs');

if (what === 'cut') {
  const enospc = (): Error => Object.assign(new Error('ENOSPC: no space left on device, write'), { code: 'ENOSPC', syscall: 'write' });
  const eperm = (syscall: string): Error => Object.assign(new Error(`EPERM: operation not permitted, ${syscall}`), { code: 'EPERM', syscall });
  const { openSync, writeSync, closeSync } = fs;
  const log = new Set<number>();
  const cut = new Set<number>();
  fs.openSync = (path: PathLike, flags: OpenMode = 'r', mode?: Mode | null): number => {
    const fd = openSync(path, flags, mode);
    if (String(path) === auditPath && flags === 'a+') log.add(fd);
    return fd;
  };
  fs.writeSync = ((fd: number, buffer: NodeJS.ArrayBufferView, offset?: number, length?: number) => {
    if (!log.has(fd) || !Buffer.isBuffer(buffer)) return (writeSync as (...a: unknown[]) => number)(fd, buffer, offset, length);
    if (cut.has(fd)) throw enospc();
    cut.add(fd);
    const at = offset ?? 0;
    return writeSync(fd, buffer, at, (length ?? buffer.length - at) - 1);
  }) as typeof fs.writeSync;
  fs.closeSync = (fd: number): void => {
    log.delete(fd);
    cut.delete(fd);
    closeSync(fd);
  };
  fs.ftruncateSync = (): void => {
    throw eperm('ftruncate');
  };
  fs.truncateSync = (): void => {
    throw eperm('open');
  };
  syncBuiltinESMExports();
}

const traceEntry = { ts: new Date().toISOString(), tenantId: LOCAL_TENANT, action: 'trace.delete' as const, user: 'local', traceId: 'e'.repeat(32) };
const store = what === 'deploy' ? createCustomRuleStore({ pathFor: () => rulesPath!, auditPath }) : undefined;
store?.list(LOCAL_TENANT);
fs.writeFileSync(ready!, '');
const started = Date.now();
try {
  if (store !== undefined) store.deploy(LOCAL_TENANT, { name: name!, evalType: 'custom', severity: 'low', definition: { name: name!, type: 'regex_no_match', config: { pattern: 'Acme' } } });
  else if (what === 'trace' || what === 'cut') appendAuditEntry(traceEntry, auditPath);
  else throw new Error(`unknown write: ${what}`);
  process.stdout.write(`${JSON.stringify({ ok: true, ms: Date.now() - started, entry: what === 'deploy' ? undefined : traceEntry })}\n`);
} catch (err) {
  const e = err as Error;
  process.stdout.write(`${JSON.stringify({ ok: false, ms: Date.now() - started, name: e.name, message: e.message })}\n`);
}
