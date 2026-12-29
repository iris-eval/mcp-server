/*
 * Holds an Iris database open in its own process, the way a server does,
 * until its stdin closes (tests/unit/storage/backup-restore.test.ts).
 *
 *   hold.ts <path> open|immediate|exclusive|server [native|node]
 *
 * open: a connection that has read the file. immediate: one holding a write
 * transaction (BEGIN IMMEDIATE). exclusive: one holding the file against
 * every other SQLite connection, readers included (BEGIN EXCLUSIVE, on a file
 * kept with a rollback journal). server: an initialized SqliteAdapter, an MCP
 * client's server as it sits idle. Prints `held` once it holds the file.
 */
import { openDriver } from '../../../src/storage/driver.js';
import { SqliteAdapter } from '../../../src/storage/sqlite-adapter.js';

const [path, mode, driver] = process.argv.slice(2);
const choice = driver === 'native' || driver === 'node' ? driver : undefined;
let close: () => Promise<void> | void;
if (mode === 'server') {
  const s = new SqliteAdapter(path);
  await s.initialize();
  close = () => s.close();
} else {
  const db = openDriver(path, { fileMustExist: true, ...(choice ? { driver: choice } : {}) });
  db.prepare('SELECT COUNT(*) AS n FROM sqlite_master').get();
  if (mode === 'immediate') db.exec('BEGIN IMMEDIATE');
  if (mode === 'exclusive') db.exec('BEGIN EXCLUSIVE');
  close = () => db.close();
}
process.stdout.write('held\n');
process.stdin.resume();
process.stdin.on('end', async () => {
  await close();
  process.exit(0);
});
