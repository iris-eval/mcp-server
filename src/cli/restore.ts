/*
 * `iris-eval restore <file>` and `iris-eval restore --list` (0.26.0).
 *
 * Restore replaces the configured database with a backup, keeps a copy of
 * what it replaced, and refuses while an Iris server, or another program
 * reading the file through SQLite, has it open (storage/restore.ts says how
 * each step is made safe). `--list` shows what there is to restore: the
 * backups `iris-eval backup` wrote of this database, and the copies Iris
 * took itself before an upgrade and before a restore; then what a stopped
 * restore, copy or backup left, and the other databases' backups in
 * `backups/`, each under its own heading.
 *
 * Exit codes: 0 restored (or listed), 1 refused or failed, 2 usage.
 */
import { statSync } from 'node:fs';
import { resolve } from 'node:path';
import { parseArgs } from 'node:util';
import type { Writable } from 'node:stream';
import { loadConfig } from '../config/index.js';
import { backupsDir, listBackups, listLeftovers, listOtherBackups, listUserBackups, mib } from '../storage/backup.js';
import { restoreDatabase, type RestoreOptions } from '../storage/restore.js';
import { holds } from './backup.js';
import { irisHome } from '../utils/iris-home.js';
import { PKG_VERSION } from '../config/defaults.js';
import { COMMAND } from '../identity.js';

export const RESTORE_USAGE = `Usage: ${COMMAND} restore <file>
       ${COMMAND} restore --list

Replaces the database with a backup: one written by ${COMMAND} backup, or a
copy Iris took before an upgrade or a restore. The database it replaces is kept
first, beside it (<db>.<release>-before-restore.<time>.bak), so a restore is
undone by restoring that copy. Every tenant in the file is replaced.

Close the MCP clients that run Iris and stop any other Iris process first:
restore refuses while an Iris server, or another program reading the database
through SQLite, has it open.

A file an older Iris wrote is restored as it is, and the next start migrates it,
copying it first; a file a newer Iris migrated past this release is refused.
config.json, deployed rules, the audit log and preferences are not changed.

  --list            List the backups and copies there are to restore, newest first
  --config <path>   Config file (default: ~/.iris/config.json)
  --db-path <path>  SQLite database (default: ~/.iris/iris.db)

Exit codes: 0 restored, 1 refused or failed (the sentence says whether anything
changed), 2 usage.
`;

export interface RestoreCliIo {
  stdout: Writable;
  stderr: Writable;
}

const count = (n: number) => n.toLocaleString('en-US');

function sizeOf(path: string): string {
  try {
    return mib(statSync(path).size);
  } catch {
    return '?';
  }
}

type Row = { takenAt: Date; path: string; what: string };
const newestFirst = (rows: Row[]): Row[] => rows.sort((a, b) => b.takenAt.getTime() - a.takenAt.getTime() || b.path.localeCompare(a.path));
const block = (rows: Row[]): string => rows.map((r) => `${r.takenAt.toISOString()}  ${sizeOf(r.path).padStart(9)}  ${r.what}\n    ${r.path}`).join('\n');

