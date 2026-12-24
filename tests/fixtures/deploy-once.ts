/*
 * One rule deployed in a process of its own, timed, with how MCP and the
 * dashboard answer it when it is refused, as one line of JSON.
 * tests/integration/rules-file-refused.test.ts runs it with a time limit, so
 * a wait that does not end is killed rather than waited on. It prints
 * "starting" just before the deploy, which is synchronous from there.
 *
 *   node --import tsx tests/fixtures/deploy-once.ts <rules.json> <audit.log> <name> [refusals]
 *
 * `refusals` gives this process the EPERM that Windows gives where the
 * system refuses the lock file, on any platform: `open:<ms>` for the lock's
 * exclusive open during the deploy's first <ms>, `open:all` for every one,
 * and `unlink` for removing the lock file. They are set on node:fs's own
 * exports, which the store's named imports read once they are synced
 * (module.syncBuiltinESMExports). Every other call is the real one.
 */
import type { Mode, OpenMode, PathLike } from 'node:fs';
import { createRequire, syncBuiltinESMExports } from 'node:module';
import { createCustomRuleStore } from '../../src/custom-rule-store.js';
import { LOCAL_TENANT } from '../../src/types/tenant.js';
import { answersTo } from '../helpers/rule-change-answers.js';

const [rulesPath, auditPath, name, refusals = ''] = process.argv.slice(2);
const lock = `${rulesPath}.lock`;
let started = 0;

/** The error Node gives for a call Windows refuses (UV_EPERM there). */
const eperm = (syscall: string) =>
  Object.assign(new Error(`EPERM: operation not permitted, ${syscall} '${lock}'`), { errno: process.platform === 'win32' ? -4048 : -1, code: 'EPERM', syscall, path: lock });

const fs = createRequire(import.meta.url)('node:fs') as typeof import('node:fs');
for (const refusal of refusals.split(',').filter(Boolean)) {
  const [call, forMs] = refusal.split(':');
  if (call === 'open') {
    const open = fs.openSync;
    const lasts = forMs === 'all' ? Number.POSITIVE_INFINITY : Number(forMs);
    fs.openSync = (path: PathLike, flags: OpenMode, mode?: Mode | null): number => {
      if (path === lock && flags === 'wx' && Date.now() - started < lasts) throw eperm('open');
      return open(path, flags, mode);
    };
  } else if (call === 'unlink') {
    const unlink = fs.unlinkSync;
    fs.unlinkSync = (path: PathLike): void => {
      if (path === lock) throw eperm('unlink');
      unlink(path);
    };
  } else {
    throw new Error(`unknown refusal: ${refusal}`);
  }
}
syncBuiltinESMExports();

const store = createCustomRuleStore({ pathFor: () => rulesPath, auditPath });
process.stdout.write('starting\n');
started = Date.now();
try {
  store.deploy(LOCAL_TENANT, { name, evalType: 'custom', severity: 'low', definition: { name, type: 'regex_no_match', config: { pattern: 'Acme' } } });
  process.stdout.write(`${JSON.stringify({ ok: true, ms: Date.now() - started })}\n`);
} catch (err) {
  const e = err as NodeJS.ErrnoException;
  process.stdout.write(`${JSON.stringify({ ok: false, ms: Date.now() - started, name: e.name, code: e.code, syscall: e.syscall, path: e.path, message: e.message, answers: answersTo(err) })}\n`);
}
