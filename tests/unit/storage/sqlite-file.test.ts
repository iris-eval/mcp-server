/*
 * Iris's own reader of SQLite files (src/storage/sqlite-file.ts), which
 * `iris-eval restore` reads a backup with in place of SQLite.
 *
 * Its judge is SQLite: every file here is written by SQLite, and what the
 * reader reads from it is compared, row id by row id and byte by byte, with
 * what SQLite reads from the same file (tests/helpers/sqlite-rows.ts). The
 * second half damages files one field at a time and holds the reader to the
 * sentence it refuses each with: a file can make it stop, and nothing else.
 */
import Database from 'better-sqlite3';
import { closeSync, copyFileSync, existsSync, mkdtempSync, openSync, readFileSync, readSync, rmSync, statSync, truncateSync, utimesSync, writeFileSync, writeSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { columnsOfCreateTable, foldName, LISTED_MOST, LISTED_MOST_BYTES, NotReadableError, openSqliteFile } from '../../../src/storage/sqlite-file.js';
import { KNOWN_MIGRATION_IDS, replayMigrations } from '../../../src/storage/migrations/index.js';
import { openDriver } from '../../../src/storage/driver.js';
import { SqliteAdapter } from '../../../src/storage/sqlite-adapter.js';
import { LOCAL_TENANT } from '../../../src/types/tenant.js';
import type { Trace } from '../../../src/types/trace.js';
import { rowsOfFile, rowsViaReader, rowsViaSqlite } from '../../helpers/sqlite-rows.js';

const FIXTURE_019 = resolve(import.meta.dirname, '../../fixtures/db/iris-0.19.0.db');
const PAGE_SIZES = [512, 1024, 2048, 4096, 8192, 16384, 32768, 65536];

const dirs: string[] = [];
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
});
function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'iris-sqlite-file-'));
  dirs.push(dir);
  return dir;
}

/**
 * A database at `path` with pages of `pageSize` bytes, written by SQLite and closed. `before` runs ahead of the first table.
 *
 * The connection keeps its rollback journal in memory and does not sync. Neither setting is stored in the file, whose
 * bytes are the ones SQLite writes without them: of the 488 times a run of these tests closes a database file, the
 * file has the same SHA-256 either way in 486, and the other two are an Iris store that holds the time of its writing.
 * The settings take away a wait on the disk for each statement: 200 single-row inserts took 887 ms without them and
 * 11 ms with, on the machine that measured it, and a test here has the 5 s CI gives a test (vitest.config.ts).
 */
function make(path: string, pageSize: number, write: (db: Database.Database) => void, before = ''): string {
  const db = new Database(path);
  try {
    db.pragma(`page_size = ${pageSize}`);
    if (before !== '') db.exec(before);
    db.pragma('journal_mode = MEMORY');
    db.pragma('synchronous = OFF');
    write(db);
  } finally {
    db.close();
  }
  return path;
}

function rootOf(path: string, name: string): number {
  const db = new Database(path, { readonly: true });
  try {
    return Number((db.prepare('SELECT rootpage FROM sqlite_master WHERE name = ?').get(name) as { rootpage: number }).rootpage);
  } finally {
    db.close();
  }
}

function poke(path: string, offset: number, bytes: number[] | Buffer): void {
  const fd = openSync(path, 'r+');
  try {
    writeSync(fd, Buffer.from(bytes), 0, bytes.length, offset);
  } finally {
    closeSync(fd);
  }
}

function peek(path: string, offset: number, length: number): Buffer {
  const fd = openSync(path, 'r');
  try {
    const b = Buffer.alloc(length);
    readSync(fd, b, 0, length, offset);
    return b;
  } finally {
    closeSync(fd);
  }
}

const u32 = (n: number): Buffer => {
  const b = Buffer.alloc(4);
  b.writeUInt32BE(n);
  return b;
};
const u16 = (n: number): Buffer => {
  const b = Buffer.alloc(2);
  b.writeUInt16BE(n);
  return b;
};

/** What SQLite's own check says of the file at `path`: `ok`, its first finding, or its error. */
function integrityCheck(path: string): string {
  const db = new Database(path, { readonly: true });
  try {
    return String(db.pragma('integrity_check', { simple: true }));
  } catch (err) {
    return (err as Error).message;
  } finally {
    db.close();
  }
}

/** How many rows SQLite reads from `table` of a file and the log beside it, or its error. Read with a connection that is closed whatever it says. */
function countViaSqlite(path: string, table: string): string {
  const db = new Database(path, { readonly: true });
  try {
    return String((db.prepare(`SELECT COUNT(*) AS n FROM "${table}"`).get() as { n: number }).n);
  } catch (err) {
    return (err as Error).message;
  } finally {
    db.close();
  }
}

/** What reading `table` from the file at `path` throws. */
function refusal(path: string, table?: string): string {
  try {
    const file = openSqliteFile(path);
    try {
      if (table !== undefined) {
        const entry = file.schema.find((e) => e.name === table);
        file.eachRow(entry!.rootPage, 100, () => {});
      }
    } finally {
      file.close();
    }
  } catch (err) {
    expect(err).toBeInstanceOf(NotReadableError);
    return (err as Error).message;
  }
  return 'read without a refusal';
}

/**
 * An empty database at `path` whose header keeps `reserved` bytes back at the end of every page, as an extension that encrypts or
 * checksums pages asks for. SQLite has no statement for it, so the two fields of the empty file that say it are written here, and
 * SQLite fills the file from there.
 */
function keepingBack(path: string, pageSize: number, reserved: number): string {
  make(path, pageSize, (db) => db.pragma('user_version = 1'));
  expect(statSync(path).size).toBe(pageSize);
  poke(path, 20, [reserved]);
  // The empty list of tables on the first page says where its rows would start: the end of what a page may use.
  const usable = Buffer.alloc(2);
  usable.writeUInt16BE(pageSize - reserved);
  poke(path, 105, usable);
  return path;
}

/** What SQLite says of the file at `path` when asked for what it lists: `read`, or its error. */
function viaSqliteAtAll(path: string): string {
  const db = new Database(path, { readonly: true });
  try {
    db.prepare('SELECT COUNT(*) FROM sqlite_master').get();
    return 'read';
  } catch (err) {
    return (err as Error).message;
  } finally {
    db.close();
  }
}

const INTEGERS = [
  0n, 1n, -1n, 127n, 128n, -128n, -129n, 32767n, 32768n, -32768n, -32769n, 8388607n, 8388608n, -8388608n, -8388609n, 2147483647n, 2147483648n, -2147483648n, -2147483649n,
  140737488355327n, 140737488355328n, -140737488355328n, -140737488355329n, 9007199254740993n, 9223372036854775807n, -9223372036854775808n,
];
const REALS = [0.5, -0.5, 1e-7, 1e300, -1e300, 5e-324, 1.7976931348623157e308, Infinity, -Infinity, -0, 3.5e10, 2 ** 53 + 2];
const TEXTS = ['', 'a', 'é', '日本語のテキスト', 'a\u0000b', '𝄞 clef', 'x'.repeat(300)];
const BLOBS = [Buffer.alloc(0), Buffer.from([0]), Buffer.from([0x00, 0xff, 0x10]), Buffer.from('not text', 'utf8')];

