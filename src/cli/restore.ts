/*
 * `iris-eval restore <file>` and `iris-eval restore --list` (0.26.0).
 *
 * Restore replaces the configured database with a backup, keeps a copy of
 * what it replaced, and refuses while an Iris server, or another program
 * reading the file through SQLite, has it open (storage/restore.ts says how
 * each step is made safe). It takes the backup's rows into tables this build
 * creates, and names on stderr what the file held that Iris did not create
 * (storage/restore-rows.ts). `--list` shows what there is to restore: the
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
import { COPIES_KEPT, restoreDatabase, type RestoreOptions } from '../storage/restore.js';
import type { LeftOut } from '../storage/restore-rows.js';
import { holds } from './backup.js';
import { LOCAL_LABEL_MIN } from '../eval/labels.js';
import { shown, shownList } from '../utils/shown.js';
import { irisHome } from '../utils/iris-home.js';
import { PKG_VERSION } from '../config/defaults.js';
import { COMMAND } from '../identity.js';

export const RESTORE_USAGE = `Usage: ${COMMAND} restore <file>
       ${COMMAND} restore --list

Replaces the database with a backup: one written by ${COMMAND} backup, or a
copy Iris took before an upgrade or a restore. The database it replaces is kept
first, beside it (<db>.<release>-before-restore.<time>.bak), and the output
says how to put it back: a restore of that copy, where this release restores
it. Every tenant in the file is replaced.

Close the MCP clients that run Iris and stop any other Iris process first:
restore refuses while an Iris server, or another program reading the database
through SQLite, has it open.

A restore reads the backup's bytes itself, takes its rows and builds the
tables: SQLite does not open the file you name, so nothing it defines runs.
Anything else in the file (a trigger, a view, a table Iris did not create) is
not brought in: it stays in the backup, and the output names it (the first 50
such things by name, any more as a count). What sits under a name SQLite keeps
for itself, or one Iris uses for its search index or its count of judge
spending, is left out without being named. What the database it replaces held
of that kind is named too, and stays in the copy kept of it. The search index
is built again from the traces at the next start.

A file an older Iris wrote is restored with the migrations it has, and the next
start migrates it, copying it first; a file a newer Iris migrated is restored
with that release. config.json, deployed rules, the audit log and preferences
are not changed. What judge calls have spent of each day's budget is the
database's own count: a restore takes none of it from a backup and keeps the
database's, and says so where that cannot be copied. Restored into a path with
no database, the count starts at zero. Verdict labels are a backup's rows: the
output says how many it brought in.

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

/** How many of the things a backup held beyond Iris's own are named, a line each; any more are counted. The usage text, docs/your-data.md and the README say this number, and backup-restore.test.ts holds them to it. */
export const LEFT_OUT_NAMED = 50;

/**
 * What a file held that Iris did not create, as restore prints it: one thing
 * in the sentence itself, more than one a line each under it. A name is the
 * file's text, so each is printed through `shown`, and the lines stop at
 * LEFT_OUT_NAMED: the file chooses neither what the terminal does nor how
 * much it prints. The file is the backup; or, with `keptAt`, the database
 * that was replaced, whose copy is kept there.
 */
export function leftOutSentence(left: LeftOut[], keptAt?: string): string {
  const one = (l: LeftOut): string => {
    if (l.kind === 'column') return `column ${shown(l.on ?? '')}.${shown(l.name)}`;
    if (l.kind === 'table') return `table ${shown(l.name)}${l.rows !== undefined ? ` (${count(l.rows)} rows)` : ''}`;
    return `${l.kind} ${shown(l.name)}${l.on !== undefined ? ` (on ${shown(l.on)})` : ''}`;
  };
  const many = left.length !== 1;
  const whose = keptAt === undefined ? 'the backup' : 'the database it replaced';
  const after =
    keptAt === undefined
      ? "A restore copies a backup's rows into tables Iris builds; the backup file is as it was."
      : `${many ? 'They are' : 'It is'} in the copy kept at ${keptAt}, and a restore of that copy does not bring ${many ? 'them' : 'it'} back. To keep ${many ? 'them' : 'it'}, copy that file somewhere else: ${COPIES_KEPT}.`;
  if (!many) return `${whose} held 1 thing Iris did not create, and the restored database does not have it: ${one(left[0])}. ${after}`;
  const lines = left.slice(0, LEFT_OUT_NAMED).map((l) => `  ${one(l)}`);
  if (left.length > LEFT_OUT_NAMED) lines.push(`  and ${count(left.length - LEFT_OUT_NAMED)} more`);
  return `${whose} held ${count(left.length)} things Iris did not create, and the restored database does not have them:\n${lines.join('\n')}\n${after}`;
}

