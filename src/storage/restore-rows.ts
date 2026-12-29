/*
 * The copy a restore writes into the database (0.26.1): a store this build
 * makes, holding the backup's rows.
 *
 * A SQLite file is rows and a schema, and the schema is text SQLite runs:
 * a trigger runs inside every later insert and delete, a table definition
 * can drop or replace rows as they are written, an index can be computed
 * from an expression, a view is a query, and a file's statistics table is
 * read through its own columns the moment SQLite loads the file. A backup is
 * a file, and a file can come from someone else: a colleague's copy, one
 * attached to a bug report. So a restore takes from the backup the one thing
 * it is for, its rows, and SQLite never opens the backup at all.
 *
 *   - The backup is read as bytes, by Iris's own reader (sqlite-file.ts):
 *     what it lists, as text, and the rows of the tables Iris asks for, as
 *     values. SQLite opens only the copy, which Iris made.
 *   - The tables and indexes of the copy are the ones this build's own
 *     migrations create for the backup's ledger (replayMigrations), on an
 *     empty file with pages the size of the backup's.
 *   - The rows of each of those tables are written in the order the backup
 *     holds them, and numbered from 1 as that order goes (copyTable, "the
 *     number of a row"): the order is what Iris reads from a row's number,
 *     and no number a file gives its rows is a value Iris stores. Each value
 *     is handed to the copy with the bytes and the kind the
 *     backup holds, and the column Iris defined stores it as it stores any
 *     value, so what SQLite stored under Iris's definition is stored the
 *     same again (copyTable). Which value goes to which column is read from the
 *     backup's own list of that table's columns, by name, as SQLite compares
 *     names. A table the file should have and has not, or has as a view, a
 *     virtual table or a table without the columns Iris stores, is a
 *     refusal: it is not a store Iris wrote.
 *   - Everything else in the file stays in the file: a table, view, trigger
 *     or index Iris did not create, or a column added to one of its tables.
 *     Each is named in what the restore reports (LeftOut). Three things
 *     are not named, and none of them is brought in: SQLite's own tables
 *     (`sqlite_...`), whatever has a name the search index uses, and the
 *     table of the count below.
 *   - The search index is derived from the traces, so it is not copied
 *     either: the copy is built the way a SQLite without FTS5 builds a
 *     store (migration 015 creates nothing), and the next start builds the
 *     index from the traces, while searches read the traces.
 *   - One table's rows are not the file's to give: the count of what judge
 *     calls have spent of each day's budget (judge-spend.ts). It decides
 *     whether a judge call may spend, so it belongs to the database a
 *     restore writes into. The file's table is held to Iris's definition
 *     and none of its rows is read; the restore copies the database's own
 *     count in (restore.ts). A file from before the migration that creates
 *     the table can hold it too, since a restore gives it to such a store
 *     where the database has a count (judge-spend.ts): it is Iris's own
 *     there as well, and is not named as left out.
 */
import { closeSync, openSync } from 'node:fs';
import { openDriver, type Driver, type OpenOptions, type Statement } from './driver.js';
import { isLedgerOfThisBuild, ledgerRowsOf, replayMigrations, type StoredLedgerRow } from './migrations/index.js';
import { assumeFts5, isSearchIndexName } from './search-index.js';
import { REPLACED_INDEX_NAMES } from './read-paths.js';
import { removeCopy } from './backup.js';
import { JUDGE_SPEND_TABLE } from './judge-spend.js';
import { columnsOfCreateTable, foldName, NULL, TEXT, type DefinedColumn, type SchemaEntry, type SqliteFile } from './sqlite-file.js';
import { OWNER_ONLY_FILE_MODE } from '../utils/write-atomic.js';

/** Something a backup held that Iris did not create, so the restored database does not have it. */
export interface LeftOut {
  kind: 'table' | 'view' | 'trigger' | 'index' | 'column';
  name: string;
  /** The table a trigger, an index or a column belongs to. */
  on?: string;
  /** The rows a table held, where they could be counted. */
  rows?: number;
}

/** The file is not a store Iris wrote: the message is the sentence, without its last words (the caller adds "Nothing was changed."). */
export class NotRestorableError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'NotRestorableError';
  }
}

