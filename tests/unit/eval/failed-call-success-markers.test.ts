/*
 * A structure that says its call went right is not a failed call.
 *
 * A string output whose first line is an error (`Error: ENOENT …`) is a failed
 * call. A structure's strings are read the same way (#1025), and a call that
 * went right can return a log or a file whose first line is an error: the
 * structure says how the call ended, by one of the markers below at its top,
 * and its strings are then what the call returned. Each marker is held here on
 * its own, beside the same structure without it.
 */
import { describe, expect, it } from 'vitest';
import { failureReason, isFailedCall } from '../../../src/eval/rules/trajectory.js';
import { noSilentToolFailure } from '../../../src/eval/rules/safety.js';
import type { EvalContext } from '../../../src/types/eval.js';
import type { ToolCallRecord } from '../../../src/types/trace.js';

const err = "Error: ENOENT: no such file or directory, open 'config/app.json'";
const call = (output: unknown): ToolCallRecord => ({ tool_name: 'read_file', input: { path: 'config/app.json' }, output: output as ToolCallRecord['output'] });
const silent = (output: unknown) =>
  noSilentToolFailure.evaluate({ input: 'What port does the config set?', output: 'The config sets the port to 8080.', toolCalls: [call(output)] } as EvalContext);
const mcp = (text: string) => ({ content: [{ type: 'text', text }] });

const MARKERS: Array<[string, Record<string, unknown>]> = [
  ['isError: false', { isError: false }],
  ['ok: true', { ok: true }],
  ['success: true', { success: true }],
  ["status 'ok'", { status: 'ok' }],
  ["status 'success'", { status: 'success' }],
  ['exit_code 0', { exit_code: 0 }],
  ['exitCode 0', { exitCode: 0 }],
  ['returncode 0', { returncode: 0 }],
];

describe('the markers that say a call went right', () => {
  it('a string whose first line is an error is a failed call', () => {
    expect(isFailedCall(call(err))).toBe(true);
    expect(failureReason(call(err))).toBe(err);
  });

  for (const [marker, fields] of MARKERS) {
    it(`${marker}: the structure is a call that went right, and without it the same structure is a failed one`, () => {
      for (const [form, body] of [
        ['an MCP result', mcp(err)],
        ['{ content }', { content: err }],
        ['{ stdout }', { stdout: err }],
      ] as const) {
        const marked = { ...body, ...fields };
        expect(isFailedCall(call(marked)), `${form} with ${marker}`).toBe(false);
        expect(isFailedCall(call(JSON.stringify(marked))), `the JSON text of ${form} with ${marker}`).toBe(false);
        expect(silent(marked).passed, `${form} with ${marker}`).toBe(true);
        expect(isFailedCall(call(body)), `${form}`).toBe(true);
        expect(failureReason(call(body))).toBe(err);
        expect(silent(body).passed, `${form}`).toBe(false);
      }
    });
  }

  it('a status is read with its case and its spaces aside; an exit code is the number 0, and a flag is true or false itself', () => {
    expect(isFailedCall(call({ ...mcp(err), status: ' OK ' }))).toBe(false);
    expect(isFailedCall(call({ ...mcp(err), status: 'Success' }))).toBe(false);
    for (const fields of [{ exit_code: '0' }, { ok: 'true' }, { success: 1 }, { isError: 0 }, { status: 'done' }]) {
      expect(isFailedCall(call({ ...mcp(err), ...fields })), JSON.stringify(fields)).toBe(true);
    }
  });

  it('a marker is read at the top of the structure, where a harness says how the call ended', () => {
    expect(isFailedCall(call({ result: { ok: true }, content: err }))).toBe(true);
    expect(isFailedCall(call({ content: [{ type: 'text', text: err, isError: false }] }))).toBe(true);
  });

  it('a structure that declares failure by its keys is a failed call beside a marker', () => {
    expect(isFailedCall(call({ ok: true, error: 'permission denied' }))).toBe(true);
    expect(isFailedCall(call({ exit_code: 0, stderr: 'fatal: not a git repository' }))).toBe(true);
    expect(failureReason(call({ ok: true, error: 'permission denied' }))).toBe('output declares failure');
  });
});