/** "45 verdict labels". */
const labelled = (n: number): string => `${count(n)} verdict label${n === 1 ? '' : 's'}`;

/** What restore prints on stderr where the count of judge spending the replaced database held could not be copied into the restored one (RestoreReport.spendNotKept). */
const spendNotKeptSentence = (error: string): string =>
  `what judge calls had spent of each day's budget could not be copied from the database that was replaced (${shown(error)}), so the restored database counts from zero.`;

function sizeOf(path: string): string {
  try {
    return mib(statSync(path).size);
  } catch {
    return '?';
  }
}

type Row = { takenAt: Date; path: string; what: string; n?: number };
// By the time each is named for, the latest first; of the copies Iris keeps that are named for the same second, the one numbered last, which was taken last.
const newestFirst = (rows: Row[]): Row[] => rows.sort((a, b) => b.takenAt.getTime() - a.takenAt.getTime() || (b.n ?? 0) - (a.n ?? 0) || b.path.localeCompare(a.path));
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
        n: b.n,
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
    ...copies.filter((b) => !b.complete).map((b) => ({ takenAt: b.takenAt, path: b.path, n: b.n, what: 'an unfinished copy (the retention sweep deletes it once it is older than retention.days)' })),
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
    // Verdict labels are rows a restore brings in, and at LOCAL_LABEL_MIN of them on one rule's fires, that rule's fires are weighed by this deployment's own number: said where the backup holds any, since the backup may be someone else's.
    const labels =
      r.restored.labels > 0
        ? ` Its ${labelled(r.restored.labels)} ${r.restored.labels === 1 ? 'counts' : 'count'} as this deployment's own from now on: at ${LOCAL_LABEL_MIN} labels on one rule's fires, that rule's own number is in force.`
        : '';
    const tenants = r.replaced && r.replaced.tenants.length > 1 ? ` of ${count(r.replaced.tenants.length)} tenants (${shownList(r.replaced.tenants.map((t) => shown(t.tenant)))})` : '';
    const replaced = !r.replaced
      ? ''
      : r.replaced.labels > 0
        ? ` It replaced ${count(r.replaced.traces)} traces, ${count(r.replaced.evaluations)} evaluations and ${labelled(r.replaced.labels)}${tenants}.`
        : ` It replaced ${count(r.replaced.traces)} traces and ${count(r.replaced.evaluations)} evaluations${tenants}.`;
    const kept = r.undo !== undefined ? `${r.undo}\n` : `There was no database at ${dbPath} to replace.\n`;
    // What judge calls have spent is the database's own count (storage/judge-spend.ts): said with what else a restore leaves as it was. A path that held no database held no count, and the line says that in its place.
    const spent =
      r.undo === undefined
        ? " What judge calls have spent of each day's budget is counted from zero: a restore takes none of that from a backup."
        : r.spendNotKept === undefined
          ? " Neither was what judge calls have spent of each day's budget: a restore takes none of that from a backup."
          : '';
    io.stdout.write(
      `${COMMAND} restore: restored ${dbPath} from ${r.source}: ${holds(r.restored)}.${labels}${replaced}${next}\n` +
        kept +
        `Deployed rules, the audit log, config.json and preferences in ${irisHome()} were not changed.${spent}\n`,
    );
    if (r.spendNotKept !== undefined) io.stderr.write(`${COMMAND} restore: ${spendNotKeptSentence(r.spendNotKept)}\n`);
    if (r.leftOut.length > 0) io.stderr.write(`${COMMAND} restore: ${leftOutSentence(r.leftOut)}\n`);
    if (r.leftInCopy !== undefined && r.keptAt !== undefined) io.stderr.write(`${COMMAND} restore: ${leftOutSentence(r.leftInCopy, r.keptAt)}\n`);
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