export const LEDGER = '_iris_migrations';
/** The most rows of a ledger that are read: no Iris has had a hundredth as many migrations, and they are held in memory. */
export const LEDGER_MOST = 4096;
/** The most bytes of a ledger that are read, for the same reason: no Iris has written a hundredth of it (restore-rows.test.ts holds that). */
export const LEDGER_MOST_BYTES = 1024 * 1024;
/** How every Iris writes a migration's id and a release in its ledger: letters, digits and punctuation marks, and nothing else. */
const LEDGER_TEXT = /^[\x21-\x7e]+$/;
/** The most a copy is let grow past the backup's pages in use, before it stops: the room a restore checks the disk for is the room it takes. */
export const GROWTH = 1.25;
const SLACK_BYTES = 8 * 1024 * 1024;

/** The bytes a restore's copy may take: what stageRows stops at, and what the caller checks the disk for. */
export function stagedCeiling(usedBytes: number): number {
  return Math.ceil(usedBytes * GROWTH) + SLACK_BYTES;
}

const ident = (name: string): string => `"${name.replace(/"/g, '""')}"`;

/** One table as a backup file holds it: where its rows start, and which value of a row belongs to which column. */
interface StoredTable {
  entry: SchemaEntry;
  columns: DefinedColumn[];
  /** Each stored column's place in a row, by its name as SQLite compares names. */
  fields: Map<string, number>;
  /** The names of the columns computed from an expression. */
  computed: Set<string>;
}

type Found = { table: StoredTable } | { missing: true } | { other: string };

/** What the file holds under `name`, the name of a table. `other` says what it is when it is not a table with rows of its own. */
function findTable(file: SqliteFile, name: string): Found {
  const wanted = foldName(name);
  // Tables and views share their names; an index or a trigger of the same name is another thing.
  const entries = file.schema.filter((e) => (e.type === 'table' || e.type === 'view') && foldName(e.name) === wanted);
  if (entries.length === 0) return { missing: true };
  if (entries.length > 1) return { other: 'more than one thing' };
  const entry = entries[0];
  if (entry.type === 'view') return { other: 'a view' };
  const read = entry.sql === null ? { problem: 'unreadable' as const } : columnsOfCreateTable(entry.sql);
  if ('problem' in read && read.problem === 'virtual') return { other: 'a virtual table' };
  // A table WITHOUT ROWID, by its definition or by its pages, which are then an index's. A first page that is neither a table's nor an index's is a damaged file, and reading its rows says so by the page.
  if (('columns' in read && read.withoutRowid) || file.kindOfPages(entry.rootPage) === 'index') return { other: 'a table of another kind' };
  if ('problem' in read) return { other: 'a table whose definition is not a list of columns' };
  // SQLite names a table by its definition: one listed here under a name its definition does not give is another table to SQLite.
  if (foldName(read.name) !== wanted) return { other: 'a table defined under another name' };
  const fields = new Map<string, number>();
  const computed = new Set<string>();
  let field = 0;
  for (const column of read.columns) {
    const key = foldName(column.name);
    if (fields.has(key) || computed.has(key)) return { other: 'a table with two columns of one name' };
    if (column.computed !== undefined) computed.add(key);
    // A row holds a value for every column but the ones computed as they are read.
    if (column.computed !== 'virtual') {
      fields.set(key, field);
      field += 1;
    }
  }
  return { table: { entry, columns: read.columns, fields, computed } };
}

/** A row kept from the file: its values copied, since the reader hands over views of buffers the next row reuses. */
interface KeptRow {
  rowid: bigint;
  count: number;
  classes: Uint8Array;
  values: unknown[];
}

/** The backup's migrations ledger, read once: each row as stored, for the copy, and as the ledger says it, for the plan. */
export interface StoredLedger {
  table: StoredTable;
  rows: KeptRow[];
  /** Each row as a statement reading the ledger would give it (planOf). */
  said: StoredLedgerRow[];
}