/** The backups and copies there are to restore, newest first, each labelled; then what a stopped one left, and the other databases' backups. */
function listText(dbPath: string): string {
  const copies = listBackups(dbPath);
  const rows = newestFirst([
    ...listUserBackups(dbPath).map((b) => ({ takenAt: b.takenAt, path: b.path, what: 'your backup' })),
    ...copies
      .filter((b) => b.complete)
      .map((b) => ({
        takenAt: b.takenAt,
        path: b.path,
        what: b.kind === 'upgrade' ? `taken before an upgrade from Iris ${b.from} to ${b.to}` : `taken before a restore (schema of Iris ${b.from})`,
      })),
  ]);
  // What was left beside the database: unfinished copies of it, listed below and not for restoring.
  const beside = [
    ...listLeftovers(dbPath).map((l) => ({
      takenAt: l.at,
      path: l.path,
      what: `${l.kind === 'staged' ? "a stopped restore's copy of its backup" : 'an unfinished copy'} (the next start, restore or retention sweep deletes it once it is an hour old)`,
    })),
    ...copies.filter((b) => !b.complete).map((b) => ({ takenAt: b.takenAt, path: b.path, what: 'an unfinished copy (the retention sweep deletes it once it is older than retention.days)' })),
  ];
  const left = newestFirst([
    ...beside,
    ...listUserBackups(dbPath, { partial: true })
      .filter((b) => b.partial)
      .map((b) => ({ takenAt: b.takenAt, path: b.path, what: 'an unfinished backup (the next backup of this database to backups/ deletes it once it is an hour old)' })),
  ]);
  const others = newestFirst(listOtherBackups(dbPath).map((b) => ({ takenAt: b.takenAt, path: b.path, what: 'not of this database' })));
  // "No copies beside it" only when there is none: an unfinished one is listed below, under what was left.
  const none = `No backups of ${dbPath} in ${backupsDir()}${beside.length === 0 ? ', and no copies of it beside it' : ''}.\n`;
  let out = rows.length === 0 ? none : `${block(rows)}\nRestore one with ${COMMAND} restore <path>.\n`;
  if (left.length > 0) out += `\nLeft part-way by a restore, copy or backup that was stopped, and not for restoring (--purge deletes them all):\n${block(left)}\n`;
  if (others.length > 0) out += `\nAlso in ${backupsDir()}, the backups of another database, or of this one when it was at another path:\n${block(others)}\n`;
  return out;
}

export async function runRestore(argv: string[], io: RestoreCliIo, deps: Omit<RestoreOptions, 'retentionDays'> = {}): Promise<number> {
  const usage = (message: string): number => {
    io.stderr.write(`${COMMAND} restore: ${message}\nRun \`${COMMAND} restore --help\` for usage.\n`);
    return 2;
  };
  let parsed;
  try {
    parsed = parseArgs({
      args: argv,
      options: {
        list: { type: 'boolean' },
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
    io.stdout.write(RESTORE_USAGE);
    return 0;
  }
  if (values.list ? positionals.length > 0 : positionals.length !== 1) return usage(values.list ? '--list takes no file.' : 'name the backup to restore.');

  let config;
  try {
    config = loadConfig({ config: values.config, dbPath: values['db-path'] });
  } catch (err) {
    io.stderr.write(`${COMMAND} restore: ${(err as Error).message}\n`);
    return 1;
  }
  const dbPath = config.storage.path;
  if (values.list) {
    io.stdout.write(listText(dbPath));
    return 0;
  }
  try {
    const r = await restoreDatabase(dbPath, resolve(positionals[0]), { ...deps, retentionDays: config.retention.days });
    const pending = r.restored.plan.pending;
    const next = pending.length > 0 ? ` The next start of Iris ${PKG_VERSION} applies ${pending.join(', ')}, after copying the file next to it.` : '';
    const replaced = r.replaced ? ` It replaced ${count(r.replaced.traces)} traces and ${count(r.replaced.evaluations)} evaluations${r.replaced.tenants.length > 1 ? ` of ${r.replaced.tenants.length} tenants (${r.replaced.tenants.map((t) => t.tenant).join(', ')})` : ''}.` : '';
    const kept = r.keptAt ? `The database it replaced is kept at ${r.keptAt}; to undo, run ${COMMAND} restore on it.\n` : `There was no database at ${dbPath} to replace.\n`;
    io.stdout.write(
      `${COMMAND} restore: restored ${dbPath} from ${r.source}: ${holds(r.restored)}.${replaced}${next}\n` +
        kept +
        `Deployed rules, the audit log, config.json and preferences in ${irisHome()} were not changed.\n`,
    );
    if (r.pastRetention) {
      io.stderr.write(
        `${COMMAND} restore: ${count(r.pastRetention.traces)} traces and ${count(r.pastRetention.evaluations)} evaluations in it are older than retention.days (${r.pastRetention.days}), and the next server start deletes them. ` +
          'To keep them, raise retention.days in config.json (0 keeps everything) before you start Iris.\n',
      );
    }
    if (r.openedMeanwhile) {
      io.stderr.write(`${COMMAND} restore: an Iris process opened the database during the restore and has it open still. Restart your MCP clients so they read the restored file.\n`);
    }
    return 0;
  } catch (err) {
    io.stderr.write(`${COMMAND} restore: ${(err as Error).message}\n`);
    return 1;
  }
}
