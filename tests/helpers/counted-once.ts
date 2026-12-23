/*
 * The same store, had each verdict in it been scored once with all its time.
 *
 * A verdict finished in steps is stored once for each (eval/unfinished.ts), and
 * is counted once, at the date of the first (storage/finished-verdicts.ts).
 * `scoredOnce` makes the store that has only the last of each, at that date,
 * told from what the verdicts say of themselves; and `countsOf` asks a store
 * for every number there is that counts, groups or averages verdicts. The two
 * stores answer alike.
 */
import { deriveMoment, historyBefore } from '../../src/eval/decision-moment.js';
import { traceEncoder } from '../../src/export/format.js';
import { SqliteAdapter } from '../../src/storage/sqlite-adapter.js';
import type { Provenance } from '../../src/types/eval.js';
import type { TraceRecord } from '../../src/types/query.js';
import type { TenantId } from '../../src/types/tenant.js';

const recordsOf = async (storage: SqliteAdapter, tenant: TenantId): Promise<TraceRecord[]> => {
  const records: TraceRecord[] = [];
  // Every trace these stores hold is read back: none is held back as nested too deep (storage/stored-depth.ts).
  for await (const batch of storage.exportTraces(tenant, {})) for (const row of batch) if ('trace' in row) records.push(row);
  return records;
};

type Row = Record<string, unknown> & { id: string; provenance: string | null };
type Raw = { prepare: (sql: string) => { all: (...params: unknown[]) => unknown[]; run: (...params: unknown[]) => unknown } };
const rawOf = (storage: SqliteAdapter): Raw => (storage as unknown as { db: Raw }).db;

export async function scoredOnce(storage: SqliteAdapter, tenant: TenantId): Promise<SqliteAdapter> {
  const once = new SqliteAdapter(':memory:');
  await once.initialize();
  for (const { trace, spans } of await recordsOf(storage, tenant)) {
    await once.insertTrace(tenant, trace);
    for (const span of spans) await once.insertSpan(tenant, span);
  }
  const stored = rawOf(storage).prepare('SELECT * FROM eval_results WHERE tenant_id = ? ORDER BY rowid').all(tenant) as Row[];
  const said = new Map(stored.map((row) => [row.id, row.provenance === null ? undefined : (JSON.parse(row.provenance) as Provenance)]));
  const finished = new Set([...said.values()].flatMap((by) => (by?.finishes === undefined ? [] : [by.supersedes])));
  for (const row of stored) {
    if (finished.has(row.id)) continue;
    const { finishes, ...by } = said.get(row.id) ?? {};
    const as: Row = finishes === undefined ? row : { ...row, created_at: finishes.createdAt, provenance: JSON.stringify({ ...by, supersedes: undefined }) };
    const columns = Object.keys(as);
    rawOf(once).prepare(`INSERT INTO eval_results (${columns.join(', ')}) VALUES (${columns.map(() => '?').join(', ')})`).run(...Object.values(as));
  }
  return once;
}

const PERIODS = ['24h', '7d', '14d', '30d', 'all'] as const;
const sorted = <T>(rows: T[]): string[] => rows.map((r) => JSON.stringify(r)).sort();
const ago = (days: number): string => new Date(Date.now() - days * 86_400_000).toISOString();