/**
 * Read the backup's ledger, once: its pages are then spent, and the plan and
 * the copy are both made from what this returns. Returns undefined when the
 * file has none: no `_iris_migrations` with an `id` column, or one with no
 * row in it. Throws NotRestorableError for a ledger that is not the table
 * Iris creates (a view, a virtual table), computes its ids, has more rows or
 * bytes than any Iris wrote, or holds an id or a release that is not written
 * the way Iris writes them.
 *
 * That last rule is what lets a restore judge a ledger from its bytes. The
 * start that follows reads the ledger through SQLite, and the two read one
 * string only where every decoder does: plain text. A value stored as bytes,
 * or as text two programs decode differently, would be one ledger to the
 * restore and another to the start.
 */
export function readLedger(file: SqliteFile, source: string): StoredLedger | undefined {
  const found = findTable(file, LEDGER);
  if ('missing' in found) return undefined;
  if ('other' in found) throw new NotRestorableError(`${source} holds ${LEDGER} as ${found.other}, not as the table Iris creates, so it is not a store Iris wrote.`);
  const { table } = found;
  if (table.computed.has('id')) throw new NotRestorableError(`${source} computes ${LEDGER}.id from an expression where Iris stores it, so it is not a store Iris wrote.`);
  const id = table.fields.get('id');
  if (id === undefined) return undefined;
  const writer = table.fields.get('writer_version');
  const floor = table.fields.get('compat_floor');
  const notAsWritten = (): never => {
    throw new NotRestorableError(
      `${source} has a migrations ledger with an id or a release that is not written in letters, digits and punctuation marks alone, which is how every Iris writes them, so it is not a store Iris wrote.`,
    );
  };
  const rows: KeptRow[] = [];
  const saidRows: StoredLedgerRow[] = [];
  let bytes = 0;
  file.eachRow(table.entry.rootPage, table.fields.size, (rowid, row) => {
    if (rows.length >= LEDGER_MOST) {
      throw new NotRestorableError(`${source} has a migrations ledger of more than ${LEDGER_MOST.toLocaleString('en-US')} rows, and no Iris has had so many migrations, so it is not a store Iris wrote.`);
    }
    for (let i = 0; i < row.count; i++) if (Buffer.isBuffer(row.values[i])) bytes += (row.values[i] as Buffer).length;
    if (bytes > LEDGER_MOST_BYTES) {
      throw new NotRestorableError(`${source} has a migrations ledger of more than ${LEDGER_MOST_BYTES / (1024 * 1024)} MB, and no Iris has written a hundredth of that, so it is not a store Iris wrote.`);
    }
    /** The text of one of the values a start reads from a ledger row; null where the row has none. */
    const at = (field: number | undefined): string | null => {
      if (field === undefined || field >= row.count || row.classes[field] === NULL) return null;
      const value = row.values[field];
      if (row.classes[field] !== TEXT || !Buffer.isBuffer(value)) return notAsWritten();
      // A character a byte: what passes is the bytes every encoding reads as the same characters.
      const text = value.toString('latin1');
      return LEDGER_TEXT.test(text) ? text : notAsWritten();
    };
    const idText = at(id) ?? notAsWritten();
    rows.push({ rowid, count: row.count, classes: row.classes.slice(0, row.count), values: row.values.slice(0, row.count).map((v) => (Buffer.isBuffer(v) ? Buffer.from(v) : v)) });
    saidRows.push({ id: idText, writer_version: at(writer), compat_floor: at(floor) });
  });
  return rows.length === 0 ? undefined : { table, rows, said: saidRows };
}

/** Whether the file lists a table of rows under `name` (the two every release has had are asked for by name). Whether its pages can be read is found when they are. */
export function holdsTable(file: SqliteFile, name: string): boolean {
  return 'table' in findTable(file, name);
}

interface OwnColumn {
  name: string;
  pk: number;
  /** 0 for a stored column; 2 and 3 for one computed from an expression. */
  hidden: number;
}

