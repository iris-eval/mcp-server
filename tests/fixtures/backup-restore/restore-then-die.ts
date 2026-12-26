/*
 * A restore that kills its own process at one point, as a kill -9 or a
 * power cut would (tests/unit/storage/backup-restore.test.ts):
 *
 *   restore-then-die.ts <dbPath> <backup> keep|committed
 *
 * keep: as it begins the copy of the database it replaces, once the file
 * that copy is written to exists. committed: once its write has committed,
 * before it reads the result back. Prints `finished` only if it lived.
 */
import { restoreDatabase } from '../../../src/storage/restore.js';

const [dbPath, source, point] = process.argv.slice(2);
const die = (): void => {
  process.kill(process.pid, 'SIGKILL');
  // The signal can land a moment later: nothing after this line may run.
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 60_000);
};
await restoreDatabase(dbPath, source, point === 'keep' ? { keepExec: die } : { afterWrite: die });
process.stdout.write('finished\n');
