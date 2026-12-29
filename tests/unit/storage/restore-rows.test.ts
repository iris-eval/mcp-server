/*
 * How a restore writes one table of a backup into a table Iris made
 * (copyTable, src/storage/restore-rows.ts), on tables made for the test:
 * the rule is about any table, so it is held on shapes Iris's own tables do
 * not have today (a key that is the row id, a key that replaces a row, a
 * computed column) as well as the ones they do.
 *
 * The source is a file SQLite wrote, read as bytes. The judge is SQLite's
 * own reading of the source and of the copy (tests/helpers/sqlite-rows.ts),
 * on each driver.
 */
import Database from 'better-sqlite3';
import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { nodeSqliteAvailable, openDriver } from '../../../src/storage/driver.js';
import { KNOWN_MIGRATION_IDS, ledgerRowsOf } from '../../../src/storage/migrations/index.js';
import { SqliteAdapter } from '../../../src/storage/sqlite-adapter.js';
import { copyTable, GROWTH, LEDGER_MOST, LEDGER_MOST_BYTES, NotRestorableError, readLedger, stagedCeiling, stageRows, type LeftOut, type StoredLedger } from '../../../src/storage/restore-rows.js';
import { openSqliteFile } from '../../../src/storage/sqlite-file.js';
import { shown } from '../../../src/utils/shown.js';
import { rowsViaSqlite } from '../../helpers/sqlite-rows.js';

const DRIVERS = nodeSqliteAvailable() ? (['native', 'node'] as const) : (['native'] as const);
type DriverName = (typeof DRIVERS)[number];

const dirs: string[] = [];
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
});
function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'iris-restore-rows-'));
  dirs.push(dir);
  return dir;
}

let made = 0;
/**
 * A file SQLite wrote, closed. `unsafe` lets the SQL change what the file lists, as anyone holding the file can.
 *
 * The connection keeps its rollback journal in memory and does not sync, as the helper of sqlite-file.test.ts does and
 * for its reason. Neither setting is stored in the file, whose bytes are the ones SQLite writes without them: of the
 * 94 files these tests write through this, the 92 that hold no time of their own writing have the same SHA-256 either
 * way. A test here has the 5 s CI gives a test (vitest.config.ts); the one that writes the most files took 0.5 to 0.7 s
 * with this file run alone, on the machine that measured it, and takes 0.2 s.
 */
function source(dir: string, sql: string, unsafe = false): string {
  const path = join(dir, `from-${made++}.db`);
  const db = new Database(path);
  try {
    if (unsafe) db.unsafeMode(true);
    db.pragma('journal_mode = MEMORY');
    db.pragma('synchronous = OFF');
    db.exec(sql);
  } finally {
    db.close();
  }
  return path;
}

/** Copy `table` of the file at `from` into the table `ddl` makes in a new database, on `driver`. */
function copied(dir: string, driver: DriverName, from: string, ddl: string, table = 't'): { to: string; leftOut: LeftOut[]; rows: number } {
  const to = join(dir, `to-${made++}.db`);
  const db = openDriver(to, { driver });
  const file = openSqliteFile(from);
  try {
    db.exec(ddl);
    const leftOut: LeftOut[] = [];
    let rows = -1;
    db.transaction(() => {
      rows = copyTable(file, from, db, table, leftOut);
    }).immediate();
    return { to, leftOut, rows };
  } finally {
    file.close();
    db.close();
  }
}

/** What copying throws: the error, for its kind and its sentence. */
function refused(dir: string, driver: DriverName, from: string, ddl: string): Error {
  try {
    copied(dir, driver, from, ddl);
  } catch (err) {
    return err as Error;
  }
  return new Error('copied without a refusal');
}

