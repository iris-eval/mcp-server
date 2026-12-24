/*
 * Another process on a file whose store is stepping through background work
 * (tests/unit/storage/lock-shared.test.ts). Prints `ready` once loaded, waits
 * for a line on stdin, then prints one JSON line: when it began, when it was
 * through, and the error that stopped it, if one did.
 *
 *   node --import tsx tests/fixtures/beside-the-steps.ts insert <iris.db> <native|node>
 *     one trace stored on a connection of its own, which waits for the
 *     write lock as a store's connection does (BUSY_TIMEOUT_MS)
 *   node --import tsx tests/fixtures/beside-the-steps.ts start <iris.db> <native|node>
 *     a store started on the file (its own background work is stopped at close)
 */
import { openDriver } from '../../src/storage/driver.js';
import { BUSY_TIMEOUT_MS, SqliteAdapter } from '../../src/storage/sqlite-adapter.js';

const [mode, path, driver] = process.argv.slice(2) as ['insert' | 'start', string, 'native' | 'node'];
process.stdout.write('ready\n');
await new Promise((go) => process.stdin.once('data', go));
process.stdin.pause();
// The wall clock to the fraction of a millisecond, as the test reads it.
const now = () => performance.timeOrigin + performance.now();
const began = now();
let through: number | null = null;
let error: string | null = null;
try {
  if (mode === 'insert') {
    const db = openDriver(path, { driver, timeout: BUSY_TIMEOUT_MS });
    try {
      db.prepare("INSERT INTO traces (trace_id, agent_name, output, timestamp) VALUES ('beside', 'bot', 'stored by another process beside the steps', ?)").run(new Date().toISOString());
      // Through as its insert is: closing the connection is not part of the wait.
      through = now();
    } finally {
      db.close();
    }
  } else {
    const store = new SqliteAdapter(path, { driver, backup: false });
    try {
      await store.initialize();
      through = now();
    } finally {
      await store.close().catch(() => undefined);
    }
  }
} catch (err) {
  error = err instanceof Error ? err.message : String(err);
}
process.stdout.write(`${JSON.stringify({ began, through, error })}\n`);
