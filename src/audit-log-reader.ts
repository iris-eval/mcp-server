/*
 * audit-log-reader — read + parse ~/.iris/audit.log (JSONL append-only).
 *
 * The file is written by custom-rule-store.ts (rule.deploy / rule.delete /
 * rule.toggle / rule.update). This reader hydrates entries for the
 * dashboard's GET /api/v1/audit endpoint.
 *
 * Performance: the audit log can grow over time. We read the whole file,
 * parse line-by-line, and return only the latest N entries (newest first).
 * For audit volumes < 10k entries this is comfortably sub-50ms; v0.5 will
 * tail-read or paginate via byte offsets if it ever matters.
 */
import { readFileSync, existsSync } from 'node:fs';
import { join } from 'node:path';
import { irisHome } from './utils/iris-home.js';
import { z } from 'zod';
import type { AuditLogEntry } from './types/custom-rule.js';
import { NOT_MADE } from './audit-outcome.js';

const AUDIT_ACTIONS = ['rule.deploy', 'rule.delete', 'rule.toggle', 'rule.update', 'trace.delete'] as const;

const EntrySchema = z.object({
  ts: z.string(),
  /*
   * tenantId added in v0.4.0. Optional for backward compatibility:
   * entries written by v0.3.x don't have it; readers MUST treat them
   * as 'local' (single-tenant OSS assumption). A hosted, multi-tenant
   * deployment would need to enforce the tenant on write.
   */
  tenantId: z.string().optional(),
  action: z.enum(AUDIT_ACTIONS),
  user: z.string(),
  ruleId: z.string().optional(),
  traceId: z.string().optional(),
  ruleName: z.string().optional(),
  details: z.record(z.string(), z.unknown()).optional(),
});

export interface AuditQueryFilter {
  action?: typeof AUDIT_ACTIONS[number];
  /** ISO timestamp; only entries at or after. */
  since?: string;
  /** Optional substring match against ruleId or ruleName. */
  search?: string;
}

/*
 * Note: the result deliberately does NOT echo the audit log's absolute
 * path. It embeds the OS username (install-path disclosure, CWE-209 —
 * same class as PR #286) and the dashboard never needed the value; the
 * UI states the canonical ~/.iris/audit.log location instead.
 */
export interface AuditQueryResult {
  entries: AuditLogEntry[];
  total: number;
  limit: number;
  offset: number;
}

function defaultAuditPath(): string {
  return join(irisHome(), 'audit.log');
}

export function readAuditLog(opts?: {
  filePath?: string;
  filter?: AuditQueryFilter;
  limit?: number;
  offset?: number;
}): AuditQueryResult {
  const filePath = opts?.filePath ?? defaultAuditPath();
  const limit = Math.min(Math.max(opts?.limit ?? 100, 1), 1000);
  const offset = Math.max(opts?.offset ?? 0, 0);

  if (!existsSync(filePath)) {
    return { entries: [], total: 0, limit, offset };
  }

  let raw: string;
  try {
    raw = readFileSync(filePath, 'utf-8');
  } catch {
    return { entries: [], total: 0, limit, offset };
  }

  // Parse line-by-line, drop malformed rows silently. The audit log is
  // append-only so a partially-flushed last line is the only realistic
  // source of malformation and we shouldn't fail the whole query for it.
  const all: AuditLogEntry[] = [];
  /*
   * A change recorded and then not made has a second entry of the same
   * action saying so (custom-rule-store.ts, appendNotMade), naming the first
   * by its ts. It is read into the first, as `notMade`, so the change is
   * listed once with what came of it. One whose first entry is not in the
   * file is listed on its own.
   */
  const open = new Map<string, AuditLogEntry[]>();
  const keyOf = (entry: AuditLogEntry, ts: string): string => JSON.stringify([entry.tenantId ?? 'local', entry.action, entry.ruleId ?? null, entry.traceId ?? null, ts]);
  /*
   * Every append ends its last line, and a change is made only once its
   * entries are written. A last line with no newline is an append that did
   * not finish, or one still being written: its change was not made, or
   * not yet, so it is not listed, though it may hold a whole entry.
   */
  const lines = raw.split(/\r?\n/);
  lines.pop();
  for (const line of lines) {
    if (!line.trim()) continue;
    let parsed: ReturnType<typeof EntrySchema.safeParse>;
    try {
      parsed = EntrySchema.safeParse(JSON.parse(line));
    } catch {
      continue; // Skip malformed line
    }
    if (!parsed.success) continue;
    const entry: AuditLogEntry = parsed.data;
    const outcome = entry.details?.outcome;
    const of = entry.details?.of;
    if (outcome === NOT_MADE && typeof of === 'string') {
      const first = open.get(keyOf(entry, of))?.shift();
      if (first !== undefined) {
        const reason = entry.details?.reason;
        first.notMade = { ts: entry.ts, reason: typeof reason === 'string' ? reason : 'not given' };
        continue;
      }
    } else {
      const key = keyOf(entry, entry.ts);
      open.set(key, [...(open.get(key) ?? []), entry]);
    }
    all.push(entry);
  }

  // Filter
  const filter = opts?.filter ?? {};
  const filtered = all.filter((entry) => {
    if (filter.action && entry.action !== filter.action) return false;
    if (filter.since && entry.ts < filter.since) return false;
    if (filter.search) {
      const needle = filter.search.toLowerCase();
      const matchId = (entry.ruleId ?? entry.traceId ?? '').toLowerCase().includes(needle);
      const matchName = entry.ruleName?.toLowerCase().includes(needle) ?? false;
      if (!matchId && !matchName) return false;
    }
    return true;
  });

  // Sort newest first by ts
  filtered.sort((a, b) => b.ts.localeCompare(a.ts));

  const total = filtered.length;
  const entries = filtered.slice(offset, offset + limit);

  return { entries, total, limit, offset };
}
