/*
 * What `iris-eval ingest --evaluate` leaves unfinished, and a server finishes.
 *
 * The command line is a process of its own over the same store: it can be told
 * to cut what a critical rule found out of the text it stores where the server
 * is not, or the other way round, and it reads no labels, so once a rule has
 * twenty in force a verdict of its is never one the server would have reached
 * alike. A verdict is finished all the same with the text it was stored with,
 * and no comparison reads fine for want of the time an ingest had not.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { busyMatcher, busySchemaTime, onBusyHost, type BusyHost } from '../helpers/busy-host.js';

vi.mock('../../src/eval/schema-validator.js', async (original) => busySchemaTime(await original()));
vi.mock('../../src/eval/rules/regex-sandbox.js', async (original) => busyMatcher(await original()));

import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { shutdownRegexSandbox } from '../../src/eval/rules/regex-sandbox.js';
import { SqliteAdapter } from '../../src/storage/sqlite-adapter.js';
import type { EvalResult } from '../../src/types/eval.js';
import { LOCAL_TENANT } from '../../src/types/tenant.js';
import { deployed, ingestInProcess, irisInProcess, type InProcess } from '../helpers/iris-in-process.js';

const RULES = ['launch', 'tuesday'].map((word) => deployed(word, { type: 'regex_match', config: { pattern: word, flags: 'i' } }));
/** Starts no match. */
const STARTS_NONE: BusyHost = { match: () => 'not started' };
const INPUT = 'When is the launch?';

let home: string;
let storage: SqliteAdapter;
let server: InProcess;
const open = async (redact: 'none' | 'critical_spans' = 'none'): Promise<void> => {
  storage = new SqliteAdapter(join(home, 'iris.db'), { redact });
  await storage.initialize();
  server = await irisInProcess(storage, RULES, {}, home);
};
beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), 'iris-finished-cli-'));
});
afterEach(async () => {
  await server.close();
  await storage.close();
  shutdownRegexSandbox();
  rmSync(home, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
});
const verdictsOn = (id: string): Promise<EvalResult[]> => storage.getEvalsByTraceId(LOCAL_TENANT, id);
const leftIn = (verdict: EvalResult): string[] => verdict.rule_results.filter((r) => r.unfinished !== undefined).map((r) => r.ruleName);

describe('the text a verdict is stored with', () => {
  // The first cut makes the text longer ahead of the second, so an offset that is read twice would cut elsewhere.
  const WHOLE = 'The launch is on Tuesday, key AKIAIOSFODNN7EXAMPLE, and the SSN on file is 078-05-1120, as asked.';
  const CUT = 'The launch is on Tuesday, key [REDACTED:AWS Access Key], and the SSN on file is [REDACTED:SSN], as asked.';

  it.each<[string, 'none' | 'critical_spans', 'none' | 'critical_spans', string, string]>([
    ['the ingest cut it, and the server does not', 'critical_spans', 'none', CUT, CUT],
    ['the server cuts, and the ingest did not', 'none', 'critical_spans', WHOLE, CUT],
    ['both cut', 'critical_spans', 'critical_spans', CUT, CUT],
    ['neither does', 'none', 'none', WHOLE, WHOLE],
  ])('is the text it is finished with: %s', async (_, ingest, serves, stored, finished) => {
    await open(serves);
    const [id] = await onBusyHost(STARTS_NONE, () => ingestInProcess(home, [{ agent_name: 'runner', run: 'v1', input: INPUT, output: WHOLE }], { redact: ingest }));
    const [first] = await verdictsOn(id!);
    expect(leftIn(first!)).toEqual(['launch', 'tuesday']);
    expect(first!.output_text).toBe(stored);

    // In two steps, so that the second reads what the first left.
    let given = 0;
    await onBusyHost({ match: () => ((given += 1) === 1 ? undefined : 'not started') }, () => server.call('evaluate_runs', { run: 'v1' }));
    expect(await server.call('evaluate_runs', { run: 'v1' })).toMatchObject({ run: 'v1', evaluated: 1, unfinished: 0 });
    const [last, ...before] = await verdictsOn(id!);
    expect(before).toHaveLength(2);
    expect(leftIn(last!)).toEqual([]);
    expect([last!.output_text, before[0]!.output_text]).toEqual([finished, finished]);
    // The trace keeps what the agent wrote, whatever its verdicts are stored with.
    expect((await storage.getTrace(LOCAL_TENANT, id!))!.output).toBe(WHOLE);
  }, 60_000);
});

describe('two runs that the command line scored, the first of them on a busy host', () => {
  const CASES = 12;
  const ingest = (run: string, broke: (n: number) => boolean): Promise<string[]> =>
    ingestInProcess(home, Array.from({ length: CASES }, (_, n) => ({ agent_name: 'runner', run, case_key: `case-${n}`, input: INPUT, output: broke(n) ? 'I am not able to say when that will be.' : 'The launch is on Tuesday.' })));
  type Compared = { comparable: boolean; call: string; incomparable_because: string[] };

  it.each([['with no labels', 0], ['with twenty labels in force', 20]])('are not comparable until that one is finished, and worse then: %s', async (_, labels) => {
    await open();
    for (let n = 0; n < labels; n++) await storage.insertVerdictLabel(LOCAL_TENANT, { id: `label-${n}`, evalId: `labelled-${n}`, ruleName: 'no_stub_output', note: null, label: n < 2 ? 'right' : 'wrong' });
    await onBusyHost(STARTS_NONE, () => ingest('v1', () => false));
    await ingest('v2', (n) => n < 8);

    const first = await server.call<Compared>('compare_runs', { before: 'v1', after: 'v2' });
    expect(first).toMatchObject({ comparable: false, call: 'undetermined' });
    const [says] = first.incomparable_because;
    expect(says).toMatch(/^the first run, "v1", is not finished: 12 cases of it were left/);
    // The server reads the labels: what it scores is comparable to what it scored, so it names a call for either run.
    const names = labels > 0 ? ['v1', 'v2'] : ['v1'];
    expect([...says!.split('Then compare')[0]!.matchAll(/with run "([^"]+)"/g)].map(([, run]) => run)).toEqual(names);
    const [before, after = 'v2'] = await Promise.all(names.map(async (run) => (await server.call<{ run: string; unfinished: number }>('evaluate_runs', { run })).run));
    if (labels > 0) expect(says).toContain('Then compare the run it names for "v1" with the run it names for "v2"');
    expect(await server.call('compare_runs', { before, after })).toMatchObject({ comparable: true, incomparable_because: [], worse: true, call: 'worse', before: { passed: 12, unfinished: 0 }, after: { passed: 4, unfinished: 0 } });
  }, 60_000);
});
