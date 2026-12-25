/*
 * Structured tool errors.
 *
 * A thrown Error reaches an MCP client as one line of text with isError
 * set (the SDK flattens it), so the only thing an agent could do with
 * "Anthropic judge requires IRIS_ANTHROPIC_API_KEY" was guess. Every
 * failure a tool can produce is now a code from ONE catalogue with a
 * message, the steps that clear it, whether a retry can help, and — when
 * the failure is about one argument — the field and the valid values.
 * Tools return these (src/tools/respond.ts wraps the handler); they never
 * throw past the handler.
 *
 * The catalogue is exhaustive on purpose: tests/unit/tools/error-codes.test.ts
 * provokes every code over a real transport and asserts the provoked set
 * EQUALS this list, so a code nothing can raise cannot linger here and a
 * new throw site cannot ship without a code.
 *
 * Two errors are not this module's: an argument the input schema rejects
 * is refused by the SDK before the handler runs, as plain text (for an
 * unknown argument the text names IRIS_INVALID_ARGUMENT and the valid
 * arguments — see strict-input.ts; for a wrong type or a missing argument
 * it is the SDK's own sentence, with no code), and an HTTP rate limit
 * answers 429 at the transport before any tool runs. The same code is also
 * an envelope's, where a tool refuses an argument its schema let in.
 */
import { ZodError } from 'zod';
import { LLMJudgeError } from '../eval/llm-judge/client.js';
import { CAPABILITIES_RESOURCE_URI } from '../resources/uris.js';
import { JUDGE_COST_CAP_VAR } from '../judge-enablement.js';
import { DAILY_BUDGET_VAR } from '../eval/llm-judge/budget.js';
import { ESCAPE_LEVELS } from '../eval/text/escapes.js';
import { issuesText, MAX_LISTED_ISSUES } from '../utils/validation-errors.js';
import { hasBusyCode } from '../storage/driver.js';
import { ALL_TOOLS_ON, type ToolIsOn } from './tool-switch.js';

export const ERROR_CODE_CATALOGUE = [
  'IRIS_INVALID_ARGUMENT',
  'IRIS_UNKNOWN_TRACE',
  'IRIS_DUPLICATE_RULE',
  'IRIS_INVALID_RULE_CONFIG',
  'IRIS_JUDGE_NOT_ENABLED',
  'IRIS_JUDGE_UNKNOWN_MODEL',
  'IRIS_BUDGET_EXCEEDED',
  'IRIS_REQUEST_TIME_SPENT',
  'IRIS_PROVIDER_ERROR',
  'IRIS_JUDGE_FAILED',
  'IRIS_STORAGE_ERROR',
  'IRIS_INTERNAL_ERROR',
] as const;
export type IrisErrorCode = (typeof ERROR_CODE_CATALOGUE)[number];

/**
 * Codes a tool attaches to a SUCCESSFUL response under `warnings[]` — the
 * call did what was asked, and something about the answer should be read
 * with care. Kept beside the error catalogue so every IRIS_* name a
 * document may use is enumerated in one file (tests/docs-contract.test.ts
 * holds prose to this list and the error list).
 */
export const WARNING_CODE_CATALOGUE = [
  /** The LLM judge shares a model family with the agent it judged. */
  'IRIS_JUDGE_SAME_FAMILY',
  /** An argument asked for more than the operator allows (fetching, domains, cost); the operator's setting applied (operator-ceilings.ts). */
  'IRIS_ARGUMENT_NARROWED',
  /** An argument the model does not take (a temperature, for Claude 4.7 and later and OpenAI's reasoning models) was not sent; the model's own default applied. */
  'IRIS_ARGUMENT_NOT_SENT',
] as const;
export type IrisWarningCode = (typeof WARNING_CODE_CATALOGUE)[number];

export type ProviderErrorKind = LLMJudgeError['kind'];

export interface IrisErrorEnvelope {
  code: IrisErrorCode;
  /** One sentence a person can act on. */
  message: string;
  /** What to do, in order, before retrying. */
  recovery: string[];
  /** True when the same call can succeed later without a change from the caller. */
  retryable: boolean;
  /** The argument or environment variable at fault, when the failure is about one. */
  field?: string;
  /** The values the field accepts, when there is a closed list. */
  valid?: string[];
  /** A resource that explains the limit or the state. */
  see?: string;
  /** IRIS_PROVIDER_ERROR only: the provider failure class. */
  kind?: ProviderErrorKind;
  /** When the provider said how long to wait. */
  retryAfterMs?: number;
}