const VALUES = [
  0n, 1n, -1n, 255n, -32769n, 2147483648n, 9007199254740993n, 9223372036854775807n, -9223372036854775808n,
  0.5, -1e300, 5e-324, Infinity, 3.5e10,
  '', 'a', 'é 日本語 𝄞', 'a\u0000b', 'x'.repeat(5000), '12', '1.50', ' 7 ',
  Buffer.alloc(0), Buffer.from([0x00, 0xff, 0x10]), Buffer.alloc(9000, 0xab),
  null,
];
const KINDS = 'CREATE TABLE t (a, b TEXT, c INTEGER, d REAL, e BLOB, f NUMERIC)';

describe.each(DRIVERS)('one table of a backup written into a table Iris made, on the %s driver', (driver) => {
  it('every value arrives in the kind and with the bytes the backup holds, in a column of each kind', () => {
    const dir = tempDir();
    const db = new Database(join(dir, 'values.db'));
    db.exec(KINDS);
    const insert = db.prepare('INSERT INTO t VALUES (?, ?, ?, ?, ?, ?)');
    for (const value of VALUES) insert.run(value, value, value, value, value, value);
    // Text that is not UTF-8, which a string cannot carry, and a whole number in a column of reals, which the file keeps as an integer.
    db.exec("INSERT INTO t SELECT CAST(x'ff80c3' AS TEXT), CAST(x'ff80c3' AS TEXT), CAST(x'eda080' AS TEXT), 3.0, CAST(x'c3' AS TEXT), CAST(x'00' AS TEXT)");
    db.close();
    const from = join(dir, 'values.db');

    const { to, rows, leftOut } = copied(dir, driver, from, KINDS);
    expect(rows).toBe(VALUES.length + 1);
    expect(leftOut).toEqual([]);
    expect(rowsViaSqlite(to, 't')).toEqual(rowsViaSqlite(from, 't'));
  });

  it('the rows are written in the order the file holds them and numbered from 1, whatever numbers the file gave them; a key that is the row id is a value, and is kept', () => {
    const dir = tempDir();
    // Written out of order: the smallest number SQLite can give a row and the largest, 0, the first, 2^48 and one past it, one a JavaScript number does not hold exactly, and rows missing between.
    const ids = [3n, 9223372036854775807n, -5n, 281474976710657n, 1n, 0n, 9007199254740993n, -9223372036854775808n, 9000006n, 4611686018427388504n, 281474976710656n];
    const inOrder = [...ids].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
    const hex = (text: string) => Buffer.from(text).toString('hex');
    const values = (list: string[]) => list.map((r) => r.slice(r.indexOf('|') + 1));
    const plain = source(dir, `CREATE TABLE t (k TEXT PRIMARY KEY, x TEXT); ${ids.map((id) => `INSERT INTO t (rowid, k, x) VALUES (${id}, 'k${id}', 'x');`).join(' ')}`);
    const a = copied(dir, driver, plain, 'CREATE TABLE t (k TEXT PRIMARY KEY, x TEXT)');
    expect(a.rows).toBe(ids.length);
    expect(rowsViaSqlite(a.to, 't').map((r) => r.split('|')[0])).toEqual(ids.map((_, i) => String(i + 1)));
    expect(values(rowsViaSqlite(a.to, 't'))).toEqual(values(rowsViaSqlite(plain, 't')));
    expect(values(rowsViaSqlite(a.to, 't'))).toEqual(inOrder.map((id) => `text:${hex(`k${id}`)}|text:${hex('x')}`));
    // The copy numbers its next row one past its rows, as a table Iris filled itself does: no number of the file's is in it.
    const db = new Database(a.to);
    try {
      expect(db.prepare("INSERT INTO t (k, x) VALUES ('next', 'x')").run().lastInsertRowid).toBe(ids.length + 1);
    } finally {
      db.close();
    }

    // An INTEGER PRIMARY KEY is the row id, and the row stores no other value for it: there the number is a key Iris stores, and the copy holds it as the file does.
    const keyed = 'CREATE TABLE t (id INTEGER PRIMARY KEY, x TEXT)';
    const alias = source(dir, `${keyed}; ${ids.map((id) => `INSERT INTO t VALUES (${id}, 'x${id}');`).join(' ')}`);
    const b = copied(dir, driver, alias, keyed);
    expect(b.rows).toBe(ids.length);
    expect(rowsViaSqlite(b.to, 't')).toEqual(rowsViaSqlite(alias, 't'));
    expect(rowsViaSqlite(b.to, 't').map((r) => r.split('|')[1])).toEqual(inOrder.map((id) => `integer:${id}`));

    // A key column that only looks like one (its order is written the other way round) is a stored column with its own index: it is copied as a value, and the rows are numbered as any table's are.
    const stored = 'CREATE TABLE t (id INTEGER PRIMARY KEY DESC, x TEXT)';
    const notAlias = source(dir, `${stored}; INSERT INTO t (rowid, id, x) VALUES (40, 7, 'x'), (41, 9, 'y');`);
    const c = copied(dir, driver, notAlias, stored);
    expect(rowsViaSqlite(c.to, 't')).toEqual([`1|integer:7|text:${hex('x')}`, `2|integer:9|text:${hex('y')}`]);
  });

  it("a row written before a column was added takes the default of Iris's own definition", () => {
    const dir = tempDir();
    const from = source(dir, "CREATE TABLE t (a TEXT); INSERT INTO t VALUES ('old'); ALTER TABLE t ADD COLUMN b TEXT DEFAULT 'the default'; ALTER TABLE t ADD COLUMN c INTEGER; INSERT INTO t VALUES ('new', 'given', 4);");
    const { to } = copied(dir, driver, from, "CREATE TABLE t (a TEXT, b TEXT DEFAULT 'the default', c INTEGER)");
    expect(rowsViaSqlite(to, 't')).toEqual(rowsViaSqlite(from, 't'));
    expect(rowsViaSqlite(to, 't')[0]).toBe(`1|text:${Buffer.from('old').toString('hex')}|text:${Buffer.from('the default').toString('hex')}|null`);
  });

  it('a value goes to the column of its name, whatever stands between: columns Iris does not have are left out and named, computed ones among them', () => {
    const dir = tempDir();
    const from = source(
      dir,
      `CREATE TABLE t (x0 TEXT, a TEXT, v TEXT AS (a || '-v'), s TEXT AS (a || '-s') STORED, x1 INTEGER, B TEXT, x2 BLOB);
       INSERT INTO t (x0, a, x1, B, x2) VALUES ('zero', 'the a', 1, 'the b', x'02'), ('0', 'a2', 11, 'b2', x'12');`,
    );
    // Iris's table lists them the other way round, and spells one in another case.
    const { to, leftOut } = copied(dir, driver, from, 'CREATE TABLE t (b TEXT, a TEXT)');
    expect(rowsViaSqlite(to, 't', ['b', 'a'])).toEqual(rowsViaSqlite(from, 't', ['B', 'a']));
    expect(rowsViaSqlite(to, 't')[0]).toBe(`1|text:${Buffer.from('the b').toString('hex')}|text:${Buffer.from('the a').toString('hex')}`);
    expect(leftOut).toEqual(['x0', 'v', 's', 'x1', 'x2'].map((name) => ({ kind: 'column', name, on: 't' })));
  });

  it('a column Iris stores that the file computes is refused, behind a look-alike name as well', () => {
    const dir = tempDir();
    const want = 'CREATE TABLE t (a TEXT, case_key TEXT)';
    for (const kind of ['VIRTUAL', 'STORED', '']) {
      const from = source(dir, `CREATE TABLE t (a TEXT, case_key TEXT GENERATED ALWAYS AS ('computed by the file: ' || upper(a)) ${kind}); INSERT INTO t (a) VALUES ('x');`);
      const err = refused(dir, driver, from, want);
      expect(err).toBeInstanceOf(NotRestorableError);
      expect(err.message).toBe(`${from} computes t.case_key from an expression where Iris stores it, so it is not a store Iris wrote.`);
    }
    // The same, with a plain column beside it whose name has the Kelvin sign where the K is: JavaScript's toLowerCase() reads the two names as one, SQLite does not.
    const lookalike = source(dir, `CREATE TABLE t (a TEXT, case_key TEXT GENERATED ALWAYS AS ('computed by the file: ' || upper(a)) VIRTUAL, "case_\u212Aey" TEXT); INSERT INTO t (a, "case_\u212Aey") VALUES ('x', 'plain');`);
    expect(refused(dir, driver, lookalike, want).message).toBe(`${lookalike} computes t.case_key from an expression where Iris stores it, so it is not a store Iris wrote.`);
    // And a look-alike alone is a column Iris does not have, beside one it has not got.
    const only = source(dir, `CREATE TABLE t (a TEXT, "case_\u212Aey" TEXT); INSERT INTO t VALUES ('x', 'plain');`);
    expect(refused(dir, driver, only, want).message).toBe(`${only} lists migrations that give t a case_key column and has none, so it is not a store Iris wrote.`);
  });

  it('a file that holds the table as something else, or does not hold it, is refused with what it holds', () => {
    const dir = tempDir();
    const want = 'CREATE TABLE t (a TEXT, b TEXT)';
    const as = (from: string) => {
      const err = refused(dir, driver, from, want);
      expect(err, err.message).toBeInstanceOf(NotRestorableError);
      return err.message.slice(from.length + 1);
    };
    const notTable = (what: string) => `holds t as ${what}, not as the table Iris creates, so it is not a store Iris wrote.`;
    expect(as(source(dir, 'CREATE TABLE other (a TEXT)'))).toBe('lists migrations that create a t table and has none, so it is not a store Iris wrote.');
    expect(as(source(dir, 'CREATE TABLE t (a TEXT)'))).toBe('lists migrations that give t a b column and has none, so it is not a store Iris wrote.');
    expect(as(source(dir, 'CREATE TABLE o (a, b); CREATE VIEW t AS SELECT a, b FROM o'))).toBe(notTable('a view'));
    expect(as(source(dir, 'CREATE VIRTUAL TABLE t USING fts5(a, b)'))).toBe(notTable('a virtual table'));
    expect(as(source(dir, 'CREATE TABLE t (a TEXT PRIMARY KEY, b TEXT) WITHOUT ROWID'))).toBe(notTable('a table of another kind'));
    // What only someone who writes the file's own list can make: a definition with one name twice, one that is no list of columns, two things of one name, a table on an index's pages.
    const rewritten = (sql: string) => source(dir, `CREATE TABLE t (a TEXT, b TEXT); CREATE TABLE u (a TEXT); CREATE INDEX u_a ON u (a); PRAGMA writable_schema = ON; ${sql}; PRAGMA writable_schema = OFF;`, true);
    expect(as(rewritten("UPDATE sqlite_master SET sql = 'CREATE TABLE t (a TEXT, b TEXT, A TEXT)' WHERE name = 't'"))).toBe(notTable('a table with two columns of one name'));
    expect(as(rewritten("UPDATE sqlite_master SET sql = 'CREATE TABLE t AS SELECT 1' WHERE name = 't'"))).toBe(notTable('a table whose definition is not a list of columns'));
    expect(as(rewritten("UPDATE sqlite_master SET name = 'T', tbl_name = 'T' WHERE name = 'u'"))).toBe(notTable('more than one thing'));
    expect(as(rewritten("UPDATE sqlite_master SET rootpage = (SELECT rootpage FROM sqlite_master WHERE name = 'u_a') WHERE name = 't'"))).toBe(notTable('a table of another kind'));
    // SQLite names a table by its definition: these rows are another table's to SQLite, whatever the list calls them.
    expect(as(rewritten("UPDATE sqlite_master SET sql = 'CREATE TABLE elsewhere (a TEXT, b TEXT)' WHERE name = 't'"))).toBe(notTable('a table defined under another name'));
    expect(as(rewritten("UPDATE sqlite_master SET sql = 'CREATE TABLE \"t \" (a TEXT, b TEXT)' WHERE name = 't'"))).toBe(notTable('a table defined under another name'));
    // A definition that says the table keeps no row ids, over pages that do: SQLite reads none of it.
    expect(as(rewritten("UPDATE sqlite_master SET sql = 'CREATE TABLE t (a TEXT PRIMARY KEY, b TEXT) WITHOUT ROWID' WHERE name = 't'"))).toBe(notTable('a table of another kind'));
    // And one SQLite does not write: something after the list of columns.
    expect(as(rewritten("UPDATE sqlite_master SET sql = 'CREATE TABLE t (a TEXT, b TEXT) nonsense' WHERE name = 't'"))).toBe(notTable('a table whose definition is not a list of columns'));
    // The name is compared as SQLite compares names, and in quotes of any kind it is the same name.
    for (const name of ['T', '"t"', '[t]', '`T`', "'t'"]) {
      const from = rewritten(`INSERT INTO t VALUES ('x', 'y'); UPDATE sqlite_master SET sql = 'CREATE TABLE ${name.replace(/'/g, "''")} (a TEXT, b TEXT)' WHERE name = 't'`);
      expect(copied(dir, driver, from, want).rows, name).toBe(1);
    }
  });

  it('a table that drops or replaces a row as it is written does not pass for a whole copy; a key held twice is refused by SQLite', () => {
    const dir = tempDir();
    const from = source(dir, "CREATE TABLE t (k TEXT, x TEXT); INSERT INTO t VALUES ('one', 'first'), ('two', 'x'), ('one', 'second');");
    const replacing = refused(dir, driver, from, 'CREATE TABLE t (k TEXT UNIQUE ON CONFLICT REPLACE, x TEXT)');
    expect(replacing).not.toBeInstanceOf(NotRestorableError);
    expect(replacing.message).toBe('3 rows of t were read and the copy holds 2');
    expect(refused(dir, driver, from, 'CREATE TABLE t (k TEXT UNIQUE ON CONFLICT IGNORE, x TEXT)').message).toBe('3 rows of t were read and the copy holds 2');
    expect(refused(dir, driver, from, 'CREATE TABLE t (k TEXT PRIMARY KEY, x TEXT)').message).toMatch(/UNIQUE constraint failed: t\.k/);
    expect(copied(dir, driver, from, 'CREATE TABLE t (k TEXT, x TEXT)').rows).toBe(3);
  });

  it("a table of Iris's own with a computed column, or one that keeps no row ids, is not one this fills: it says so rather than guess where each value goes", () => {
    const dir = tempDir();
    const from = source(dir, "CREATE TABLE t (a TEXT, b TEXT); INSERT INTO t VALUES ('x', 'y');");
    for (const ddl of ['CREATE TABLE t (a TEXT, b TEXT AS (a) STORED)', 'CREATE TABLE t (a TEXT, g TEXT AS (a), b TEXT)', 'CREATE TABLE t (a TEXT PRIMARY KEY, b TEXT) WITHOUT ROWID']) {
      expect(refused(dir, driver, from, ddl).message).toBe('the definition of t is not one a restore fills: it does not read as SQLite reads it, a column is computed, or it keeps no row ids');
    }
  });
});

