/*
 * A SQLite file, read as bytes (0.26.1).
 *
 * `iris-eval restore` reads a backup with this and never opens it with
 * SQLite. A SQLite file is rows and a schema, and SQLite runs the schema of
 * a file it opens: a view is a saved query, a virtual table connects to its
 * side tables, a column can be computed from an expression, and the
 * statistics table is read through whatever columns the file gives it when
 * the schema is first loaded, before any statement of the caller's (measured
 * on both drivers). A backup can come from someone else. So Iris reads the
 * bytes itself: the header, the list of what the file holds, and the rows of
 * the tables it asks for. Nothing here can run anything: a definition is a
 * string, and a row is its values.
 *
 * What is read is the documented format (sqlite.org/fileformat2.html): the
 * 100-byte header, table b-trees (interior and leaf pages, overflow chains),
 * records (a header of serial types, then the values), and the write-ahead
 * log a file copied by hand from a running database has beside it
 * (`<file>-wal`), whose frames are taken the way SQLite's own recovery takes
 * them: those whose salts and running checksum hold, up to the last commit.
 *
 * The reader holds what it reads of a file to these, which every file
 * SQLite wrote satisfies, and refuses a file that breaks one
 * (NotReadableError) rather than guess at it:
 *
 *   - a page is used once. Two tables, two rows or a loop that reach the same
 *     page end the read, so the work is bounded by the size of the file;
 *   - a table's pages nest at most 20 deep, SQLite's own limit;
 *   - a page that holds nothing is the first page of a table with no rows,
 *     or the file's first page as SQLite leaves it when the list of tables
 *     has shrunk to the one page below. SQLite reads no table through any
 *     other page that holds nothing, and this reader refuses one: read on,
 *     it is the rows that are left, with no word of the others;
 *   - every offset and length is checked against the page or row it is in;
 *   - a page's bytes are used once, and add up to the page: from where its
 *     rows start to its end it is its rows, its free blocks and as many
 *     loose bytes as its header counts, which is what SQLite's own
 *     integrity_check holds a page to. A page whose count of rows has lost
 *     a bit lists fewer rows than it holds: the bytes of the others are
 *     then in no row and no free block, so the page is refused, and is not
 *     read as the rows that are left;
 *   - a row's values end where the row ends: its header lists them, and
 *     their sizes add up to the row's own, as they do in every row SQLite
 *     writes. SQLite reads a row whose header lists fewer bytes than the
 *     row holds; this reader refuses it as a damaged one;
 *   - a number is written the one way SQLite writes it, the shortest. One
 *     written longer is a byte that has gained a bit: in a row's header it
 *     takes the next value's kind for its own, and every value after it is
 *     read from the place of the one before. SQLite reads such a row so;
 *     this reader refuses it, since SQLite wrote no such row;
 *   - a table's rows come in the order of their row ids, each larger than
 *     the last, and each branch of its pages ends at the key the page above
 *     gives it. SQLite finds a row by that order, so a table that breaks it
 *     holds one set of rows to a scan and another to a lookup;
 *   - a table Iris asks for is the one its definition names. SQLite names
 *     a table by the text of its definition and not by the list's own name
 *     column, so the caller reads the name from the definition
 *     (columnsOfCreateTable gives it) and refuses a table of Iris's that is
 *     listed under a name its definition does not give. An entry of any
 *     other name is never read for rows to bring in, whatever its
 *     definition says: it is named as left out.
 *
 * What the reader cannot hold a file to is what its layout does not say: the
 * bytes inside a value. A text with a changed letter is that text to this
 * reader, as it is to SQLite, and so is a value whose kind was changed for
 * another of the same size. It reads no index and no free page, since a
 * restore takes neither, and it reads a row's pages to the row's last
 * byte: what the last of them names as the next page is not asked, since
 * no row depends on it.
 *
 * A row's text is handed over as its bytes (TEXT) and never decoded here: the
 * caller binds them, so a value reaches the copy byte for byte. The names and
 * definitions in the file's list are decoded, as UTF-8, to be compared and
 * printed.
 */
import { closeSync, fstatSync, openSync, readSync } from 'node:fs';

/** The file is not one this reader can read: the message says why, as the end of a sentence ("... could not be read (<message>)"). */
export class NotReadableError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'NotReadableError';
  }
}

/** The storage class of a value in a row. */
export const NULL = 0;
export const INTEGER = 1;
export const REAL = 2;
export const TEXT = 3;
export const BLOB = 4;
export type StorageClass = typeof NULL | typeof INTEGER | typeof REAL | typeof TEXT | typeof BLOB;

/** One row as stored. `values[i]` is null, a bigint (INTEGER), a number (REAL) or the value's bytes (TEXT and BLOB); the arrays are reused for the next row. */
export interface StoredRow {
  /** How many values this row has, up to the most the caller asked for. A row written before a column was added has fewer than the table has columns. */
  count: number;
  classes: Uint8Array;
  values: unknown[];
}