export class IrisError extends Error {
  readonly envelope: IrisErrorEnvelope;

  constructor(envelope: Omit<IrisErrorEnvelope, 'recovery' | 'retryable'> & Partial<Pick<IrisErrorEnvelope, 'recovery' | 'retryable'>>) {
    super(envelope.message);
    this.name = 'IrisError';
    this.envelope = { retryable: false, recovery: [], ...envelope };
  }
}

export function irisError(
  code: IrisErrorCode,
  message: string,
  extra: Partial<Omit<IrisErrorEnvelope, 'code' | 'message'>> = {},
): IrisError {
  return new IrisError({ code, message, ...extra });
}

const CAPABILITIES = CAPABILITIES_RESOURCE_URI;

/**
 * IRIS_DUPLICATE_RULE, with the ways out this server has. Where delete_rule
 * is registered: replace: true, or delete_rule first. Where an operator
 * turned it off (src/tools/tool-switch.ts), deploy_rule refuses replace:
 * true too, so the message is the part that says what is taken (`taken`)
 * and the steps name a new name and the person who runs the server.
 */
export function duplicateRuleError(message: string, taken?: string, on: ToolIsOn = ALL_TOOLS_ON): IrisError {
  if (on('delete_rule') || taken === undefined) {
    return irisError('IRIS_DUPLICATE_RULE', message, {
      field: 'name',
      recovery: [
        'Pass replace: true to retire the rule(s) with this name and deploy this one in their place.',
        'Or call delete_rule with the existing rule id first.',
        'Or choose a different name.',
      ],
    });
  }
  return irisError('IRIS_DUPLICATE_RULE', `${taken} Choose a different name. Nothing was deployed.`, {
    field: 'name',
    recovery: [
      'Choose a different name.',
      'Or ask the person who runs this server to replace it through the dashboard API, which retires every rule of this name, those in quarantine too, once the new one has passed its checks.',
    ],
  });
}

/**
 * What a thrown value says for itself, always as text. A promise can reject
 * with anything: with nothing at all (null, undefined), with an object that
 * cannot be made a string, with an error whose message is not text. Those
 * say nothing, and a sentence of Iris's own stands for them: the store's
 * where the value carries a SQLite code, the internal error's otherwise
 * (toIrisError, below; an envelope always carries a message, respond.ts).
 */
function messageOf(err: unknown): string {
  if (err === null || err === undefined) return '';
  try {
    const said: unknown = err instanceof Error ? err.message : String(err);
    return typeof said === 'string' ? said : '';
  } catch {
    return '';
  }
}

/** One field of a thrown value, or undefined where it has none or reading it throws. */
function fieldOf(err: unknown, key: 'code' | 'errcode'): unknown {
  try {
    // Reading a field of null here threw inside the catch that was building the envelope, and the caller got that throw's one line.
    return (err as Record<string, unknown> | null | undefined)?.[key];
  } catch {
    return undefined;
  }
}

/** Node's built-in SQLite names a failure SQLite reports by a code of its own, with SQLite's number beside it (`errcode`); better-sqlite3 names it by SQLite's code. (A connection already closed is another code, the runtime's, and is not the store's failure under either.) */
const NODE_SQLITE_CODE = 'ERR_SQLITE_ERROR';

function isSqliteError(err: unknown): boolean {
  const code = fieldOf(err, 'code');
  if (typeof code === 'string' && code.startsWith('SQLITE_')) return true;
  // A code better-sqlite3 has no name for, as it throws it.
  if (typeof code === 'string' && /^UNKNOWN_SQLITE_ERROR_\d+$/.test(code)) return true;
  if (code === NODE_SQLITE_CODE) return true;
  // Only an error's own message is read for the driver's words, as before: a thrown string that happens to hold them is not the store's.
  return /SQLITE|database is locked|disk I\/O error|readonly database/i.test(err instanceof Error ? messageOf(err) : '');
}