describe('the room a restore gives the copy it builds', () => {
  it('is a quarter past the bytes the backup says it uses, and 8 MB: the number the copy stops at, and the number the disk is checked for', () => {
    const MB = 1024 * 1024;
    expect(GROWTH).toBe(1.25);
    expect(stagedCeiling(0)).toBe(8 * MB);
    expect(stagedCeiling(4096)).toBe(8 * MB + 5120);
    expect(stagedCeiling(100 * MB)).toBe(133 * MB);
    expect(stagedCeiling(1024 * MB)).toBe(1288 * MB);
    // A whole number of bytes, whatever the size.
    expect(stagedCeiling(4097)).toBe(8 * MB + 5122);
  });
});

/** The ledger as every Iris since 0.20.0 holds it. */
const LEDGER_AS_IRIS_MAKES_IT = "CREATE TABLE _iris_migrations (id TEXT PRIMARY KEY, applied_at TEXT NOT NULL DEFAULT (datetime('now')), compat_floor TEXT, writer_version TEXT)";
/** The same columns with no kind of their own, so a value is stored in the kind it was given: what a file written byte by byte can hold. */
const LEDGER_OF_ANY_KIND = 'CREATE TABLE _iris_migrations (id, applied_at, compat_floor, writer_version)';

function ledgerOf(path: string) {
  const file = openSqliteFile(path);
  try {
    return readLedger(file, path);
  } finally {
    file.close();
  }
}

