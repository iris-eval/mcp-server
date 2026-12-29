/*
 * The rows of a table, read two ways and written one way, for the tests
 * that hold Iris's own reader of SQLite files (src/storage/sqlite-file.ts)
 * to what SQLite reads from the same file.
 *
 * A row is one string: its row id, then each value as its storage class and
 * its exact bytes (a text and a blob in hex, a real as the eight bytes of its
 * double, an integer in decimal). So 1 and 1.0 differ, a text and a blob of
 * the same bytes differ, and a text SQLite would hand JavaScript with a
 * replacement character compares byte for byte.
 */
import Database from 'better-sqlite3';
import { openSqliteFile, type SqliteFile } from '../../src/storage/sqlite-file.js';

const CLASS = ['null', 'integer', 'real', 'text', 'blob'];

function f64(value: number): string {
  const b = Buffer.alloc(8);
  b.writeDoubleBE(value);
  return b.toString('hex');
}

/** One value as the strings below write it. */
export function shownValue(type: string, value: unknown): string {
  if (type === 'null') return 'null';
  if (type === 'integer') return `integer:${String(value)}`;
  if (type === 'real') return `real:${f64(value as number)}`;
  return `${type}:${Buffer.from(value as Uint8Array).toString('hex')}`;
}

const quoted = (name: string): string => `"${name.replace(/"/g, '""')}"`;

/** Every row of `table` as SQLite reads it, in row-id order. `columns` names the columns to read; all the stored ones when left out. */
export function rowsViaSqlite(path: string, table: string, columns?: string[]): string[] {
  const db = new Database(path, { readonly: true });
  try {
    const names = columns ?? (db.prepare(`PRAGMA table_xinfo(${quoted(table)})`).all() as Array<{ name: string; hidden: number }>).filter((c) => c.hidden === 0 || c.hidden === 3).map((c) => c.name);
    const select = names.map((c) => `typeof(${quoted(c)}), CASE typeof(${quoted(c)}) WHEN 'text' THEN CAST(${quoted(c)} AS BLOB) ELSE ${quoted(c)} END`).join(', ');
    const rows = db.prepare(`SELECT rowid${select === '' ? '' : `, ${select}`} FROM ${quoted(table)} ORDER BY rowid`).safeIntegers(true).raw(true).all() as unknown[][];
    return rows.map((r) => [String(r[0]), ...names.map((_, i) => shownValue(String(r[1 + i * 2]), r[2 + i * 2]))].join('|'));
  } finally {
    db.close();
  }
}

/** Every row of the table at `rootPage` as Iris's reader reads it, in the order its pages hold them. */
export function rowsOfFile(file: SqliteFile, rootPage: number, most = 2000): string[] {
  const out: string[] = [];
  file.eachRow(rootPage, most, (rowid, row) => {
    const parts = [String(rowid)];
    for (let i = 0; i < row.count; i++) parts.push(shownValue(CLASS[row.classes[i]], row.values[i]));
    out.push(parts.join('|'));
  });
  return out;
}

/** Every row of `table` as Iris's reader reads it from the file at `path`. */
export function rowsViaReader(path: string, table: string): string[] {
  const file = openSqliteFile(path);
  try {
    const entry = file.schema.find((e) => e.type === 'table' && e.name === table);
    if (entry === undefined) throw new Error(`${path} lists no table ${table}`);
    return rowsOfFile(file, entry.rootPage);
  } finally {
    file.close();
  }
}