/** One entry of the file's schema table: something the file holds, as text. */
export interface SchemaEntry {
  /** `table`, `index`, `view` or `trigger`, as the file says. */
  type: string;
  name: string;
  /** The table an index or a trigger belongs to; for a table or a view, its own name. */
  table: string;
  /** Where its rows start; 0 for a view, a trigger and a virtual table. */
  rootPage: number;
  /** Its definition; null for an index SQLite made for a key. */
  sql: string | null;
}

export interface SqliteFile {
  readonly path: string;
  readonly pageSize: number;
  /** The pages the database holds, its write-ahead log's commits included. */
  readonly pageCount: number;
  /** The bytes of its pages in use: every page but the free ones. */
  readonly usedBytes: number;
  /** Everything the file's schema table lists, in the order stored. */
  readonly schema: readonly SchemaEntry[];
  /** What the page at `rootPage` begins: a table with row ids, an index (which is also how a table WITHOUT ROWID is kept), or neither. Reads one page and uses none. */
  kindOfPages(rootPage: number): 'table' | 'index' | 'neither';
  /** Each row of the table at `rootPage`, in the order of their row ids, with up to `most` of its values. Returns how many rows there were. */
  eachRow(rootPage: number, most: number, row: (rowid: bigint, stored: StoredRow) => void): number;
  /** How many rows the table at `rootPage` holds, without reading their values. */
  countRows(rootPage: number): number;
  /** Throws NotReadableError when the file, or its write-ahead log, is not the size and age it was when opened. */
  assertUnchanged(): void;
  close(): void;
}

const MAGIC = Buffer.from('SQLite format 3\0', 'latin1');
const JOURNAL_MAGIC = Buffer.from([0xd9, 0xd5, 0x05, 0xf9, 0x20, 0xa1, 0x63, 0xd7]);
const WAL_MAGIC_LITTLE = 0x377f0682;
const WAL_MAGIC_BIG = 0x377f0683;
const WAL_VERSION = 3007000;
const WAL_HEADER = 32;
const FRAME_HEADER = 24;
/** SQLite's own limit on how deep a table's pages nest (BTCURSOR_MAX_DEPTH). */
const MAX_DEPTH = 20;
/** The most one row can hold in any SQLite build (SQLITE_MAX_LENGTH is at most this). */
const MAX_PAYLOAD = 0x7fffffff;
const LEAF = 0x0d;
const INTERIOR = 0x05;
const INDEX_LEAF = 0x0a;
const INDEX_INTERIOR = 0x02;
/** The four kinds of thing a SQLite file lists. */
const KINDS: ReadonlySet<string> = new Set(['table', 'index', 'view', 'trigger']);
/** The most things a file may list, and the most bytes their names and definitions may take: the list is held in memory whole. A store Iris wrote is under a tenth of either (sqlite-file.test.ts holds that). */
export const LISTED_MOST = 10_000;
export const LISTED_MOST_BYTES = 4 * 1024 * 1024;
/** The most columns any SQLite build gives a table (SQLITE_MAX_COLUMN is at most this). */
const MAX_COLUMNS = 32_767;

const refuse = (why: string): never => {
  throw new NotReadableError(why);
};

/**
 * A log beside the file that is for pages of another size. SQLite keeps a file and its log to one page size, so the log at `log` is
 * not this file's: one another database left under that name. The file itself may be whole, so the refusal names the way through.
 */
const notThisFilesLog = (log: string): never => refuse(`its write-ahead log is for pages of another size, so it is not this file's log: with ${log} moved to another folder, the file is read without it`);

/** The running checksum of a write-ahead log, over `buf[start, end)` in 8-byte steps (walChecksumBytes). */
function walChecksum(buf: Buffer, start: number, end: number, big: boolean, sum: [number, number]): void {
  let s0 = sum[0];
  let s1 = sum[1];
  for (let i = start; i < end; i += 8) {
    s0 = (s0 + (big ? buf.readUInt32BE(i) : buf.readUInt32LE(i)) + s1) >>> 0;
    s1 = (s1 + (big ? buf.readUInt32BE(i + 4) : buf.readUInt32LE(i + 4)) + s0) >>> 0;
  }
  sum[0] = s0;
  sum[1] = s1;
}

interface Wal {
  fd: number;
  /** Where in the log each page's newest committed copy starts. */
  pages: Map<number, number>;
  /** The database's size in pages after the last commit. */
  pageCount: number;
}

/**
 * A file's size, its age and its first `bytes` bytes, as one string to
 * compare; `none` when it is not there. The first bytes of a write-ahead log
 * are its header, which every restart of the log rewrites, so a log written
 * over in place is a changed log on a file system that keeps time by the
 * second as well.
 */
function stamp(path: string, bytes: number): string {
  let fd: number;
  try {
    fd = openSync(path, 'r');
  } catch {
    return 'none';
  }
  try {
    const s = fstatSync(fd);
    const head = Buffer.alloc(bytes);
    const got = readSync(fd, head, 0, bytes, 0);
    return `${s.size}:${s.mtimeMs}:${head.subarray(0, got).toString('hex')}`;
  } finally {
    closeSync(fd);
  }
}

