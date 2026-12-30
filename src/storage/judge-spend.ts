/*
 * The relevance judge's spend ledger on SQLite (migration 017).
 *
 * Each operation is ONE statement, so it is atomic on its own: the
 * reservation adds the call's worst case only if the day's total stays
 * within the budget, in the same UPDATE that checks it. Two processes on
 * one database (a server and a hook-driven CLI ingest) therefore cannot
 * both be admitted into the last dollar — SQLite's write lock serialises
 * the two UPDATEs, and the second sees the first's total.
 *
 * The self-test reads a day's row through this class over its own
 * connection, so the SQL lives here once.
 *
 * The count belongs to the database it is kept in, and to no file. It
 * decides whether a judge call may spend, so a restore does not take it
 * from a backup: the backup's rows of this table are not read
 * (restore-rows.ts), and the count the database had is copied into the
 * store a restore writes in its place (carryJudgeSpend, at the end here).
 * So a day's budget holds across a restore, and a backup that came from
 * someone else changes nothing about what the judge may spend. Where the
 * database's count cannot be copied, the restore says so and the restored
 * database counts from zero.
 */
import { openDriver, type Driver, type OpenOptions } from './driver.js';
import { up as createJudgeSpendTable } from './migrations/017-relevance-judge-spend.js';
import type { DaySpend, JudgeSpendLedger } from '../eval/llm-judge/budget.js';
import { TenantContextRequiredError, type TenantId } from '../types/tenant.js';

/** The table the count is kept in (migration 017). */
export const JUDGE_SPEND_TABLE = 'relevance_judge_spend';

/** Its columns, as migration 017 creates them. A migration that changes the table changes this list with it (backup-restore.test.ts holds the two together). */
export const JUDGE_SPEND_COLUMNS = ['tenant_id', 'day', 'spent_micro_usd', 'calls', 'refused'] as const;

/** The same default-deny every storage method applies: an empty tenant is an error, never "every tenant". */
function assertTenant(tenantId: TenantId): void {
  if (typeof tenantId !== 'string' || tenantId.length === 0) throw new TenantContextRequiredError('relevance judge spend');
}

export class SqliteJudgeSpendLedger implements JudgeSpendLedger {
  constructor(private readonly db: Driver) {}

  reserve(tenantId: TenantId, day: string, microUsd: number, limitMicroUsd: number): boolean {
    assertTenant(tenantId);
    this.db.prepare('INSERT OR IGNORE INTO relevance_judge_spend (tenant_id, day) VALUES (?, ?)').run(tenantId, day);
    const admitted = this.db
      .prepare('UPDATE relevance_judge_spend SET spent_micro_usd = spent_micro_usd + ? WHERE tenant_id = ? AND day = ? AND spent_micro_usd + ? <= ?')
      .run(microUsd, tenantId, day, microUsd, limitMicroUsd);
    if (Number(admitted.changes) > 0) return true;
    this.db.prepare('UPDATE relevance_judge_spend SET refused = refused + 1 WHERE tenant_id = ? AND day = ?').run(tenantId, day);
    return false;
  }

  settle(tenantId: TenantId, day: string, deltaMicroUsd: number, called: boolean): void {
    assertTenant(tenantId);
    this.db
      .prepare('UPDATE relevance_judge_spend SET spent_micro_usd = MAX(0, spent_micro_usd + ?), calls = calls + ? WHERE tenant_id = ? AND day = ?')
      .run(deltaMicroUsd, called ? 1 : 0, tenantId, day);
  }

  read(tenantId: TenantId, day: string): DaySpend {
    assertTenant(tenantId);
    const row = this.db
      .prepare('SELECT spent_micro_usd, calls, refused FROM relevance_judge_spend WHERE tenant_id = ? AND day = ?')
      .get(tenantId, day) as { spent_micro_usd: number | bigint; calls: number | bigint; refused: number | bigint } | undefined;
    if (!row) return { spentMicroUsd: 0, calls: 0, refused: 0 };
    return { spentMicroUsd: Number(row.spent_micro_usd), calls: Number(row.calls), refused: Number(row.refused) };
  }
}

/** The name the store has on the connection that copies the count into it. */
const COPY = 'iris_restore_copy';

/** What carryJudgeSpend did. */
export interface JudgeSpendCarried {
  /** The rows of the count now in the store: every row the database held, or none. */
  rows: number;
  /** Set where the database held a count and it could not be copied: what SQLite said. The store's count is then empty. */
  error?: string;
}

/**
 * Copy the count a database holds into the store a restore is about to
 * write in its place (storage/restore.ts).
 *
 * `from` is the connection that holds the database. `copyPath` is the
 * store: one this build made, whose count is empty, and which nothing is
 * reading or writing while this runs.
 *
 * SQLite copies the rows itself, in one statement, which happens whole or
 * not at all: each value is stored as the database stored it, under the row
 * id it had, and none passes through JavaScript, which rounds an integer
 * past 2^53. A store whose tables are from before migration 017 is given
 * the table first, as that migration creates it, so a count is not lost to
 * an older backup: the migration creates the table only where there is
 * none, so the start that applies it keeps the rows, and a release from
 * before the judge never reads the table (the migration's compat floor).
 *
 * A count that cannot be copied (the database's table is not the table Iris
 * creates) does not stop a restore: `error` is what SQLite said, and the
 * store's count is empty. A database SQLite cannot read stops one a step
 * later, where the copy of what it replaces is written, and the refusal
 * there names the way through (restore.ts).
 */
export function carryJudgeSpend(from: Driver, copyPath: string, open: Pick<OpenOptions, 'driver' | 'loadNode' | 'loadNative' | 'allowFallback'> = {}): JudgeSpendCarried {
  const columns = JUDGE_SPEND_COLUMNS.join(', ');
  let attached = false;
  let carried: JudgeSpendCarried;
  try {
    // SQLite's own answer to whether the database has the table, and then whether the table holds a row. Neither: there is no count to keep.
    if ((from.prepare(`PRAGMA main.table_info(${JUDGE_SPEND_TABLE})`).all() as unknown[]).length === 0) return { rows: 0 };
    if (from.prepare(`SELECT 1 FROM main.${JUDGE_SPEND_TABLE} LIMIT 1`).get() === undefined) return { rows: 0 };
    const copy = openDriver(copyPath, { fileMustExist: true, ...open });
    try {
      // As the store was built (restore-rows.ts): it is nobody's until it has been checked.
      copy.exec('PRAGMA journal_mode = MEMORY');
      copy.exec('PRAGMA synchronous = OFF');
      createJudgeSpendTable(copy);
    } finally {
      copy.close();
    }
    from.prepare(`ATTACH DATABASE ? AS ${COPY}`).run(copyPath);
    attached = true;
    from.exec(`PRAGMA ${COPY}.journal_mode = MEMORY`);
    from.exec(`PRAGMA ${COPY}.synchronous = OFF`);
    const copied = from.prepare(`INSERT INTO ${COPY}.${JUDGE_SPEND_TABLE} (rowid, ${columns}) SELECT rowid, ${columns} FROM main.${JUDGE_SPEND_TABLE}`).run();
    carried = { rows: Number(copied.changes) };
  } catch (err) {
    carried = { rows: 0, error: err instanceof Error ? err.message : String(err) };
  }
  // The store let go, so its own connection reads it next. A failure here is thrown: what the store holds was then not read back by anyone.
  if (attached) from.exec(`DETACH DATABASE ${COPY}`);
  return carried;
}
