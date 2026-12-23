/*
 * A verdict finished in steps is counted once.
 *
 * A verdict left with checks undone for want of time is finished by a later
 * one on the same trace, in the same run, one for each step it takes
 * (eval/unfinished.ts). No row is changed by that: the steps stay, and a
 * trace's or a run's history shows them. But they are one verdict. So whatever
 * counts, groups or averages verdicts reads the last of them only, at the date
 * of the first, and its numbers are those of the same run scored once with all
 * the time it needed, however many steps it took and whenever they were made.
 * A verdict scored again for any other reason is another one, and counts.
 *
 * What a verdict finished is said in its provenance, and that is stored after a
 * row's rule results: to read it costs a page or more of the file for each
 * row, as much as the count that would ask for it. So those that finished one
 * are looked for by their ids, which say that they did and have an index
 * (utils/ids.ts), once in the rows there are and then in those added since,
 * and what each finished is kept here. A store with none in the period read,
 * which is most, is asked the statement it always was.
 *
 * The same rule for evaluations already read is eachOnce() in eval/of-record.ts.
 */
import type { Provenance } from '../types/eval.js';
import type { TenantId } from '../types/tenant.js';
import { STEP_ID } from '../utils/ids.js';
import type { Driver } from './driver.js';

/** How the provenance of a verdict that finished another says so, in the JSON it is stored as. */
export const FINISHES_AS_STORED = '"finishes":{';

/** The first of the verdicts that are one. */
type First = NonNullable<Provenance['finishes']>;

/** One of them: its row (none where it was swept), whose it is, when it was written, and the first. */
interface Step {
  r: number | null;
  tenantId: string;
  writtenAt: string;
  first: First;
}

/** How many rows are read at a time. */
const AT_ONCE = 200;

/** Verdicts to count, for a statement that calls them `e`: what to read them from, the condition on them, and what the two bind, in that order. `e.created_at` is the date each counts at. */
export interface Counted {
  from: string;
  where: string;
  params: unknown[];
}

export interface CountedOptions {
  /** The index over (tenant_id, created_at) to read by. */
  index?: 'idx_eval_results_tenant_created' | 'idx_eval_results_not_checked';
  /** A condition on the verdict's own columns, for the name it is called by. */
  only?: (e: string) => string;
  /** How many of the newest are wanted: the statement orders them by `e.created_at` and takes so many. */
  newest?: number;
}

/** The verdicts that were not checked, read from the index that holds only those. */
export const NOT_CHECKED: CountedOptions = { index: 'idx_eval_results_not_checked', only: (e) => `${e}.verdict_state = 'unknown'` };

export class FinishedVerdicts {
  /** Every verdict that is one with another, by id. */
  private readonly steps = new Map<string, Step>();
  /** The last of each, by the id of the first. */
  private readonly last = new Map<string, string>();
  /** The tenants that have any. */
  private readonly tenants = new Set<string>();
  /** The last row looked at. */
  private through: { r: number; id: string } | undefined;

  constructor(
    private readonly db: Driver,
    private readonly rest: () => Promise<void>,
  ) {}

  /**
   * Looks at the rows not looked at yet, with the event loop free between a
   * few hundred and the next. The first time that is every row there is;
   * after, those added since, by this process or another. A read waits for
   * this first, and then asks `now` or `counted`, so that a row written in
   * between is not missed.
   */
  async look(): Promise<void> {
    const looking = this.looking();
    while (looking.next().done !== true) await this.rest();
  }

  /** What is known, with every row there is now looked at: what a read asks about the verdicts it has. */
  now(): Pick<FinishedVerdicts, 'firstOf' | 'stepsOf' | 'isHistory' | 'holds'> {
    const looking = this.looking();
    while (looking.next().done !== true);
    return this;
  }

  /** The first of the verdicts this one is one with; nothing where it took no steps. */
  firstOf(evalId: string): First | undefined {
    return this.steps.get(evalId)?.first;
  }

  /** Every one of the verdicts this one is one with, itself among them. */
  stepsOf(evalId: string): string[] {
    const first = this.firstOf(evalId);
    return first === undefined ? [evalId] : [...this.steps].flatMap(([id, step]) => (step.first.evalId === first.evalId ? [id] : []));
  }

  /** Whether any verdict of the tenant was finished in steps. Where none was, each stands by its own date, as it always did, and a read is asked as it always was. */
  holds(tenantId: TenantId): boolean {
    return this.tenants.has(tenantId);
  }

  /** Whether a later one finished it: it is history, and counted nowhere. */
  isHistory(evalId: string): boolean {
    const first = this.firstOf(evalId);
    return first !== undefined && this.last.get(first.evalId) !== evalId;
  }