/**
 * Write into `table` of `copy`, a table Iris made, the rows the backup read
 * as `file` holds under that name (`source` is its path, for the sentences),
 * in the order the file holds them. A column of the file's that the table
 * does not have is added to `leftOut`. `kept` is the ledger's rows, read
 * already: they replace the rows the table has, and an older ledger may have
 * fewer columns. Without `rows`, the table is held to Iris's definition and
 * no row of it is read (checkTables). Returns the rows written.
 *
 * THE NUMBER OF A ROW. Each row is written under the next number from 1,
 * whatever number the file holds it under. A row id is SQLite's number for a
 * row and no value of the row: SQLite may give a table's rows new numbers
 * when it rebuilds a file (VACUUM), and Iris keeps none for longer than it
 * can check or rebuild (search-index.ts). What Iris reads from the numbers
 * is their order, which is the order its rows were stored in: which runs of
 * a case came before this one. So the order is what a restore brings in, and
 * the restored table is numbered as one Iris filled itself.
 *
 * The file's numbers are not carried over because they are the file's to
 * choose: whoever holds it can set a row's number to anything SQLite stores,
 * from -2^63 to 2^63 - 1, and SQLite numbers every later row of that table
 * one past the largest. Kept, one far number put every run stored after it
 * among the numbers a JavaScript number does not tell apart, where a run is
 * read as one of its own earlier runs. Kept under a limit (2^48 was tried),
 * a file at the limit restored, the store's next row passed it, and the
 * store's own backups were refused from then on. Numbered here, no number in
 * a file decides anything about the store afterwards.
 *
 * A table whose key is its row id (an INTEGER PRIMARY KEY) is the exception,
 * and Iris has none among the tables a restore fills: there the number is
 * the key, a value Iris stores, and each row is written under the file's.
 *
 * Throws NotRestorableError where the file does not hold the table as Iris
 * stores it, the reader's NotReadableError where its bytes are not a table's,
 * and SQLite's own error where the copy will not take a row (a key twice, a
 * value a column forbids, the ceiling on its size).
 */
