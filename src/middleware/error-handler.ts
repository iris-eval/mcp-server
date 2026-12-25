import type { ErrorRequestHandler } from 'express';
import type { Logger } from '../utils/logger.js';
import { validationErrorBody } from '../utils/validation-errors.js';
import { hasBusyCode } from '../storage/driver.js';

/** A field that threw as it was read. */
const UNREADABLE = Symbol('unreadable');

/**
 * One field of a failure, read once. A failure is whatever was thrown, and a
 * value built in code can carry a field that throws when it is read; such a
 * field is UNREADABLE, so the handler that reads it answers all the same.
 */
function fieldOf(value: unknown, name: string): unknown {
  if (value === null || (typeof value !== 'object' && typeof value !== 'function')) return undefined;
  try {
    return (value as Record<string, unknown>)[name];
  } catch {
    return UNREADABLE;
  }
}

/** `a ?? b`, with a field that could not be read standing for nothing. */
function either(a: unknown, b: unknown): unknown {
  return a === undefined || a === null || a === UNREADABLE ? b : a;
}

/** A failure's message where it is text, and "Unknown error" where it is not. */
function messageOf(err: unknown): string {
  const message = fieldOf(err, 'message');
  return typeof message === 'string' ? message : 'Unknown error';
}

/** A failure's stack where it is text. */
function stackOf(err: unknown): string | undefined {
  const stack = fieldOf(err, 'stack');
  return typeof stack === 'string' ? stack : undefined;
}

type Log = (line: string, meta: Record<string, unknown>) => void;

export function createErrorHandler(logger: Logger): ErrorRequestHandler {
  return (err, _req, res, _next) => {
    let logged = false;
    const log: Log = (line, meta) => {
      logged = true;
      logger.error(line, meta);
    };
    try {
      const { status, body, headers } = replyTo(err, log);
      if (headers !== undefined) res.set(headers);
      res.status(status).json(body);
    } catch (thrown) {
      // After part of the response was written there is no answer to give: Express's own handler ends the connection, as it always did.
      if (res.headersSent) throw thrown;
      // A failure the steps above could not answer (a list of issues that throws as it is walked, say): answered as any other.
      if (!logged) log(`Request error: ${messageOf(err)}`, { status: 500, stack: stackOf(err) });
      res.status(500).json({ error: 'Internal server error' });
    }
  };
}

/** Seconds a client refused for a held rules file, audit log or database is told to wait, as the store's own gate tells it (store-ready.ts). */
const LOCKED_RETRY_AFTER_S = 5;

/** The file each lock error's name says another process held, in the words of its reply. */
const HELD_FILE = new Map<unknown, string>([
  ['RulesFileLockedError', 'The rules file is being changed'],
  ['AuditLogLockedError', 'The audit log is being written'],
]);

