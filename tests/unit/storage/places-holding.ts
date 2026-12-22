/*
 * Where the bytes of a word are in a SQLite database file, read from the
 * file itself, so it says where they are and not what a connection
 * believes (#758). The erasure tests name with it where a deleted word was
 * left.
 */
import { existsSync, readFileSync } from 'node:fs';

export interface Place {
  page: number;
  /** The first byte of the page's b-tree header: 2, 5, 10 or 13 on a b-tree page. */
  type: number;
  /** Whether the file's free list names the page. */
  free: boolean;
  /**
   * On a b-tree page in use, where in it the word is: in a cell, in a
   * freeblock, or in the unused space between the cell pointers and the
   * cells, where a row the b-tree moved to another page can leave its old
   * copy.
   */
  at?: 'cell' | 'freeblock' | 'unused space';
}

/** Each place in `file` that holds `word`, one entry per page and place, at most `max` of them. */
export function placesHolding(file: string, word: string, max = 8): Place[] {
  if (!existsSync(file)) return [];
  const buf = readFileSync(file);
  if (buf.length < 100) return [];
  const raw = buf.readUInt16BE(16);
  const pageSize = raw === 1 ? 65536 : raw;
  const free = new Set<number>();
  // The free list: trunk pages from the header (offset 32), each naming the next trunk and its leaves.
  for (let trunk = buf.readUInt32BE(32), seen = 0; trunk !== 0 && seen < 100_000; seen++) {
    free.add(trunk);
    const base = (trunk - 1) * pageSize;
    if (base + 8 > buf.length) break;
    const leaves = buf.readUInt32BE(base + 4);
    for (let i = 0; i < leaves && base + 12 + 4 * i <= buf.length; i++) free.add(buf.readUInt32BE(base + 8 + 4 * i));
    trunk = buf.readUInt32BE(base);
  }
  const out: Place[] = [];
  const needle = Buffer.from(word);
  for (let at = buf.indexOf(needle); at !== -1 && out.length < max; at = buf.indexOf(needle, at + 1)) {
    const page = Math.floor(at / pageSize) + 1;
    const base = (page - 1) * pageSize;
    const header = base + (page === 1 ? 100 : 0);
    const type = buf[header];
    const entry: Place = { page, type, free: free.has(page) };
    if ([2, 5, 10, 13].includes(type) && !entry.free) {
      const offset = at - base;
      const pointersEnd = header - base + (type === 2 || type === 5 ? 12 : 8) + 2 * buf.readUInt16BE(header + 3);
      const cellsStart = buf.readUInt16BE(header + 5) || 65536;
      let inFreeblock = false;
      for (let fb = buf.readUInt16BE(header + 1), n = 0; fb !== 0 && n < 1000; fb = buf.readUInt16BE(base + fb), n++) if (offset >= fb && offset < fb + buf.readUInt16BE(base + fb + 2)) inFreeblock = true;
      entry.at = offset >= pointersEnd && offset < cellsStart ? 'unused space' : inFreeblock ? 'freeblock' : 'cell';
    }
    if (out.some((p) => p.page === entry.page && p.at === entry.at)) continue;
    out.push(entry);
  }
  return out;
}

/**
 * The places that hold `word` other than the unused space of a page in
 * use: a cell, a freeblock, a free page, a page that is not a b-tree page.
 * What a delete must leave none of; a copy in a page's unused space is
 * what the rewrite of the file removes.
 */
export function heldOutsideUnusedSpace(file: string, word: string): Place[] {
  return placesHolding(file, word, Number.POSITIVE_INFINITY).filter((p) => p.at !== 'unused space');
}