export function copyTable(file: SqliteFile, source: string, copy: Driver, table: string, leftOut: LeftOut[], kept?: StoredLedger, rows = true): number {
  const own = (copy.prepare(`PRAGMA main.table_xinfo(${ident(table)})`).all() as unknown as OwnColumn[]).map((c) => ({ name: c.name, pk: Number(c.pk), hidden: Number(c.hidden) }));
  const definition = (copy.prepare("SELECT sql FROM main.sqlite_master WHERE type = 'table' AND name = ?").get(table) as { sql: string } | undefined)?.sql;
  // The reader of definitions is held to SQLite's own reading of the one text both have read, Iris's: the same columns, in the same order, every one of them stored.
  const mine = definition === undefined ? { problem: 'unreadable' as const } : columnsOfCreateTable(definition);
  if (
    'problem' in mine ||
    mine.withoutRowid ||
    foldName(mine.name) !== foldName(table) ||
    mine.columns.length !== own.length ||
    mine.columns.some((c, i) => c.computed !== undefined || c.name !== own[i].name || own[i].hidden !== 0)
  ) {
    throw new Error(`the definition of ${table} is not one a restore fills: it does not read as SQLite reads it, a column is computed, or it keeps no row ids`);
  }
  // A table whose one key column is its row id (an INTEGER PRIMARY KEY) has no index for that key, and stores the key in no row: it comes back with the row id.
  const keys = own.filter((c) => c.pk > 0);
  const keyIndexed = (copy.prepare(`PRAGMA main.index_list(${ident(table)})`).all() as Array<{ origin: string }>).some((i) => i.origin === 'pk');
  const rowidColumn = keys.length === 1 && !keyIndexed ? keys[0].name : undefined;

  const found = kept !== undefined ? { table: kept.table } : findTable(file, table);
  if ('missing' in found) throw new NotRestorableError(`${source} lists migrations that create a ${table} table and has none, so it is not a store Iris wrote.`);
  if ('other' in found) throw new NotRestorableError(`${source} holds ${table} as ${found.other}, not as the table Iris creates, so it is not a store Iris wrote.`);
  const their = found.table;
  const taken: Array<{ column: string; field: number }> = [];
  const matched = new Set<string>();
  for (const column of own) {
    const key = foldName(column.name);
    matched.add(key);
    if (their.computed.has(key)) throw new NotRestorableError(`${source} computes ${table}.${column.name} from an expression where Iris stores it, so it is not a store Iris wrote.`);
    const field = their.fields.get(key);
    if (field === undefined) {
      // The ledger alone grew columns outside a migration of its own (a start adds them), so an older file's has fewer.
      if (kept === undefined) throw new NotRestorableError(`${source} lists migrations that give ${table} a ${column.name} column and has none, so it is not a store Iris wrote.`);
    } else if (column.name !== rowidColumn) {
      taken.push({ column: column.name, field });
    }
  }
  for (const extra of their.columns) if (!matched.has(foldName(extra.name))) leftOut.push({ kind: 'column', name: extra.name, on: table });

  // The count of what judge calls have spent belongs to the database a restore writes into, never to a file (judge-spend.ts): the file's table is held to Iris's definition like any other, and no row of it is read.
  // Nor is a row of any table read where the file is only asked whether a restore would take it. The ledger's rows are written all the same: they were read already.
  if (kept === undefined && (table === JUDGE_SPEND_TABLE || !rows)) return 0;

  /*
   * One statement for each number of values a row holds: a row written before a column was added holds fewer, and the column then
   * takes the default Iris's own definition gives it. Each value comes with whether it is text: text is bound as its bytes and made
   * text again by the statement, so no byte of it passes through a string.
   */
  const statements = new Map<number, { insert: Statement; fields: number[] }>();
  const statementFor = (count: number): { insert: Statement; fields: number[] } => {
    let s = statements.get(count);
    if (s === undefined) {
      const cols = taken.filter((t) => t.field < count);
      const values = cols.map((_, i) => `CASE WHEN k${i} THEN CAST(v${i} AS TEXT) ELSE v${i} END`);
      const binds = cols.map((_, i) => `? AS k${i}, ? AS v${i}`);
      s = {
        insert: copy.prepare(
          `INSERT INTO main.${ident(table)} (${['rowid', ...cols.map((c) => ident(c.column))].join(', ')}) SELECT ${['r', ...values].join(', ')} FROM (SELECT ${['? AS r', ...binds].join(', ')})`,
        ),
        fields: cols.map((c) => c.field),
      };
      statements.set(count, s);
    }
    return s;
  };
  const args: unknown[] = [];
  // The number the last row was written under, where the table's key is not its row id ("the number of a row", above).
  let numbered = 0n;
  const write = (rowid: bigint, count: number, classes: Uint8Array, values: unknown[]): void => {
    const s = statementFor(count);
    args.length = 0;
    args.push(rowidColumn !== undefined ? rowid : (numbered += 1n));
    for (const field of s.fields) args.push(classes[field] === TEXT ? 1 : 0, values[field]);
    s.insert.run(...args);
  };
  let read: number;
  if (kept !== undefined) {
    copy.exec(`DELETE FROM main.${ident(table)}`);
    for (const row of kept.rows) write(row.rowid, row.count, row.classes, row.values);
    read = kept.rows.length;
  } else {
    const most = taken.reduce((m, t) => Math.max(m, t.field + 1), 0);
    read = file.eachRow(their.entry.rootPage, most, (rowid, row) => write(rowid, row.count, row.classes, row.values));
  }
  // Each row read is one row written, unless the table itself drops or replaces one as it is written (a key with ON CONFLICT REPLACE, a trigger): the copy holds every row, or there is none.
  const holds = Number((copy.prepare(`SELECT COUNT(*) AS n FROM main.${ident(table)}`).get() as { n: number }).n);
  if (holds !== read) throw new Error(`${read.toLocaleString('en-US')} rows of ${table} were read and the copy holds ${holds.toLocaleString('en-US')}`);
  return read;
}

/** Why a ledger is not one this build can rebuild: a migration twice, or one skipped while a later one is listed (Iris applies each once, in order). `shown` makes a name from the file safe to print. */
function describeLedger(source: string, ids: readonly string[], known: readonly string[], shown: (text: string) => string): string {
  if (ids.length !== new Set(ids).size) return `${source} lists a migration twice in its ledger, and Iris applies each once, so its tables cannot be rebuilt.`;
  const missing = known.find((id) => !ids.includes(id));
  const later = [...known].reverse().find((id) => ids.includes(id));
  return `${source} lists migration ${later ?? shown(ids[0] ?? '')} as applied without ${missing ?? 'the ones before it'}, and Iris applies them in order, so its tables cannot be rebuilt.`;
}