/**
 * The store was busy: SQLITE_BUSY and its extended codes (a busy snapshot),
 * as better-sqlite3 names them (`SQLITE_BUSY_SNAPSHOT`, or
 * `UNKNOWN_SQLITE_ERROR_773` for the one it has no name for) and as Node's
 * built-in SQLite numbers them (the extended code, whose low byte is the
 * primary one: 517 is 5). Read from the code alone, as the dashboard's
 * answer is (storage/driver.ts, hasBusyCode). SQLITE_LOCKED is not this: it
 * is a conflict inside one connection's own use of the file, not another
 * writer, and it is answered as the dashboard answers it, a storage failure
 * not to be sent again.
 */
function isSqliteBusy(err: unknown): boolean {
  return hasBusyCode({ code: fieldOf(err, 'code'), errcode: fieldOf(err, 'errcode') });
}

/**
 * Every error a handler can throw, mapped to its code. Typed errors are
 * matched by class or by name (the name check avoids importing the tool
 * that defines the class, which would be a cycle); anything unrecognised
 * is an internal error — reported as such, never dressed up as a caller
 * mistake.
 */
export function toIrisError(err: unknown): IrisError {
  if (err instanceof IrisError) return err;

  const name = (err as { name?: unknown })?.name;
  const message = messageOf(err);

  if (name === 'DuplicateRuleNameError') return duplicateRuleError(message);

  // The engine refused an input nested deeper than it reads (a stored trace from before the limit: a call's own arguments are refused at the door). Its limit is a constant, so the recovery names no setting.
  if (name === 'InputTooDeepError') {
    return irisError('IRIS_INVALID_ARGUMENT', message, {
      recovery: ['Send the nested value flatter, or as text; a trace stored with a value this deep can be logged again without it.'],
    });
  }

  // A stored trace holds a value nested deeper than the store reads back (storage/stored-depth.ts): written before the doors refused such a value. Every other trace is read as before, so the recovery is about this one.
  if (name === 'StoredValueTooDeepError') {
    return irisError('IRIS_INVALID_ARGUMENT', message, {
      field: 'trace_id',
      recovery: ['This trace cannot be read back. Delete it with delete_trace, and log it again with the nested value flatter, or as text.'],
    });
  }

  // A deploy refused only because the request's time was spent before its checks were made (custom-rule-store.ts), by the calls sent with it in one POST or by a wait for the sandbox to start a match: nothing in the rule is at fault, so the recovery must not be to change it.
  if (name === 'RequestTimeSpentError') {
    return irisError('IRIS_REQUEST_TIME_SPENT', message, {
      retryable: true,
      recovery: [
        // The host alone held it up: over stdio a deploy shares no request's time, and one sent over HTTP had time left.
        (err as { hostTooBusy?: unknown }).hostTooBusy === true
          ? 'The host was too busy to start the pattern matcher. Deploy it again.'
          : "Send this deploy again in a request of its own. The time one request may spend on schemas and patterns was spent before this rule's checks could be made: by the checks of the calls sent with it in one POST, or waiting on a host too busy to start checking a pattern.",
        'Nothing in the rule was found at fault, and nothing was deployed.',
      ],
    });
  }

  if (name === 'DailyBudgetError') {
    return irisError('IRIS_BUDGET_EXCEEDED', message, {
      field: DAILY_BUDGET_VAR,
      retryable: true,
      recovery: [
        `Every judge call Iris makes on this key draws on one daily budget, the operator's ${DAILY_BUDGET_VAR}. Retry after it resets (the time is in the message), or the operator raises it.`,
        'Nothing was spent.',
      ],
      see: CAPABILITIES,
    });
  }

  if (name === 'CostCapError') {
    const e = err as { estimatedUsd?: number; capUsd?: number };
    return irisError('IRIS_BUDGET_EXCEEDED', message, {
      field: 'max_cost_usd',
      recovery: [
        `The worst case was ${e.estimatedUsd?.toFixed(4) ?? '?'} USD against a cap of ${e.capUsd?.toFixed(4) ?? '?'} USD. Raise max_cost_usd on the call, up to the operator's ${JUDGE_COST_CAP_VAR}; above that, only the operator can raise ${JUDGE_COST_CAP_VAR}.`,
        'Or trim the output, the input or max_output_tokens so the worst case fits.',
        'Nothing was spent.',
      ],
      see: CAPABILITIES,
    });
  }

  if (name === 'UnreadTextError') {
    const texts = (err as { texts?: readonly string[] }).texts ?? [];
    return irisError('IRIS_INVALID_ARGUMENT', message, {
      ...(texts.length > 0 ? { field: texts[0] } : {}),
      retryable: false,
      recovery: [
        `What no_pii flags in a text is replaced before the text leaves the machine, and the redaction reads JSON escapes ${ESCAPE_LEVELS} levels deep. Pass the text with its escapes decoded until they are no more than ${ESCAPE_LEVELS} levels deep, so the redaction reads the characters they stand for.`,
        'Nothing was spent.',
      ],
    });
  }

  if (err instanceof LLMJudgeError) {
    const retryable = err.kind === 'rate_limit' || err.kind === 'timeout' || err.kind === 'server_error' || err.kind === 'unreachable';
    const recovery: Record<ProviderErrorKind, string[]> = {
      auth: ['The key was refused: by the provider, or before any request where it holds an ASCII control character other than a tab inside it, such as a line break, or a character above U+00FF, such as a curly quote or a zero-width space. Check that the key in the env block of your MCP config is valid, live and copied whole, then restart the session.'],
      rate_limit: ["The provider rate-limited the call. Wait (retryAfterMs, where the provider named a wait) and retry. Iris asks once more itself only where the provider's wait ends before the call's deadline."],
      bad_request: ['The provider rejected the request. Check the model name and the template inputs.'],
      server_error: ['The provider failed on its side. Retry later.'],
      timeout: ['The provider did not answer within timeout_ms, which every request, its reply and the wait after a rate limit share. Retry, or raise timeout_ms within your client\'s own request timeout.'],
      unreachable: ['Iris could not reach the provider, or its reply was cut off before its end. Check that this server can reach it (its network, a proxy), then retry.'],
      malformed_response: [
        "The provider answered, and its reply could not be read as a judgment: the message says why, and where the judge's text held no verdict, it shows what stood where the verdict belongs, or the start of it.",
        'Where the message says the reply could not be decoded, or the response was not JSON or not a JSON object, retry; if it recurs, check what stands between this server and the provider (a proxy can alter a reply).',
        'Where it says the reply ended at its output limit, raise max_output_tokens; where it says the model declined to answer, retry with another input or another model.',
        'Otherwise, retry; if it recurs, pick another model.',
      ],
      unknown: ['Retry once; if it recurs, report the message with the provider and model.'],
    };
    /*
     * How long the provider asked the caller to wait, when that is a number
     * JSON can carry. A provider's Retry-After can be any number above
     * zero, and a thousand times a large enough one is not a number: the
     * delay is then left out, and the rate limit is still told.
     */
    const retryAfterMs = typeof err.retryAfterSeconds === 'number' ? err.retryAfterSeconds * 1000 : Number.NaN;
    return irisError('IRIS_PROVIDER_ERROR', message, {
      kind: err.kind,
      retryable,
      recovery: recovery[err.kind],
      ...(Number.isFinite(retryAfterMs) ? { retryAfterMs } : {}),
    });
  }

  if (err instanceof ZodError) {
    // The SDK validates tool input before the handler runs, so a ZodError
    // inside a handler is the rule store rejecting a definition.
    const first = err.issues[0];
    const field = first?.path?.length ? first.path.map(String).join('.') : undefined;
    // At most 20 issues, then how many more (utils/validation-errors.ts).
    return irisError('IRIS_INVALID_RULE_CONFIG', `The rule definition was rejected: ${issuesText(err.issues, { max: MAX_LISTED_ISSUES, root: 'definition' })}`, {
      ...(field ? { field } : {}),
      recovery: ['Fix the named field and deploy again. Nothing was deployed.'],
    });
  }

  if (name === 'StoreNotReadyError') {
    // The store was being upgraded (storage/ready.ts): its sentence says what it was doing.
    const retryable = (err as { retryable?: boolean }).retryable === true;
    return irisError('IRIS_STORAGE_ERROR', message, {
      retryable,
      recovery: retryable
        ? ['Retry the same call in a few seconds; nothing was read or stored.']
        : ['Nothing was read or stored. Restart the server to try the upgrade again, and see its log for the reason.', 'Run `npx @iris-eval/mcp-server --self-test` to probe the configured home and database.'],
    });
  }

  /*
   * A rule change that waited out its time for the rules file's lock, held by
   * another Iris process (custom-rule-store.ts). The store was busy, as a
   * database another writer holds is, so it is IRIS_STORAGE_ERROR and
   * retryable as SQLite's busy answer is below. Not IRIS_REQUEST_TIME_SPENT:
   * that says the request's own time for its checks was spent, and its
   * recovery is to send the call on its own.
   */
  if (name === 'RulesFileLockedError') {
    const takenOverS = Math.round(((err as { takenOverAfterMs?: number }).takenOverAfterMs ?? 30_000) / 1000);
    return irisError('IRIS_STORAGE_ERROR', message, {
      retryable: true,
      recovery: [
        'Nothing was changed. Another Iris process was changing the rules file: send the same call again in a few seconds.',
        `If no other Iris process is running, one that stopped during a change left the lock file the message names. It is taken over once it is ${takenOverS} seconds old, or delete it.`,
      ],
    });
  }

  /*
   * A change whose audit entry waited out its time for the audit log's
   * lock, held by another Iris process (custom-rule-store.ts,
   * appendAuditLines): busy, as a held rules file is, so the change was not
   * made and it is one to send again. A deletion's entry as well as a rule
   * change's: delete_trace writes to the same log under the same lock.
   */
  if (name === 'AuditLogLockedError') {
    const takenOverS = Math.round(((err as { takenOverAfterMs?: number }).takenOverAfterMs ?? 30_000) / 1000);
    return irisError('IRIS_STORAGE_ERROR', message, {
      retryable: true,
      recovery: [
        'Nothing was changed. Another Iris process was writing the audit log: send the same call again in a few seconds.',
        `If no other Iris process is running, one that stopped while writing it left the lock file the message names. It is taken over once it is ${takenOverS} seconds old, or delete it.`,
      ],
    });
  }

  if (name === 'AuditWriteError') {
    // The audit log could not be written, or the lock file beside it could not be made, so the change it would have recorded was not made (custom-rule-store.ts).
    const lockNotMade = (err as { lockNotMade?: unknown }).lockNotMade === true;
    return irisError('IRIS_STORAGE_ERROR', message, {
      recovery: [
        lockNotMade
          ? 'Nothing was changed. Each write to the audit log makes a lock file beside it: let Iris create files in the Iris home (it exists, is yours, and has free space), then retry.'
          : 'Nothing was changed. Make the audit log writable (the Iris home exists, is yours, and has free space), then retry.',
      ],
    });
  }

  if (name === 'ChangeNotMadeError') {
    // Recorded, then not made: the rules file or the trace store could not be written (custom-rule-store.ts). Its sentence says whether the log records that; a store that was busy can be tried again as it is.
    const said = (err as { outcomeRecorded?: unknown }).outcomeRecorded === true ? 'Nothing was changed, and the audit log says so.' : "Nothing was changed, but the audit log holds the change's entry with no entry saying it was not made.";
    const busy = isSqliteBusy((err as { cause?: unknown }).cause);
    return irisError('IRIS_STORAGE_ERROR', message, {
      retryable: busy,
      recovery: busy
        ? [`${said} Retry the same call in a few seconds.`]
        : [`${said} Make the Iris home writable (it exists, is yours, and has free space), then retry.`, 'Run `npx @iris-eval/mcp-server --self-test` to probe the configured home and database.'],
    });
  }

  if (isSqliteError(err)) {
    const busy = isSqliteBusy(err);
    return irisError('IRIS_STORAGE_ERROR', message === '' ? 'Iris storage failed.' : `Iris storage failed: ${message}`, {
      retryable: busy,
      recovery: [
        // Held, not broken: another connection kept the write lock past the wait, and the write it refused was not made (log_trace answers a trace it stored as stored).
        busy
          ? 'The database was busy with another writer (another Iris process on the same file, say) for longer than a call waits, and the write was not made. Send the same call again in a few seconds.'
          : 'Retry once. If it recurs, check that the database path is writable and the disk is not full.',
        'Run `npx @iris-eval/mcp-server --self-test` to probe the configured home and database.',
      ],
    });
  }

  return irisError('IRIS_INTERNAL_ERROR', message || 'Iris hit an unexpected error.', {
    recovery: ['Retry once. If it recurs, report the message with the Iris version from iris://capabilities.'],
    see: CAPABILITIES,
  });
}
