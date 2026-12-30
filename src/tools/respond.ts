/*
 * One way to answer a tool call.
 *
 * `respond` parses the payload through the tool's own output schema
 * BEFORE serialising it — a field the schema does not describe fails a
 * test, not a user — and emits the same object twice: as the text a
 * client without structured-content support reads, and as
 * `structuredContent` for one that has it. Beside the payload go
 * `resource_link` items for what the call created and what explains its
 * limits, so a client can follow them with resources/read instead of
 * guessing a URI.
 *
 * `errorResult` is the failure shape: the IrisError envelope as the text,
 * `isError: true`, and a link to iris://capabilities. It carries no
 * structuredContent (see there). `failureResult` builds it from whatever
 * was thrown, and `guarded` wraps a handler with it, so nothing thrown
 * inside a handler reaches the SDK's flattener.
 *
 * A refusal is an answer, and it passes the same fence (untrusted.ts). Its
 * sentence and its steps were written as sentences (errors.ts), and they are
 * said here: an argument the refusal repeats, a stored name, what a provider
 * or the store said, stands inside the fence where it is, and the words
 * around it read as Iris's.
 */
import { z } from 'zod';
import type { CallToolResult } from '@modelcontextprotocol/sdk/types.js';
import { ERROR_CODE_CATALOGUE, IrisError, toIrisError } from './errors.js';
import { CAPABILITIES_RESOURCE_URI, evaluationUri, traceUri } from '../resources/uris.js';
import { answering, asSaid } from '../eval/text/sentence.js';
import { fenced, untrustedField } from './untrusted.js';

export const CAPABILITIES_URI = CAPABILITIES_RESOURCE_URI;

export interface ResourceLink {
  uri: string;
  name: string;
  description?: string;
}

export const CAPABILITIES_LINK: ResourceLink = {
  uri: CAPABILITIES_URI,
  name: 'capabilities',
  description: 'What this server can judge, what each rule needs, judge state, limits, tools and resources',
};

const linkItem = (l: ResourceLink) => ({
  type: 'resource_link' as const,
  uri: l.uri,
  name: l.name,
  ...(l.description ? { description: l.description } : {}),
  mimeType: 'application/json',
});

/** JSON round-trip: what the text carries is exactly what structuredContent carries. */
function normalise(payload: unknown): Record<string, unknown> {
  return JSON.parse(JSON.stringify(payload)) as Record<string, unknown>;
}

export function respond<S extends z.ZodType>(schema: S, payload: object, links: ResourceLink[] = []): CallToolResult {
  const body = normalise(payload);
  const parsed = schema.safeParse(body);
  if (!parsed.success) {
    // A programming error: the tool built a response its own schema does
    // not describe. Loud on purpose — the drift-lock tests catch it.
    const issues = parsed.error.issues.slice(0, 3).map((i) => `${i.path.map(String).join('.') || '(root)'}: ${i.message}`);
    throw new Error(`response does not match the tool's output schema: ${issues.join('; ')}`);
  }
  return {
    content: [{ type: 'text', text: JSON.stringify(body) }, ...links.map(linkItem)],
    structuredContent: body,
  };
}

/*
 * What a caller is promised about a failure: a code from the catalogue, a
 * sentence, and at least one thing to do about it. An empty message, a list
 * with no step and a step that is empty are refused here, so a throw site
 * written without one cannot send its envelope (errorResult, below).
 */
export const errorEnvelopeSchema = z.looseObject({
  untrusted: untrustedField,
  error: z.looseObject({
    code: z.enum(ERROR_CODE_CATALOGUE),
    message: z.string().min(1),
    recovery: z.array(z.string().min(1)).min(1),
    retryable: z.boolean(),
    field: z.string().optional(),
    valid: z.array(z.string()).optional(),
    see: z.string().optional(),
    kind: z.string().optional(),
    retryAfterMs: z.number().optional(),
  }),
});
export type ErrorEnvelope = z.infer<typeof errorEnvelopeSchema>;

/**
 * A tool's failure: the envelope as JSON text, `isError: true`, and a link
 * to iris://capabilities.
 *
 * The envelope is not sent as `structuredContent`. A tool's structured
 * content is what its output schema describes, and that schema describes
 * the tool's answer, not this envelope: a client built on the MCP
 * TypeScript SDK checks structured content against the schema on every
 * result once it has listed the tools, an error result's too, and threw the
 * whole result away ("Structured content does not match the tool's output
 * schema"). The code, the message and the recovery steps never reached it.
 * Sent as text alone, the envelope passes both of that SDK's checks: its
 * server does not check an error result against the output schema, and its
 * client checks structured content only where there is some (measured on
 * 1.32.2, the version this server builds against). The text is the same
 * object.
 *
 * Like an answer, the envelope is checked against its own schema before it
 * is sent, as the JSON it will be read as (after the round trip: a field
 * that only becomes text or a number when it is written is judged as what
 * the caller reads). One that does not match is a programming error and
 * throws; `failureResult` answers the internal error in its place.
 */
export function errorResult(err: IrisError): CallToolResult {
  const plain = normalise({ error: err.envelope });
  if (!errorEnvelopeSchema.safeParse(plain).success) throw new Error('error envelope does not match its schema');
  // Said here, in the making of this answer or of one of its own, so the fence finds each sentence by the string the envelope carries.
  const body = answering(() => {
    for (const sentence of err.written) asSaid(sentence);
    return fenced('error', plain);
  });
  return {
    content: [{ type: 'text', text: JSON.stringify(body) }, linkItem(CAPABILITIES_LINK)],
    isError: true,
  };
}

/**
 * The result for whatever a handler, or the gate in front of it, failed
 * with. A promise can reject with anything. A value the mapping cannot read
 * (it reads the value's class and its fields), and one it maps to an
 * envelope the envelope's own schema refuses, are answered as the internal
 * error rather than let past as a flattened line.
 */
export function failureResult(err: unknown): CallToolResult {
  try {
    return errorResult(toIrisError(err));
  } catch {
    return errorResult(toIrisError(undefined));
  }
}

/** Wrap a handler so every failure returns an envelope instead of a flattened line. */
export function guarded<A extends unknown[]>(
  fn: (...args: A) => Promise<CallToolResult> | CallToolResult,
): (...args: A) => Promise<CallToolResult> {
  return async (...args: A) => {
    try {
      return await fn(...args);
    } catch (err) {
      return failureResult(err);
    }
  };
}

/** Links for what an evaluation created: the evaluation, and the trace when linked. */
export function evaluationLinks(evalId: string, traceId?: string): ResourceLink[] {
  const links: ResourceLink[] = [{ uri: evaluationUri(evalId), name: `evaluation ${evalId}`, description: 'The stored evaluation, as every reader sees it' }];
  if (traceId) links.push({ uri: traceUri(traceId), name: `trace ${traceId}`, description: 'The trace this evaluation is linked to, with its spans and every evaluation' });
  return links;
}