export interface StageOptions {
  open?: Pick<OpenOptions, 'driver' | 'loadNode' | 'loadNative' | 'allowFallback'>;
  /** The migrations this build knows, in order (KNOWN_MIGRATION_IDS). */
  known: readonly string[];
  /** Makes text read from the file safe to put in a sentence (utils/shown.ts). */
  shown: (text: string) => string;
  /** Tests: runs once the backup's rows are in the copy, before the backup is checked to be the file it was when it was opened. */
  afterRows?: () => void;
}

/** The migrations of a ledger this build can rebuild the tables of, in the order the ledger lists them. Throws NotRestorableError for any other ledger. */
function rebuildable(source: string, ledger: StoredLedger, options: Pick<StageOptions, 'known' | 'shown'>): string[] {
  const ids = ledger.said.map((r) => r.id);
  if (!isLedgerOfThisBuild(ids)) throw new NotRestorableError(describeLedger(source, ids, options.known, options.shown));
  return ids;
}

/**
 * Makes `copy`, a database with nothing in it yet, the store this build makes
 * for the backup's ledger (`ids`), and holds the backup to it: each table
 * Iris creates is in the file as Iris stores it (copyTable), and the ledger
 * reads back as it was judged. With `rows`, the rows of each table are
 * written in. Without, the ledger's alone are, which the caller has read
 * already: that is how a file is asked whether a restore would take it
 * (checkTables). Returns the indexes of the copy, which it drops for the
 * caller to build once the rows are in, and what the file held that Iris
 * did not create.
 */
function build(file: SqliteFile, source: string, copy: Driver, ledger: StoredLedger, ids: string[], rows: boolean): { indexes: Array<{ name: string; sql: string }>; leftOut: LeftOut[] } {
  const leftOut: LeftOut[] = [];
  // Pages the size of the backup's, set before the first table is made: the copy takes the room the backup's rows took, and a database is restored from its own backup whatever its page size.
  copy.exec(`PRAGMA page_size = ${file.pageSize}`);
  // The copy is nobody's until it has been checked whole, so it is written without a journal on disk or a sync a page.
  copy.exec('PRAGMA journal_mode = MEMORY');
  copy.exec('PRAGMA synchronous = OFF');
  // Rows are written as the backup holds them, a table at a time, whatever order their references run in.
  copy.exec('PRAGMA foreign_keys = OFF');
  assumeFts5(copy, false);
  replayMigrations(copy, ids);

  // The indexes are built after the rows, each in one pass, as VACUUM builds them: smaller and faster than keeping them row by row.
  const indexes = copy.prepare("SELECT name, sql FROM main.sqlite_master WHERE type = 'index' AND sql IS NOT NULL ORDER BY rowid").all() as Array<{ name: string; sql: string }>;
  for (const index of indexes) copy.exec(`DROP INDEX main.${ident(index.name)}`);
  copy.exec(`PRAGMA main.max_page_count = ${Math.ceil(stagedCeiling(file.usedBytes) / file.pageSize)}`);

  const ownTables = (copy.prepare("SELECT name FROM main.sqlite_master WHERE type = 'table' ORDER BY rowid").all() as Array<{ name: string }>).map((t) => t.name).filter((name) => !foldName(name).startsWith('sqlite_'));
  copy
    .transaction(() => {
      for (const table of ownTables) copyTable(file, source, copy, table, leftOut, table === LEDGER ? ledger : undefined, rows);
      /*
       * The ledger in the copy, read the way a start reads it (ledgerRowsOf), is the ledger this restore judged and built the tables
       * for, value for value. A start that read another one would apply a migration twice, skip one, or refuse the file. A ledger
       * cut back by hand to fewer migrations than the columns it keeps is found here.
       */
      const read = ledgerRowsOf(copy) as ReadonlyArray<Record<keyof StoredLedgerRow, unknown>>;
      const back = new Map(read.map((r) => [r.id, r]));
      const same = (now: unknown, judged: string | null): boolean => (judged === null ? now === null : typeof now === 'string' && now === judged);
      const readsBack =
        read.length === ledger.said.length &&
        ledger.said.every((judged) => {
          const now = back.get(judged.id);
          return now !== undefined && same(now.writer_version, judged.writer_version) && same(now.compat_floor, judged.compat_floor);
        });
      if (!readsBack) {
        throw new NotRestorableError(
          `${source} has a migrations ledger that the tables its migrations create do not hold as it is written (a column they do not have, or a value they store another way), so it is not a store Iris wrote.`,
        );
      }
    })
    .immediate();

  // What the file held beyond Iris's own, each thing named: a virtual table and every table it keeps beside itself, an index on a table Iris did not create. A name the search index uses is the index's, which the next start builds again.
  const ownTableNames = new Set(ownTables.map(foldName));
  const ownIndexNames = new Set([...indexes.map((i) => i.name), ...REPLACED_INDEX_NAMES].map(foldName));
  for (const entry of file.schema) {
    const name = foldName(entry.name);
    if (name.startsWith('sqlite_') || isSearchIndexName(entry.name)) continue;
    if (entry.type === 'table') {
      // The table of the count is Iris's own under any ledger: a restore gives it to a store from before the migration that creates it (judge-spend.ts), so a copy of that store holds it.
      if (ownTableNames.has(name) || name === foldName(JUDGE_SPEND_TABLE)) continue;
      let held: number | undefined;
      if (entry.rootPage > 0) {
        try {
          held = file.countRows(entry.rootPage);
        } catch {
          // Not countable (a table without row ids, or pages that are not a table's): named without a count.
        }
      }
      leftOut.push({ kind: 'table', name: entry.name, ...(held !== undefined ? { rows: held } : {}) });
    } else if (entry.type === 'index') {
      if (ownIndexNames.has(name)) continue;
      leftOut.push({ kind: 'index', name: entry.name, on: entry.table });
    } else if (entry.type === 'trigger') {
      leftOut.push({ kind: 'trigger', name: entry.name, on: entry.table });
    } else if (entry.type === 'view') {
      leftOut.push({ kind: 'view', name: entry.name });
    }
  }
  return { indexes, leftOut };
}

