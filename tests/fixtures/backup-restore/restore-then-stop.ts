/*
 * A restore that stops in the middle of its write and waits there, so the
 * test can kill it with pages already written (tests/unit/storage/
 * backup-restore.test.ts, "killed in the middle of the write").
 *
 *   restore-then-stop.ts <dbPath> <backup> <pages>
 *
 * Once at least <pages> pages are written, prints `writing` from between
 * the write's steps and blocks the thread. Past the destination's page cache
 * the write spills its pages into the database's write-ahead log,
 * uncommitted (measured on an 87 MB file: from about 3,600 pages on
 * better-sqlite3 and 500 on node:sqlite).
 */
import { writeSync } from 'node:fs';
import { restoreDatabase } from '../../../src/storage/restore.js';

const [dbPath, source, pages] = process.argv.slice(2);
await restoreDatabase(dbPath, source, {
  writeStep: {
    pages: 64,
    between: (p) => {
      const written = p.totalPages - p.remainingPages;
      if (written < Number(pages)) return;
      writeSync(1, `writing ${written} of ${p.totalPages}\n`);
      // Blocks the thread with the write transaction open, until the test kills the process.
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 120_000);
    },
  },
});
process.stdout.write('finished\n');
