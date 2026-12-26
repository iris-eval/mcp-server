/*
 * A server storing a trace every few milliseconds until its stdin closes
 * (tests/unit/storage/backup-restore.test.ts: a backup taken meanwhile).
 *
 *   write-loop.ts <path>
 */
import { SqliteAdapter } from '../../../src/storage/sqlite-adapter.js';
import { LOCAL_TENANT } from '../../../src/types/tenant.js';
import type { Trace } from '../../../src/types/trace.js';

const s = new SqliteAdapter(process.argv[2]);
await s.initialize();
let stop = false;
let n = 0;
process.stdin.resume();
process.stdin.on('end', () => (stop = true));
while (!stop) {
  await s.insertTrace(LOCAL_TENANT, { trace_id: `live-${n}`, agent_name: 'agent', output: `written while the backup ran ${n}`, timestamp: new Date().toISOString() } as Trace);
  if (n++ === 10) process.stdout.write('writing\n');
  await new Promise((r) => setTimeout(r, 5));
}
await s.close();
process.stdout.write(`${n}\n`);
process.exit(0);