/** Every number a store has that counts verdicts. Of rows that share a date, or a pass rate, no reader says which comes first. */
export async function countsOf(storage: SqliteAdapter, tenant: TenantId): Promise<Record<string, unknown>> {
  const records = await recordsOf(storage, tenant);
  const traces = records.map((record) => record.trace);
  const [agents, runs] = [traces.map((t) => t.agent_name), traces.map((t) => t.run_id)].map((of) => [...new Set(of)].filter((name) => name !== undefined && name !== null).sort() as string[]) as [string[], string[]];
  const counts: Record<string, unknown> = {};
  for (const hours of [24, 24 * 7, 24 * 365]) counts[`summary, ${hours} hours`] = await storage.getDashboardSummary(tenant, hours);
  for (const period of PERIODS) {
    counts[`stats, ${period}`] = await storage.getEvalStats(tenant, period);
    counts[`trend, ${period}`] = await storage.getEvalStatsTrend(tenant, period);
    counts[`trend by run, ${period}`] = await storage.getEvalStatsTrend(tenant, period, 'run');
    counts[`rules, ${period}`] = sorted(await storage.getEvalStatsRules(tenant, period));
    counts[`failures, ${period}`] = sorted(await storage.getEvalStatsFailures(tenant, period, 10_000));
  }
  for (const [days, end] of [[7, 0], [14, 7], [365, 0]] as const) {
    for (const run of [undefined, ...runs]) {
      const { evaluated, passed, notChecked } = await storage.getDriftWindow(tenant, ago(days), end === 0 ? null : ago(end), run);
      counts[`drift, ${days} days ago to ${end}, ${run ?? 'every run'}`] = { evaluated, passed, notChecked };
    }
  }
  counts['fire rates'] = await storage.ruleFireStats(tenant, 2_000);
  counts.issues = sorted(
    (await storage.listIssues(tenant, 2_000)).map(({ exampleEvalIds, exampleTraceIds, agents: names, ...issue }) => ({ ...issue, agents: names.slice().sort(), examples: issue.count > 5 ? exampleEvalIds.length : [exampleEvalIds.slice().sort(), exampleTraceIds.slice().sort()] })),
  );
  for (const agent of agents) counts[`failure log of ${agent}`] = sorted(await storage.getAgentFailureLog(tenant, agent));
  // What the dashboard says of each trace, in its lists and in its inbox: one verdict, one score, so many evaluations, and why it is worth a look.
  const [evals, logs] = [await storage.getEvalsByTraceIds(tenant, traces.map((t) => t.trace_id)), new Map(await Promise.all(agents.map(async (agent) => [agent, await storage.getAgentFailureLog(tenant, agent)] as const)))];
  counts.moments = sorted(
    traces.map((trace) => {
      const { verdict, overallScore, evalCount, ruleSnapshot, significance } = deriveMoment(trace, evals.get(trace.trace_id) ?? [], historyBefore(logs.get(trace.agent_name)!, trace.trace_id, trace.timestamp));
      return { verdict, overallScore, evalCount, ruleSnapshot, kind: significance.kind };
    }),
  );
  counts['the exported traces'] = records.map((record) => traceEncoder('csv').batch([record])).sort();
  const { results, total } = await storage.countedEvalResults(tenant, null, 10_000);
  counts['the evaluations a view counts over'] = [total, results.map((r) => r.id).sort()];
  return counts;
}

/** Those of them that name no verdict and no date: the same of two stores that hold the same answers, scored at other times. */
export function numbersOf(counts: Record<string, unknown>): Record<string, unknown> {
  const numbers: Record<string, unknown> = {};
  for (const [what, said] of Object.entries(counts)) {
    if (/^(stats|rules|fire rates|drift|moments)/.test(what)) numbers[what] = said;
    else if (what.startsWith('summary')) {
      const { eval_pass_rate, eval_not_checked } = said as { eval_pass_rate: number; eval_not_checked: number };
      numbers[what] = { eval_pass_rate, eval_not_checked };
    } else if (what.startsWith('trend')) numbers[what] = (said as Array<{ evalCount: number; passed: number; notChecked: number }>).reduce(([n, passed, not], b) => [n! + b.evalCount, passed! + b.passed, not! + b.notChecked], [0, 0, 0]);
    else if (what.startsWith('issues')) numbers[what] = (said as string[]).map((row) => JSON.parse(row) as { ruleName: string; signature: string; count: number }).map((g) => `${g.ruleName}: ${g.signature}: ${g.count}`).sort();
    else if (what.startsWith('failures') || what.startsWith('failure log')) numbers[what] = (said as string[]).length;
    else if (what.startsWith('the evaluations')) numbers[what] = (said as [number])[0];
  }
  return numbers;
}