describe('the rows the reader reads are the rows SQLite reads', () => {
  it.each(PAGE_SIZES)('with %i-byte pages: every width of integer, reals, texts, blobs and NULL, in a column of each kind', (pageSize) => {
    const path = make(join(tempDir(), 'values.db'), pageSize, (db) => {
      // No column of REAL kind: SQLite keeps a whole number there as an integer and reads it back as a real, which the test below it states.
      db.exec('CREATE TABLE v (a, b TEXT, c INTEGER, e BLOB, f NUMERIC)');
      const insert = db.prepare('INSERT INTO v VALUES (?, ?, ?, ?, ?)');
      db.transaction(() => {
        for (const value of [...INTEGERS, ...REALS, ...TEXTS, ...BLOBS, null]) insert.run(value, value, value, value, value);
      })();
      // Text that is not UTF-8, and a text holding only a NUL: bytes a string cannot carry.
      db.exec("INSERT INTO v SELECT CAST(x'ff80c3' AS TEXT), CAST(x'ff80c3' AS TEXT), CAST(x'00' AS TEXT), CAST(x'c3' AS TEXT), CAST(x'eda080' AS TEXT)");
    });
    const read = rowsViaReader(path, 'v');
    expect(read.length).toBe(INTEGERS.length + REALS.length + TEXTS.length + BLOBS.length + 2);
    expect(read).toEqual(rowsViaSqlite(path, 'v'));
  });

  it.each(PAGE_SIZES)('with %i-byte pages: rows of every size around the sizes at which a row runs on to further pages', (pageSize) => {
    const usable = pageSize;
    const most = usable - 35;
    const least = Math.floor(((usable - 12) * 32) / 255) - 23;
    const sizes = new Set<number>([0, 1, 5 * usable + 123]);
    const spans = pageSize <= 4096 ? 3 : 1;
    for (let d = -12; d <= 12; d++) {
      sizes.add(Math.max(0, most + d));
      sizes.add(Math.max(0, least + d));
      for (let k = 1; k <= spans; k++) for (const base of [least + k * (usable - 4), k * (usable - 4), k * usable]) sizes.add(base + d);
    }
    const path = make(join(tempDir(), 'sizes.db'), pageSize, (db) => {
      db.exec('CREATE TABLE o (x, y)');
      const insert = db.prepare('INSERT INTO o VALUES (?, ?)');
      db.transaction(() => {
        for (const size of [...sizes].sort((a, b) => a - b)) {
          const bytes = Buffer.alloc(size);
          for (let i = 0; i < size; i++) bytes[i] = (i * 7 + size) % 251;
          // A blob of each size, and the same row again as a text with a second value after it.
          insert.run(bytes, null);
          insert.run('t'.repeat(size), size);
        }
      })();
    });
    const read = rowsViaReader(path, 'o');
    expect(read.length).toBe(sizes.size * 2);
    expect(read).toEqual(rowsViaSqlite(path, 'o'));
  }, 60_000);

  it('a table whose pages nest three deep and more, each row in row-id order, and the same count without reading the values', () => {
    const path = make(join(tempDir(), 'deep.db'), 512, (db) => {
      db.exec('CREATE TABLE d (n INTEGER, x TEXT)');
      const insert = db.prepare('INSERT INTO d VALUES (?, ?)');
      db.transaction(() => {
        for (let n = 0; n < 6000; n++) insert.run(n, `row ${n} ${'p'.repeat(n % 90)}`);
      })();
    });
    const read = rowsViaReader(path, 'd');
    expect(read.length).toBe(6000);
    expect(read).toEqual(rowsViaSqlite(path, 'd'));
    const file = openSqliteFile(path);
    try {
      expect(file.countRows(rootOf(path, 'd'))).toBe(6000);
    } finally {
      file.close();
    }
  });

  it('row ids as they are stored: negative, zero, with gaps, and the largest and smallest a row can have', () => {
    const ids = [-9223372036854775808n, -4611686018427387904n, -2n, -1n, 0n, 1n, 7n, 2147483648n, 4611686018427387904n, 9223372036854775807n];
    const path = make(join(tempDir(), 'rowids.db'), 1024, (db) => {
      db.exec('CREATE TABLE r (x TEXT)');
      const insert = db.prepare('INSERT INTO r (rowid, x) VALUES (?, ?)');
      for (const id of [...ids].reverse()) insert.run(id, `row ${id}`);
    });
    const read = rowsViaReader(path, 'r');
    expect(read.map((r) => r.split('|')[0])).toEqual(ids.map(String));
    expect(read).toEqual(rowsViaSqlite(path, 'r'));
  });

  it('a row written before a column was added holds fewer values than the table has columns, and says how many', () => {
    const path = make(join(tempDir(), 'short.db'), 4096, (db) => {
      db.exec("CREATE TABLE s (a TEXT); INSERT INTO s VALUES ('old'); ALTER TABLE s ADD COLUMN b TEXT DEFAULT 'the default'; INSERT INTO s VALUES ('new', 'given');");
    });
    // SQLite fills the missing value in from the definition as it reads; the bytes hold one value for the first row.
    expect(rowsViaReader(path, 's')).toEqual([`1|text:${Buffer.from('old').toString('hex')}`, `2|text:${Buffer.from('new').toString('hex')}|text:${Buffer.from('given').toString('hex')}`]);
    expect(rowsViaSqlite(path, 's')[0]).toBe(`1|text:${Buffer.from('old').toString('hex')}|text:${Buffer.from('the default').toString('hex')}`);
  });

  it('a whole number in a REAL column is stored as an integer, which is what the reader hands over; the most values asked for is the most given', () => {
    const path = make(join(tempDir(), 'real.db'), 4096, (db) => {
      db.exec('CREATE TABLE q (a REAL, b REAL, c TEXT); INSERT INTO q VALUES (3.0, 0.25, \'third\');');
    });
    expect(rowsViaSqlite(path, 'q')).toEqual([`1|real:4008000000000000|real:3fd0000000000000|text:${Buffer.from('third').toString('hex')}`]);
    expect(rowsViaReader(path, 'q')).toEqual([`1|integer:3|real:3fd0000000000000|text:${Buffer.from('third').toString('hex')}`]);
    const file = openSqliteFile(path);
    try {
      expect(rowsOfFile(file, rootOf(path, 'q'), 2)).toEqual(['1|integer:3|real:3fd0000000000000']);
    } finally {
      file.close();
    }
  });

  it('a file that moves its own pages (auto-vacuum), with free pages in it: the rows, the page count and the bytes in use', () => {
    const path = make(
      join(tempDir(), 'auto.db'),
      1024,
      (db) => {
        db.exec('CREATE TABLE a (x); CREATE TABLE gone (x);');
        const insert = db.prepare('INSERT INTO a VALUES (?)');
        const other = db.prepare('INSERT INTO gone VALUES (?)');
        db.transaction(() => {
          for (let n = 0; n < 300; n++) {
            insert.run(Buffer.alloc(n * 11, n % 256));
            other.run('g'.repeat(900));
          }
        })();
      },
      'PRAGMA auto_vacuum = INCREMENTAL',
    );
    const db = new Database(path);
    db.exec('DELETE FROM gone');
    const pragma = (name: string) => Number(db.pragma(name, { simple: true }));
    const [pages, free] = [pragma('page_count'), pragma('freelist_count')];
    db.close();
    expect(free).toBeGreaterThan(100);
    expect(rowsViaReader(path, 'a')).toEqual(rowsViaSqlite(path, 'a'));
    const file = openSqliteFile(path);
    try {
      expect([file.pageSize, file.pageCount, file.usedBytes]).toEqual([1024, pages, (pages - free) * 1024]);
    } finally {
      file.close();
    }
  });

  it.each([512, 4096, 65536])('with %i-byte pages: a page SQLite freed rows from and wrote to again holds free blocks and loose bytes, and reads as SQLite reads it', (pageSize) => {
    const path = make(join(tempDir(), 'freed.db'), pageSize, (db) => {
      db.exec('CREATE TABLE t (x TEXT)');
      const insert = db.prepare('INSERT INTO t VALUES (?)');
      for (let n = 0; n < 6; n++) insert.run(`${n}`.repeat(20));
      // The second row and the fourth leave free blocks in the middle of the page. A row two bytes shorter then takes one of them, and the two bytes left over are loose.
      db.exec('DELETE FROM t WHERE rowid IN (2, 4)');
      insert.run('s'.repeat(18));
    });
    const at = (field: number) => (rootOf(path, 't') - 1) * pageSize + field;
    expect(peek(path, at(1), 2).readUInt16BE(0)).toBeGreaterThan(0);
    expect(peek(path, at(7), 1)[0]).toBe(2);
    const read = rowsViaReader(path, 't');
    expect(read.length).toBe(5);
    expect(read).toEqual(rowsViaSqlite(path, 't'));
  });

  it('an empty table on a page of 65,536 bytes, whose rows start at a number that does not fit its two bytes: read as holding none', () => {
    const path = make(join(tempDir(), 'empty.db'), 65536, (db) => db.exec('CREATE TABLE e (x)'));
    // Where the rows of the table's one page start: 65,536, written 0.
    expect(peek(path, (rootOf(path, 'e') - 1) * 65536 + 5, 2).readUInt16BE(0)).toBe(0);
    expect(rowsViaReader(path, 'e')).toEqual([]);
  });

  it('what a file lists: each thing a store Iris wrote holds, the search index included, as SQLite lists it', async () => {
    const path = join(tempDir(), 'iris.db');
    const s = new SqliteAdapter(path);
    await s.initialize();
    await s.insertTrace(LOCAL_TENANT, { trace_id: 't-1', agent_name: 'agent', output: 'an output', timestamp: new Date().toISOString() } as Trace);
    await s.close();
    const db = new Database(path, { readonly: true });
    const listed = (db.prepare('SELECT type, name, tbl_name, rootpage, sql FROM sqlite_master ORDER BY rowid').all() as Array<{ type: string; name: string; tbl_name: string; rootpage: number; sql: string | null }>).map((r) => ({
      type: r.type,
      name: r.name,
      table: r.tbl_name,
      rootPage: r.rootpage,
      sql: r.sql,
    }));
    db.close();
    const file = openSqliteFile(path);
    try {
      expect(file.schema).toEqual(listed);
      expect(listed.length).toBeGreaterThan(30);
      // The most a file may list is past ten times what a store Iris wrote lists, in things and in bytes: the two refusals below say no such store comes near.
      const bytes = listed.reduce((n, e) => n + Buffer.byteLength(e.type) + Buffer.byteLength(e.name) + Buffer.byteLength(e.table) + Buffer.byteLength(e.sql ?? ''), 0);
      expect(listed.length * 10).toBeLessThan(LISTED_MOST);
      expect(bytes * 10).toBeLessThan(LISTED_MOST_BYTES);
      // What a first page begins: a table with rows of its own, an index, or neither (no page, a page past the end).
      const table = listed.find((e) => e.type === 'table' && e.name === 'traces')!;
      const index = listed.find((e) => e.type === 'index' && e.rootPage > 0)!;
      expect([file.kindOfPages(table.rootPage), file.kindOfPages(index.rootPage), file.kindOfPages(0), file.kindOfPages(file.pageCount + 1)]).toEqual(['table', 'index', 'neither', 'neither']);
    } finally {
      file.close();
    }
  });

  it.each([
    [512, 32],
    [1024, 32],
    [4096, 200],
  ])('a file of %i-byte pages that keeps %i bytes back at the end of each: every row, short and long, as SQLite reads it', (pageSize, reserved) => {
    const path = keepingBack(join(tempDir(), 'kept-back.db'), pageSize, reserved);
    const db = new Database(path);
    try {
      db.exec('CREATE TABLE t (n INTEGER, x TEXT)');
      const insert = db.prepare('INSERT INTO t VALUES (?, ?)');
      db.transaction(() => {
        // Lengths on both sides of where a row stops fitting on its page, and of where each further page fills.
        for (let n = 0; n < 400; n++) insert.run(n, 'x'.repeat((n * 37) % (pageSize * 3)));
      })();
      expect(db.pragma('integrity_check', { simple: true })).toBe('ok');
    } finally {
      db.close();
    }
    expect(peek(path, 20, 1)[0]).toBe(reserved);
    const read = rowsViaReader(path, 't');
    expect(read.length).toBe(400);
    expect(read).toEqual(rowsViaSqlite(path, 't'));
  });

  it('a header whose count of pages is out of date is passed over for the length of the file, as SQLite passes it over', () => {
    const path = make(join(tempDir(), 'stale.db'), 1024, (db) => {
      db.exec('CREATE TABLE t (n INTEGER, x TEXT)');
      const insert = db.prepare('INSERT INTO t VALUES (?, ?)');
      for (let n = 0; n < 300; n++) insert.run(n, 'x'.repeat(n));
    });
    const pages = statSync(path).size / 1024;
    expect(pages).toBeGreaterThan(20);
    expect(peek(path, 28, 4).readUInt32BE(0)).toBe(pages);
    // The count says two pages, and the counter of changes has moved on from the one the count was written at: a program that does not keep the count wrote last.
    poke(path, 28, u32(2));
    poke(path, 24, u32(peek(path, 24, 4).readUInt32BE(0) + 1));
    expect(peek(path, 24, 4).equals(peek(path, 92, 4))).toBe(false);
    const read = rowsViaReader(path, 't');
    expect(read.length).toBe(300);
    expect(read).toEqual(rowsViaSqlite(path, 't'));
  });

  it('the file 0.19.0 wrote: every table reads as SQLite reads it', () => {
    const db = new Database(FIXTURE_019, { readonly: true });
    const tables = (db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND rootpage > 0 AND name NOT LIKE 'sqlite~_%' ESCAPE '~'").all() as Array<{ name: string }>).map((t) => t.name);
    db.close();
    expect(tables).toContain('traces');
    let rows = 0;
    for (const table of tables) {
      const read = rowsViaReader(FIXTURE_019, table);
      rows += read.length;
      // A whole number in a REAL column is an integer in the bytes (above), so the two are compared as numbers there: `integer:3` and the real 3.
      const asNumbers = (r: string) => r.replace(/integer:(-?\d+)/g, (_m, n: string) => `n:${Number(n)}`).replace(/real:([0-9a-f]{16})/g, (_m, h: string) => `n:${Buffer.from(h, 'hex').readDoubleBE(0)}`);
      const viaSqlite = rowsViaSqlite(FIXTURE_019, table);
      expect(read.length, table).toBe(viaSqlite.length);
      // A row written before a column was added is shorter in the bytes: the values it does hold are the ones SQLite reads first.
      for (let i = 0; i < read.length; i++) expect(asNumbers(viaSqlite[i]).startsWith(asNumbers(read[i])), `${table} row ${i}`).toBe(true);
    }
    expect(rows).toBeGreaterThan(10);
  });
});

/** A database kept with a write-ahead log, its connection left open so nothing is folded in: `copy(to)` copies the file and its log as they stand. */
function logged(dir: string, pageSize: number): { db: Database.Database; log: string; copy: (name: string) => string } {
  const src = join(dir, 'src.db');
  const db = new Database(src);
  db.pragma(`page_size = ${pageSize}`);
  db.pragma('journal_mode = WAL');
  db.pragma('wal_autocheckpoint = 0');
  db.exec('CREATE TABLE w (n INTEGER, x TEXT)');
  return {
    db,
    log: `${src}-wal`,
    copy: (name) => {
      const to = join(dir, name);
      copyFileSync(src, to);
      copyFileSync(`${src}-wal`, `${to}-wal`);
      return to;
    },
  };
}

/** The rows SQLite reads from a file and the log beside it: it folds the log in first, as it does for any file it opens. */
function viaSqliteWithLog(path: string, table: string): string[] {
  const db = new Database(path);
  db.pragma('wal_checkpoint(TRUNCATE)');
  db.close();
  return rowsViaSqlite(path, table);
}

function fill(db: Database.Database, from: number, to: number): void {
  const insert = db.prepare('INSERT INTO w VALUES (?, ?)');
  db.transaction(() => {
    for (let n = from; n < to; n++) insert.run(n, `row ${n} ${'w'.repeat(n % 200)}`);
  })();
}

/** Writes again the checksum of a log's header and of each of its frames, summed the way its own first four bytes say: a log changed by hand that is whole again. */
function resum(log: Buffer, pageSize: number): Buffer {
  const big = (log.readUInt32BE(0) & 1) === 1;
  const word = (i: number): number => (big ? log.readUInt32BE(i) : log.readUInt32LE(i));
  const sum = [0, 0];
  const add = (start: number, end: number): void => {
    for (let i = start; i < end; i += 8) {
      sum[0] = (sum[0] + word(i) + sum[1]) >>> 0;
      sum[1] = (sum[1] + word(i + 4) + sum[0]) >>> 0;
    }
  };
  add(0, 24);
  log.writeUInt32BE(sum[0], 24);
  log.writeUInt32BE(sum[1], 28);
  for (let at = 32; at + 24 + pageSize <= log.length; at += 24 + pageSize) {
    add(at, at + 8);
    add(at + 24, at + 24 + pageSize);
    log.writeUInt32BE(sum[0], at + 16);
    log.writeUInt32BE(sum[1], at + 20);
  }
  return log;
}

describe('a file copied by hand with its write-ahead log beside it', () => {
  it.each([512, 4096, 65536])('with %i-byte pages: the rows only the log holds are read', (pageSize) => {
    const dir = tempDir();
    const w = logged(dir, pageSize);
    fill(w.db, 0, 400);
    w.db.exec("UPDATE w SET x = 'changed' WHERE n % 7 = 0; DELETE FROM w WHERE n % 11 = 0;");
    const [mine, theirs] = [w.copy('mine.db'), w.copy('theirs.db')];
    const alone = join(dir, 'alone.db');
    copyFileSync(join(dir, 'src.db'), alone);
    w.db.close();

    const read = rowsViaReader(mine, 'w');
    expect(read.length).toBe(400 - Math.ceil(400 / 11));
    expect(read).toEqual(viaSqliteWithLog(theirs, 'w'));
    // Without its log the file holds nothing yet: every row was in the log.
    const file = openSqliteFile(alone);
    expect(file.schema).toEqual([]);
    file.close();
  });

  it('a log cut off part-way through its last transaction: that transaction is not read, the ones before it are', () => {
    const dir = tempDir();
    const w = logged(dir, 1024);
    fill(w.db, 0, 100);
    const afterFirst = statSync(w.log).size;
    fill(w.db, 100, 300);
    const whole = statSync(w.log).size;
    const [mine, theirs] = [w.copy('mine.db'), w.copy('theirs.db')];
    const [late, lateTheirs] = [w.copy('late.db'), w.copy('late-theirs.db')];
    w.db.close();
    // One whole frame of the second transaction and a part of the next: no commit among them.
    const cut = afterFirst + (24 + 1024) + 100;
    expect(whole).toBeGreaterThan(cut + 2 * (24 + 1024));
    truncateSync(`${mine}-wal`, cut);
    truncateSync(`${theirs}-wal`, cut);
    const read = rowsViaReader(mine, 'w');
    expect(read.length).toBe(100);
    expect(read).toEqual(viaSqliteWithLog(theirs, 'w'));
    // Every frame of the second transaction but its last, the one that commits it: the pages before it are whole, and are not read.
    for (const path of [late, lateTheirs]) truncateSync(`${path}-wal`, whole - (24 + 1024));
    const readLate = rowsViaReader(late, 'w');
    expect(readLate.length).toBe(100);
    expect(readLate).toEqual(viaSqliteWithLog(lateTheirs, 'w'));
  });

  it('a page of the log changed after it was written fails its checksum: its transaction and every later one are not read', () => {
    const dir = tempDir();
    const w = logged(dir, 1024);
    fill(w.db, 0, 100);
    const afterFirst = statSync(w.log).size;
    fill(w.db, 100, 200);
    fill(w.db, 200, 300);
    const [mine, theirs] = [w.copy('mine.db'), w.copy('theirs.db')];
    w.db.close();
    for (const path of [mine, theirs]) {
      const at = afterFirst + 24 + 500;
      poke(`${path}-wal`, at, [peek(`${path}-wal`, at, 1)[0] ^ 0xff]);
    }
    const read = rowsViaReader(mine, 'w');
    expect(read.length).toBe(100);
    expect(read).toEqual(viaSqliteWithLog(theirs, 'w'));
  });

  it('a log started again over an older one: the frames left from before the restart are not read', () => {
    const dir = tempDir();
    const w = logged(dir, 1024);
    fill(w.db, 0, 600);
    // Everything folded into the file, the log left as long as it was: the next write starts the log again from its first frame.
    w.db.pragma('wal_checkpoint(PASSIVE)');
    w.db.exec("UPDATE w SET x = 'after the restart' WHERE n = 5");
    const [mine, theirs] = [w.copy('mine.db'), w.copy('theirs.db')];
    w.db.close();
    // The log is still as long as the first transaction made it: most of it is frames from before the restart.
    expect(statSync(`${mine}-wal`).size).toBeGreaterThan(32 + 20 * (24 + 1024));
    const read = rowsViaReader(mine, 'w');
    expect(read.length).toBe(600);
    expect(read.filter((r) => r.includes(Buffer.from('after the restart').toString('hex'))).length).toBe(1);
    expect(read).toEqual(viaSqliteWithLog(theirs, 'w'));
  });

  it('a log whose checksums are written most-significant byte first, as a machine of the other byte order writes them, is read the same', () => {
    const dir = tempDir();
    const w = logged(dir, 1024);
    fill(w.db, 0, 200);
    const [mine, theirs] = [w.copy('mine.db'), w.copy('theirs.db')];
    w.db.close();
    for (const path of [mine, theirs]) {
      const buf = readFileSync(`${path}-wal`);
      expect(buf.readUInt32BE(0)).toBe(0x377f0682);
      // The sums SQLite wrote are the sums resum writes.
      expect(resum(Buffer.from(buf), 1024).equals(buf)).toBe(true);
      buf.writeUInt32BE(0x377f0683, 0);
      writeFileSync(`${path}-wal`, resum(buf, 1024));
    }
    const read = rowsViaReader(mine, 'w');
    // SQLite reads the rewritten log too, so the rewriting above is a log and not a file it ignores.
    const viaSqlite = viaSqliteWithLog(theirs, 'w');
    expect(viaSqlite.length).toBe(200);
    expect(read).toEqual(viaSqlite);
  });

  it.each([
    ['first', 8],
    ['second', 12],
  ])("a frame that does not carry the %s of the log's own two numbers ends the log there, as it does for SQLite", (_which, field) => {
    const dir = tempDir();
    const w = logged(dir, 1024);
    fill(w.db, 0, 100);
    const afterFirst = statSync(w.log).size;
    fill(w.db, 100, 200);
    fill(w.db, 200, 300);
    const [whole, mine, theirs] = [w.copy('whole.db'), w.copy('mine.db'), w.copy('theirs.db')];
    w.db.close();
    expect(rowsViaReader(whole, 'w').length).toBe(300);
    // The first frame of the second transaction. A frame's checksum does not cover the two numbers, so it still adds up.
    for (const path of [mine, theirs]) {
      const at = afterFirst + field;
      poke(`${path}-wal`, at, [peek(`${path}-wal`, at, 1)[0] ^ 0xff]);
    }
    const read = rowsViaReader(mine, 'w');
    expect(read.length).toBe(100);
    expect(read).toEqual(viaSqliteWithLog(theirs, 'w'));
  });

  it('a log whose header does not add up to its own checksum is no log, as it is none to SQLite: the file is read as it stands', () => {
    const dir = tempDir();
    const w = logged(dir, 1024);
    fill(w.db, 0, 100);
    // The first 100 rows are folded into the file, and the next write starts the log again: the log alone holds the rows after them.
    w.db.pragma('wal_checkpoint(PASSIVE)');
    fill(w.db, 100, 200);
    const [whole, mine, theirs] = [w.copy('whole.db'), w.copy('mine.db'), w.copy('theirs.db')];
    w.db.close();
    expect(rowsViaReader(whole, 'w').length).toBe(200);
    for (const path of [mine, theirs]) poke(`${path}-wal`, 24, [peek(`${path}-wal`, 24, 1)[0] ^ 0x01]);
    const read = rowsViaReader(mine, 'w');
    expect(read.length).toBe(100);
    expect(read).toEqual(viaSqliteWithLog(theirs, 'w'));
  });

  it('a log that holds no finished write is no log, as it is none to SQLite: a copy made while a writer was part-way through its first write, and a log that is its header alone', () => {
    const dir = tempDir();
    const w = logged(dir, 1024);
    fill(w.db, 0, 100);
    w.db.pragma('wal_checkpoint(TRUNCATE)');
    expect(statSync(w.log).size).toBe(0);
    // A small page cache, so the open transaction puts pages in the log before it commits.
    w.db.pragma('cache_size = 5');
    w.db.exec('BEGIN');
    const insert = w.db.prepare('INSERT INTO w VALUES (?, ?)');
    for (let n = 100; n < 600; n++) insert.run(n, `row ${n} ${'w'.repeat(150)}`);
    const [mine, theirs, bare, bareTheirs] = [w.copy('mine.db'), w.copy('theirs.db'), w.copy('bare.db'), w.copy('bare-theirs.db')];
    w.db.exec('ROLLBACK');
    w.db.close();
    // The log holds whole frames, and no commit among them.
    const log = readFileSync(`${mine}-wal`);
    expect(log.length).toBeGreaterThan(32 + 5 * (24 + 1024));
    for (let at = 32; at + 24 + 1024 <= log.length; at += 24 + 1024) expect(log.readUInt32BE(at + 4)).toBe(0);
    const read = rowsViaReader(mine, 'w');
    expect(read.length).toBe(100);
    expect(read).toEqual(viaSqliteWithLog(theirs, 'w'));
    for (const path of [bare, bareTheirs]) truncateSync(`${path}-wal`, 32);
    expect(rowsViaReader(bare, 'w')).toEqual(read);
    expect(viaSqliteWithLog(bareTheirs, 'w')).toEqual(read);
  });

  it('a frame that says it is for page 0 ends the log there, as it does for SQLite', () => {
    const dir = tempDir();
    const w = logged(dir, 1024);
    fill(w.db, 0, 100);
    const afterFirst = statSync(w.log).size;
    fill(w.db, 100, 200);
    fill(w.db, 200, 300);
    const [whole, mine, theirs] = [w.copy('whole.db'), w.copy('mine.db'), w.copy('theirs.db')];
    w.db.close();
    expect(rowsViaReader(whole, 'w').length).toBe(300);
    for (const path of [mine, theirs]) {
      const log = readFileSync(`${path}-wal`);
      // The first frame of the second transaction, and every checksum written again: the log is whole but for the page that frame names.
      expect(log.readUInt32BE(afterFirst)).toBeGreaterThan(0);
      log.writeUInt32BE(0, afterFirst);
      writeFileSync(`${path}-wal`, resum(log, 1024));
    }
    const read = rowsViaReader(mine, 'w');
    expect(read.length).toBe(100);
    expect(read).toEqual(viaSqliteWithLog(theirs, 'w'));
  });

  it("the count of pages is the first page's own where its header is current, as it is for SQLite: rows on pages past it are outside the file, and a count past the log's last commit is refused", () => {
    const dir = tempDir();
    const w = logged(dir, 1024);
    fill(w.db, 0, 300);
    const [whole, fewer, fewerTheirs, more, moreTheirs] = [w.copy('whole.db'), w.copy('fewer.db'), w.copy('fewer-theirs.db'), w.copy('more.db'), w.copy('more-theirs.db')];
    w.db.close();
    const log = readFileSync(`${whole}-wal`);
    let pageOne = -1;
    let committed = 0;
    for (let at = 32; at + 24 + 1024 <= log.length; at += 24 + 1024) {
      if (log.readUInt32BE(at) === 1) pageOne = at + 24;
      if (log.readUInt32BE(at + 4) !== 0) committed = log.readUInt32BE(at + 4);
    }
    // The log's newest copy of page 1 counts the pages its last commit gives, and its header is current: the two counters in it agree.
    expect(pageOne).toBeGreaterThan(0);
    expect(log.readUInt32BE(pageOne + 28)).toBe(committed);
    expect(log.readUInt32BE(pageOne + 24)).toBe(log.readUInt32BE(pageOne + 92));
    expect(countViaSqlite(whole, 'w')).toBe('300');
    // The file itself is one page, so a count one past the commit is still within what the file and its log hold together.
    expect(statSync(more).size).toBe(1024);
    const counting = (path: string, pages: number): void => {
      const changed = readFileSync(`${path}-wal`);
      changed.writeUInt32BE(pages, pageOne + 28);
      writeFileSync(`${path}-wal`, resum(changed, 1024));
    };
    for (const path of [fewer, fewerTheirs]) counting(path, committed - 3);
    for (const path of [more, moreTheirs]) counting(path, committed + 1);
    expect(refusal(fewer, 'w')).toMatch(/^a page it points at \(\d+\) is outside the file$/);
    expect(countViaSqlite(fewerTheirs, 'w')).toBe('database disk image is malformed');
    expect(refusal(more)).toBe('its header says it holds more pages than the file has');
    expect(countViaSqlite(moreTheirs, 'w')).toBe('database disk image is malformed');
  });

  it("a count of pages past what the file and its log hold together is refused, where the log's last commit gives the same count: a page past them is in neither", () => {
    const dir = tempDir();
    const w = logged(dir, 1024);
    fill(w.db, 0, 300);
    const [within, past] = [w.copy('within.db'), w.copy('past.db')];
    w.db.close();
    const log = readFileSync(`${within}-wal`);
    let pageOne = -1;
    let commit = -1;
    const inLog = new Set<number>();
    for (let at = 32; at + 24 + 1024 <= log.length; at += 24 + 1024) {
      inLog.add(log.readUInt32BE(at));
      if (log.readUInt32BE(at) === 1) pageOne = at + 24;
      if (log.readUInt32BE(at + 4) !== 0) commit = at;
    }
    expect(pageOne).toBeGreaterThan(0);
    expect(commit).toBeGreaterThan(0);
    // The file itself is one page, so the two together hold one page more than the log holds pages of.
    expect(statSync(within).size).toBe(1024);
    const held = 1 + inLog.size;
    /** The count the first page gives and the count the log's last commit gives, both made `pages`, and the log summed again. */
    const counting = (path: string, pages: number): void => {
      const changed = readFileSync(`${path}-wal`);
      changed.writeUInt32BE(pages, pageOne + 28);
      changed.writeUInt32BE(pages, commit + 4);
      writeFileSync(`${path}-wal`, resum(changed, 1024));
    };
    counting(within, held);
    counting(past, held + 1);
    expect(rowsViaReader(within, 'w').length).toBe(300);
    expect(refusal(past)).toBe('its header says it holds more pages than the file has');
  });

  it('a log of another version, and one whose copy of the first page is for pages of another size, are refused', () => {
    const dir = tempDir();
    const w = logged(dir, 1024);
    fill(w.db, 0, 50);
    const [version, sized] = [w.copy('version.db'), w.copy('sized.db')];
    w.db.close();

    // Each is changed in one field and every checksum written again, so the log is whole and the field is what differs.
    const v = readFileSync(`${version}-wal`);
    expect(v.readUInt32BE(4)).toBe(3007000);
    v.writeUInt32BE(3007001, 4);
    writeFileSync(`${version}-wal`, resum(v, 1024));
    expect(refusal(version)).toBe('its write-ahead log is of a version this reader does not know');

    const s = readFileSync(`${sized}-wal`);
    let frame = -1;
    for (let at = 32; at + 24 + 1024 <= s.length; at += 24 + 1024) if (s.readUInt32BE(at) === 1) frame = at;
    expect(frame).toBeGreaterThan(0);
    // The page size in the header of the first page, as the log holds that page.
    expect(s.readUInt16BE(frame + 24 + 16)).toBe(1024);
    s.writeUInt16BE(4096, frame + 24 + 16);
    writeFileSync(`${sized}-wal`, resum(s, 1024));
    expect(refusal(sized)).toBe(`its write-ahead log is for pages of another size, so it is not this file's log: with ${sized}-wal moved to another folder, the file is read without it`);
  });

  it('a log for pages of another size is refused, and a file that is not a log is no log', () => {
    const dir = tempDir();
    const w = logged(dir, 1024);
    fill(w.db, 0, 50);
    const mine = w.copy('mine.db');
    w.db.close();
    const other = make(join(dir, 'other.db'), 4096, (db) => db.exec("CREATE TABLE t (x); INSERT INTO t VALUES ('in the file');"));
    copyFileSync(`${mine}-wal`, `${other}-wal`);
    expect(refusal(other)).toBe(`its write-ahead log is for pages of another size, so it is not this file's log: with ${other}-wal moved to another folder, the file is read without it`);
    // The way through the sentence names: with that log no longer beside it, the file is read as SQLite reads it.
    rmSync(`${other}-wal`);
    expect(rowsViaReader(other, 't')).toEqual(rowsViaSqlite(other, 't'));
    expect(rowsViaReader(other, 't').length).toBe(1);
    writeFileSync(`${other}-wal`, 'not a log at all, only some text that is longer than a header of thirty-two bytes');
    expect(rowsViaReader(other, 't').length).toBe(1);
  });
});

describe('what the reader refuses, and the sentence it refuses with', () => {
  it('a file whose text is UTF-16, one cut short, one with a page size no file has, and one that is not SQLite at its start', () => {
    const dir = tempDir();
    const utf16 = make(join(dir, 'utf16.db'), 4096, (db) => db.exec("CREATE TABLE t (x); INSERT INTO t VALUES ('text');"), "PRAGMA encoding = 'UTF-16le'");
    expect(refusal(utf16)).toBe('it stores its text as UTF-16, and a store Iris wrote stores it as UTF-8');

    const whole = () => make(join(dir, `w-${Math.random().toString(16).slice(2)}.db`), 1024, (db) => db.exec("CREATE TABLE t (x); INSERT INTO t VALUES (zeroblob(20000));"));
    const cut = whole();
    truncateSync(cut, Math.floor(statSync(cut).size / 2 / 1024) * 1024);
    expect(refusal(cut)).toBe('its header says it holds more pages than the file has');
    const stub = whole();
    truncateSync(stub, 300);
    expect(refusal(stub)).toBe('page 1 is not whole: the file ends before it does');
    const sized = whole();
    poke(sized, 16, [0x03, 0x00]);
    expect(refusal(sized)).toBe('its header gives a page size of 768 bytes, which no SQLite file has');
    const format = whole();
    poke(format, 18, [3, 3]);
    expect(refusal(format)).toBe('its header names a file format this reader does not know');
    // The three numbers that say how much of a row stays on its page: SQLite writes 64, 32 and 32, and takes no file that says otherwise.
    for (const [at, value] of [
      [21, 65],
      [22, 33],
      [23, 31],
    ]) {
      const fractions = whole();
      poke(fractions, at, [value]);
      expect(viaSqliteAtAll(fractions), `byte ${at}`).toBe('file is not a database');
      expect(refusal(fractions), `byte ${at}`).toBe('its header gives row sizes no SQLite file has');
    }
    // More kept back at the end of each page than leaves 480 bytes of it: SQLite takes no such file. At 480 it does (the 512-byte file among the ones read above).
    const keptBack = keepingBack(join(dir, 'kept-back.db'), 512, 33);
    expect(viaSqliteAtAll(keptBack)).toBe('file is not a database');
    expect(refusal(keptBack)).toBe('its header keeps more of each page back than SQLite allows');
    const text = join(dir, 'text.db');
    writeFileSync(text, 'not a database\n'.repeat(40));
    expect(refusal(text)).toBe('it does not begin with a whole SQLite header');
  });

  it('a file with an unfinished write beside it, and not one whose journal was kept after its write finished', () => {
    const dir = tempDir();
    const hot = make(join(dir, 'hot.db'), 4096, (db) => db.exec("CREATE TABLE t (x); INSERT INTO t VALUES ('a');"));
    writeFileSync(`${hot}-journal`, Buffer.concat([Buffer.from([0xd9, 0xd5, 0x05, 0xf9, 0x20, 0xa1, 0x63, 0xd7]), Buffer.alloc(1016)]));
    expect(refusal(hot)).toBe(`a write to it was not finished: ${hot}-journal holds the pages to put back, which the program that wrote it does when it next opens the file`);

    const kept = make(join(dir, 'kept.db'), 4096, (db) => {
      db.pragma('journal_mode = PERSIST');
      db.exec("CREATE TABLE t (x); INSERT INTO t VALUES ('a'); INSERT INTO t VALUES ('b');");
    });
    expect(existsSync(`${kept}-journal`)).toBe(true);
    expect(rowsViaReader(kept, 't').length).toBe(2);
  });

  it('a page reached twice: two tables on one page, and a page that points back at itself', () => {
    const dir = tempDir();
    const shared = make(join(dir, 'shared.db'), 512, (db) => {
      db.exec("CREATE TABLE t1 (x); CREATE TABLE t2 (x); INSERT INTO t1 VALUES ('a'); INSERT INTO t2 VALUES ('b');");
      db.unsafeMode(true);
      db.pragma('writable_schema = ON');
      db.prepare("UPDATE sqlite_master SET rootpage = (SELECT rootpage FROM sqlite_master WHERE name = 't1') WHERE name = 't2'").run();
      db.pragma('writable_schema = OFF');
    });
    const root = rootOf(shared, 't1');
    const file = openSqliteFile(shared);
    try {
      expect(rowsOfFile(file, root).length).toBe(1);
      expect(() => rowsOfFile(file, root)).toThrow(`page ${root} is used twice, and a page of a SQLite file is used once`);
    } finally {
      file.close();
    }

    const loop = make(join(dir, 'loop.db'), 512, (db) => {
      db.exec('CREATE TABLE t (x)');
      const insert = db.prepare('INSERT INTO t VALUES (?)');
      for (let n = 0; n < 200; n++) insert.run('r'.repeat(60));
    });
    const top = rootOf(loop, 't');
    // The last of the pages under the table's first page, made the first page itself.
    poke(loop, (top - 1) * 512 + 8, u32(top));
    expect(refusal(loop, 't')).toBe(`page ${top} is used twice, and a page of a SQLite file is used once`);
    const outside = make(join(dir, 'outside.db'), 512, (db) => {
      db.exec('CREATE TABLE t (x)');
      const insert = db.prepare('INSERT INTO t VALUES (?)');
      for (let n = 0; n < 200; n++) insert.run('r'.repeat(60));
    });
    poke(outside, (rootOf(outside, 't') - 1) * 512 + 8, u32(0x7fffffff));
    expect(refusal(outside, 't')).toBe('a page it points at (2147483647) is outside the file');
  });

  /**
   * A one-table database whose table's pages nest `levels` deep: on each level above the last a page of one branch, which leads to a
   * page of one row and to the level below, and at the bottom a page of one row. Row `n` holds the value `n`, and they are read 1 to `levels`.
   */
  function nested(path: string, levels: number): string {
    make(path, 512, (db) => db.exec('CREATE TABLE deep (x)'));
    const root = rootOf(path, 'deep');
    const pages = statSync(path).size / 512;
    /** A page of one row: its row id `n`, and its one value, `n`. */
    const leaf = (n: number): Buffer => {
      const b = Buffer.alloc(512);
      b[0] = 0x0d;
      b.writeUInt16BE(1, 3);
      b.writeUInt16BE(507, 5);
      b.writeUInt16BE(507, 8);
      b.set([3, n, 2, 1, n], 507);
      return b;
    };
    /** A page of one branch: the row `n` is on the page `left`, and every row after it is under the page `right`. */
    const interior = (n: number, left: number, right: number): Buffer => {
      const b = Buffer.alloc(512);
      b[0] = 0x05;
      b.writeUInt16BE(1, 3);
      b.writeUInt16BE(507, 5);
      b.writeUInt32BE(right, 8);
      b.writeUInt16BE(507, 12);
      b.writeUInt32BE(left, 507);
      b[511] = n;
      return b;
    };
    // Level n is the table's first page for n = 1, and else the page pages + 2n - 2; the page of the one row beside it is the page pages + 2n - 1.
    const at = (n: number): number => (n === 1 ? root : pages + 2 * n - 2);
    for (let n = 1; n < levels; n++) {
      poke(path, (at(n) - 1) * 512, interior(n, pages + 2 * n - 1, at(n + 1)));
      poke(path, (pages + 2 * n - 2) * 512, leaf(n));
    }
    poke(path, (at(levels) - 1) * 512, leaf(levels));
    poke(path, 28, u32(pages + 2 * levels - 2));
    return path;
  }

  it('a table nested deeper than SQLite nests one: 20 levels are read, 21 are refused, by SQLite and by this reader alike', () => {
    const dir = tempDir();
    const twenty = nested(join(dir, 'twenty.db'), 20);
    const rows = Array.from({ length: 20 }, (_, i) => `${i + 1}|integer:${i + 1}`);
    expect(rowsViaSqlite(twenty, 'deep')).toEqual(rows);
    expect(rowsViaReader(twenty, 'deep')).toEqual(rows);
    const deeper = nested(join(dir, 'twenty-one.db'), 21);
    expect(() => rowsViaSqlite(deeper, 'deep')).toThrow('malformed');
    expect(refusal(deeper, 'deep')).toBe('the pages of a table nest deeper than SQLite nests them');
  });

  it('a page that holds nothing where SQLite leaves none is refused, and is not read as the rows that are left: SQLite reads no table through one', () => {
    const dir = tempDir();
    const filled = (name: string, rows: number) =>
      make(join(dir, name), 512, (db) => {
        db.exec('CREATE TABLE t (x)');
        const insert = db.prepare('INSERT INTO t VALUES (?)');
        db.transaction(() => Array.from({ length: rows }, (_, n) => insert.run(`${String(n).padStart(4, '0')}${'r'.repeat(56)}`)))();
      });
    /** Of page `n`: its kind, its count of rows or branches, and the last page below it. */
    const head = (path: string, n: number) => {
      const b = peek(path, (n - 1) * 512, 12);
      return { kind: b[0], cells: b.readUInt16BE(3), last: b.readUInt32BE(8) };
    };
    /** The page the branch `i` of page `n` leads to. */
    const under = (path: string, n: number, i: number): number => peek(path, (n - 1) * 512 + peek(path, (n - 1) * 512 + 12 + i * 2, 2).readUInt16BE(0), 4).readUInt32BE(0);
    /** A page of no rows, and a page of no branches over the page `last`: each adds up, as a page SQLite wrote does. */
    const noRows = (): Buffer => {
      const b = Buffer.alloc(512);
      b[0] = 0x0d;
      b.writeUInt16BE(512, 5);
      return b;
    };
    const noBranches = (last: number): Buffer => {
      const b = Buffer.alloc(512);
      b[0] = 0x05;
      b.writeUInt16BE(512, 5);
      b.writeUInt32BE(last, 8);
      return b;
    };
    const sentence = (n: number) => `page ${n} holds nothing, and SQLite reads no table through such a page`;

    // A page of rows under a table's first page.
    const rows = filled('rows.db', 200);
    const top = rootOf(rows, 't');
    const second = under(rows, top, 1);
    expect(head(rows, top).kind).toBe(0x05);
    expect(head(rows, second).kind).toBe(0x0d);
    expect(head(rows, second).cells).toBeGreaterThan(0);
    poke(rows, (second - 1) * 512, noRows());
    expect(() => rowsViaSqlite(rows, 't')).toThrow('malformed');
    expect(refusal(rows, 't')).toBe(sentence(second));

    // A page of branches under a table's first page, left with only its last page below.
    const branches = filled('branches.db', 4000);
    const inner = under(branches, rootOf(branches, 't'), 0);
    expect(head(branches, inner).kind).toBe(0x05);
    poke(branches, (inner - 1) * 512, noBranches(head(branches, inner).last));
    expect(() => rowsViaSqlite(branches, 't')).toThrow('malformed');
    expect(refusal(branches, 't')).toBe(sentence(inner));

    // A table's first page, left as a page of no branches over its last page below.
    const first = filled('first.db', 200);
    const root = rootOf(first, 't');
    expect(root).not.toBe(1);
    poke(first, (root - 1) * 512, noBranches(head(first, root).last));
    expect(() => rowsViaSqlite(first, 't')).toThrow('malformed');
    expect(refusal(first, 't')).toBe(sentence(root));

    // What SQLite leaves, and reads: the first page of a table with no rows is a page of no rows.
    const empty = make(join(dir, 'empty.db'), 512, (db) => db.exec('CREATE TABLE t (x)'));
    expect(head(empty, rootOf(empty, 't'))).toMatchObject({ kind: 0x0d, cells: 0 });
    expect(rowsViaSqlite(empty, 't')).toEqual([]);
    expect(rowsViaReader(empty, 't')).toEqual([]);
  });

  it('the first page of a file, where SQLite has left it as a page of no branches over the one page below, is read as SQLite reads it', () => {
    const dir = tempDir();
    const name = (i: number) => `t${String(i).padStart(3, '0')}`;
    const path = make(join(dir, 'shrunk.db'), 512, (db) => {
      for (let i = 0; i < 10; i++) db.exec(`CREATE TABLE ${name(i)} (x); INSERT INTO ${name(i)} VALUES (${i + 2})`);
      db.exec(`DROP TABLE ${name(9)}`);
    });
    // The list of tables took two pages and now takes one: SQLite has left the first page holding nothing but the number of that page.
    const first = peek(path, 100, 12);
    expect([first[0], first.readUInt16BE(3)]).toEqual([0x05, 0]);
    expect(first.readUInt32BE(8)).toBeGreaterThan(1);
    const file = openSqliteFile(path);
    try {
      expect(file.schema.map((e) => e.name).sort()).toEqual(Array.from({ length: 9 }, (_, i) => name(i)));
    } finally {
      file.close();
    }
    for (let i = 0; i < 9; i++) {
      expect(rowsViaSqlite(path, name(i))).toEqual([`1|integer:${i + 2}`]);
      expect(rowsViaReader(path, name(i))).toEqual([`1|integer:${i + 2}`]);
    }
  });

  it('a row that runs on to other pages keeps on its own page as many bytes as leave those pages full, up to the most a page takes of one: a row of exactly that size, and the sizes beside it, are read as SQLite reads them', () => {
    const dir = tempDir();
    for (const pageSize of [512, 1024, 4096]) {
      // The most bytes of a row its own page takes, and the bytes each page it runs on to takes.
      const most = pageSize - 35;
      const onward = pageSize - 4;
      /** How many bytes the kind and length of a value of `n` bytes are written in. */
      const kind = (n: number): number => (12 + 2 * n < 128 ? 1 : 12 + 2 * n < 16384 ? 2 : 3);
      const sizes: number[] = [];
      const path = make(join(dir, `fit-${pageSize}.db`), pageSize, (db) => {
        db.exec('CREATE TABLE t (x BLOB)');
        const insert = db.prepare('INSERT INTO t VALUES (?)');
        for (const pagesOn of [1, 2, 3]) {
          for (const d of [-1, 0, 1]) {
            // A row's bytes are its one value's, and before them the length of its header and the value's kind and length.
            const size = most + pagesOn * onward + d;
            const length = [size - 2, size - 3, size - 4].find((n) => n + 1 + kind(n) === size)!;
            sizes.push(length + 1 + kind(length));
            insert.run(Buffer.from(Array.from({ length }, (_, i) => (i * 7 + pagesOn * 3 + d) % 251)));
          }
        }
      });
      expect(sizes).toEqual([1, 2, 3].flatMap((pagesOn) => [-1, 0, 1].map((d) => most + pagesOn * onward + d)));
      const theirs = rowsViaSqlite(path, 't');
      expect(theirs.length, String(pageSize)).toBe(9);
      expect(rowsViaReader(path, 't'), String(pageSize)).toEqual(theirs);
    }
  });

  it('a page or a row whose own numbers point outside it', () => {
    const dir = tempDir();
    const one = (name: string, sql = "CREATE TABLE t (x); INSERT INTO t VALUES (5);") => make(join(dir, name), 512, (db) => db.exec(sql));
    const at = (path: string, field: number) => (rootOf(path, 't') - 1) * 512 + field;
    /** Where the first row of the table's one page starts. */
    const cell = (path: string) => (rootOf(path, 't') - 1) * 512 + peek(path, at(path, 8), 2).readUInt16BE(0);

    const rows = one('rows.db');
    poke(rows, at(rows, 3), [0xff, 0xff]);
    expect(refusal(rows, 't')).toBe(`page ${rootOf(rows, 't')} lists more rows than fit on it`);

    const start = one('start.db');
    poke(start, at(start, 8), [0xff, 0xff]);
    expect(refusal(start, 't')).toBe(`a row of page ${rootOf(start, 't')} starts outside it`);

    const kind = one('kind.db');
    poke(kind, at(kind, 0), [0x0a]);
    expect(refusal(kind, 't')).toBe(`page ${rootOf(kind, 't')} is not a page of a table with row ids`);

    // The row is: its size (3), its row id (1), then a header of two bytes (its own length, and the kind of the one value) and the value.
    const size = one('size.db');
    expect([...peek(size, cell(size), 5)]).toEqual([3, 1, 2, 1, 5]);
    poke(size, cell(size), [0xff, 0xff, 0xff, 0xff, 0x7f]);
    expect(refusal(size, 't')).toBe('a row says it is larger than the file');

    // A row that says it is larger than its file holds, and smaller than the most a row may be: 1,000,000 bytes, in the three bytes that number takes.
    const larger = one('larger.db');
    poke(larger, cell(larger), [0xbd, 0x84, 0x40]);
    expect(statSync(larger).size).toBeLessThan(1_000_000);
    expect(refusal(larger, 't')).toBe('a row says it is larger than the file');

    const header = one('header.db');
    poke(header, cell(header) + 2, [0x7f]);
    expect(refusal(header, 't')).toBe('the bytes of a row are not laid out as SQLite lays a row out');

    const value = one('value.db');
    poke(value, cell(value) + 3, [10]);
    expect(refusal(value, 't')).toBe('a row holds a value of a kind no SQLite file stores');

    const longer = one('longer.db');
    // A value of eight bytes where the row holds one.
    poke(longer, cell(longer) + 3, [6]);
    expect(refusal(longer, 't')).toBe('the bytes of a row are not laid out as SQLite lays a row out');

    // A row that runs on to four more pages: the first of them made the last.
    const chain = one('chain.db', 'CREATE TABLE t (x); INSERT INTO t VALUES (zeroblob(2000));');
    const firstOfChain = rootOf(chain, 't') + 1;
    expect(peek(chain, (firstOfChain - 1) * 512, 4).readUInt32BE(0)).toBe(firstOfChain + 1);
    poke(chain, (firstOfChain - 1) * 512, u32(0));
    expect(refusal(chain, 't')).toBe('a row ends before all of it has been read');

    // The first of them made the one after itself: a row's pages are used once each, as a table's are.
    const circle = one('circle.db', 'CREATE TABLE t (x); INSERT INTO t VALUES (zeroblob(2000));');
    const firstOfCircle = rootOf(circle, 't') + 1;
    expect(peek(circle, (firstOfCircle - 1) * 512, 4).readUInt32BE(0)).toBe(firstOfCircle + 1);
    poke(circle, (firstOfCircle - 1) * 512, u32(firstOfCircle));
    expect(refusal(circle, 't')).toBe(`page ${firstOfCircle} is used twice, and a page of a SQLite file is used once`);

    // A page of branches: where its first branch starts, set before the list that says so ends, and then two bytes short of the page's end.
    for (const [name, start] of [
      ['branch-low.db', 0],
      ['branch-high.db', 510],
    ] as const) {
      const path = make(join(dir, name), 512, (db) => {
        db.exec('CREATE TABLE t (x)');
        const insert = db.prepare('INSERT INTO t VALUES (?)');
        for (let n = 0; n < 200; n++) insert.run('r'.repeat(60));
      });
      expect(peek(path, at(path, 0), 1)[0]).toBe(0x05);
      const to = Buffer.alloc(2);
      to.writeUInt16BE(start);
      poke(path, at(path, 12), to);
      expect(refusal(path, 't'), name).toBe(`a row of page ${rootOf(path, 't')} starts outside it`);
    }

    // A row's header says how long the header is: one that ends before its own first byte does, and one of a row of nothing whose header runs past the row.
    const short = one('short.db');
    poke(short, cell(short) + 2, [0]);
    expect(refusal(short, 't')).toBe('the bytes of a row are not laid out as SQLite lays a row out');
    const past = one('past.db', 'CREATE TABLE t (x); INSERT INTO t VALUES (NULL);');
    expect([...peek(past, cell(past), 4)]).toEqual([2, 1, 2, 0]);
    poke(past, cell(past) + 2, [3]);
    expect(refusal(past, 't')).toBe('the bytes of a row are not laid out as SQLite lays a row out');
  });

  it('a page that does not add up to its own size: a count of rows that is lower than the rows it holds, where its rows start, its count of loose bytes, rows that share bytes or run past its end, and free blocks that are not as SQLite keeps them', () => {
    const dir = tempDir();
    const adds = (n: number) => `the rows and the free space of page ${n} do not add up to the page`;
    const twice = (n: number) => `bytes of page ${n} are used twice, and a byte of a page is used once`;
    const page = (path: string) => (rootOf(path, 't') - 1) * 512;
    /** Refused with this sentence by a read of its rows and by a count of them; and SQLite's own check does not pass the file either. */
    const refusedAs = (path: string, sentence: string): void => {
      expect(refusal(path, 't'), path).toBe(sentence);
      const file = openSqliteFile(path);
      try {
        expect(() => file.countRows(rootOf(path, 't')), path).toThrow(sentence);
      } finally {
        file.close();
      }
      expect(integrityCheck(path), path).not.toBe('ok');
    };
    // Three rows of eight bytes each on one page: the first written is at the page's end, the third is the lowest.
    const three = (name: string) => make(join(dir, name), 512, (db) => db.exec("CREATE TABLE t (x); INSERT INTO t VALUES ('aaaa'), ('bbbb'), ('cccc');"));
    const rowAt = (path: string, i: number) => page(path) + peek(path, page(path) + 8 + i * 2, 2).readUInt16BE(0);

    // The count of rows says two where the page holds three: the third's bytes are in no row and no free block.
    const count = three('count.db');
    expect(peek(count, page(count) + 3, 2).readUInt16BE(0)).toBe(3);
    poke(count, page(count) + 3, u16(2));
    refusedAs(count, adds(rootOf(count, 't')));

    // The same on a page of branches, where the pages under the branch no longer listed would go unread.
    const branches = make(join(dir, 'branches.db'), 512, (db) => {
      db.exec('CREATE TABLE t (x)');
      const insert = db.prepare('INSERT INTO t VALUES (?)');
      for (let i = 0; i < 200; i++) insert.run('r'.repeat(60));
    });
    expect(peek(branches, page(branches), 1)[0]).toBe(0x05);
    const listed = peek(branches, page(branches) + 3, 2).readUInt16BE(0);
    expect(listed).toBeGreaterThan(4);
    poke(branches, page(branches) + 3, u16(listed - 1));
    refusedAs(branches, adds(rootOf(branches, 't')));

    // Where its rows start, set a byte early: that byte is in no row. Set a byte late: the lowest row starts before it.
    const early = three('early.db');
    const top = peek(early, page(early) + 5, 2).readUInt16BE(0);
    expect(rowAt(early, 2) - page(early)).toBe(top);
    poke(early, page(early) + 5, u16(top - 1));
    refusedAs(early, adds(rootOf(early, 't')));
    const late = three('late.db');
    poke(late, page(late) + 5, u16(top + 1));
    refusedAs(late, `a row of page ${rootOf(late, 't')} starts outside it`);
    // Set past the end of the page: the page is refused for what it says of itself, before a row of it is looked at.
    const over = three('over.db');
    poke(over, page(over) + 5, u16(600));
    refusedAs(over, adds(rootOf(over, 't')));

    // Fifty rows of eight bytes fill a page to four bytes: the list of its rows ends at 108, and its rows start at 112.
    const filled = (name: string) =>
      make(join(dir, name), 512, (db) => {
        db.exec('CREATE TABLE t (x)');
        const insert = db.prepare('INSERT INTO t VALUES (?)');
        for (let i = 0; i < 50; i++) insert.run('aaaa');
      });
    // Its rows said to start a byte inside the list, with the count of loose bytes raised to match. SQLite's own check passes
    // the page, counting the list's last byte as loose, and SQLite reads its rows. Iris's reader holds the list to be the
    // list: SQLite writes no page whose rows start inside it.
    const inside = filled('inside.db');
    expect([...peek(inside, page(inside) + 3, 5)]).toEqual([0, 50, 0, 112, 0]);
    poke(inside, page(inside) + 5, u16(107));
    poke(inside, page(inside) + 7, [5]);
    expect(integrityCheck(inside)).toBe('ok');
    expect(countViaSqlite(inside, 't')).toBe('50');
    expect(refusal(inside, 't')).toBe(adds(rootOf(inside, 't')));
    // Said to start where the list ends, the four bytes between counted as loose: read, as SQLite reads it.
    const edge = filled('edge.db');
    poke(edge, page(edge) + 5, u16(108));
    poke(edge, page(edge) + 7, [4]);
    expect(integrityCheck(edge)).toBe('ok');
    expect(refusal(edge, 't')).toBe('read without a refusal');
    expect(rowsViaReader(edge, 't')).toEqual(rowsViaSqlite(edge, 't'));

    // A row listed as starting three bytes from the page's end: the smallest row SQLite writes takes four.
    const tail = three('tail.db');
    poke(tail, page(tail) + 8, u16(509));
    refusedAs(tail, `a row of page ${rootOf(tail, 't')} starts outside it`);

    // Its count of loose bytes says one where there is none.
    const loose = three('loose.db');
    expect(peek(loose, page(loose) + 7, 1)[0]).toBe(0);
    poke(loose, page(loose) + 7, [1]);
    refusedAs(loose, adds(rootOf(loose, 't')));

    // One row listed twice: its bytes are two rows'.
    const listedTwice = three('twice.db');
    poke(listedTwice, page(listedTwice) + 10, peek(listedTwice, page(listedTwice) + 8, 2));
    refusedAs(listedTwice, twice(rootOf(listedTwice, 't')));

    // A row's size a byte more than it is: its last byte is the next row's first. A byte less: its last byte is in no row.
    const longer = three('longer.db');
    expect([...peek(longer, rowAt(longer, 2), 2)]).toEqual([6, 3]);
    poke(longer, rowAt(longer, 2), [7]);
    refusedAs(longer, twice(rootOf(longer, 't')));
    const shorter = three('shorter.db');
    poke(shorter, rowAt(shorter, 2), [5]);
    refusedAs(shorter, adds(rootOf(shorter, 't')));

    // The row at the page's end, with a size that runs past it.
    const ends = three('ends.db');
    expect(rowAt(ends, 0) - page(ends)).toBe(504);
    expect([...peek(ends, rowAt(ends, 0), 2)]).toEqual([6, 1]);
    poke(ends, rowAt(ends, 0), [100]);
    refusedAs(ends, `a row of page ${rootOf(ends, 't')} ends outside it`);

    // A page with a free block, as SQLite leaves one where a row in the middle was deleted: 24 bytes, and the last free block of its page.
    const freed = (name: string) =>
      make(join(dir, name), 512, (db) => {
        db.exec('CREATE TABLE t (x TEXT)');
        const insert = db.prepare('INSERT INTO t VALUES (?)');
        for (let i = 0; i < 3; i++) insert.run(`${i}`.repeat(20));
        db.exec('DELETE FROM t WHERE rowid = 2');
      });
    const block = (path: string) => peek(path, page(path) + 1, 2).readUInt16BE(0);
    const whole = freed('freed.db');
    expect([...peek(whole, page(whole) + block(whole), 4)]).toEqual([0, 0, 0, 24]);
    expect(integrityCheck(whole)).toBe('ok');
    expect(refusal(whole, 't')).toBe('read without a refusal');

    // Its size a byte more: its last byte is the first row's first. A byte less: a byte in no row and no free block.
    const wider = freed('wider.db');
    poke(wider, page(wider) + block(wider) + 2, u16(25));
    refusedAs(wider, twice(rootOf(wider, 't')));
    const narrower = freed('narrower.db');
    poke(narrower, page(narrower) + block(narrower) + 2, u16(23));
    refusedAs(narrower, adds(rootOf(narrower, 't')));

    // A size that runs past the end of the page, and a first free block too near the page's end to hold the four bytes every free block begins with.
    const past = freed('past.db');
    poke(past, page(past) + block(past) + 2, u16(1000));
    refusedAs(past, adds(rootOf(past, 't')));
    const off = freed('off.db');
    poke(off, page(off) + 1, u16(509));
    refusedAs(off, adds(rootOf(off, 't')));

    // A free block that names itself as the next: the free blocks of a page come in the order of their places, so the list of them ends.
    const circle = freed('circle.db');
    poke(circle, page(circle) + block(circle), u16(block(circle)));
    refusedAs(circle, adds(rootOf(circle, 't')));

    // One free block written as two that touch: SQLite keeps two free blocks four bytes apart at least, and makes one of two that are nearer.
    const split = freed('split.db');
    const b = block(split);
    poke(split, page(split) + b, Buffer.concat([u16(b + 8), u16(8), u16(0), u16(16)]));
    refusedAs(split, adds(rootOf(split, 't')));
    // Two that lie three bytes apart, the three counted as loose: nearer than SQLite keeps two. Four apart, the four counted as loose: as SQLite keeps them, and read.
    const near = freed('near.db');
    poke(near, page(near) + b, Buffer.concat([u16(b + 11), u16(8)]));
    poke(near, page(near) + b + 11, Buffer.concat([u16(0), u16(13)]));
    poke(near, page(near) + 7, [3]);
    refusedAs(near, adds(rootOf(near, 't')));
    const apart = freed('apart.db');
    poke(apart, page(apart) + b, Buffer.concat([u16(b + 12), u16(8)]));
    poke(apart, page(apart) + b + 12, Buffer.concat([u16(0), u16(12)]));
    poke(apart, page(apart) + 7, [4]);
    expect(integrityCheck(apart)).toBe('ok');
    expect(refusal(apart, 't')).toBe('read without a refusal');
    expect(rowsViaReader(apart, 't')).toEqual(rowsViaSqlite(apart, 't'));

    // A first free block that lies before the page's rows start, in the bytes the page has not used yet.
    const before = freed('before.db');
    const rowsStart = peek(before, page(before) + 5, 2).readUInt16BE(0);
    poke(before, page(before) + rowsStart - 4, Buffer.concat([u16(block(before)), u16(4)]));
    poke(before, page(before) + 1, u16(rowsStart - 4));
    refusedAs(before, adds(rootOf(before, 't')));
  });

  it('a row whose header lists fewer bytes of values than the row holds is refused, as SQLite refuses to read it', () => {
    const path = make(join(tempDir(), 'lists.db'), 512, (db) => db.exec("CREATE TABLE t (x, y); INSERT INTO t VALUES ('abcdefgh', 5);"));
    const cell = (rootOf(path, 't') - 1) * 512 + peek(path, (rootOf(path, 't') - 1) * 512 + 8, 2).readUInt16BE(0);
    // The row: twelve bytes under row id 1. A header of three (its own length, a text of eight bytes, an integer of one), then the nine bytes of the two values.
    expect([...peek(path, cell, 5)]).toEqual([12, 1, 3, 29, 1]);
    expect(rowsViaReader(path, 't')).toEqual(rowsViaSqlite(path, 't'));
    // The header's own length made two: it now lists the text alone, whose eight bytes end two short of the row's twelve.
    poke(path, cell + 2, [2]);
    expect(() => rowsViaSqlite(path, 't')).toThrow('malformed');
    expect(refusal(path, 't')).toBe('the bytes of a row are not laid out as SQLite lays a row out');
  });

  it("a row's pages are read to the row's last byte, and what the last of them names as the next page is not asked: the rows are the ones SQLite reads", () => {
    const dir = tempDir();
    const path = make(join(dir, 'runs-on.db'), 512, (db) => {
      db.exec('CREATE TABLE t (x); CREATE TABLE u (y);');
      db.prepare('INSERT INTO t VALUES (?)').run(`${'a'.repeat(2999)}Z`);
      db.prepare('INSERT INTO u VALUES (?)').run('zz');
    });
    // The one row of t ends its page, and the page's last four bytes name the first page it runs on to; each of those names the next in its first four.
    const pages: number[] = [];
    for (let next = peek(path, rootOf(path, 't') * 512 - 4, 4).readUInt32BE(0); next !== 0; next = peek(path, (next - 1) * 512, 4).readUInt32BE(0)) pages.push(next);
    expect(pages).toHaveLength(5);
    expect(integrityCheck(path)).toBe('ok');
    // SQLite writes nought in the last of them. Naming the page of another table there, the file does not pass SQLite's own check,
    // and SQLite reads the rows of both tables as it did. So does the reader: no row depends on that number, so no row is a guess.
    poke(path, (pages[4] - 1) * 512, u32(rootOf(path, 'u')));
    expect(integrityCheck(path)).not.toBe('ok');
    for (const table of ['t', 'u']) {
      expect(refusal(path, table), table).toBe('read without a refusal');
      expect(rowsViaReader(path, table), table).toEqual(rowsViaSqlite(path, table));
    }
    expect(rowsViaReader(path, 't')).toEqual([`1|text:${Buffer.from(`${'a'.repeat(2999)}Z`).toString('hex')}`]);
  });

  it('a row whose header lists no value at all is refused, as SQLite refuses to read it', () => {
    const path = make(join(tempDir(), 'none.db'), 512, (db) => db.exec('CREATE TABLE t (x); INSERT INTO t (rowid, x) VALUES (200, NULL);'));
    const start = (rootOf(path, 't') - 1) * 512;
    const cell = start + peek(path, start + 8, 2).readUInt16BE(0);
    // As written: two bytes (a header of two, the second saying NULL) under row id 200, which takes two bytes itself.
    expect([...peek(path, cell, 5)]).toEqual([2, 0x81, 0x48, 2, 0]);
    expect(rowsViaReader(path, 't')).toEqual(rowsViaSqlite(path, 't'));
    // The row made its header alone, one byte, and the byte after it counted among the page's loose ones: the page adds up, and the row lists nothing.
    poke(path, cell, [1, 0x81, 0x48, 1, 0]);
    poke(path, start + 7, [1]);
    expect(() => rowsViaSqlite(path, 't')).toThrow('malformed');
    expect(refusal(path, 't')).toBe('the bytes of a row are not laid out as SQLite lays a row out');
    // The page itself is as SQLite lays one out: a count of its rows, which reads no row, is one.
    const file = openSqliteFile(path);
    try {
      expect(file.countRows(rootOf(path, 't'))).toBe(1);
    } finally {
      file.close();
    }
  });

  it('a number written longer than SQLite writes it is refused where SQLite reads on: a kind that takes the next for part of itself, a row id, and a number of nine bytes that eight hold', () => {
    const dir = tempDir();
    const sentence = 'the bytes of a row are not laid out as SQLite lays a row out';
    const cell = (path: string) => (rootOf(path, 't') - 1) * 512 + peek(path, (rootOf(path, 't') - 1) * 512 + 8, 2).readUInt16BE(0);

    // Three values, the first NULL: a header of four bytes (its own length, then NULL, a text of one byte, a text of one byte).
    const kinds = make(join(dir, 'kinds.db'), 512, (db) => db.exec("CREATE TABLE t (a, b, c); INSERT INTO t VALUES (NULL, 'x', 'y');"));
    expect([...peek(kinds, cell(kinds), 6)]).toEqual([6, 1, 4, 0, 15, 15]);
    expect(rowsViaReader(kinds, 't')).toEqual(rowsViaSqlite(kinds, 't'));
    // The NULL's byte with its high bit set: it and the byte after it are now one number, 15, so the row lists two values, and SQLite reads 'x' and 'y' as the first two columns.
    poke(kinds, cell(kinds) + 3, [0x80]);
    expect(integrityCheck(kinds)).toBe('ok');
    expect(rowsViaSqlite(kinds, 't')).toEqual(['1|text:78|text:79|null']);
    expect(refusal(kinds, 't')).toBe(sentence);

    // A row id of two bytes whose first holds none of it: 200 is written 0x81 0x48, and 0x80 0x48 is 72 written long.
    const id = make(join(dir, 'id.db'), 512, (db) => db.exec("CREATE TABLE t (x); INSERT INTO t (rowid, x) VALUES (200, 'x');"));
    expect([...peek(id, cell(id), 3)]).toEqual([3, 0x81, 0x48]);
    poke(id, cell(id) + 1, [0x80]);
    expect(rowsViaSqlite(id, 't')).toEqual(['72|text:78']);
    expect(refusal(id, 't')).toBe(sentence);

    // Nine bytes are what a row id of 2^56 or more takes, and that one is read. The same nine bytes with its one bit gone say 0, which one byte holds.
    const nine = make(join(dir, 'nine.db'), 512, (db) => db.exec("CREATE TABLE t (x); INSERT INTO t (rowid, x) VALUES (72057594037927936, 'x');"));
    expect([...peek(nine, cell(nine), 10)]).toEqual([3, 0x80, 0xc0, 0x80, 0x80, 0x80, 0x80, 0x80, 0x80, 0x00]);
    expect(rowsViaReader(nine, 't')).toEqual(['72057594037927936|text:78']);
    expect(rowsViaSqlite(nine, 't')).toEqual(['72057594037927936|text:78']);
    poke(nine, cell(nine) + 2, [0x80]);
    expect(rowsViaSqlite(nine, 't')).toEqual(['0|text:78']);
    expect(refusal(nine, 't')).toBe(sentence);

    // A kind written in nine bytes: a row of ten bytes rewritten as a header of ten, its own length and then nine bytes that say 0, which is NULL to SQLite.
    const long = make(join(dir, 'long.db'), 512, (db) => db.exec("CREATE TABLE t (x); INSERT INTO t VALUES ('abcdefgh');"));
    expect([...peek(long, cell(long), 4)]).toEqual([10, 1, 2, 29]);
    poke(long, cell(long) + 2, [10, 0x80, 0x80, 0x80, 0x80, 0x80, 0x80, 0x80, 0x80, 0x00]);
    expect(rowsViaSqlite(long, 't')).toEqual(['1|null']);
    expect(refusal(long, 't')).toBe(sentence);

    // The largest number eight bytes hold, 2^56 - 1, written in nine: SQLite reads the row id, and the shortest way to write it is eight.
    const eight = make(join(dir, 'eight.db'), 512, (db) => db.exec("CREATE TABLE t (x); INSERT INTO t (rowid, x) VALUES (72057594037927936, 'x');"));
    const most8 = [0x80, 0xbf, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff];
    poke(eight, cell(eight) + 1, most8);
    expect(rowsViaSqlite(eight, 't')).toEqual(['72057594037927935|text:78']);
    expect(refusal(eight, 't')).toBe(sentence);
    // The same nine bytes where a row says its size: refused as a number written long, before it is read as a size.
    const size = make(join(dir, 'size.db'), 512, (db) => db.exec("CREATE TABLE t (x); INSERT INTO t VALUES ('abcdefgh');"));
    poke(size, cell(size), most8);
    expect(refusal(size, 't')).toBe(sentence);

    // A number of three bytes whose first holds none of it. As a kind: two NULLs and the kind after them become one number, 15.
    const three = make(join(dir, 'three.db'), 512, (db) => db.exec("CREATE TABLE t (a, b, c, d); INSERT INTO t VALUES (NULL, NULL, 'x', 'y');"));
    expect([...peek(three, cell(three), 7)]).toEqual([7, 1, 5, 0, 0, 15, 15]);
    poke(three, cell(three) + 3, [0x80, 0x80]);
    expect(integrityCheck(three)).toBe('ok');
    expect(rowsViaSqlite(three, 't')).toEqual(['1|text:78|text:79|null|null']);
    expect(refusal(three, 't')).toBe(sentence);
    // As a row id: 20,000 is written 0x81 0x9c 0x20, and 0x80 0x9c 0x20 is 3,616 written long.
    const far = make(join(dir, 'far.db'), 512, (db) => db.exec("CREATE TABLE t (x); INSERT INTO t (rowid, x) VALUES (20000, 'x');"));
    expect([...peek(far, cell(far), 4)]).toEqual([3, 0x81, 0x9c, 0x20]);
    poke(far, cell(far) + 1, [0x80]);
    expect(rowsViaSqlite(far, 't')).toEqual(['3616|text:78']);
    expect(refusal(far, 't')).toBe(sentence);
  });

  it('a free block that says it runs past the end of a 65,536-byte page is refused, whatever the count of loose bytes says', () => {
    const dir = tempDir();
    const path = make(join(dir, 'big.db'), 65536, (db) => {
      db.exec('CREATE TABLE t (x TEXT)');
      const insert = db.prepare('INSERT INTO t VALUES (?)');
      for (let i = 0; i < 3; i++) insert.run(`${i}`.repeat(100));
      db.exec('DELETE FROM t WHERE rowid = 1');
    });
    const page = (rootOf(path, 't') - 1) * 65536;
    // The first row written lay at the page's end, and its bytes are now the page's one free block.
    const block = peek(path, page + 1, 2).readUInt16BE(0);
    const held = peek(path, page + block, 4);
    expect(held.readUInt16BE(0)).toBe(0);
    expect(block + held.readUInt16BE(2)).toBe(65536);
    expect(block).toBeGreaterThan(65283);
    expect(integrityCheck(path)).toBe('ok');
    expect(refusal(path, 't')).toBe('read without a refusal');
    // A size that runs past the page's end by nearly a whole page, with the count of loose bytes at which the page's bytes would add up if that size were counted round the end of the page.
    poke(path, page + block + 2, u16(65535));
    poke(path, page + 7, [65538 - block]);
    expect(integrityCheck(path)).not.toBe('ok');
    expect(refusal(path, 't')).toBe(`the rows and the free space of page ${rootOf(path, 't')} do not add up to the page`);
  });

  it('a list of what the file holds that SQLite did not write', () => {
    const dir = tempDir();
    const path = make(join(dir, 'kind.db'), 512, (db) => db.exec('CREATE TABLE t1 (x)'));
    const first = readFileSync(path).subarray(0, 512);
    const where = first.indexOf(Buffer.from('tablet1t1'));
    expect(where).toBeGreaterThan(100);
    poke(path, where + 4, [0x78]);
    expect(refusal(path)).toBe('its list of what it holds is not one SQLite wrote');

    // A NUL inside a name or a definition: SQLite reads either up to it, so what follows would be text to this reader and nothing to SQLite.
    const rewritten = (name: string, sql: string) =>
      make(join(dir, name), 512, (db) => {
        db.exec('CREATE TABLE t1 (x); CREATE INDEX i1 ON t1 (x)');
        db.unsafeMode(true);
        db.pragma('writable_schema = ON');
        db.exec(sql);
        db.pragma('writable_schema = OFF');
      });
    for (const [name, sql] of [
      ['definition.db', "UPDATE sqlite_master SET sql = 'CREATE TABLE t1 (x' || char(0) || ', y)' WHERE name = 't1'"],
      ['name.db', "UPDATE sqlite_master SET name = 't1' || char(0) || 'x' WHERE name = 't1'"],
      ['table.db', "UPDATE sqlite_master SET tbl_name = 't1' || char(0) WHERE name = 'i1'"],
    ] as const) {
      expect(refusal(rewritten(name, sql)), name).toBe('its list of what it holds is not one SQLite wrote');
    }

    // An entry of four values where SQLite writes five: its definition is left out, and its bytes still add up to the row.
    const short = make(join(dir, 'short-entry.db'), 512, (db) => db.exec('CREATE TABLE t1 (x); CREATE TABLE t2 (x)'));
    const body = readFileSync(short).subarray(0, 512).indexOf(Buffer.from('tablet2t2'));
    expect(body).toBeGreaterThan(100);
    // As written: a header of six bytes (its own length, then the kinds of the five values), then 'table', 't2', 't2', the page its rows start on, and its definition of 19 characters.
    expect([...peek(short, body - 6, 6)]).toEqual([6, 23, 17, 17, 1, 13 + 2 * 19]);
    const name = 'twelve_chars';
    const entry = Buffer.concat([Buffer.from([5, 23, 13 + 2 * name.length, 13 + 2 * name.length, 1]), Buffer.from(`table${name}${name}`), peek(short, body + 9, 1)]);
    expect(entry.length).toBe(6 + 9 + 1 + 19);
    poke(short, body - 6, entry);
    expect(refusal(short)).toBe('its list of what it holds is not one SQLite wrote');
  });

  it('rows out of the order of their row ids: two rows of a page changed over, two rows under one row id, and a branch whose key is not the largest row id under it', () => {
    const dir = tempDir();
    // One page of three rows: each row's place is two bytes, from the eighth byte of the page on.
    const three = (name: string) => make(join(dir, name), 512, (db) => db.exec("CREATE TABLE t (x); INSERT INTO t VALUES ('a'), ('b'), ('c');"));
    const page = (path: string) => (rootOf(path, 't') - 1) * 512;
    const refusedAs = (path: string, n: number) => {
      expect(refusal(path, 't')).toBe(`page ${n} holds rows out of the order of their row ids`);
      // Counting the rows, which reads no values, holds the file to the same.
      const file = openSqliteFile(path);
      try {
        expect(() => file.countRows(rootOf(path, 't'))).toThrow(`page ${n} holds rows out of the order of their row ids`);
      } finally {
        file.close();
      }
    };

    const swapped = three('swapped.db');
    const places = peek(swapped, page(swapped) + 8, 6);
    poke(swapped, page(swapped) + 8, Buffer.concat([places.subarray(2, 4), places.subarray(0, 2), places.subarray(4, 6)]));
    refusedAs(swapped, rootOf(swapped, 't'));

    // The second row given the row id of the first: each row id is larger than the last, and never the same.
    const same = three('same.db');
    const second = page(same) + peek(same, page(same) + 10, 2).readUInt16BE(0);
    expect([...peek(same, second, 2)]).toEqual([3, 2]);
    poke(same, second + 1, [1]);
    refusedAs(same, rootOf(same, 't'));

    // 200 rows on pages of 512 bytes: the table's first page is a list of branches, each a page number (four bytes) and the largest row id under it.
    const branches = (name: string) =>
      make(join(dir, name), 512, (db) => {
        db.exec('CREATE TABLE t (x)');
        const insert = db.prepare('INSERT INTO t VALUES (?)');
        for (let n = 0; n < 200; n++) insert.run('r'.repeat(60));
      });
    const firstBranch = (path: string) => page(path) + peek(path, page(path) + 12, 2).readUInt16BE(0);
    const secondBranch = (path: string) => page(path) + peek(path, page(path) + 14, 2).readUInt16BE(0);
    const whole = branches('whole.db');
    expect(peek(whole, page(whole), 1)[0]).toBe(0x05);
    const key = peek(whole, firstBranch(whole) + 4, 1)[0];
    expect(key).toBeGreaterThan(1);
    expect(key).toBeLessThan(0x7f);
    expect(refusal(whole, 't')).toBe('read without a refusal');

    // The first branch's key made 1: rows with larger ids are under it.
    const low = branches('low.db');
    poke(low, firstBranch(low) + 4, [1]);
    refusedAs(low, rootOf(low, 't'));

    // The first branch's key made 127: the rows of the second branch begin below it.
    const high = branches('high.db');
    poke(high, firstBranch(high) + 4, [0x7f]);
    refusedAs(high, peek(high, secondBranch(high), 4).readUInt32BE(0));
  });

  it('a file written to while it is read: by its size, by its first bytes when its size and age are as they were, by a log or an unfinished write that appears', () => {
    const dir = tempDir();
    const fresh = (name: string) => make(join(dir, name), 1024, (db) => db.exec("CREATE TABLE t (x); INSERT INTO t VALUES ('a');"));
    const changed = 'it was written to while it was being read';

    const still = openSqliteFile(fresh('still.db'));
    expect(() => still.assertUnchanged()).not.toThrow();
    still.close();

    const grown = fresh('grown.db');
    const g = openSqliteFile(grown);
    poke(grown, statSync(grown).size, Buffer.alloc(1024));
    expect(() => g.assertUnchanged()).toThrow(changed);
    g.close();

    // A commit raises the counter in the header. The file's age is a whole second, set before it is opened and again after each write, and its size is as it was: only its first bytes differ.
    const counted = fresh('counted.db');
    const then = new Date(Math.floor(Date.now() / 1000) * 1000 - 60_000);
    utimesSync(counted, then, then);
    const c = openSqliteFile(counted);
    const size = statSync(counted).size;
    // Its age set again and nothing written: it is the file it was.
    utimesSync(counted, then, then);
    expect(() => c.assertUnchanged()).not.toThrow();
    poke(counted, 24, u32(peek(counted, 24, 4).readUInt32BE(0) + 1));
    utimesSync(counted, then, then);
    expect([statSync(counted).size, statSync(counted).mtimeMs]).toEqual([size, then.getTime()]);
    expect(() => c.assertUnchanged()).toThrow(changed);
    c.close();

    const logged = fresh('logged.db');
    const l = openSqliteFile(logged);
    writeFileSync(`${logged}-wal`, Buffer.alloc(64));
    expect(() => l.assertUnchanged()).toThrow(changed);
    l.close();

    const journalled = fresh('journalled.db');
    const j = openSqliteFile(journalled);
    writeFileSync(`${journalled}-journal`, Buffer.concat([Buffer.from([0xd9, 0xd5, 0x05, 0xf9, 0x20, 0xa1, 0x63, 0xd7]), Buffer.alloc(504)]));
    expect(() => j.assertUnchanged()).toThrow(changed);
    j.close();
  });
});

describe('the columns of a table, read from its definition as text', () => {
  /** What SQLite gives a table made by `sql`: its name, each column's name and whether it is computed, and whether it keeps row ids. */
  function viaSqlite(sql: string): { stored: string; name: string; columns: Array<{ name: string; computed?: 'virtual' | 'stored' }>; withoutRowid: boolean } {
    const db = new Database(':memory:');
    try {
      db.exec(sql);
      const { name, sql: stored } = db.prepare("SELECT name, sql FROM sqlite_master WHERE type = 'table'").get() as { name: string; sql: string };
      const columns = (db.prepare(`PRAGMA table_xinfo("${name.replace(/"/g, '""')}")`).all() as Array<{ name: string; hidden: number }>).map((c) => ({
        name: c.name,
        ...(c.hidden === 2 ? { computed: 'virtual' as const } : c.hidden === 3 ? { computed: 'stored' as const } : {}),
      }));
      const withoutRowid = (db.prepare('PRAGMA table_list').all() as Array<{ name: string; wr: number }>).find((t) => t.name === name)!.wr === 1;
      return { stored, name, columns, withoutRowid };
    } finally {
      db.close();
    }
  }

  const DEFINITIONS = [
    'CREATE TABLE t (a, b)',
    'CREATE TABLE t(a,b,c)',
    'CREATE TABLE IF NOT EXISTS "t t" ("a b" TEXT, [c d] INT, `e` REAL, \'f\' BLOB, "g""h" TEXT)',
    "CREATE TABLE t (a TEXT DEFAULT 'x,y)(', b INT DEFAULT (1+(2*3)), c TEXT CHECK (c IN ('a', 'b')), d NUMERIC(10,2), e VARCHAR(255) NOT NULL, PRIMARY KEY (a, b), FOREIGN KEY (c) REFERENCES o(p) ON DELETE CASCADE)",
    "CREATE TABLE t (a INT, g AS (a+1), h TEXT GENERATED ALWAYS AS (a || 'x') STORED, i GENERATED ALWAYS AS (a) VIRTUAL, j TEXT AS (CAST(a AS TEXT)) STORED NOT NULL, k INT AS ((a)) UNIQUE, l TEXT)",
    'CREATE TABLE t (a TEXT CONSTRAINT generated NOT NULL, b TEXT CONSTRAINT stored UNIQUE, "as" INT, virtual TEXT, stored INT, always TEXT, generated TEXT)',
    "CREATE TABLE t (a TEXT -- a comment, with ) and ( in it\n , b /* c, d ( */ INT, c TEXT DEFAULT '--not a comment')",
    'CREATE TABLE t (a INTEGER PRIMARY KEY AUTOINCREMENT, b TEXT COLLATE NOCASE, c TEXT REFERENCES t(a) DEFERRABLE INITIALLY DEFERRED)',
    'CREATE TABLE t (a TEXT, b TEXT, UNIQUE (a, b) ON CONFLICT REPLACE, CHECK (a <> b), CONSTRAINT x PRIMARY KEY (a)) WITHOUT ROWID',
    'CREATE TABLE t (a TEXT, b ANY) STRICT',
    'CREATE TABLE t (é TEXT, a$b INT, _c INT, "case_\u212Aey" TEXT, case_key TEXT, "Ünïcode name" BLOB)',
    "CREATE TABLE t (a TEXT DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')), b REAL DEFAULT -1.5e-3, c BLOB DEFAULT x'00ff', d TEXT DEFAULT \"double quoted\")",
    'CREATE TABLE "primary" ("unique" TEXT, "check" INT, "foreign" INT, "constraint" INT, "primary" INT)',
    'CREATE TABLE main.[t.u] (a TEXT PRIMARY KEY, b INT) WITHOUT ROWID, STRICT',
    "CREATE TABLE 't' (a TEXT PRIMARY KEY, b INT) STRICT , WITHOUT ROWID",
    'CREATE TABLE IF NOT EXISTS "Without" (without TEXT, rowid TEXT, strict TEXT)',
  ];

  it.each(DEFINITIONS)('as SQLite reads it: %s', (sql) => {
    const { stored, name, columns, withoutRowid } = viaSqlite(sql);
    expect(columns.length).toBeGreaterThan(1);
    expect(columnsOfCreateTable(stored)).toEqual({ name, columns, withoutRowid });
  });

  it('the definitions above are told apart by what they say: three tables keep no row ids, and each name is the one SQLite gives the table', () => {
    const read = DEFINITIONS.map((sql) => viaSqlite(sql));
    expect(read.filter((r) => r.withoutRowid).map((r) => r.name)).toEqual(['t', 't.u', 't']);
    expect(read.map((r) => r.name)).toEqual(expect.arrayContaining(['t t', 'primary', 't.u', 'Without']));
  });

  it('a column added to a table later, by the statement SQLite rewrites the definition with', () => {
    const db = new Database(':memory:');
    db.exec("CREATE TABLE t (a TEXT, CHECK (a <> ''))");
    // A column cannot follow a table's own constraints in a definition written by hand; a table without one takes them at its end.
    db.exec("CREATE TABLE u (a TEXT); ALTER TABLE u ADD COLUMN b INT DEFAULT 7; ALTER TABLE u ADD COLUMN c TEXT AS (a || 'x'); ALTER TABLE u RENAME COLUMN a TO \"new name\";");
    const stored = (db.prepare("SELECT sql FROM sqlite_master WHERE name = 'u'").get() as { sql: string }).sql;
    db.close();
    expect(columnsOfCreateTable(stored)).toEqual({ name: 'u', columns: [{ name: 'new name' }, { name: 'b' }, { name: 'c', computed: 'virtual' }], withoutRowid: false });
  });

  it('what is not a list of columns says so: a virtual table, a view, a table made from a query, text cut short', () => {
    expect(columnsOfCreateTable('CREATE VIRTUAL TABLE zz USING fts5(body)')).toEqual({ problem: 'virtual' });
    expect(columnsOfCreateTable('CREATE /* */ VIRTUAL  TABLE zz USING rtree(id, lo, hi)')).toEqual({ problem: 'virtual' });
    for (const text of [
      'CREATE VIEW v AS SELECT a FROM (SELECT 1 AS a)',
      'CREATE TABLE t AS SELECT (1) AS a',
      'CREATE INDEX i ON t (a, b)',
      'CREATE TABLE t',
      'CREATE TABLE t (',
      'CREATE TABLE t ()',
      'CREATE TABLE t (a TEXT,)',
      'CREATE TABLE t (a TEXT, (b))',
      'CREATE TABLE t (a TEXT, PRIMARY KEY (a), b TEXT)',
      'CREATE TABLE t (a TEXT, "b',
      'CREATE TABLE t (a TEXT /* never closed',
      'CREATE TABLE t (a TEXT, + b)',
      'TABLE t (a)',
      '',
      // What SQLite does not write, or does not take, as a table's definition: a schema before the name, words before it, a name or a column that does not begin as a name does, anything after the list but its two options.
      'CREATE TABLE main.t (a)',
      'CREATE TABLE IF NOT EXISTS t (a)',
      'CREATE TEMP TABLE t (a)',
      'CREATE TABLE 1t (a)',
      'CREATE TABLE $t (a)',
      'CREATE TABLE t (1a TEXT)',
      'CREATE TABLE t ($a TEXT)',
      'CREATE TABLE t (a) WITHOUT',
      'CREATE TABLE t (a) WITHOUT "rowid"',
      'CREATE TABLE t (a) STRICT WITHOUT ROWID',
      'CREATE TABLE t (a) STRICT,',
      'CREATE TABLE t (a), STRICT',
      'CREATE TABLE t (a) rowid',
      'CREATE TABLE t (a) ; DROP TABLE t',
      'CREATE TABLE t (a) (b)',
    ]) {
      expect(columnsOfCreateTable(text), text).toEqual({ problem: 'unreadable' });
    }
  });

  it("every table of Iris's own, at every migration it has had, reads as SQLite reads it", () => {
    let tables = 0;
    for (let n = 1; n <= KNOWN_MIGRATION_IDS.length; n++) {
      const db = openDriver(':memory:');
      try {
        replayMigrations(db, KNOWN_MIGRATION_IDS.slice(0, n));
        // Whether a table keeps row ids, as SQLite says: the search index keeps one table beside it that does not.
        const keepsNone = new Map((db.prepare('PRAGMA table_list').all() as Array<{ name: string; wr: number }>).map((t) => [t.name, Number(t.wr) === 1]));
        for (const t of db.prepare("SELECT name, sql FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite~_%' ESCAPE '~'").all() as Array<{ name: string; sql: string }>) {
          const read = columnsOfCreateTable(t.sql);
          if ('problem' in read) {
            // The search index is a virtual table: no rows of its own, and said so.
            expect(read, `${KNOWN_MIGRATION_IDS[n - 1]} ${t.name}`).toEqual({ problem: 'virtual' });
            continue;
          }
          const columns = (db.prepare(`PRAGMA table_xinfo("${t.name}")`).all() as Array<{ name: string; hidden: number }>).filter((c) => c.hidden === 0).map((c) => ({ name: c.name }));
          expect(read, `${KNOWN_MIGRATION_IDS[n - 1]} ${t.name}`).toEqual({ name: t.name, columns, withoutRowid: keepsNone.get(t.name) });
          tables += 1;
        }
      } finally {
        db.close();
      }
    }
    expect(tables).toBeGreaterThan(KNOWN_MIGRATION_IDS.length * 3);
  });

  it('a name in square brackets ends at its first closing bracket, as SQLite ends it: a bracket written twice is not one bracket inside the name', () => {
    const text = 'CREATE TABLE t ([a]] TEXT, [b] INT)';
    // SQLite ends the name at the first bracket and has no use for the second. Had it read the two as one, this would be a table of one column.
    const db = new Database(':memory:');
    try {
      expect(() => db.exec(text)).toThrow('unrecognized token: "]"');
    } finally {
      db.close();
    }
    expect(columnsOfCreateTable(text)).toEqual({ name: 't', columns: [{ name: 'a' }, { name: 'b' }], withoutRowid: false });
    // The quotes that do have it: each of the three written twice inside itself is one of it.
    expect(columnsOfCreateTable('CREATE TABLE t ("a""b" TEXT, `c``d` INT, \'e\'\'f\' INT)')).toEqual({ name: 't', columns: [{ name: 'a"b' }, { name: 'c`d' }, { name: "e'f" }], withoutRowid: false });
  });

  it('names are compared as SQLite compares them: the letters A to Z without regard to case, and no other character', () => {
    expect(foldName('Case_KEY')).toBe('case_key');
    // The Kelvin sign looks like K, and JavaScript's toLowerCase() makes it k. SQLite does not.
    expect('case_\u212Aey'.toLowerCase()).toBe('case_key');
    expect(foldName('case_\u212Aey')).toBe('case_\u212Aey');
    // Only the unaccented letters fold: É and İ stay as they are.
    expect(foldName('ÉCOLE İ')).toBe('École İ');
  });
});

describe('how much a file may list: the list is held in memory whole, so a file does not choose its size', () => {
  it('10,000 tables, indexes, views and triggers are read, and one more is refused', () => {
    const dir = tempDir();
    const made = (name: string, views: number) =>
      make(join(dir, name), 512, (db) => {
        db.transaction(() => {
          for (let i = 0; i < views; i++) db.exec(`CREATE VIEW v${i} AS SELECT 1`);
        })();
      });
    expect(LISTED_MOST).toBe(10_000);
    const most = openSqliteFile(made('most.db', LISTED_MOST));
    expect(most.schema.length).toBe(10_000);
    most.close();
    expect(refusal(made('over.db', LISTED_MOST + 1))).toBe('it lists more than 10,000 tables, indexes, views and triggers, which no store Iris wrote comes near');
  }, 60_000);

  it('4 MB of names and definitions are read, and one byte more is refused', () => {
    const dir = tempDir();
    expect(LISTED_MOST_BYTES).toBe(4 * 1024 * 1024);
    // One view: its kind (4 bytes), its name twice (1 byte each), and a definition that fills the rest.
    const made = (name: string, total: number) => {
      const head = "CREATE VIEW v AS SELECT '";
      const sql = `${head}${'x'.repeat(total - 6 - head.length - 1)}'`;
      const path = make(join(dir, name), 4096, (db) => db.exec(sql));
      const db = new Database(path, { readonly: true });
      const stored = db.prepare('SELECT length(CAST(type AS BLOB)) + length(CAST(name AS BLOB)) + length(CAST(tbl_name AS BLOB)) + length(CAST(sql AS BLOB)) AS n FROM sqlite_master').get() as { n: number };
      db.close();
      expect(stored.n).toBe(total);
      return path;
    };
    const most = openSqliteFile(made('most.db', LISTED_MOST_BYTES));
    expect(most.schema.map((e) => e.name)).toEqual(['v']);
    most.close();
    expect(refusal(made('over.db', LISTED_MOST_BYTES + 1))).toBe('its definitions of what it holds are larger than 4 MB, which no store Iris wrote comes near');
  }, 60_000);

  it('a table with as many columns as any SQLite gives one is read, and a definition with one more is not a list of columns', () => {
    const definition = (columns: number) => `CREATE TABLE t (${Array.from({ length: columns }, (_, i) => `c${i}`).join(', ')})`;
    const most = columnsOfCreateTable(definition(32_767));
    expect('columns' in most && most.columns.length).toBe(32_767);
    expect(columnsOfCreateTable(definition(32_768))).toEqual({ problem: 'unreadable' });
  });
});