/**
 * Build the copy at `staged`, which must not exist, from the backup read as
 * `file` (`source` is its path, for the sentences) and its ledger as
 * readLedger gave it: the tables of that ledger, with the backup's rows.
 * Returns what the backup held that Iris did not create. Throws
 * NotRestorableError for a file that is not a store Iris wrote,
 * NotReadableError (sqlite-file.ts) for one whose bytes are not a SQLite
 * file's or that changed while it was read, and SQLite's own error where the
 * copy cannot take a row. The copy is gone when this throws.
 */
export function stageRows(file: SqliteFile, source: string, staged: string, ledger: StoredLedger, options: StageOptions): LeftOut[] {
  const ids = rebuildable(source, ledger, options);
  let db: Driver | undefined;
  // Only a file this call created is ever deleted by it.
  let madeStaged = false;
  try {
    closeSync(openSync(staged, 'wx', OWNER_ONLY_FILE_MODE));
    madeStaged = true;
    db = openDriver(staged, { fileMustExist: true, ...(options.open ?? {}) });
    const built = build(file, source, db, ledger, ids, true);
    options.afterRows?.();
    // A file written to while it was read is not the file that was read.
    file.assertUnchanged();
    for (const index of built.indexes) db.exec(index.sql);
    return built.leftOut;
  } catch (err) {
    db?.close();
    db = undefined;
    if (madeStaged) removeCopy(staged);
    throw err;
  } finally {
    db?.close();
  }
}

/**
 * What a restore would say of a file's tables, asked without building the
 * copy: the checks stageRows runs on the file's ledger, its tables and their
 * columns, on a database in memory that is closed when they are done.
 * Throws as stageRows does where the ledger is not one this build rebuilds,
 * or a table Iris creates is not in the file as Iris stores it, and returns
 * what the file holds that Iris did not create. Of the tables Iris creates
 * it reads the ledger's rows and no others, so a row that a table Iris
 * builds would not take is not found here: the restore itself finds it. The
 * rows of a table it names as left out are counted, as a restore counts
 * them, and no value of theirs is read.
 */
export function checkTables(file: SqliteFile, source: string, ledger: StoredLedger, options: Omit<StageOptions, 'afterRows'>): LeftOut[] {
  const ids = rebuildable(source, ledger, options);
  const db = openDriver(':memory:', { ...(options.open ?? {}) });
  try {
    return build(file, source, db, ledger, ids, false).leftOut;
  } finally {
    db.close();
  }
}
