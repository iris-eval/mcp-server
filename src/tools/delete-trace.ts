/*
 * delete_trace MCP tool — remove a single trace by id.
 *
 * Destructive. Scoped to tenant — an agent cannot delete a trace
 * belonging to another tenant (cross-tenant deletes look like
 * "id not found").
 *
 * Cascades to spans via FK ON DELETE CASCADE. eval_results for the
 * trace have their trace_id set to NULL (score history survives
 * even after the underlying trace is gone).
 */
import { z } from 'zod';
import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import type { IStorageAdapter } from '../types/query.js';
import { LOCAL_TENANT } from '../types/tenant.js';
import { strictInput } from './strict-input.js';
import { describeTool, ERROR_ENVELOPE_SENTENCE } from './describe.js';
import { ALL_TOOLS_ON, type ToolIsOn } from './tool-switch.js';
import { advertisedOutput } from './advertise.js';
import { guarded, respond } from './respond.js';
import { appendAuditEntry, appendNotMade, causeCodeSaid, ChangeNotMadeError } from '../custom-rule-store.js';
import { said } from '../eval/text/sentence.js';
import { traceIsStored } from './trace-link.js';

const inputSchema = {
  trace_id: z
    .string()
    .regex(/^[a-f0-9]{32}$/)
    .describe('Trace id to delete (32-hex lowercase; obtained from log_trace response or get_traces)'),
};

export const deleteTraceOutputSchema = z.looseObject({
  deleted: z.boolean().describe('true when a trace row was removed; false when no trace with that id existed for this tenant'),
  trace_id: z.string().describe('the id that was asked for'),
});

export function registerDeleteTraceTool(
  server: McpServer,
  storage: IStorageAdapter,
  /** The rule store's audit log, so a deletion lands where iris://audit and the Audit page read. */
  auditPath?: string,
  /** Which tools this server registers, so the siblings name delete_rule where it is registered and not elsewhere (tool-switch.ts). */
  on: ToolIsOn = ALL_TOOLS_ON,
): void {
  server.registerTool(
    'delete_trace',
    {
      title: 'Delete Trace',
      description: describeTool({
        summary:
          'Remove one stored trace by id; its spans go with it, and every evaluation linked to it keeps its verdict and loses its text.',
        does:
          'Linked evaluations keep their verdicts and scores; their text is erased and erased_at is stamped. deleted is false when no trace has that id. Every deletion is audited at iris://audit.',
        whenNot:
          'To expire data in bulk (retention.days). To change a trace: traces are immutable.',
        returns: deleteTraceOutputSchema,
        errors:
          'IRIS_STORAGE_ERROR. A malformed trace_id is refused. ' + ERROR_ENVELOPE_SENTENCE,
        siblings: {
          log_trace: 'store a trace',
          get_traces: 'find the trace to delete',
          delete_rule: 'the equivalent for custom rules',
        },
        on,
      }),
      inputSchema: strictInput(inputSchema),
      outputSchema: advertisedOutput(deleteTraceOutputSchema),
      annotations: {
        readOnlyHint: false,
        destructiveHint: true,
        idempotentHint: false,
        openWorldHint: false,
      },
    },
    guarded(async (args) => {
      /*
       * Recorded before it is done, and only for a trace that exists: a
       * deletion that cannot be recorded is refused (AuditWriteError), so
       * the evidence against an agent cannot be removed without a line
       * saying it was. The entry used to be written afterwards, best effort.
       * Where another process held the audit log's lock throughout, it is
       * refused as one to send again (AuditLogLockedError), with no entry
       * and the trace kept.
       */
      if (!(await traceIsStored(storage, LOCAL_TENANT, args.trace_id))) {
        return respond(deleteTraceOutputSchema, { deleted: false, trace_id: args.trace_id });
      }
      const entry = { ts: new Date().toISOString(), tenantId: LOCAL_TENANT, action: 'trace.delete' as const, user: 'local', traceId: args.trace_id };
      appendAuditEntry(entry, auditPath);
      /*
       * A deletion the store did not make is recorded as not made, in a
       * second entry naming the first. The deletion is one transaction, so
       * where the call throws, the trace is read again: a store that threw
       * after it committed (emptying its log) has deleted it, and one that
       * cannot be read says neither, so its entry is left as it is.
       */
      let deleted: boolean;
      try {
        deleted = await storage.deleteTrace(LOCAL_TENANT, args.trace_id);
      } catch (err) {
        if ((await traceIsStored(storage, LOCAL_TENANT, args.trace_id).catch(() => undefined)) !== true) throw err;
        const reason = said`the trace could not be deleted from the store (${causeCodeSaid(err)})`;
        throw new ChangeNotMadeError(reason, 'the trace store', err, appendNotMade([entry], reason, auditPath));
      }
      if (!deleted) {
        const reason = said`no trace had this id when it was deleted: another call deleted it first`;
        const outcomeError = appendNotMade([entry], reason, auditPath);
        if (outcomeError !== undefined) throw new ChangeNotMadeError(reason, 'the trace store', new Error(reason), outcomeError);
      }
      return respond(deleteTraceOutputSchema, { deleted, trace_id: args.trace_id });
    }),
  );
}
