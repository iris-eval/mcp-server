/*
 * `iris-eval backup [<file>]` (0.26.0): a copy of the database, safe to take
 * while servers use it, checked with SQLite's integrity_check before it is
 * given its name (storage/backup.ts, writeBackup).
 *
 * With no file it writes to `backups/` under the Iris home, owner-only, and
 * never to the directory the command runs from: a backup holds every trace
 * verbatim, and a working tree is one `git add .` from publishing it.
 *
 * Exit codes: 0 written, 1 refused or failed (no file is left under the
 * target's name), 2 usage.
 */
import { resolve } from 'node:path';
import { parseArgs } from 'node:util';
import type { Writable } from 'node:stream';
import { loadConfig } from '../config/index.js';
import { backupsDir, mib, writeBackup, type WriteBackupOptions } from '../storage/backup.js';
import type { DatabaseSummary } from '../storage/database-file.js';
import { KNOWN_MIGRATION_IDS } from '../storage/migrations/index.js';
import { irisHome } from '../utils/iris-home.js';
import { shown, shownList } from '../utils/shown.js';
import { COMMAND } from '../identity.js';

export const BACKUP_USAGE = `Usage: ${COMMAND} backup [<file>] [--force]

Writes a copy of the database: every trace, evaluation, label, run and dataset
in it, of every tenant in the file. Safe while Iris servers use the database.
The copy is checked with SQLite's integrity_check before it gets its name, and
is owner-only. It is written as it is: no migration is applied first.

  <file>            Write here (default: backups/<name>-backup-<time>.db under
                    your Iris home, ~/.iris/backups)
  --force           Replace <file> if it exists
  --config <path>   Config file (default: ~/.iris/config.json)
  --db-path <path>  SQLite database (default: ~/.iris/iris.db)

Not in a backup: config.json, custom-rules.json (deployed rules), audit.log and
preferences.json, beside the database. Copy them yourself to move a whole
install. Put it back with ${COMMAND} restore <file>.

Exit codes: 0 written, 1 refused or failed, 2 usage.
`;

export interface BackupCliIo {
  stdout: Writable;
  stderr: Writable;
}

const count = (n: number) => n.toLocaleString('en-US');

/** "10,000 traces and 31,204 evaluations, schema 24 of 24", with each tenant when the file holds more than one. */
export function holds(s: DatabaseSummary): string {
  const known = KNOWN_MIGRATION_IDS.length;
  const applied = s.plan.applied.filter((r) => r.known).length;
  // A release and a tenant's id are text the file holds: each is printed through `shown`, and a long list of tenants is cut.
  const writer = s.plan.lastWriter ? shown(s.plan.lastWriter) : undefined;
  const newer = s.plan.unknown.length > 0 ? `, with ${s.plan.unknown.length} migration(s) from Iris ${writer ?? 'a newer release'}` : '';
  const schema = `schema ${applied} of ${known}${newer}${writer ? `, last migrated by Iris ${writer}` : ''}`;
  const tenants = s.tenants.length > 1 ? `; ${count(s.tenants.length)} tenants: ${shownList(s.tenants.map((t) => `${shown(t.tenant)} (${count(t.traces)} traces)`))}` : '';
  return `${count(s.traces)} traces and ${count(s.evaluations)} evaluations (${schema})${tenants}`;
}

export async function runBackup(argv: string[], io: BackupCliIo, deps: Pick<WriteBackupOptions, 'freeBytes' | 'now' | 'open'> = {}): Promise<number> {
  const usage = (message: string): number => {
    io.stderr.write(`${COMMAND} backup: ${message}\nRun \`${COMMAND} backup --help\` for usage.\n`);
    return 2;
  };
  let parsed;
  try {
    parsed = parseArgs({
      args: argv,
      options: {
        force: { type: 'boolean' },
        config: { type: 'string' },
        'db-path': { type: 'string' },
        help: { type: 'boolean', short: 'h' },
      },
      strict: true,
      allowPositionals: true,
    });
  } catch (err) {
    return usage((err as Error).message);
  }
  const { values, positionals } = parsed;
  if (values.help) {
    io.stdout.write(BACKUP_USAGE);
    return 0;
  }
  if (positionals.length > 1) return usage('name one file to write the backup to.');

  let dbPath: string;
  try {
    dbPath = loadConfig({ config: values.config, dbPath: values['db-path'] }).storage.path;
  } catch (err) {
    io.stderr.write(`${COMMAND} backup: ${(err as Error).message}\n`);
    return 1;
  }
  if (dbPath === ':memory:') {
    io.stderr.write(`${COMMAND} backup: the configured database is in memory (:memory:), so there is no file to back up.\n`);
    return 1;
  }
  const target = positionals[0] !== undefined ? resolve(positionals[0]) : undefined;
  try {
    const written = await writeBackup(dbPath, target, { force: values.force === true, ...deps });
    io.stdout.write(
      `${COMMAND} backup: wrote ${written.path} (${mib(written.bytes)}): ${holds(written.summary)}, checked with SQLite's integrity_check.\n` +
        (target === undefined ? `It is in ${backupsDir()}, on the same disk as the database: a copy on another disk or machine is what protects against losing this one.\n` : '') +
        (written.cleaned.length > 0 ? `Deleted ${written.cleaned.length} file(s) a stopped backup left there: ${written.cleaned.join(', ')}.\n` : '') +
        `Not in it: config.json, custom-rules.json (deployed rules), audit.log and preferences.json in ${irisHome()}. Copy them yourself to move a whole install.\n`,
    );
    return 0;
  } catch (err) {
    io.stderr.write(`${COMMAND} backup: ${(err as Error).message}\n`);
    return 1;
  }
}