/** The committed frames of the log at `path`, for a database of `pageSize`-byte pages; undefined when there is no log, or it holds no commit. */
function readWal(path: string, pageSize: number): Wal | undefined {
  let fd: number;
  try {
    fd = openSync(path, 'r');
  } catch {
    return undefined;
  }
  let keep = false;
  try {
    const stat = fstatSync(fd);
    const head = Buffer.alloc(WAL_HEADER);
    if (stat.size < WAL_HEADER || readSync(fd, head, 0, WAL_HEADER, 0) !== WAL_HEADER) return undefined;
    const magic = head.readUInt32BE(0);
    if (magic !== WAL_MAGIC_LITTLE && magic !== WAL_MAGIC_BIG) return undefined;
    const big = magic === WAL_MAGIC_BIG;
    const sum: [number, number] = [0, 0];
    walChecksum(head, 0, 24, big, sum);
    // A header whose checksum does not hold is a log SQLite reads as empty.
    if (sum[0] !== head.readUInt32BE(24) || sum[1] !== head.readUInt32BE(28)) return undefined;
    if (head.readUInt32BE(4) !== WAL_VERSION) refuse('its write-ahead log is of a version this reader does not know');
    if (head.readUInt32BE(8) !== pageSize) notThisFilesLog(path);
    const salt1 = head.readUInt32BE(16);
    const salt2 = head.readUInt32BE(20);
    const frame = Buffer.alloc(FRAME_HEADER + pageSize);
    const pages = new Map<number, number>();
    let pending: Array<[number, number]> = [];
    let pageCount = 0;
    for (let at = WAL_HEADER; at + frame.length <= stat.size; at += frame.length) {
      if (readSync(fd, frame, 0, frame.length, at) !== frame.length) break;
      const page = frame.readUInt32BE(0);
      if (page === 0 || frame.readUInt32BE(8) !== salt1 || frame.readUInt32BE(12) !== salt2) break;
      walChecksum(frame, 0, 8, big, sum);
      walChecksum(frame, FRAME_HEADER, frame.length, big, sum);
      if (sum[0] !== frame.readUInt32BE(16) || sum[1] !== frame.readUInt32BE(20)) break;
      pending.push([page, at + FRAME_HEADER]);
      const after = frame.readUInt32BE(4);
      if (after !== 0) {
        for (const [p, where] of pending) pages.set(p, where);
        pending = [];
        pageCount = after;
      }
    }
    if (pageCount === 0) return undefined;
    keep = true;
    return { fd, pages, pageCount };
  } finally {
    if (!keep) closeSync(fd);
  }
}

/** Whether a rollback journal with a transaction in it lies beside the file: the file is then part-way through a write. */
function hasHotJournal(path: string): boolean {
  let fd: number;
  try {
    fd = openSync(`${path}-journal`, 'r');
  } catch {
    return false;
  }
  try {
    const head = Buffer.alloc(8);
    return readSync(fd, head, 0, 8, 0) === 8 && head.equals(JOURNAL_MAGIC);
  } finally {
    closeSync(fd);
  }
}

/** How many bytes the value of a serial type takes in a record. */
function contentLength(serialType: number): number {
  if (serialType >= 12) return (serialType - 12 - (serialType & 1)) / 2;
  switch (serialType) {
    case 0:
    case 8:
    case 9:
      return 0;
    case 1:
      return 1;
    case 2:
      return 2;
    case 3:
      return 3;
    case 4:
      return 4;
    case 5:
      return 6;
    case 6:
    case 7:
      return 8;
    default:
      // 10 and 11 are kept for SQLite's own use and never written to a file.
      return refuse('a row holds a value of a kind no SQLite file stores');
  }
}

/**
 * Open the SQLite file at `path` for reading as bytes. The caller has checked
 * it starts with SQLite's header (hasSqliteHeader). Throws NotReadableError.
 */