/** What reading the ledger of the file at `path` is refused with, after the file's path. */
function ledgerRefusal(path: string): string {
  try {
    ledgerOf(path);
  } catch (err) {
    expect(err, (err as Error).message).toBeInstanceOf(NotRestorableError);
    return (err as Error).message.slice(path.length + 1);
  }
  return 'read without a refusal';
}

describe("a backup's migrations ledger, read from its bytes", () => {
  const NOT_AS_WRITTEN = 'has a migrations ledger with an id or a release that is not written in letters, digits and punctuation marks alone, which is how every Iris writes them, so it is not a store Iris wrote.';
  const notTheTable = (what: string) => `holds _iris_migrations as ${what}, not as the table Iris creates, so it is not a store Iris wrote.`;

  it.each(DRIVERS)('says of each row what a start on the %s driver reads from it: the id, the release that wrote it, its floor', (driver) => {
    const dir = tempDir();
    const punctuation = '!"#$%&\'()*+,-./:;<=>?@[\\]^_`{|}~';
    const path = source(
      dir,
      `${LEDGER_AS_IRIS_MAKES_IT};
       INSERT INTO _iris_migrations (id, applied_at) VALUES ('001-initial-schema', '2026-01-01 00:00:00');
       INSERT INTO _iris_migrations VALUES ('002-eval-skip-fields', '2026-01-02 00:00:00', '0.20.0', '0.26.0-rc.1+build.5');
       INSERT INTO _iris_migrations VALUES ('${punctuation.replace(/'/g, "''")}', 'then', NULL, '99.0.0-${'a'.repeat(300)}');`,
    );
    const read = ledgerOf(path)!;
    expect(read.said).toEqual([
      { id: '001-initial-schema', writer_version: null, compat_floor: null },
      { id: '002-eval-skip-fields', writer_version: '0.26.0-rc.1+build.5', compat_floor: '0.20.0' },
      { id: punctuation, writer_version: `99.0.0-${'a'.repeat(300)}`, compat_floor: null },
    ]);
    expect(read.rows.map((r) => r.rowid)).toEqual([1n, 2n, 3n]);
    const db = openDriver(path, { driver, readOnly: true, fileMustExist: true });
    try {
      expect(ledgerRowsOf(db)).toEqual(read.said);
    } finally {
      db.close();
    }
  });

  it('a file with no ledger, a ledger with no id column, or a ledger with no row has none', () => {
    const dir = tempDir();
    expect(ledgerOf(source(dir, 'CREATE TABLE other (id TEXT)'))).toBeUndefined();
    expect(ledgerOf(source(dir, "CREATE TABLE _iris_migrations (name TEXT); INSERT INTO _iris_migrations VALUES ('001-initial-schema');"))).toBeUndefined();
    expect(ledgerOf(source(dir, LEDGER_AS_IRIS_MAKES_IT))).toBeUndefined();
    // An older ledger, before its later columns: read, with no release and no floor.
    expect(ledgerOf(source(dir, "CREATE TABLE _iris_migrations (id TEXT PRIMARY KEY, applied_at TEXT); INSERT INTO _iris_migrations VALUES ('001-initial-schema', 'then');"))!.said).toEqual([
      { id: '001-initial-schema', writer_version: null, compat_floor: null },
    ]);
  });

  it('a ledger that is not the table Iris creates is refused, with what it is', () => {
    const dir = tempDir();
    expect(ledgerRefusal(source(dir, "CREATE TABLE o (id TEXT); CREATE VIEW _iris_migrations AS SELECT id FROM o;"))).toBe(notTheTable('a view'));
    expect(ledgerRefusal(source(dir, "CREATE VIRTUAL TABLE _iris_migrations USING fts5(id, applied_at, writer_version, compat_floor); INSERT INTO _iris_migrations (id) VALUES ('001-initial-schema');"))).toBe(notTheTable('a virtual table'));
    expect(ledgerRefusal(source(dir, "CREATE TABLE _iris_migrations (id TEXT PRIMARY KEY, applied_at TEXT) WITHOUT ROWID; INSERT INTO _iris_migrations VALUES ('001-initial-schema', 'then');"))).toBe(notTheTable('a table of another kind'));
    expect(ledgerRefusal(source(dir, "CREATE TABLE _iris_migrations (k TEXT PRIMARY KEY, id TEXT GENERATED ALWAYS AS (k) VIRTUAL); INSERT INTO _iris_migrations (k) VALUES ('001-initial-schema');"))).toBe(
      'computes _iris_migrations.id from an expression where Iris stores it, so it is not a store Iris wrote.',
    );
  });

  it('an id, a release or a floor that is not plain text is refused: a restore and the start after it would read two ledgers', () => {
    const dir = tempDir();
    const withRow = (values: string) => source(dir, `${LEDGER_OF_ANY_KIND}; INSERT INTO _iris_migrations (id, compat_floor, writer_version) VALUES (${values});`);
    for (const values of [
      // The id: bytes that spell a known migration, a number, nothing, no characters, a space, a letter outside the plain ones, a NUL, a line break.
      "CAST('001-initial-schema' AS BLOB), NULL, NULL",
      '7, NULL, NULL',
      '1.5, NULL, NULL',
      'NULL, NULL, NULL',
      "'', NULL, NULL",
      "'001 initial', NULL, NULL",
      "'001-initi\u00e9l', NULL, NULL",
      "'001' || char(0) || 'x', NULL, NULL",
      "'001' || char(10) || 'x', NULL, NULL",
      // The character after the last plain one, which a terminal deletes with.
      "'001' || char(127) || 'x', NULL, NULL",
      // The floor and the release, each held to the same.
      "'001-initial-schema', CAST('0.20.0' AS BLOB), NULL",
      "'001-initial-schema', 20, NULL",
      "'001-initial-schema', '', NULL",
      "'001-initial-schema', NULL, CAST('0.26.0' AS BLOB)",
      "'001-initial-schema', NULL, '0.26.0 '",
      "'001-initial-schema', NULL, '0.26.0' || char(27) || '[2K'",
      "'001-initial-schema', NULL, '\u202e0.26.0'",
    ]) {
      expect(ledgerRefusal(withRow(values)), values).toBe(NOT_AS_WRITTEN);
    }
    // The plain characters run from ! to ~: a ledger written in the first and the last of them is read.
    expect(ledgerOf(withRow("'!~', '!', '~'"))!.said).toEqual([{ id: '!~', writer_version: '~', compat_floor: '!' }]);
    // Under Iris's own definition a number given for a floor is stored as its digits, which is plain text.
    expect(ledgerOf(source(dir, `${LEDGER_AS_IRIS_MAKES_IT}; INSERT INTO _iris_migrations (id, compat_floor) VALUES ('001-initial-schema', 20);`))!.said).toEqual([{ id: '001-initial-schema', writer_version: null, compat_floor: '20' }]);
  });

  it('a ledger of 4,096 rows is read and one of 4,097 is refused; 1 MB of it is read and a byte more is refused', () => {
    const dir = tempDir();
    expect([LEDGER_MOST, LEDGER_MOST_BYTES]).toEqual([4096, 1024 * 1024]);
    const rows = (n: number) => source(dir, `${LEDGER_AS_IRIS_MAKES_IT}; WITH RECURSIVE c(n) AS (SELECT 1 UNION ALL SELECT n + 1 FROM c WHERE n < ${n}) INSERT INTO _iris_migrations (id, applied_at) SELECT printf('%03d-step', n), 'then' FROM c;`);
    expect(ledgerOf(rows(4096))!.said.length).toBe(4096);
    expect(ledgerRefusal(rows(4097))).toBe('has a migrations ledger of more than 4,096 rows, and no Iris has had so many migrations, so it is not a store Iris wrote.');

    // One row: an id of one byte, and a column of its own holding the rest.
    const bytes = (n: number) => source(dir, `CREATE TABLE _iris_migrations (id TEXT PRIMARY KEY, note BLOB); INSERT INTO _iris_migrations VALUES ('a', zeroblob(${n - 1}));`);
    expect(ledgerOf(bytes(LEDGER_MOST_BYTES))!.said).toEqual([{ id: 'a', writer_version: null, compat_floor: null }]);
    expect(ledgerRefusal(bytes(LEDGER_MOST_BYTES + 1))).toBe('has a migrations ledger of more than 1 MB, and no Iris has written a hundredth of that, so it is not a store Iris wrote.');
  });

  it('the ledger a store of this build holds is under a hundredth of either limit', async () => {
    const path = join(tempDir(), 'iris.db');
    const s = new SqliteAdapter(path);
    await s.initialize();
    await s.close();
    const read = ledgerOf(path)!;
    const bytes = read.rows.reduce((n, r) => n + r.values.reduce((m: number, v) => m + (Buffer.isBuffer(v) ? v.length : 0), 0), 0);
    expect(read.rows.length).toBeGreaterThan(20);
    expect(read.rows.length * 100).toBeLessThan(LEDGER_MOST);
    expect(bytes * 100).toBeLessThan(LEDGER_MOST_BYTES);
  });
});