  /** The verdicts dated from `since`, and before `until` where that is given, each counted once. */
  counted(tenantId: TenantId, since: string, until: string | null, { index = 'idx_eval_results_tenant_created', only, newest }: CountedOptions = {}): Counted {
    this.now();
    const within = (date: string): boolean => date >= since && (until === null || date < until);
    const leftOut: number[] = [];
    const placed: Array<[number, string, string]> = [];
    for (const [id, step] of this.steps) {
      if (step.r === null || step.tenantId !== tenantId) continue;
      if (within(step.writtenAt)) leftOut.push(step.r);
      if (!this.isHistory(id) && within(step.first.createdAt)) placed.push([step.r, step.writtenAt, step.first.createdAt]);
    }
    const dates = until === null ? [since] : [since, until];
    const and = (e: string): string => (only === undefined ? '' : ` AND ${only(e)}`);
    const dated = (e: string): string => `${e}.tenant_id = ? AND ${e}.created_at >= ?${until === null ? '' : ` AND ${e}.created_at < ?`}${and(e)}`;
    if (leftOut.length === 0 && placed.length === 0) return { from: `eval_results e INDEXED BY ${index}`, where: dated('e'), params: [tenantId, ...dates] };
    /*
     * The ones that took no steps as above, and the last of each that did,
     * found by its row and its own date in the same index, so that no row is
     * opened for it where the index is enough. Of two columns of one name
     * SQLite calls the first by it: `created_at` is the place.
     */
    const others = (columns: string): string => `SELECT ${columns} FROM eval_results x INDEXED BY ${index} WHERE ${dated('x')} AND x.rowid NOT IN (SELECT value FROM json_each(?))`;
    const theirs = (columns: string): string =>
      `SELECT json_extract(f.value, '$[2]') AS created_at, ${columns} FROM json_each(?) f
        CROSS JOIN eval_results x INDEXED BY ${index} ON x.tenant_id = ? AND x.created_at = json_extract(f.value, '$[1]') AND x.rowid = json_extract(f.value, '$[0]')${and('x')}`;
    const [ofOthers, ofTheirs] = [[tenantId, ...dates, JSON.stringify(leftOut)], [JSON.stringify(placed), tenantId]];
    if (newest === undefined) return { from: `(${others('x.created_at AS created_at, x.*')} UNION ALL ${theirs('x.*')}) e`, where: 'TRUE', params: [...ofOthers, ...ofTheirs] };
    // The newest by the index alone, and only those opened: a row is several pages.
    const chosen = `SELECT created_at, r FROM (SELECT * FROM (${others('x.created_at AS created_at, x.rowid AS r')} ORDER BY x.created_at DESC LIMIT ?) UNION ALL ${theirs('x.rowid AS r')}) ORDER BY created_at DESC LIMIT ?`;
    return { from: `(SELECT k.created_at AS created_at, x.* FROM (${chosen}) k CROSS JOIN eval_results x ON x.rowid = k.r) e`, where: 'TRUE', params: [...ofOthers, newest, ...ofTheirs, newest] };
  }

  private *looking(): Generator<void> {
    const last = this.db.prepare('SELECT rowid AS r, id FROM eval_results WHERE rowid = (SELECT MAX(rowid) FROM eval_results)').get() as { r: number; id: string } | undefined;
    const was = this.through;
    if (last === undefined || (was !== undefined && last.r === was.r && last.id === was.id)) return;
    // The row is another where rows were deleted from the end, or renumbered by a purge's VACUUM: then all are looked at again.
    const held = was !== undefined && (this.db.prepare('SELECT id FROM eval_results WHERE rowid = ?').get(was.r) as { id: string } | undefined)?.id === was.id;
    /*
     * From the first id that begins so to the first that would begin with the
     * character after: of every row there is by the index over the ids, which
     * opens none of them, and of those added since by their row numbers. Left
     * to choose, SQLite reads the whole table for the first.
     */
    const rows = this.db
      .prepare(`SELECT rowid AS r FROM eval_results ${held ? 'NOT INDEXED' : 'INDEXED BY sqlite_autoindex_eval_results_1'} WHERE id >= ? AND id < ? AND rowid > ? AND rowid <= ? ORDER BY rowid`)
      .all(STEP_ID, STEP_ID.slice(0, -1) + String.fromCharCode(STEP_ID.charCodeAt(STEP_ID.length - 1) + 1), held ? was.r : 0, last.r) as Array<{ r: number }>;
    const found: Array<{ r: number; id: string; tenant: string; writtenAt: string; provenance: string; first: number | null }> = [];
    for (let i = 0; i < rows.length; i += AT_ONCE) {
      if (i > 0) yield;
      found.push(
        ...(this.db
          .prepare(
            `SELECT rowid AS r, id, tenant_id AS tenant, created_at AS writtenAt, provenance,
                    (SELECT f.rowid FROM eval_results f WHERE f.id = json_extract(e.provenance, '$.finishes.evalId')) AS first
               FROM eval_results e WHERE rowid IN (SELECT value FROM json_each(?)) AND instr(provenance, '${FINISHES_AS_STORED}') > 0 ORDER BY rowid`,
          )
          .all(JSON.stringify(rows.slice(i, i + AT_ONCE).map(({ r }) => Number(r)))) as typeof found),
      );
    }
    // Another look ended while this one rested: what it found stands.
    if (this.through !== was) return;
    if (!held) {
      this.steps.clear();
      this.tenants.clear();
      this.last.clear();
    }
    for (const { r, id, tenant: tenantId, writtenAt, provenance, first: firstRow } of found) {
      const first = (JSON.parse(provenance) as Provenance).finishes!;
      this.steps.set(first.evalId, { r: firstRow, tenantId, writtenAt: first.createdAt, first });
      this.steps.set(id, { r, tenantId, writtenAt, first });
      this.tenants.add(tenantId);
      // Each is written after the one it finishes and only while that one stands (sqlite-adapter.ts, insertEvalResultAfter), so the last row is the last step.
      this.last.set(first.evalId, id);
    }
    this.through = last;
  }
}
