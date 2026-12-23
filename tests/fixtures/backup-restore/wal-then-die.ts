/*
 * Stores traces and dies without closing, so they are committed only in
 * the write-ahead log beside the file: what an MCP client's server leaves
 * when the client is killed (tests/unit/storage/backup-restore.test.ts).
 *
 *   wal-then-die.ts <path> <prefix> <count>
 */
import { writeSync } from 'node:fs';
import { openDriver } from '../../../src/storage/driver.js';

const [path, prefix, count] = process.argv.slice(2);
const db = openDriver(path, { fileMustExist: true });
// No checkpoint: the rows stay in the log until a later connection recovers it.
db.pragma('wal_autocheckpoint = 0');
const insert = db.prepare("INSERT INTO traces (tenant_id, trace_id, agent_name, output, timestamp) VALUES ('local', ?, 'agent', ?, ?)");
for (let i = 0; i < Number(count); i++) insert.run(`${prefix}-${i}`, `the output of ${prefix}-${i}`, new Date().toISOString());
writeSync(1, 'stored\n');
process.kill(process.pid, 'SIGKILL');
