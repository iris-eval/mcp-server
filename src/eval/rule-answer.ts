/*
 * What a rule may return.
 *
 * A rule of a deployment's own can be plain JavaScript: a plugin, or one a
 * program registers with the engine. No compiler has read what it returns.
 * Written `async` it returns a promise, and nothing in a promise says that
 * the output failed.
 */
import type { EvalRuleResult } from '../types/eval.js';
import { say, type Sentence } from './text/sentence.js';

/** Why what a rule returned is not an answer, or undefined where it is one: an object that says `passed`, true or false. */
export function whyNoAnswerSaid(returned: unknown): Sentence | undefined {
  if (returned instanceof Promise) {
    // Nothing waits for it, and a rejection that nothing takes ends the process.
    returned.catch(() => undefined);
    return say`returned a promise: \`evaluate\` answers at once, so it cannot be an async function`;
  }
  if (returned === null || typeof returned !== 'object') return say`returned no result object`;
  if (typeof (returned as Partial<EvalRuleResult>).passed !== 'boolean') return say`returned a result without a boolean \`passed\``;
  return undefined;
}

/** The same, as a string. */
export function whyNoAnswer(returned: unknown): string | undefined {
  const why = whyNoAnswerSaid(returned);
  return why === undefined ? undefined : String(why);
}