export function openSqliteFile(path: string): SqliteFile {
  const fd = openSync(path, 'r');
  let wal: Wal | undefined;
  try {
    const stat = fstatSync(fd);
    const head = Buffer.alloc(100);
    if (readSync(fd, head, 0, 100, 0) !== 100 || !head.subarray(0, 16).equals(MAGIC)) refuse('it does not begin with a whole SQLite header');
    const rawPageSize = head.readUInt16BE(16);
    const pageSize = rawPageSize === 1 ? 65536 : rawPageSize;
    if (pageSize < 512 || (pageSize & (pageSize - 1)) !== 0) refuse(`its header gives a page size of ${rawPageSize} bytes, which no SQLite file has`);
    if (hasHotJournal(path)) refuse(`a write to it was not finished: ${path}-journal holds the pages to put back, which the program that wrote it does when it next opens the file`);
    // SQLite reads through a log that lies beside a file, whatever the file's own header says of its mode (pagerOpenWalIfPresent), so this does too.
    const logAtOpen = stamp(`${path}-wal`, WAL_HEADER);
    wal = readWal(`${path}-wal`, pageSize);
    const filePages = Math.floor(stat.size / pageSize);

    // Page 1 as it stands now: the log's copy when the log has one.
    const first = Buffer.alloc(pageSize);
    const readInto = (page: number, into: Buffer): void => {
      const logged = wal?.pages.get(page);
      const got = logged !== undefined ? readSync(wal!.fd, into, 0, pageSize, logged) : readSync(fd, into, 0, pageSize, (page - 1) * pageSize);
      if (got !== pageSize) refuse(`page ${page} is not whole: the file ends before it does`);
    };
    readInto(1, first);
    if (!first.subarray(0, 16).equals(MAGIC)) refuse('it does not begin with a whole SQLite header');
    if (first.readUInt16BE(16) !== rawPageSize) notThisFilesLog(`${path}-wal`);
    // 1 and 1 for a file kept with a rollback journal, 2 and 2 for one kept with a write-ahead log; SQLite writes the two together.
    if (!((first[18] === 1 && first[19] === 1) || (first[18] === 2 && first[19] === 2))) refuse('its header names a file format this reader does not know');
    const reserved = first[20];
    const usable = pageSize - reserved;
    if (usable < 480) refuse('its header keeps more of each page back than SQLite allows');
    if (first[21] !== 64 || first[22] !== 32 || first[23] !== 32) refuse('its header gives row sizes no SQLite file has');
    const encoding = first.readUInt32BE(56);
    if (encoding !== 1 && encoding !== 0) refuse('it stores its text as UTF-16, and a store Iris wrote stores it as UTF-8');
    const inHeader = first.readUInt32BE(28);
    const headerValid = inHeader !== 0 && first.readUInt32BE(24) === first.readUInt32BE(92);
    // SQLite goes by the first page's own count where that header is current, and otherwise by the size its log's last commit gives, or the file's length. A header that counts more pages than those hold is one it refuses.
    const held = wal !== undefined ? wal.pageCount : filePages;
    const pageCount = headerValid ? inHeader : held;
    // Nor may any of them say the file holds more pages than its bytes, and its log's, can.
    if (pageCount < 1 || pageCount > held || pageCount > filePages + (wal?.pages.size ?? 0)) refuse('its header says it holds more pages than the file has');
    const freePages = first.readUInt32BE(36);
    const usedBytes = Math.max(1, pageCount - Math.min(freePages, pageCount - 1)) * pageSize;

    const used = new Uint8Array(Math.ceil((pageCount + 1) / 8));
    const claim = (page: number): void => {
      if (!Number.isInteger(page) || page < 1 || page > pageCount) refuse(`a page it points at (${page}) is outside the file`);
      const bit = 1 << (page & 7);
      if ((used[page >> 3] & bit) !== 0) refuse(`page ${page} is used twice, and a page of a SQLite file is used once`);
      used[page >> 3] |= bit;
    };

    const notARow = (): never => refuse('the bytes of a row are not laid out as SQLite lays a row out');
    // Where the last varint read ended.
    let end = 0;
    /**
     * A varint as a number: a size or a kind. One past what a JavaScript number holds exactly is larger than any file, and every caller
     * refuses it by its size. It is refused here where it is not written the shortest way, which is the one way SQLite writes a number.
     */
    const varint = (buf: Buffer, at: number, limit: number): number => {
      let value = 0;
      for (let i = 0; i < 9; i++) {
        if (at + i >= limit) notARow();
        const byte = buf[at + i];
        if (i === 8) {
          // Nine bytes are what a number of 2^56 or more takes, and no smaller one.
          if (value < 2 ** 48) notARow();
          end = at + 9;
          return value * 256 + byte;
        }
        value = value * 128 + (byte & 0x7f);
        if ((byte & 0x80) === 0) {
          // The shortest way to write a number begins with a byte that holds some of it.
          if (i > 0 && buf[at] === 0x80) notARow();
          end = at + i + 1;
          return value;
        }
      }
      return notARow();
    };
    /** A row id: a varint read as a signed 64-bit integer. */
    const rowidAt = (buf: Buffer, at: number, limit: number): bigint => {
      let value = 0n;
      for (let i = 0; i < 9; i++) {
        if (at + i >= limit) notARow();
        const byte = buf[at + i];
        if (i === 8) {
          if (value >> 48n === 0n) notARow();
          end = at + 9;
          return BigInt.asIntN(64, (value << 8n) | BigInt(byte));
        }
        value = (value << 7n) | BigInt(byte & 0x7f);
        if ((byte & 0x80) === 0) {
          if (i > 0 && buf[at] === 0x80) notARow();
          end = at + i + 1;
          return value;
        }
      }
      return notARow();
    };

    /** How many of a row's `size` bytes are on its own page: all of them up to `most`, and past that as many as leave the pages it runs on to full, where that can be done (SQLite's rule for the rows of a table). */
    const most = usable - 35;
    const least = Math.floor(((usable - 12) * 32) / 255) - 23;
    const onPage = (size: number): number => {
      if (size <= most) return size;
      const fit = least + ((size - least) % (usable - 4));
      return fit <= most ? fit : least;
    };

    const scratch = Buffer.alloc(pageSize);
    /** The whole of a row's bytes: the part on its page, and the pages it runs on to. Its page has been held to its own size (checkPage), so the part on it, and the number of the page it runs on to, lie inside the page. */
    const payloadOf = (page: Buffer, at: number, size: number): Buffer => {
      const local = onPage(size);
      if (local === size) return page.subarray(at, at + size);
      const whole = Buffer.allocUnsafe(size);
      page.copy(whole, 0, at, at + local);
      let filled = local;
      let next = page.readUInt32BE(at + local);
      while (filled < size) {
        if (next === 0) refuse('a row ends before all of it has been read');
        claim(next);
        readInto(next, scratch);
        const take = Math.min(size - filled, usable - 4);
        scratch.copy(whole, filled, 4, 4 + take);
        filled += take;
        next = scratch.readUInt32BE(0);
      }
      return whole;
    };

    /** Where each row and each free block of the page being checked lies, as its first byte * 65536 + its last. A page holds fewer of the two together than it has bytes. */
    const uses = new Uint32Array(pageSize);
    /**
     * Holds one page of a table to what SQLite's integrity_check holds it to. From where its rows start to its end, the page is
     * its rows, its free blocks, and as many loose bytes between them as its header counts: nothing lies outside it, no byte is
     * in two of them, and none is left over. So a page whose count of rows, or a row whose size, is not the one SQLite wrote is
     * refused here, and is not read as the rows that are left.
     */
    const checkPage = (page: Buffer, n: number): void => {
      const start = n === 1 ? 100 : 0;
      const kind = page[start];
      if (kind !== LEAF && kind !== INTERIOR) refuse(`page ${n} is not a page of a table with row ids`);
      const cells = page.readUInt16BE(start + 3);
      const pointers = start + (kind === LEAF ? 8 : 12);
      // Where the list of its rows ends.
      const listed = pointers + cells * 2;
      if (listed > usable) refuse(`page ${n} lists more rows than fit on it`);
      const notFilled = (): never => refuse(`the rows and the free space of page ${n} do not add up to the page`);
      // Where its rows start. 65,536 does not fit the two bytes that say so, and is written 0.
      const top = page.readUInt16BE(start + 5) || 65536;
      if (top < listed || top > usable) notFilled();
      let count = 0;
      for (let i = 0; i < cells; i++) {
        const at = page.readUInt16BE(pointers + i * 2);
        if (at < top || at + 4 > usable) refuse(`a row of page ${n} starts outside it`);
        let stop: number;
        if (kind === LEAF) {
          // A row on its page: how many bytes its values take, its row id, the values kept on this page, and the number of the page they run on to when they do.
          const size = varint(page, at, usable);
          if (size > MAX_PAYLOAD || size > pageCount * usable) refuse('a row says it is larger than the file');
          rowidAt(page, end, usable);
          const local = onPage(size);
          stop = end + local + (local < size ? 4 : 0);
        } else {
          // A branch on its page: the page it leads to, then the largest row id under it.
          rowidAt(page, at + 4, usable);
          stop = end;
        }
        if (stop > usable) refuse(`a row of page ${n} ends outside it`);
        uses[count++] = at * 65536 + stop - 1;
      }
      // Its free blocks, each naming the next: in the order of their places, and four bytes apart at least.
      let next = top;
      for (let block = page.readUInt16BE(start + 1); block !== 0; block = page.readUInt16BE(block)) {
        if (block < next || block + 4 > usable) notFilled();
        const size = page.readUInt16BE(block + 2);
        if (block + size > usable) notFilled();
        uses[count++] = block * 65536 + block + size - 1;
        next = block + size + 4;
      }
      // What is in neither a row nor a free block is what the page's header counts as loose.
      const order = uses.subarray(0, count).sort();
      let reached = top;
      let loose = 0;
      for (let i = 0; i < count; i++) {
        const from = order[i] >>> 16;
        if (from < reached) refuse(`bytes of page ${n} are used twice, and a byte of a page is used once`);
        loose += from - reached;
        reached = (order[i] & 0xffff) + 1;
      }
      if (loose + usable - reached !== page[start + 7]) notFilled();
    };

    /** Walks the table at `root` in the order of its row ids, calling `cell` with each row's id, its page, where its values start on that page and how many bytes they are. */
    const walk = (root: number, cell: (rowid: bigint, page: Buffer, at: number, size: number) => void): void => {
      const pages: Buffer[] = [];
      const numbers: number[] = [];
      const next: number[] = [];
      /** The key the branch a page was last left for ends at: every row under that branch has this row id or a smaller one. */
      const ends: Array<bigint | undefined> = [];
      /** The largest row id read so far, or the key of a branch already passed: the next row's id is larger. */
      let last: bigint | undefined;
      const outOfOrder = (page: number): never => refuse(`page ${page} holds rows out of the order of their row ids`);
      let depth = -1;
      const enter = (page: number): void => {
        if (depth + 1 >= MAX_DEPTH) refuse('the pages of a table nest deeper than SQLite nests them');
        claim(page);
        depth += 1;
        pages[depth] ??= Buffer.alloc(pageSize);
        readInto(page, pages[depth]);
        checkPage(pages[depth], page);
        numbers[depth] = page;
        next[depth] = 0;
        ends[depth] = undefined;
      };
      enter(root);
      while (depth >= 0) {
        // Each page was held to its own size as it was entered (checkPage): what is read here lies inside it.
        const page = pages[depth];
        const start = numbers[depth] === 1 ? 100 : 0;
        const leaf = page[start] === LEAF;
        const cells = page.readUInt16BE(start + 3);
        // A page that holds nothing is the first page of a table with no rows, or the file's first page where SQLite has left it over the one page below. SQLite reads no table through any other, and neither does this.
        if (cells === 0 && (depth > 0 || (!leaf && numbers[depth] !== 1))) refuse(`page ${numbers[depth]} holds nothing, and SQLite reads no table through such a page`);
        const pointers = start + (leaf ? 8 : 12);
        if (leaf) {
          for (let i = 0; i < cells; i++) {
            // A row on its page: how many bytes its values take, its row id, then the values.
            const size = varint(page, page.readUInt16BE(pointers + i * 2), usable);
            const rowid = rowidAt(page, end, usable);
            if (last !== undefined && rowid <= last) outOfOrder(numbers[depth]);
            last = rowid;
            cell(rowid, page, end, size);
          }
          depth -= 1;
          continue;
        }
        const i = next[depth];
        next[depth] = i + 1;
        // Back from the branch this page was left for: its rows end at or before its key, and every row after is past it.
        const ended = ends[depth];
        if (ended !== undefined) {
          if (last !== undefined && last > ended) outOfOrder(numbers[depth]);
          last = ended;
          ends[depth] = undefined;
        }
        if (i < cells) {
          const at = page.readUInt16BE(pointers + i * 2);
          // A branch on its page: the page it leads to, then the largest row id under it.
          const child = page.readUInt32BE(at);
          ends[depth] = rowidAt(page, at + 4, usable);
          enter(child);
        } else if (i === cells) {
          enter(page.readUInt32BE(start + 8));
        } else {
          depth -= 1;
        }
      }
    };

    const stored: StoredRow = { count: 0, classes: new Uint8Array(0), values: [] };
    const eachRow: SqliteFile['eachRow'] = (rootPage, most, row) => {
      if (stored.classes.length < most) stored.classes = new Uint8Array(most);
      let rows = 0;
      walk(rootPage, (rowid, page, at, size) => {
        const payload = payloadOf(page, at, size);
        const length = payload.length;
        const header = varint(payload, 0, length);
        // A row's header says its own length and then the kind of each value: one value at least, since SQLite writes no row without one and reads none.
        if (header <= end || header > length) notARow();
        let h = end;
        let body = header;
        let n = 0;
        while (h < header) {
          const serial = varint(payload, h, header);
          h = end;
          const bytes = contentLength(serial);
          if (body + bytes > length) notARow();
          if (n < most) {
            if (serial >= 12) {
              stored.classes[n] = (serial & 1) === 1 ? TEXT : BLOB;
              stored.values[n] = payload.subarray(body, body + bytes);
            } else if (serial === 0) {
              stored.classes[n] = NULL;
              stored.values[n] = null;
            } else if (serial === 7) {
              stored.classes[n] = REAL;
              stored.values[n] = payload.readDoubleBE(body);
            } else {
              stored.classes[n] = INTEGER;
              stored.values[n] = serial === 8 ? 0n : serial === 9 ? 1n : serial === 6 ? payload.readBigInt64BE(body) : BigInt(payload.readIntBE(body, bytes));
            }
            n += 1;
          }
          body += bytes;
        }
        // The values end where the row ends, as they do in every row SQLite writes: a header that lists fewer bytes than the row holds is a damaged one here, though SQLite reads it.
        if (body !== length) notARow();
        stored.count = n;
        rows += 1;
        row(rowid, stored);
      });
      return rows;
    };

    const countRows: SqliteFile['countRows'] = (rootPage) => {
      let rows = 0;
      walk(rootPage, () => {
        rows += 1;
      });
      return rows;
    };

    const kindOfPages: SqliteFile['kindOfPages'] = (rootPage) => {
      if (!Number.isInteger(rootPage) || rootPage < 1 || rootPage > pageCount) return 'neither';
      readInto(rootPage, scratch);
      const kind = scratch[rootPage === 1 ? 100 : 0];
      return kind === LEAF || kind === INTERIOR ? 'table' : kind === INDEX_LEAF || kind === INDEX_INTERIOR ? 'index' : 'neither';
    };

    const text = (row: StoredRow, i: number): string | null | undefined => (row.classes[i] === TEXT ? (row.values[i] as Buffer).toString('utf8') : row.classes[i] === NULL ? null : undefined);
    const schema: SchemaEntry[] = [];
    let listedBytes = 0;
    eachRow(1, 5, (_rowid, row) => {
      // Measured as bytes, before any of it is made a string: the list is held whole, so a file does not choose how much memory that takes.
      if (schema.length >= LISTED_MOST) refuse(`it lists more than ${LISTED_MOST.toLocaleString('en-US')} tables, indexes, views and triggers, which no store Iris wrote comes near`);
      for (let i = 0; i < row.count; i++) if (Buffer.isBuffer(row.values[i])) listedBytes += (row.values[i] as Buffer).length;
      if (listedBytes > LISTED_MOST_BYTES) refuse(`its definitions of what it holds are larger than ${LISTED_MOST_BYTES / (1024 * 1024)} MB, which no store Iris wrote comes near`);
      const type = text(row, 0);
      const name = text(row, 1);
      const table = text(row, 2);
      const sql = text(row, 4);
      // What has no rows of its own (a view, a trigger, a virtual table) has a root page of 0, or none.
      const rootClass = row.classes[3];
      if (row.count < 5 || typeof type !== 'string' || !KINDS.has(type) || typeof name !== 'string' || typeof table !== 'string' || (rootClass !== INTEGER && rootClass !== NULL) || sql === undefined) {
        refuse('its list of what it holds is not one SQLite wrote');
      }
      // SQLite reads a name and a definition up to their first NUL, and writes none inside either.
      if ([type, name, table, sql].some((t) => typeof t === 'string' && t.includes('\0'))) refuse('its list of what it holds is not one SQLite wrote');
      const root = rootClass === NULL ? 0n : (row.values[3] as bigint);
      schema.push({ type: type as string, name: name as string, table: table as string, rootPage: root >= 0n && root <= BigInt(pageCount) ? Number(root) : -1, sql: sql as string | null });
    });

    let closed = false;
    return {
      path,
      pageSize,
      pageCount,
      usedBytes,
      schema,
      kindOfPages,
      eachRow,
      countRows,
      assertUnchanged: () => {
        const now = fstatSync(fd);
        const again = Buffer.alloc(100);
        // The header holds a counter every commit to the file raises, so a write that left the size and the age as they were still shows.
        const same = now.size === stat.size && now.mtimeMs === stat.mtimeMs && readSync(fd, again, 0, 100, 0) === 100 && again.equals(head);
        if (!same || stamp(`${path}-wal`, WAL_HEADER) !== logAtOpen || hasHotJournal(path)) refuse('it was written to while it was being read');
      },
      close: () => {
        if (closed) return;
        closed = true;
        closeSync(fd);
        if (wal !== undefined) closeSync(wal.fd);
      },
    };
  } catch (err) {
    closeSync(fd);
    if (wal !== undefined) closeSync(wal.fd);
    throw err;
  }
}

