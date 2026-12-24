/*
 * How a failed rule change is answered: over MCP, the error envelope a tool
 * call gets (tools/respond.ts failureResult, as deploy_rule answers), and on
 * the dashboard, the status and body the error handler gives a route that
 * throws it (middleware/error-handler.ts, as the rules routes do).
 */
import type { Request, Response } from 'express';
import { createErrorHandler } from '../../src/middleware/error-handler.js';
import { failureResult } from '../../src/tools/respond.js';
import type { Logger } from '../../src/utils/logger.js';

export interface RuleChangeAnswers {
  mcp: { code: string; retryable: boolean; recovery: string[] };
  http: { status: number; body: unknown };
}

/** The answers a POSIX folder's EACCES gets at the lock, from an error as Node gives it: a file that could not be written. */
export function unwritableAnswers(lock: string): RuleChangeAnswers {
  return answersTo(Object.assign(new Error(`EACCES: permission denied, open '${lock}'`), { errno: -13, code: 'EACCES', syscall: 'open', path: lock }));
}

export function answersTo(err: unknown): RuleChangeAnswers {
  const result = failureResult(err);
  const text = (result.content[0] as { text: string }).text;
  const { error } = JSON.parse(text) as { error: { code: string; retryable: boolean; recovery: string[] } };
  let status = 0;
  let body: unknown;
  const res = {
    headersSent: false,
    set: () => res,
    status: (s: number) => {
      status = s;
      return res;
    },
    json: (b: unknown) => {
      body = b;
      return res;
    },
  };
  const quiet = { error: () => {}, warn: () => {}, info: () => {}, debug: () => {} } as unknown as Logger;
  createErrorHandler(quiet)(err, {} as Request, res as unknown as Response, () => {});
  return { mcp: { code: error.code, retryable: error.retryable, recovery: error.recovery }, http: { status, body } };
}