/** The status and body that answer `err`, and any header beside them, with its line in the log. */
function replyTo(err: unknown, log: Log): { status: number; body: object; headers?: Record<string, string> } {
  const name = fieldOf(err, 'name');

  // Handle Zod validation errors: at most 20 issues, and how many there were (utils/validation-errors.ts).
  if (name === 'ZodError' || fieldOf(fieldOf(err, 'constructor'), 'name') === 'ZodError') {
    return { status: 400, body: validationErrorBody('Validation error', either(fieldOf(err, 'issues'), fieldOf(err, 'errors'))) };
  }

  const text = messageOf(err);

  /*
   * A rule change or trace deletion refused because its audit entry could
   * not be written (custom-rule-store.ts). Said in words, without the
   * error's own message: that one names the audit log's path, which is
   * for the server log and the local MCP caller, not an HTTP client.
   */
  if (name === 'AuditWriteError') {
    log(`Request error: ${text}`, { status: 503 });
    const lockNotMade = fieldOf(err, 'lockNotMade') === true;
    return {
      status: 503,
      body: {
        error: lockNotMade
          ? "The audit log's lock file could not be made beside the log, so the change was refused. Nothing was changed. Let Iris create files in the Iris home; the server log names the cause."
          : 'The audit log could not be written, so the change was refused. Nothing was changed. The server log names the file and the cause.',
        code: 'IRIS_STORAGE_ERROR',
      },
    };
  }

  /*
   * A rule change that waited out its time for the rules file's lock, or
   * for the audit log's, held by another Iris process
   * (custom-rule-store.ts): busy, not broken, so 503 and one to send again.
   * Said in words, as the audit refusal is: the error's own message names
   * the file's path.
   */
  const held = HELD_FILE.get(name);
  if (held !== undefined) {
    log(`Request error: ${text}`, { status: 503 });
    return {
      status: 503,
      headers: { 'Retry-After': String(LOCKED_RETRY_AFTER_S) },
      body: {
        error: `${held} by another Iris process and stayed locked, so the change was not made. Nothing was changed. Send it again in a few seconds.`,
        code: 'IRIS_STORAGE_ERROR',
        retryable: true,
      },
    };
  }

  /*
   * A change recorded in the audit log, then not made: the rules file could
   * not be written. The log says so in a second entry, unless it could not
   * take that either. Said in words, as the refusals above are: the reply
   * says what was and was not recorded, and the server log line names the
   * files and the causes (the error's `detail`).
   */
  if (name === 'ChangeNotMadeError') {
    // The message names each cause by its code; the server log has them as they came, paths included (custom-rule-store.ts).
    const detail = fieldOf(err, 'detail');
    log(`Request error: ${text}${typeof detail === 'string' ? ` (${detail})` : ''}`, { status: 503 });
    return {
      status: 503,
      body: {
        error:
          fieldOf(err, 'outcomeRecorded') === true
            ? 'The rules file could not be written, so the change was not made. The audit log records that it was not made. The server log names the file and the cause.'
            : "The rules file could not be written, so the change was not made. The audit log could not record that it was not made: it holds the change's entry with no entry saying so. The server log names the files and the causes.",
        code: 'IRIS_STORAGE_ERROR',
      },
    };
  }

  // A status a failure names is kept where it is one an error can carry (400 to 599); any other, or none, is 500.
  const named = either(fieldOf(err, 'status'), fieldOf(err, 'statusCode'));
  const status = typeof named === 'number' && Number.isInteger(named) && named >= 400 && named <= 599 ? named : 500;

  /*
   * The database's write lock, held by another connection past the wait
   * (BUSY_TIMEOUT_MS): another process writing the same file, or a
   * checkpoint copying its log. Busy, not broken, so 503 with a
   * Retry-After and one to send again, as the held rules file is: the
   * write that was refused changed nothing (each write is one
   * transaction), and an OTLP exporter sends a batch answered 503 again,
   * where one answered 500 is not (the OTLP specification, "Retryable
   * Response Codes"). A door that stored a trace and was refused a later
   * write for it answers what it stored instead, so a refusal that reaches
   * here changed nothing.
   *
   * Read from SQLite's code, not from the message, and not over a
   * status the failure names: a request body that is not JSON and reads
   * "database is locked" is refused 400 with a message that quotes it, and
   * stays a 400 (storage/driver.ts, hasBusyCode).
   */
  const code = fieldOf(err, 'code');
  if (status >= 500 && hasBusyCode({ code: code === UNREADABLE ? undefined : code, errcode: fieldOf(err, 'errcode') })) {
    log(`Request error: ${text}`, { status: 503 });
    return {
      status: 503,
      headers: { 'Retry-After': String(LOCKED_RETRY_AFTER_S) },
      body: {
        error: 'The database was busy with another writer for longer than a request waits, so nothing was changed. Send it again in a few seconds.',
        code: 'IRIS_STORAGE_ERROR',
        retryable: true,
      },
    };
  }

  /*
   * Never echo a Node system error to the client. Their messages embed
   * absolute paths — an ENOENT from res.sendFile returned
   *   "ENOENT: no such file or directory, stat 'C:\...\dist\dashboard\index.html'"
   * with a 404, disclosing the install path and OS user to anyone who
   * could reach the dashboard (CWE-209). 5xx was already masked; the leak
   * was in the 4xx branch, where echoing err.message is otherwise useful
   * (body-parser's "request entity too large", Zod messages, etc.).
   *
   * Identify system errors by the shape Node gives them — a string `code`
   * plus `syscall` — rather than by matching path-ish text, which would
   * miss cases and mangle legitimate messages. A field that cannot be read
   * is no sign that the value is not one, so it counts as one that could be.
   */
  const syscall = fieldOf(err, 'syscall');
  const isSystemError = (typeof code === 'string' || code === UNREADABLE) && (typeof syscall === 'string' || syscall === UNREADABLE);
  const message = status >= 500 ? 'Internal server error' : isSystemError ? 'Not found' : text;

  const stack = stackOf(err);
  log(`Request error: ${text}`, { status, stack });

  return {
    status,
    body: {
      error: message,
      ...(process.env.NODE_ENV === 'development' && stack !== undefined ? { stack } : {}),
    },
  };
}