/** A name as SQLite compares names: the 26 letters A to Z without regard to case, every other character as it is. */
export function foldName(name: string): string {
  return name.replace(/[A-Z]/g, (c) => c.toLowerCase());
}

type Token = { kind: 'word' | 'name' | 'other'; text: string } | { kind: 'open' | 'close' | 'comma' };

/** The tokens of a statement, as far as telling a column's name from what follows it needs: words, quoted names, brackets and commas. Returns undefined for a quote or a comment left open. */
function tokens(sql: string): Token[] | undefined {
  const out: Token[] = [];
  let i = 0;
  const n = sql.length;
  while (i < n) {
    const c = sql[i];
    if (c === ' ' || c === '\t' || c === '\n' || c === '\r' || c === '\f') {
      i += 1;
    } else if (c === '-' && sql[i + 1] === '-') {
      const eol = sql.indexOf('\n', i);
      i = eol === -1 ? n : eol + 1;
    } else if (c === '/' && sql[i + 1] === '*') {
      const close = sql.indexOf('*/', i + 2);
      if (close === -1) return undefined;
      i = close + 2;
    } else if (c === '(') {
      out.push({ kind: 'open' });
      i += 1;
    } else if (c === ')') {
      out.push({ kind: 'close' });
      i += 1;
    } else if (c === ',') {
      out.push({ kind: 'comma' });
      i += 1;
    } else if (c === '"' || c === '`' || c === "'" || c === '[') {
      const closer = c === '[' ? ']' : c;
      let text = '';
      let j = i + 1;
      for (;;) {
        if (j >= n) return undefined;
        if (sql[j] === closer) {
          // A quote written twice inside its own quotes is one of it; brackets have no such escape.
          if (closer !== ']' && sql[j + 1] === closer) {
            text += closer;
            j += 2;
            continue;
          }
          break;
        }
        text += sql[j];
        j += 1;
      }
      out.push({ kind: 'name', text });
      i = j + 1;
    } else if (/[A-Za-z_\u0080-\uffff$0-9]/.test(c)) {
      let j = i + 1;
      while (j < n && /[A-Za-z_\u0080-\uffff$0-9]/.test(sql[j])) j += 1;
      out.push({ kind: 'word', text: sql.slice(i, j) });
      i = j;
    } else {
      out.push({ kind: 'other', text: c });
      i += 1;
    }
  }
  return out;
}