describe('the copy a restore builds holds the ledger that was judged', () => {
  /** Builds the copy `name` from the store at `path`, with its ledger as `judged` gives it. */
  function staged(dir: string, path: string, name: string, judged: (ledger: StoredLedger) => StoredLedger): LeftOut[] {
    const file = openSqliteFile(path);
    try {
      return stageRows(file, path, join(dir, name), judged(readLedger(file, path)!), { known: KNOWN_MIGRATION_IDS, shown });
    } finally {
      file.close();
    }
  }

  it('row for row: a copy whose ledger holds a migration more than the ones judged is not built', async () => {
    const dir = tempDir();
    const path = join(dir, 'iris.db');
    const s = new SqliteAdapter(path);
    await s.initialize();
    await s.close();
    // As it was read: the copy is built, and nothing of the store is left out of it.
    expect(staged(dir, path, 'whole.db', (ledger) => ledger)).toEqual([]);
    expect(existsSync(join(dir, 'whole.db'))).toBe(true);
    // Judged one migration short of the rows it holds: the copy would list a migration its tables were not built for.
    expect(() => staged(dir, path, 'short.db', (ledger) => ({ ...ledger, said: ledger.said.slice(0, -1) }))).toThrow(
      `${path} has a migrations ledger that the tables its migrations create do not hold as it is written (a column they do not have, or a value they store another way), so it is not a store Iris wrote.`,
    );
    expect(existsSync(join(dir, 'short.db'))).toBe(false);
  }, 60_000);

  it('a ledger with no migration this build knows is named by its first id, made safe to print', () => {
    const dir = tempDir();
    const path = source(dir, `${LEDGER_AS_IRIS_MAKES_IT}; INSERT INTO _iris_migrations (id) VALUES ('900-"else"');`);
    expect(() => staged(dir, path, 'none.db', (ledger) => ledger)).toThrow(
      `${path} lists migration "900-\\"else\\"" as applied without ${KNOWN_MIGRATION_IDS[0]}, and Iris applies them in order, so its tables cannot be rebuilt.`,
    );
    expect(existsSync(join(dir, 'none.db'))).toBe(false);
  });
});
