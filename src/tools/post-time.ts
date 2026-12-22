/*
 * The calls of one POST share what one request may spend: the time for
 * schemas and patterns, and the relevance judge's calls.
 *
 * A POST /mcp may carry a JSON-RPC batch: up to 100 calls, each of which
 * the rate limiter counts (src/middleware/rate-limit.ts). The SDK accepts one
 * under every protocol version it negotiates. Its HTTP transport reads the
 * body once, makes one `requestInfo` for it and hands that same object to
 * every call it carries (`extra.requestInfo`), so the calls of one POST find
 * one another by it and draw on what one request has, the way the traces of
 * evaluate_runs do: the time of schemaTimeForRequest (schema-validator.ts),
 * each evaluation with its own first UNCOUNTED_PER_EVALUATION_MS and a turn
 * of the thread of its own (deadline.ts, nextTurn), and the judge calls of
 * IRIS_RELEVANCE_JUDGE_MAX_CALLS_PER_REQUEST (llm-judge/budget.ts).
 *
 * A call over stdio or in memory carries no `requestInfo` and is a request
 * of its own, as before: the stdio transport reads one message a line and
 * answers no batch.
 */
import type { TimeAllowance } from '../eval/deadline.js';
import { newJudgeRequest, type JudgeRequest } from '../eval/llm-judge/budget.js';
import { schemaTimeForRequest } from '../eval/schema-validator.js';

interface OnePost {
  schemaTime: TimeAllowance;
  judgeRequest: JudgeRequest;
}

const ofPost = new WeakMap<object, OnePost>();

function postOf(extra: unknown): OnePost | undefined {
  const post = (extra as { requestInfo?: unknown } | undefined)?.requestInfo;
  if (typeof post !== 'object' || post === null) return undefined;
  let shared = ofPost.get(post);
  if (shared === undefined) {
    shared = { schemaTime: schemaTimeForRequest(), judgeRequest: newJudgeRequest() };
    ofPost.set(post, shared);
  }
  return shared;
}

/** The time the POST that carried this call may still spend on schemas, shared by every call in it; none for a call that came another way. */
export function schemaTimeOfPost(extra: unknown): TimeAllowance | undefined {
  return postOf(extra)?.schemaTime;
}

/** The relevance judge calls the POST that carried this call has made, counted against one request's cap; none for a call that came another way. */
export function judgeRequestOfPost(extra: unknown): JudgeRequest | undefined {
  return postOf(extra)?.judgeRequest;
}