/** The words that begin a constraint on the whole table, where a column's name would stand. None of them can be a column's name unquoted. */
const TABLE_CONSTRAINT = new Set(['constraint', 'primary', 'unique', 'check', 'foreign']);

/** A column as a table's definition names it. `computed` for one made from an expression: `stored` when each row holds its value, `virtual` when no row does. */
export interface DefinedColumn {
  name: string;
  computed?: 'virtual' | 'stored';
}

/** What a table's definition says: the name it gives the table, its columns in the order listed, and whether the table keeps its rows without row ids. */
export type TableColumns = { name: string; columns: DefinedColumn[]; withoutRowid: boolean } | { problem: 'virtual' | 'unreadable' };

const isWord = (t: Token | undefined, text: string): boolean => t !== undefined && t.kind === 'word' && foldName(t.text) === text;
/** A name: one in quotes, or a word that begins as a name does (a letter, an underscore or a character past ASCII). */
const isName = (t: Token | undefined): t is { kind: 'word' | 'name'; text: string } => t !== undefined && (t.kind === 'name' || (t.kind === 'word' && /^[A-Za-z_\u0080-\uffff]/.test(t.text)));

/** What follows the closing bracket of a table's columns: nothing, or WITHOUT ROWID and STRICT with a comma between. Undefined for anything else. */
function tableOptions(rest: Token[]): { withoutRowid: boolean } | undefined {
  let withoutRowid = false;
  if (rest.length === 0) return { withoutRowid };
  for (let i = 0; ; i++) {
    if (isWord(rest[i], 'without') && isWord(rest[i + 1], 'rowid')) {
      withoutRowid = true;
      i += 2;
    } else if (isWord(rest[i], 'strict')) {
      i += 1;
    } else {
      return undefined;
    }
    if (i === rest.length) return { withoutRowid };
    if (rest[i].kind !== 'comma') return undefined;
  }
}

