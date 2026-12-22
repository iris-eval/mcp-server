import { randomBytes, randomUUID } from 'node:crypto';

export function generateTraceId(): string {
  return randomBytes(16).toString('hex');
}

export function generateSpanId(): string {
  return randomBytes(8).toString('hex');
}

export function generateEvalId(): string {
  return randomUUID();
}

/**
 * How the id of a verdict that finished another begins (eval/unfinished.ts).
 * What counts verdicts looks for those by it: the ids have an index, and what
 * a verdict says of itself is stored where only reading its row whole finds
 * it (storage/finished-verdicts.ts).
 */
export const STEP_ID = 'step-';
export function generateStepId(): string {
  return `${STEP_ID}${randomUUID()}`;
}