/**
 * What a `CREATE TABLE` statement gives a table, read from the statement's
 * text as a string: its name, its columns in the order listed, and whether it
 * keeps row ids. `virtual` for a virtual table, which stores no rows of its
 * own; `unreadable` for text that is not the definition SQLite writes for a
 * table: CREATE TABLE, one name, the bracketed list, and nothing after it but
 * WITHOUT ROWID and STRICT.
 */
export function columnsOfCreateTable(sql: string): TableColumns {
  const all = tokens(sql);
  if (all === undefined) return { problem: 'unreadable' };
  const word = isWord;
  if (!word(all[0], 'create')) return { problem: 'unreadable' };
  if (word(all[1], 'virtual')) return { problem: 'virtual' };
  // SQLite writes every table's definition from these two words on, whatever the statement that made it began with: then the table's own name, with no schema before it, and the list.
  if (!word(all[1], 'table')) return { problem: 'unreadable' };
  const named = all[2];
  const open = 3;
  if (!isName(named) || all[open]?.kind !== 'open') return { problem: 'unreadable' };
  const columns: DefinedColumn[] = [];
  let depth = 1;
  let first = true;
  let constraints = false;
  let current: DefinedColumn | undefined;
  for (let i = open + 1; i < all.length; i++) {
    const t = all[i];
    if (t.kind === 'open') {
      if (depth === 1 && first) return { problem: 'unreadable' };
      depth += 1;
    } else if (t.kind === 'close') {
      depth -= 1;
      if (depth === 0) {
        const options = columns.length > 0 && !first ? tableOptions(all.slice(i + 1)) : undefined;
        return options === undefined ? { problem: 'unreadable' } : { name: named.text, columns, withoutRowid: options.withoutRowid };
      }
    } else if (depth === 1 && t.kind === 'comma') {
      if (first) return { problem: 'unreadable' };
      first = true;
    } else if (depth === 1 && first) {
      first = false;
      if (t.kind === 'word' && TABLE_CONSTRAINT.has(foldName(t.text))) {
        constraints = true;
      } else if (constraints || !isName(t)) {
        // A column after a table constraint, or a definition that begins with neither a name nor a constraint.
        return { problem: 'unreadable' };
      } else {
        current = { name: t.text };
        columns.push(current);
        if (columns.length > MAX_COLUMNS) return { problem: 'unreadable' };
      }
    } else if (depth === 1 && !constraints && current !== undefined && word(t, 'as') && all[i + 1]?.kind === 'open') {
      /*
       * `AS (expression)`, after `GENERATED ALWAYS` or without it: a computed column. Nothing else in a column's definition has AS
       * outside brackets. The word after the expression says whether a row keeps the value: STORED, or VIRTUAL, which is also what
       * no word means.
       */
      let nested = 0;
      let j = i + 1;
      for (; j < all.length; j++) {
        if (all[j].kind === 'open') nested += 1;
        else if (all[j].kind === 'close' && --nested === 0) break;
      }
      current.computed = word(all[j + 1], 'stored') ? 'stored' : 'virtual';
    }
  }
  return { problem: 'unreadable' };
}
