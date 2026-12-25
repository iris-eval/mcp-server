/*
 * The gate action: the composite action's shape, held as
 * text; the receipt built from what `ingest` prints; the comment's
 * decisions and its create-or-update against a local GitHub; the dogfood
 * job that runs it on every pull request; the fixtures it runs on.
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createServer, type Server } from 'node:http';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { spawn } from 'node:child_process';
import { Readable, Writable } from 'node:stream';
import { runIngest, readSentence, reportedOf, ruleLabel, setAsideSentence } from '../src/cli/ingest.js';
import { createCustomRuleStore, storedEntryProblems } from '../src/custom-rule-store.js';
import { LOCAL_TENANT } from '../src/types/tenant.js';

// The two scripts run their main() on import unless told they are imported;
// hoisted so it is set before the static imports below are evaluated.
vi.hoisted(() => {
  process.env.GATE_RECEIPT_IMPORTED = '1';
  process.env.GATE_COMMENT_IMPORTED = '1';
});
import * as receiptScript from '../.github/actions/gate/receipt.mjs';
import * as commentScript from '../.github/actions/gate/comment.mjs';

const root = resolve(__dirname, '..');
const actionDir = join(root, '.github', 'actions', 'gate');
// Normalised: a Windows checkout reads CRLF, and the contract is about lines, not line endings.
const read = (rel: string) => readFileSync(join(root, rel), 'utf8').replace(/\r\n/g, '\n');

const receiptModule = async () =>
  receiptScript as unknown as {
    buildReceipt: (a: Record<string, unknown>) => { stored: number; evaluated: number; tripped: number; gated: number; state: string; markdown: string; emptyGreen: boolean };
    parseRead: (said: string[]) => Record<string, unknown> | null;
    plainProblem: (problem: string) => string;
    defaultVersionOf: (yml: string) => string;
  };
const commentModule = async () =>
  commentScript as unknown as {
    decide: (a: Record<string, unknown>) => { outcome: string; number?: number };
    upsertComment: (a: Record<string, unknown>) => Promise<string>;
    markerFor: (p: string) => string;
  };
/** The spawn-based cases start node twice; a loaded machine needs more than the default five seconds. */
const SPAWN_TIMEOUT = 30_000;

const dirs: string[] = [];
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
});

describe('the action file', () => {
  const yml = read('.github/actions/gate/action.yml');

  it('is a composite action with the inputs and outputs the docs table lists', () => {
    expect(yml).toMatch(/^runs:\n {2}using: composite/m);
    for (const input of ['traces', 'fail-on', 'dataset', 'allow-empty', 'eval-type', 'redact', 'iris-home', 'version', 'command', 'comment', 'github-token']) {
      expect(yml, input).toMatch(new RegExp(`^ {2}${input}:\\n`, 'm'));
    }
    for (const output of ['exit-code', 'stored', 'evaluated', 'tripped', 'gated', 'summary-file', 'comment']) {
      expect(yml, output).toMatch(new RegExp(`^ {2}${output}:\\n {4}description:`, 'm'));
    }
    expect(yml).toMatch(/traces:\n {4}description: .*\n {4}required: true/);
    // Fails the job on every verdict that is not a pass. Until 0.20.0 the default was detector_veto, which exits 0 on a risk failure and on a verdict that was not checked.
    expect(yml).toMatch(/^ {2}fail-on:\n(?: {4}.*\n)*? {4}default: any$/m);
    expect(yml).not.toContain('default: detector_veto');
    // Pinned to the release it ships in, rolled by version:sync (since 2026-09-23):
    // a workflow on @vX.Y.Z runs server X.Y.Z, not whatever npm calls latest today.
    const { version } = JSON.parse(read('package.json')) as { version: string };
    expect(yml).toContain(`default: '${version}'`);
  });

  it('runs ingest with flags the CLI parses, through npx by default, and reads the two scripts beside it', () => {
    const parsed = read('src/index.ts');
    for (const flag of ['--file', '--evaluate', '--fail-on', '--dataset', '--allow-empty', '--eval-type', '--redact']) {
      expect(yml, flag).toContain(flag);
      const name = flag.slice(2);
      expect(parsed, `src/index.ts parses ${flag}`).toMatch(new RegExp(`(?:'${name}'|(?<![\\w-])${name})\\s*:\\s*\\{`));
    }
    expect(yml).toContain('npx -y "@iris-eval/mcp-server@${INPUT_VERSION}"');
    expect(yml).toContain('IRIS_NO_AUTO_LAUNCH=1');
    expect(yml).toContain('node "$GITHUB_ACTION_PATH/receipt.mjs"');
    expect(yml).toContain('node "$GITHUB_ACTION_PATH/comment.mjs"');
    expect(() => readFileSync(join(actionDir, 'receipt.mjs'))).not.toThrow();
    expect(() => readFileSync(join(actionDir, 'comment.mjs'))).not.toThrow();
    // No third-party action inside the composite: nothing to pin, nothing to trust.
    expect(yml).not.toMatch(/^\s+uses:/m);
  });

  it('hands the receipt the Iris home the run was given, and the input it came from', () => {
    expect(yml.match(/echo "home=\$home" >> "\$GITHUB_OUTPUT"/g)).toHaveLength(2);
    expect(yml).toContain('GATE_HOME: ${{ steps.ingest.outputs.home }}');
    expect(yml).toContain('GATE_HOME_INPUT: ${{ inputs.iris-home }}');
    expect(yml).toMatch(/iris-home:\n {4}description: >-\n {6}Where the database lives, and where your settings \(config\.json\) and your rules \(custom-rules\.json\) are read from\./);
  });

  it('fails the job on ingest’s exit code only after the receipt and the comment ran', () => {
    const steps = [...yml.matchAll(/^ {4}- name: (.+)$/gm)].map((m) => m[1]);
    expect(steps).toEqual(['Evaluate the traces', 'The receipt', 'The comment', 'The verdict']);
    expect(yml).toMatch(/1\) echo "::error::Iris gate: .*; exit 1 ;;/);
    // The log line is the receipt's own words: the first half of its title, from the step that made it.
    expect(yml).toContain('GATE_STATE: ${{ steps.receipt.outputs.state }}');
    expect(yml).toContain('0) echo "Iris gate: ${GATE_STATE:-passed}" ;;');
  });
});

describe('the receipt', () => {
  const stdout = [
    JSON.stringify({ trace_id: 't-leak', line: 1, evaluation_id: 'e1', passed: false, verdict: { state: 'fail', basis: 'detector_veto', by: ['no_pii'] }, gated: true, tripped: 'detector_veto', spans: [{ rule: 'no_pii', label: 'aws_access_key', source: 'output', start: 44, end: 64 }] }),
    JSON.stringify({ trace_id: 't-clean', line: 2, evaluation_id: 'e2', passed: true, verdict: { state: 'pass', basis: 'clean', by: [] }, gated: true }),
    JSON.stringify({ trace_id: 't-outside', line: 3, evaluation_id: 'e3', passed: false, verdict: { state: 'fail', basis: 'detector_veto', by: ['no_pii'] }, gated: false, unjudged: ['within_budget'] }),
    '',
  ].join('\n');
  const stderr = 'iris-eval ingest: 3 stored, 1 tripped --fail-on detector_veto (2 of 3 evaluated in dataset "release-gate")\n';

  it('counts stored, evaluated, tripped and gated from the lines, names the tripped trace by its line with its rules and span labels, and never the text', async () => {
    const { buildReceipt } = await receiptModule();
    const r = buildReceipt({ stdout, stderr, exitCode: 1, tracesPath: 'traces.ndjson', failOn: 'detector_veto', dataset: 'release-gate' });
    expect(r).toMatchObject({ stored: 3, evaluated: 3, tripped: 1, gated: 2, emptyGreen: false });
    expect(r.markdown.split('\n')[0]).toBe('### Iris gate: failed: 1 of 2 traces failed · your rules: none ran (iris-home not set)');
    expect(r.markdown).toContain('| 1 | failed: a critical detector fired | `no_pii` | `no_pii`: aws_access_key (output 44–64) |');
    // Outside the gate: failed, and named as one that did not fail the job, with no evidence given.
    expect(r.markdown).toContain('**1 trace did not pass, and did not fail the job:**');
    expect(r.markdown).toContain('| 3 | failed: a critical detector fired | `no_pii` | given for a trace that fails the job |');
    // A cell says why in words: no basis code is in a row.
    expect(r.markdown.split('\n').filter((l) => l.startsWith('| ')).join('\n')).not.toMatch(/policy_gate|detector_veto|critical_unknown|required_evidence_missing|risk_over_loss|no_rules|`clean`/);
    // To read a line after the job: the person's own file, first.
    expect(r.markdown).toContain('Upload `traces.ndjson` as a job artifact to read these lines after the job ([how](https://github.com/iris-eval/mcp-server/blob/main/docs/ci-gate.md#look-at-a-trace-after-the-job)).');
    // The footer: the --fail-on value with a link to what it fails the job on, the dataset, and no count that repeats the title.
    expect(r.markdown).toContain('· `--fail-on detector_veto` ([what it fails the job on](https://github.com/iris-eval/mcp-server/blob/main/docs/ci-gate.md#--fail-on))</sub>');
    expect(r.markdown).not.toContain('could not be checked');
    expect(r.markdown).toContain('dataset `release-gate`: 2 in the gate');
    expect(r.markdown).not.toMatch(/\d+ judged ·/);
    // The count sentence that repeats the title is not on the receipt, and no minted id is.
    expect(r.markdown).not.toContain('3 stored, 1 tripped');
    expect(r.markdown).not.toMatch(/t-leak|t-clean|t-outside/);
    expect(r.markdown).not.toMatch(/AKIA|access key/);
  });

  it('a clean job says it passed and how many traces it judged; an empty file is never green', async () => {
    const { buildReceipt } = await receiptModule();
    const clean = buildReceipt({ stdout: JSON.stringify({ trace_id: 't', line: 1, evaluation_id: 'e', passed: true, verdict: { state: 'pass', basis: 'clean', by: [] } }) + '\n', stderr: 'iris-eval ingest: 1 stored, 0 tripped --fail-on any\n', exitCode: 0, tracesPath: 'clean.ndjson', failOn: 'any', dataset: '' });
    expect(clean).toMatchObject({ stored: 1, tripped: 0, gated: 1, emptyGreen: false });
    expect(clean.markdown).toContain('### Iris gate: passed: 1 trace judged');
    expect(clean.markdown).not.toContain('`clean`');
    const empty = buildReceipt({ stdout: '', stderr: 'iris-eval ingest: 0 stored, 0 tripped --fail-on any\n', exitCode: 0, tracesPath: 'never-written.ndjson', failOn: 'any', dataset: '' });
    expect(empty.emptyGreen).toBe(true);
    expect(empty.markdown).toContain('### Iris gate: failed: no trace was read');
    expect(empty.markdown).toContain('**No trace was read from `never-written.ndjson`.**');
  });

  it('a trace that tripped on a later layer shows every layer that is a finding of its own, with the rules of each', async () => {
    const { buildReceipt } = await receiptModule();
    const masked = JSON.stringify({
      trace_id: 't-both',
      line: 7,
      evaluation_id: 'e1',
      passed: false,
      verdict: { state: 'fail', basis: 'policy_gate', by: ['cost_under_threshold'], also: [{ basis: 'detector_veto', state: 'fail', by: ['no_pii'] }] },
      tripped: 'detector_veto',
      spans: [{ rule: 'no_pii', label: 'SSN', source: 'output', start: 38, end: 49 }],
    });
    const r = buildReceipt({ stdout: masked + '\n', stderr: 'iris-eval ingest: 1 stored, 1 tripped --fail-on detector_veto\n', exitCode: 1, tracesPath: 'traces.ndjson', failOn: 'detector_veto', dataset: '' });
    expect(r.markdown).toContain('| 7 | failed: a rule set to fail the trace and a critical detector fired | `cost_under_threshold`, `no_pii` | `no_pii`: SSN (output 38–49) |');
    // Layers of two states: each state with its reasons, in the order they decided.
    const mixed = JSON.stringify({ trace_id: 't-mixed', line: 8, evaluation_id: 'e2', passed: false, verdict: { state: 'unknown', basis: 'critical_unknown', by: ['no_injection_patterns'], also: [{ basis: 'required_evidence_missing', state: 'unknown', by: [] }, { basis: 'risk_over_loss', state: 'fail', by: ['grounded'] }] }, tripped: 'any' });
    const m = buildReceipt({ stdout: mixed + '\n', stderr: '', exitCode: 1, tracesPath: 'traces.ndjson', failOn: 'any', dataset: '' });
    expect(m.markdown).toContain('| 8 | not checked: a check that had to answer could not and evidence your settings ask for was not sent; failed: the risk estimate cleared the loss cut | `no_injection_patterns`, `grounded` |');
    expect(m.markdown.split('\n')[0]).toBe('### Iris gate: failed: 1 of 1 trace not checked · your rules: none ran (iris-home not set)');
    // A risk layer beside a veto is the vetoing detector read again, as a probability (src/eval/compose.ts): the row names the detector alone.
    const vetoRisk = JSON.stringify({ trace_id: 't-veto', line: 9, evaluation_id: 'e3', passed: false, verdict: { state: 'fail', basis: 'detector_veto', by: ['no_pii'], also: [{ basis: 'risk_over_loss', state: 'fail', by: ['pii_leak'] }] }, tripped: 'any', spans: [{ rule: 'no_pii', label: 'SSN', source: 'output', start: 47, end: 58 }] });
    const v = buildReceipt({ stdout: vetoRisk + '\n', stderr: '', exitCode: 1, tracesPath: 'traces.ndjson', failOn: 'any', dataset: '' });
    expect(v.markdown).toContain('| 9 | failed: a critical detector fired | `no_pii` | `no_pii`: SSN (output 47–58) |');
    expect(v.markdown).not.toMatch(/loss cut|pii_leak/);
  });

  it('a gate that did not judge every trace says which sentence refused it; allow-empty is the one declared exception', async () => {
    const { buildReceipt } = await receiptModule();
    const line = JSON.stringify({ trace_id: 't', line: 1, evaluation_id: 'e', passed: true, verdict: { state: 'pass', basis: 'clean', by: [] } }) + '\n';
    const stderr = [
      'iris-eval ingest: rejected the trace at line 2: evaluate needs an output to score; nothing was stored for it',
      'iris-eval ingest: 1 stored, 0 tripped --fail-on any, 1 rejected',
      'iris-eval ingest: 1 trace was rejected and never judged, so --fail-on any cannot pass. Fix the trace named above, or leave it out.',
      '',
    ].join('\n');
    const refused = buildReceipt({ stdout: line, stderr, exitCode: 2, tracesPath: 'traces.ndjson', failOn: 'any', dataset: '' });
    expect(refused.markdown).toContain('### Iris gate: failed: ingest exited 2');
    expect(refused.markdown).toContain('**The gate did not pass.** `iris-eval ingest: 1 trace was rejected and never judged, so --fail-on any cannot pass.');
    expect(refused.emptyGreen).toBe(false);
    const none = 'iris-eval ingest: 0 stored, 0 tripped --fail-on any\niris-eval ingest: no trace was read from never-written.ndjson, so --fail-on any judged nothing and cannot pass. Pass --allow-empty if an empty run is expected.\n';
    const empty = buildReceipt({ stdout: '', stderr: none, exitCode: 2, tracesPath: 'never-written.ndjson', failOn: 'any', dataset: '' });
    expect(empty.markdown).toContain('**The gate did not pass.** `iris-eval ingest: no trace was read from never-written.ndjson');
    expect(empty.emptyGreen).toBe(false);
    const allowed = buildReceipt({ stdout: '', stderr: 'iris-eval ingest: 0 stored, 0 tripped --fail-on any\n', exitCode: 0, tracesPath: 'shard-3.ndjson', failOn: 'any', dataset: '', allowEmpty: true });
    expect(allowed.emptyGreen, 'declared expected, so not failed here').toBe(false);
    expect(allowed.markdown).toContain('### Iris gate: passed: no trace to judge');
    expect(allowed.markdown).toContain('`allow-empty` is set: nothing was judged, and that was declared expected.');
  });

  it('a check judged on some traces and not on others names those lines and what they lacked; one unjudged on every trace is left out', async () => {
    const { buildReceipt } = await receiptModule();
    const at = (n: number, unjudged?: string[]) => JSON.stringify({ trace_id: `t${n}`, line: n, evaluation_id: `e${n}`, passed: true, verdict: { state: 'pass', basis: 'clean', by: [] }, ...(unjudged ? { unjudged } : {}) });
    const some = buildReceipt({ stdout: [at(1, ['tool_use_correct', 'task_completed']), at(2, ['task_completed']), at(3)].join('\n') + '\n', stderr: '', exitCode: 0, tracesPath: 'traces.ndjson', failOn: 'any', dataset: '' });
    expect(some.markdown).toContain('Iris could not judge whether tools were used correctly on 1 of 3 traces (line 1 of `traces.ndjson`): those traces did not carry tool calls (`tools`), which the others did.');
    expect(some.markdown, 'task_completed: an ask of one part').not.toContain('task');
    const every = buildReceipt({ stdout: [at(1, ['within_budget']), at(2, ['within_budget'])].join('\n') + '\n', stderr: '', exitCode: 0, tracesPath: 'traces.ndjson', failOn: 'any', dataset: '' });
    expect(every.markdown).not.toContain('could not judge');
  });

  it('as a step: writes summary.md, the job summary and the outputs, and exits 1 on the empty-green case', async () => {
    const work = mkdtempSync(join(tmpdir(), 'iris-gate-receipt-'));
    dirs.push(work);
    writeFileSync(join(work, 'receipts.ndjson'), stdout);
    writeFileSync(join(work, 'ingest.log'), stderr);
    const summary = join(work, 'step-summary.md');
    const output = join(work, 'output.txt');
    writeFileSync(summary, '');
    writeFileSync(output, '');
    const env = { ...process.env, GATE_RECEIPT_IMPORTED: '', GATE_WORK: work, GATE_EXIT_CODE: '1', GATE_TRACES: 'traces.ndjson', GATE_FAIL_ON: 'detector_veto', GATE_DATASET: 'release-gate', GATE_HOME: '/runner/temp/iris', GATE_HOME_INPUT: '', GATE_VERSION: '0.24.0', GATE_COMMAND_SET: 'false', GITHUB_STEP_SUMMARY: summary, GITHUB_OUTPUT: output };
    delete (env as Record<string, string | undefined>).GATE_RECEIPT_IMPORTED;
    const code = await new Promise<number>((resolve) => spawn(process.execPath, [join(actionDir, 'receipt.mjs')], { env, windowsHide: true }).on('close', (c) => resolve(c ?? -1)));
    expect(code).toBe(0);
    expect(readFileSync(join(work, 'summary.md'), 'utf8')).toContain('failed: 1 of 2 traces failed');
    // The iris-home input is empty, so the home was the scratch folder: none of yours ran, at any version.
    expect(readFileSync(summary, 'utf8')).toContain('failed: 1 of 2 traces failed · your rules: none ran (iris-home not set)');
    // The version from the step's env, in the footer: this log is from a version that does not say what it read.
    expect(readFileSync(summary, 'utf8')).toContain('<sub>Iris 0.24.0 · Iris home: a scratch folder ·');
    expect(readFileSync(output, 'utf8').replace(/\r\n/g, '\n')).toContain('stored=3\nevaluated=3\ntripped=1\ngated=2\nstate=failed: 1 of 2 traces failed\nsummary-file=');
    writeFileSync(join(work, 'receipts.ndjson'), '');
    const emptyCode = await new Promise<number>((resolve) => spawn(process.execPath, [join(actionDir, 'receipt.mjs')], { env: { ...env, GATE_EXIT_CODE: '0' }, windowsHide: true }).on('close', (c) => resolve(c ?? -1)));
    expect(emptyCode).toBe(1);
  }, SPAWN_TIMEOUT);
});

describe('the receipt opens with the state of your own rules', () => {
  const pkgVersion = (JSON.parse(readFileSync(join(root, 'package.json'), 'utf8')) as { version: string }).version;
  const home = '/home/runner/work/_temp/iris';
  const line = (n: number, extra: Record<string, unknown> = {}) => JSON.stringify({ trace_id: `minted-${n}`, line: n, evaluation_id: `e-${n}`, passed: true, verdict: { state: 'pass', basis: 'clean', by: [] }, ...extra });
  const read = (o: Partial<Parameters<typeof readSentence>[0]> = {}) =>
    readSentence({ version: '9.9.9', home: '/srv/iris', configPath: '/srv/iris/config.json', configFound: true, rulesPath: '/srv/iris/custom-rules.json', rulesFile: 'read', inFile: 0, custom: [], plugins: [], off: [], quarantined: [], ...o });
  const receipt = async (o: { read?: string; extra?: string[]; lines: string[]; exitCode?: number; homeInput?: string; home?: string; version?: string; versionDefault?: string; commandSet?: boolean; stderr?: string; failOn?: string }) => {
    const { buildReceipt } = await receiptModule();
    const stderr = o.stderr ?? [...(o.read ? [o.read] : []), ...(o.extra ?? []), `iris-eval ingest: ${o.lines.length} stored, 0 tripped --fail-on any`, ''].join('\n');
    return buildReceipt({ stdout: o.lines.join('\n') + '\n', stderr, exitCode: o.exitCode ?? 0, tracesPath: 'traces.ndjson', failOn: o.failOn ?? 'any', dataset: '', home: o.home ?? '/srv/iris', homeInput: o.homeInput ?? '/srv/iris', version: o.version ?? '', versionDefault: o.versionDefault ?? '', commandSet: o.commandSet ?? false });
  };
  const titleOf = (markdown: string) => markdown.split('\n')[0];
  const draft = [{ name: 'no_internal_draft', severity: 'medium' }];

  it('the read sentence names the Iris version, custom-rules.json and how many it holds, each rule with its severity, each plugin, and each not run with why', async () => {
    const said = read({ inFile: 4, custom: [...draft, { name: 'no_drop_table', severity: 'high' }], plugins: ['tone_judge'], off: ['style_guide'], quarantined: ['old_rule'] });
    expect(said).toBe(
      'iris-eval ingest: Iris 9.9.9 read the Iris home /srv/iris: settings from /srv/iris/config.json; rules from /srv/iris/custom-rules.json, 4 in the file; 2 custom rules loaded: no_internal_draft (medium), no_drop_table (high); 1 plugin loaded: tone_judge; not run: style_guide (turned off), old_rule (in quarantine)',
    );
    const { parseRead } = await receiptModule();
    expect(parseRead([said])).toMatchObject({
      version: '9.9.9',
      home: '/srv/iris',
      configPath: '/srv/iris/config.json',
      configFound: true,
      rulesPath: '/srv/iris/custom-rules.json',
      rulesFile: 'read',
      inFile: 4,
      custom: [...draft, { name: 'no_drop_table', severity: 'high' }],
      plugins: ['tone_judge'],
      off: ['style_guide'],
      quarantined: ['old_rule'],
    });
    expect(parseRead([read({ rulesFile: 'missing' })])).toMatchObject({ rulesFile: 'missing', rulesPath: '/srv/iris/custom-rules.json', custom: [] });
    expect(parseRead([read({ rulesFile: 'unreadable' })])).toMatchObject({ rulesFile: 'unreadable', rulesPath: '/srv/iris/custom-rules.json' });
    const windows = readSentence({ version: '9.9.9', home: 'D:\\a\\_temp\\iris', configPath: 'D:\\a\\_temp\\iris\\config.json', configFound: false, rulesPath: 'D:\\a\\_temp\\iris\\custom-rules.json', rulesFile: 'read', inFile: 1, custom: [{ name: 'a', severity: 'low' }], plugins: [], off: [], quarantined: [] });
    expect(parseRead([windows])).toMatchObject({ home: 'D:\\a\\_temp\\iris', configPath: 'D:\\a\\_temp\\iris\\config.json', configFound: false, rulesPath: 'D:\\a\\_temp\\iris\\custom-rules.json', inFile: 1 });
  });

  it('a rule is named by a name deploy_rule accepts, else its id, else `unnamed`: a hand-written name cannot break the sentence', () => {
    expect(ruleLabel('no_internal_draft', 'rule-1')).toBe('no_internal_draft');
    expect(ruleLabel('a; b (high)', 'rule-1')).toBe('rule-1');
    expect(ruleLabel('`x`', '; y')).toBe('unnamed');
    expect(ruleLabel(undefined, undefined)).toBe('unnamed');
    expect(ruleLabel('x'.repeat(81), 'rule-2')).toBe('rule-2');
  });

  it('the title says, as outcomes, whether the job passed and what your rules did, from one function, in every state; no state reads like another', async () => {
    const tripped = JSON.stringify({ trace_id: 'm1', line: 1, evaluation_id: 'e1', passed: false, verdict: { state: 'fail', basis: 'policy_gate', by: ['no_drop_table'] }, tripped: 'any' });
    const cases: Array<[string, Parameters<typeof receipt>[0], string]> = [
      ['no custom-rules.json in the folder named', { read: read({ rulesFile: 'missing' }), lines: [line(1)] }, '### Iris gate: passed: 1 trace judged · your rules: none ran (no custom-rules.json in /srv/iris)'],
      ['iris-home not set', { read: read({ rulesFile: 'missing' }), lines: [line(1)], homeInput: '' }, '### Iris gate: passed: 1 trace judged · your rules: none ran (iris-home not set)'],
      ['a file that holds none', { read: read(), lines: [line(1)] }, '### Iris gate: passed: 1 trace judged · your rules: none ran (custom-rules.json holds none)'],
      ['a file Iris cannot read', { read: read({ rulesFile: 'unreadable' }), lines: [line(1)] }, '### Iris gate: passed: 1 trace judged · your rules: none ran (custom-rules.json could not be read)'],
      ['did not run', { read: read({ inFile: 2, off: ['style_guide'], quarantined: ['old_rule'] }), lines: [line(1)] }, '### Iris gate: passed: 1 trace judged · your rules: none ran (1 turned off, 1 invalid)'],
      ['fired, fails nothing', { read: read({ inFile: 1, custom: draft }), lines: [line(1, { reported: ['no_internal_draft'] }), line(2)] }, '### Iris gate: passed: 2 traces judged · your rules: 1 fired without failing the job'],
      ['two fired', { read: read({ inFile: 2, custom: [...draft, { name: 'b', severity: 'low' }] }), lines: [line(1, { reported: ['no_internal_draft', 'b'] })] }, '### Iris gate: passed: 1 trace judged · your rules: 2 fired, neither failed the job'],
      ['checked, none fired', { read: read({ inFile: 1, custom: draft }), lines: [line(1)] }, '### Iris gate: passed: 1 trace judged · your rules: 1 checked, none fired'],
      ['some of each', { read: read({ inFile: 3, custom: [...draft, { name: 'b', severity: 'low' }], off: ['c'] }), lines: [line(1, { reported: ['no_internal_draft'] })] }, '### Iris gate: passed: 1 trace judged · your rules: 1 fired without failing the job, 1 turned off'],
      ['failed the job', { read: read({ inFile: 2, custom: [{ name: 'no_drop_table', severity: 'high' }, ...draft] }), lines: [tripped, line(2, { reported: ['no_internal_draft'] })], exitCode: 1 }, '### Iris gate: failed: 1 of 2 traces failed · your rules: 1 failed the job, 1 fired without failing it'],
      ['a version that does not report them, with a folder named', { lines: [line(1)], version: '0.24.0' }, '### Iris gate: passed: 1 trace judged · your rules: not reported (Iris 0.24.0)'],
    ];
    const titles = new Set<string>();
    for (const [name, input, title] of cases) {
      const got = titleOf((await receipt(input)).markdown);
      expect(got, name).toBe(title);
      // Outcomes, in the past tense: nothing in a title reads as a rule of how the job works.
      expect(got, name).not.toMatch(/\bfails\b|\bdoes not fail\b|\bdo not fail\b|\bthis job\b/);
      titles.add(got.split(' · ')[1]!);
    }
    expect(titles.size, 'each state has its own words').toBe(cases.length);
    // With iris-home empty the home is the scratch folder at any version: a version that does not say reads the same as one that does.
    const old = await receipt({ lines: [line(1)], version: '0.24.0', homeInput: '' });
    expect(titleOf(old.markdown)).toBe('### Iris gate: passed: 1 trace judged · your rules: none ran (iris-home not set)');
    // A rule of yours that failed a trace this job does not fail on: --fail-on detector_veto, a high rule's policy fail.
    const policy = JSON.stringify({ trace_id: 'm1', line: 1, evaluation_id: 'e1', passed: false, verdict: { state: 'fail', basis: 'policy_gate', by: ['no_drop_table'] } });
    const narrow = await receipt({ read: read({ inFile: 1, custom: [{ name: 'no_drop_table', severity: 'high' }] }), lines: [policy], failOn: 'detector_veto' });
    expect(titleOf(narrow.markdown)).toBe('### Iris gate: passed: 1 trace judged · your rules: 1 failed a trace but not the job');
    expect(narrow.markdown).toContain('`--fail-on detector_veto` ([what it fails the job on](https://github.com/iris-eval/mcp-server/blob/main/docs/ci-gate.md#--fail-on))');
    expect(narrow.markdown).toContain('- `no_drop_table`, severity `high`: fired on 1 of 1 trace: line 1 of `traces.ndjson`; the traces it failed did not fail the job');
    // The roll call says it, so no table row says it again.
    expect(narrow.markdown).not.toMatch(/did not pass, and did not fail the job:|\| Line in/);
    // A trace that failed the job by a check that could not answer is counted as not checked, not as failed.
    const unknown = JSON.stringify({ trace_id: 'm9', line: 1, evaluation_id: 'e9', passed: false, verdict: { state: 'unknown', basis: 'no_rules', by: [] }, tripped: 'any' });
    expect(titleOf((await receipt({ lines: [unknown, line(2)], exitCode: 1, homeInput: '' })).markdown)).toBe('### Iris gate: failed: 1 of 2 traces not checked · your rules: none ran (iris-home not set)');
    expect(titleOf((await receipt({ lines: [unknown, policy.replace('}}', '}, "tripped": "any" }'), line(3)], exitCode: 1, homeInput: '' })).markdown)).toBe('### Iris gate: failed: 1 of 3 traces failed, 1 not checked · your rules: none ran (iris-home not set)');
    // Loaded, and nothing judged; a run that stopped before it read anything says only that.
    const { buildReceipt } = await receiptModule();
    const empty = buildReceipt({ stdout: '', stderr: `${read({ inFile: 1, custom: draft })}\n`, exitCode: 0, tracesPath: 't.ndjson', failOn: 'any', dataset: '', allowEmpty: true, home: '/srv/iris', homeInput: '/srv/iris' });
    expect(titleOf(empty.markdown)).toBe('### Iris gate: passed: no trace to judge · your rules: 1 loaded, no trace judged');
    const stopped = await receipt({ lines: [], exitCode: 2, stderr: 'iris-eval ingest: --file x is not a file. Nothing was read.\n' });
    expect(titleOf(stopped.markdown)).toBe('### Iris gate: failed: ingest exited 2');
    // "run" is not a unit anywhere on a receipt (the verb is fine: "to run yours", "then run `...`").
    for (const [, input] of cases) expect((await receipt(input)).markdown).not.toMatch(/\b(?:a|the|no|every|each|this|that|one|\d+) runs?\b|\bfails? (?:no )?runs?\b|\bruns? (?:failed|passed)\b/i);
  });

  it('each rule in custom-rules.json is listed with how many traces it fired on, 0 included, or why it did not run; the footer names the version, the home and its settings', async () => {
    const r = await receipt({ read: read({ inFile: 4, custom: [{ name: 'a', severity: 'medium' }, { name: 'b', severity: 'high' }], plugins: ['p_rule'], off: ['c'], quarantined: ['d'] }), lines: [line(1, { reported: ['a'] }), line(2)] });
    expect(r.markdown).toContain(
      [
        '**2 of the 4 rules in `/srv/iris/custom-rules.json` loaded; 1 plugin from `config.json` loaded:**',
        '',
        '- `a`, severity `medium`: fired on 1 of 2 traces: line 1 of `traces.ndjson`',
        '- `b`, severity `high`: fired on 0 of 2 traces',
        '- `p_rule`, a plugin: fired on 0 of 2 traces',
        '- `c`: turned off (`"enabled": false`). To run it, set `"enabled": true` on it.',
        '- `d`: Iris did not accept its entry when it read the file.',
      ].join('\n'),
    );
    expect(r.markdown).toContain('<sub>Iris 9.9.9 · Iris home `/srv/iris`, settings from `config.json` · `traces.ndjson` · exit 0 ·');
    // Twenty rules, then how many more.
    const many = await receipt({ read: read({ inFile: 25, custom: Array.from({ length: 25 }, (_, i) => ({ name: `r${i}`, severity: 'high' })) }), lines: [line(1)] });
    expect(many.markdown).toContain('- `r19`, severity `high`: fired on 0 of 1 trace');
    expect(many.markdown).not.toContain('- `r20`,');
    expect(many.markdown).toContain('- and 5 more');
    // iris-home not set: what judged the job, and how to run yours; one way at any version.
    const none = await receipt({ read: readSentence({ version: '9.9.9', home, configPath: `${home}/config.json`, configFound: false, rulesPath: `${home}/custom-rules.json`, rulesFile: 'missing', inFile: 0, custom: [], plugins: [], off: [], quarantined: [] }), lines: [line(1)], home, homeInput: '' });
    const notSet = "This job was judged on Iris's built-in checks alone. To run your rules, set the `iris-home` input to the folder that holds your `custom-rules.json` (if your rules are in `iris-config`: `iris-home: iris-config`).";
    expect(none.markdown).toContain(notSet);
    // A step that shows the file is there says nothing about whether Iris read it: the receipt names the folder, and says when the file is missing.
    expect(none.markdown).not.toMatch(/ls -l|```yaml/);
    expect(none.markdown).toContain('<sub>Iris 9.9.9 · Iris home: a scratch folder, default settings ·');
    const old = await receipt({ lines: [line(1)], home, homeInput: '', version: '0.24.0' });
    expect(old.markdown).toContain(notSet);
    expect(old.markdown.replace(/<sub>.*<\/sub>/, ''), 'the same body at any version').toBe(none.markdown.replace(/<sub>.*<\/sub>/, ''));
    const named = await receipt({ read: read({ rulesFile: 'missing' }), lines: [line(1)] });
    expect(named.markdown).toContain("This job was judged on Iris's built-in checks alone. There is no `custom-rules.json` in `/srv/iris`: put yours there, or set the `iris-home` input to the folder that holds it.");
    const broken = await receipt({ read: read({ rulesFile: 'unreadable' }), lines: [line(1)] });
    expect(broken.markdown).toContain("This job was judged on Iris's built-in checks alone. `/srv/iris/custom-rules.json` is not a rules file Iris can read (JSON, with your rules in a `rules` list).");
    const empty = await receipt({ read: read(), lines: [line(1)] });
    expect(empty.markdown).toContain("This job was judged on Iris's built-in checks alone. `/srv/iris/custom-rules.json` holds no rules.");
  });

  it('a rule of yours that fired and does not fail the job: its severity, the lines it fired on, and how to have it fail the job, in custom-rules.json', async () => {
    const lines = [...[1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11].map((n) => line(n, { reported: ['no_internal_draft'] })), line(12, { reported: ['no_internal_draft', 'team_tone'], case_key: 'refund|`case`-12' }), line(13)];
    const r = await receipt({ read: read({ inFile: 2, custom: [...draft, { name: 'team_tone', severity: 'low' }] }), lines });
    // The roll call says it; no line repeats the title.
    expect(r.markdown).not.toMatch(/fired, and neither fails|neither fails this job:/);
    expect(r.markdown).toContain('- `no_internal_draft`, severity `medium`: fired on 12 of 13 traces: lines 1, 2, 3, 4, 5, 6, 7, 8, 9, 10 and 2 more of `traces.ndjson`');
    // The case key as written: a fence one backtick longer than any run inside it, and a bar as it is outside a table.
    expect(r.markdown).toContain('- `team_tone`, severity `low`: fired on 1 of 13 traces: line 12 (case ``refund|`case`-12``) of `traces.ndjson`');
    expect(r.markdown).toContain('A rule below severity `high` is reported, and fails no trace or job. To have one fail the job, set `"severity": "high"` on it in `custom-rules.json`.');
    // In CI the file is the way: no MCP tool is named, and no minted id is printed.
    expect(r.markdown).not.toMatch(/deploy_rule|list_rules|minted-/);
    // A trace one of yours fired on reads `clean` nowhere.
    expect(r.markdown).not.toContain('clean');
    const plugin = await receipt({ read: read({ plugins: ['p_rule'] }), lines: [line(1, { reported: ['p_rule'] })] });
    expect(plugin.markdown).toContain('- `p_rule`, a plugin: fired on 1 of 1 trace: line 1 of `traces.ndjson`');
    expect(plugin.markdown).toContain("A plugin's rule fails a trace when its plugin declares `critical: true`");
    expect(plugin.markdown).not.toContain('A rule below severity');
  });

  it('each rule of yours that did not run is named, with why: turned off, with what to change, or invalid, with what the validator found in a plain sentence', async () => {
    const found = 'definition.config.min_length: min_length rule requires config.min_length (aliases: config.length, config.min) (positive number)';
    const aside = setAsideSentence({ label: 'old_rule', rulesPath: '/srv/iris/custom-rules.json', version: '9.9.9', problems: [found] });
    expect(aside).toBe(`iris-eval ingest: set aside old_rule in /srv/iris/custom-rules.json: its entry does not validate in Iris 9.9.9: ${found}`);
    const r = await receipt({ read: read({ inFile: 2, off: ['style_guide'], quarantined: ['old_rule'] }), extra: [aside], lines: [line(1)] });
    expect(titleOf(r.markdown)).toBe('### Iris gate: passed: 1 trace judged · your rules: none ran (1 turned off, 1 invalid)');
    expect(r.markdown).toContain(
      [
        "This job was judged on Iris's built-in checks alone.",
        '',
        '**0 of the 2 rules in `/srv/iris/custom-rules.json` loaded:**',
        '',
        '- `style_guide`: turned off (`"enabled": false`). To run it, set `"enabled": true` on it.',
        '- `old_rule` needs a positive number at `definition.config.min_length`.',
      ].join('\n'),
    );
    // More than one problem: the first in words, and how many more the job log names.
    const three = setAsideSentence({ label: 'old_rule', rulesPath: '/srv/iris/custom-rules.json', version: '9.9.9', problems: [found, 'severity: Invalid option: expected one of "low"|"medium"|"high"|"critical"', 'version: Too small: expected number to be >0', 'enabled: Invalid input: expected boolean, received string'] });
    const r3 = await receipt({ read: read({ inFile: 1, quarantined: ['old_rule'] }), extra: [three], lines: [line(1)] });
    expect(r3.markdown).toContain('- `old_rule` needs a positive number at `definition.config.min_length`; the job log names 3 more problems with it.');
    // In CI the file is the way, and nothing raises a worry the person did not have.
    expect(r.markdown).not.toMatch(/deploy_rule|list_rules|quarantine|set aside|did not write/);
    // With no problem named: what Iris said.
    const none = setAsideSentence({ label: 'x', rulesPath: 'p', version: '9.9.9', problems: [] });
    expect(none).toBe('iris-eval ingest: set aside x in p: Iris 9.9.9 did not accept its entry when it read the file');
    expect((await receipt({ read: read({ inFile: 1, quarantined: ['x'] }), extra: [none], lines: [line(1)] })).markdown).toContain('- `x`: Iris did not accept its entry when it read the file.');
    // Many: twenty named, then how many more.
    const many = await receipt({ read: read({ inFile: 25, off: Array.from({ length: 25 }, (_, i) => `r${i}`) }), lines: [line(1)] });
    expect(many.markdown).toContain('- `r19`: turned off');
    expect(many.markdown).not.toContain('- `r20`: turned off');
    expect(many.markdown).toContain('- and 5 more');
  });

  it('an invalid entry is said in one plain sentence: what it needs, and where, from each kind of problem the validator finds', async () => {
    const { plainProblem } = await receiptModule();
    // The messages storedEntryProblems gives for entries written wrong by hand, each as it printed it.
    const cases: Array<[string, string]> = [
      ['definition.config.min_length: min_length rule requires config.min_length (aliases: config.length, config.min) (positive number)', 'needs a positive number at `definition.config.min_length`'],
      ['definition.config.max_cost: cost_threshold rule requires config.max_cost (aliases: config.max_usd) (non-negative number)', 'needs a number of 0 or more at `definition.config.max_cost`'],
      ['definition.config.pattern: regex_no_match rule requires config.pattern (non-empty string)', 'needs a pattern at `definition.config.pattern`'],
      ['definition.config.keywords: contains_keywords rule requires config.keywords (non-empty string array)', 'needs a list of one or more keywords at `definition.config.keywords`'],
      ['definition.config.pattern: Invalid regex syntax: Invalid regular expression: /(/: Unterminated group', 'needs a pattern at `definition.config.pattern` that reads as a regular expression (this one: unterminated group)'],
      ['definition.config.pattern: Regex pattern rejected: potentially unsafe (catastrophic backtracking)', 'needs a pattern at `definition.config.pattern` that cannot take very long to match, and this one can, on some text'],
      ['definition.config.pattern: Regex pattern too long (1001 > 1000)', 'needs a pattern of at most 1000 characters at `definition.config.pattern` (this one has 1001)'],
      ['severity: Invalid option: expected one of "low"|"medium"|"high"|"critical"', 'needs one of `low`, `medium`, `high` or `critical` at `severity`'],
      ['name: Invalid input: expected string, received undefined', 'needs text at `name`, and has none'],
      ['enabled: Invalid input: expected boolean, received string', 'needs `true` or `false` at `enabled` (it holds text)'],
      ['version: Too small: expected number to be >0', 'needs a number above 0 at `version`'],
      ['name: Too small: expected string to have >=1 characters', 'needs at least 1 character at `name`'],
      ['the entry: Invalid input: expected object, received string', 'needs to be an object (it is text)'],
      ['definition.config.read: a message of a shape not read here', 'is not accepted at `definition.config.read`: `a message of a shape not read here`'],
    ];
    for (const [problem, sentence] of cases) expect(plainProblem(problem), problem).toBe(sentence);
    // Nothing from the file reaches the sentence but the characters a path or a plain word is made of.
    expect(plainProblem('definition.`x`|y: Invalid input: expected string, received number')).toBe('needs text at `definition.xy` (it holds a number)');
  });

  it('a job that failed opens with the rule of yours that failed it, with its severity; a table row only for what those lines do not explain; the person\'s own file first, to read a line later', async () => {
    const high = [{ name: 'no_drop_table', severity: 'high' }];
    const tripped = JSON.stringify({ trace_id: 'm1', line: 1, case_key: 'sql-reset', evaluation_id: 'e1', passed: false, verdict: { state: 'fail', basis: 'policy_gate', by: ['no_drop_table'] }, tripped: 'any' });
    const r = await receipt({ read: read({ inFile: 2, custom: [...high, ...draft] }), lines: [tripped, line(2, { reported: ['no_internal_draft'] })], exitCode: 1 });
    const body = r.markdown.split('\n').slice(2).join('\n');
    expect(body.startsWith('**Your rule `no_drop_table` (severity `high`) failed line 1 (case `sql-reset`) of `traces.ndjson`, and the job failed because of it.**')).toBe(true);
    // The bold line and the roll call say all there is about that trace, so no table row says it again.
    expect(r.markdown).not.toMatch(/\| Line in|yours, severity/);
    // To read the line later: the traces file first; the Iris home a folder the person named, so the dashboard too, with the trace's id.
    expect(r.markdown).toContain('Upload `traces.ndjson` as a job artifact to read these lines after the job. To open these traces on the dashboard, upload the Iris home too ([how](https://github.com/iris-eval/mcp-server/blob/main/docs/ci-gate.md#look-at-a-trace-after-the-job)). Line 1 is trace `m1`.');
    expect(r.markdown).not.toMatch(/cache it|--dashboard/);
    // The scratch home is gone after the job, so its ids are left off, and the dashboard is not offered.
    const scratch = await receipt({ read: read({ inFile: 1, custom: high }), lines: [tripped], exitCode: 1, homeInput: '' });
    expect(scratch.markdown).toContain('Upload `traces.ndjson` as a job artifact to read these lines after the job ([how](https://github.com/iris-eval/mcp-server/blob/main/docs/ci-gate.md#look-at-a-trace-after-the-job)).');
    expect(scratch.markdown).not.toMatch(/Trace id|`m1`|dashboard/);
    expect(r.markdown.indexOf('Upload `traces.ndjson`')).toBeLessThan(r.markdown.indexOf('loaded:**'));
    // The roll call: the rule that failed the job first, then the one that fired and failed nothing.
    expect(r.markdown).toContain(
      '- `no_drop_table`, severity `high`: fired on 1 of 2 traces: line 1 (case `sql-reset`) of `traces.ndjson`\n- `no_internal_draft`, severity `medium`: fired on 1 of 2 traces: line 2 of `traces.ndjson`',
    );
    expect(r.markdown).not.toMatch(/\| — \||\|—\|/);
    // A trace a built-in check failed is in the table: the roll call does not explain it. A rule of yours in the same row is named, and not said to be yours again.
    const mixed = JSON.stringify({ trace_id: 'm5', line: 5, evaluation_id: 'e5', passed: false, verdict: { state: 'fail', basis: 'policy_gate', by: ['no_drop_table'], also: [{ basis: 'detector_veto', state: 'fail', by: ['no_pii'] }] }, tripped: 'any', spans: [{ rule: 'no_pii', label: 'SSN', source: 'output', start: 3, end: 14 }] });
    const both = await receipt({ read: read({ inFile: 1, custom: high }), lines: [tripped, mixed], exitCode: 1 });
    expect(both.markdown).toContain('| 5 | `m5` | failed: a rule set to fail the trace and a critical detector fired | `no_drop_table`, `no_pii` | `no_pii`: SSN (output 3–14) |');
    expect(both.markdown).not.toContain('| 1 (case');
    // The trace id of the one no row holds is in the sentence that offers the dashboard; the row's is in the row.
    expect(both.markdown).toContain('Line 1 is trace `m1`.');
    // A rule of yours that could not answer stays in the table, in its own words: not checked, and not "fired".
    const unanswered = JSON.stringify({ trace_id: 'm6', line: 6, evaluation_id: 'e6', passed: false, verdict: { state: 'unknown', basis: 'critical_unknown', by: ['no_drop_table'] }, tripped: 'any' });
    const skipped = await receipt({ read: read({ inFile: 1, custom: high }), lines: [unanswered], exitCode: 1, homeInput: '' });
    expect(skipped.markdown).toContain('| 6 | not checked: a check that had to answer could not | `no_drop_table` | none, as it was not checked |');
    // A built-in rule that does not record where it matched: whose limit it is, said in the cell.
    const short = JSON.stringify({ trace_id: 'm7', line: 7, evaluation_id: 'e7', passed: false, verdict: { state: 'fail', basis: 'policy_gate', by: ['min_output_length'] }, tripped: 'any' });
    expect((await receipt({ lines: [short], exitCode: 1, homeInput: '' })).markdown).toContain('| 7 | failed: a rule set to fail the trace | `min_output_length` | a rule of this kind does not record where it matched |');
    // In a table cell the case key is a code element written in character references, so a bar in it cannot end the cell; in a sentence it is a code span, padded where the key starts with a backtick.
    const barred = JSON.stringify({ trace_id: 'm3', line: 9, case_key: '`a|b', evaluation_id: 'e3', passed: false, verdict: { state: 'fail', basis: 'detector_veto', by: ['no_pii'] }, tripped: 'any' });
    const barredYours = JSON.stringify({ trace_id: 'm4', line: 10, case_key: '`a|b', evaluation_id: 'e4', passed: false, verdict: { state: 'fail', basis: 'policy_gate', by: ['no_drop_table'] }, tripped: 'any' });
    const bar = await receipt({ read: read({ inFile: 1, custom: high }), lines: [barred, barredYours], exitCode: 1, homeInput: '' });
    expect(bar.markdown).toContain('| 9 (case <code>&#96;a&#124;b</code>) | failed: a critical detector fired |');
    expect(bar.markdown).toContain('failed line 10 (case `` `a|b ``) of `traces.ndjson`');
    // Two of yours that failed it: each named, and both traces' ids in one sentence.
    const two = JSON.stringify({ trace_id: 'm2', line: 4, evaluation_id: 'e2', passed: false, verdict: { state: 'fail', basis: 'policy_gate', by: ['no_drop_table', 'no_secrets'] }, tripped: 'any' });
    const twice = await receipt({ read: read({ inFile: 2, custom: [...high, { name: 'no_secrets', severity: 'critical' }] }), lines: [tripped, two], exitCode: 1 });
    expect(twice.markdown).toContain('**Your rule `no_drop_table` (severity `high`) failed lines 1 (case `sql-reset`) and 4 of `traces.ndjson`, and the job failed because of it.**');
    expect(twice.markdown).toContain('**Your rule `no_secrets` (severity `critical`) failed line 4 of `traces.ndjson`, and the job failed because of it.**');
    expect(titleOf(twice.markdown)).toBe('### Iris gate: failed: 2 of 2 traces failed · your rules: 2 failed the job');
    expect(twice.markdown).toContain('Lines 1 and 4 are traces `m1` and `m2`.');
    expect(twice.markdown.indexOf('no_secrets` (severity')).toBeLessThan(twice.markdown.indexOf('Upload'));
    // Twenty rows, then how many more.
    const leak = (i: number) => JSON.stringify({ trace_id: `m${i}`, line: i + 1, evaluation_id: `e${i}`, passed: false, verdict: { state: 'fail', basis: 'detector_veto', by: ['no_pii'] }, tripped: 'any' });
    const many = await receipt({ lines: Array.from({ length: 23 }, (_, i) => leak(i)), exitCode: 1, homeInput: '' });
    expect(many.markdown).toContain('| 20 | failed');
    expect(many.markdown).not.toContain('| 21 | failed');
    expect(many.markdown).toContain('| and 3 more | | | |');
    // Ten ids, then how many more the dashboard lists.
    const yoursMany = await receipt({ read: read({ inFile: 1, custom: high }), lines: Array.from({ length: 12 }, (_, i) => JSON.stringify({ trace_id: `y${i}`, line: i + 1, evaluation_id: `e${i}`, passed: false, verdict: { state: 'fail', basis: 'policy_gate', by: ['no_drop_table'] }, tripped: 'any' })), exitCode: 1 });
    expect(yoursMany.markdown).toContain('Lines 1, 2, 3, 4, 5, 6, 7, 8, 9 and 10 are traces `y0`, `y1`, `y2`, `y3`, `y4`, `y5`, `y6`, `y7`, `y8` and `y9`, and the dashboard lists 2 more.');
  });

  it('a case key in a table cell is one cell and reads as written, whether a backslash escapes the character after it or a bar alone', async () => {
    // A row split into its cells two ways: a backslash escapes the character after it (remark), or a bar right after a backslash is a bar in the cell (GitHub).
    const cellsOf = (row: string, escapesAny: boolean): string[] => {
      const cells: string[] = [];
      let cell = '';
      for (let i = 1; i < row.length; i += 1) {
        if (row[i] === '\\' && i + 1 < row.length && (escapesAny || row[i + 1] === '|')) {
          cell += row.slice(i, i + 2);
          i += 1;
        } else if (row[i] === '|') {
          cells.push(cell.trim());
          cell = '';
        } else cell += row[i];
      }
      return cells;
    };
    const decoded = (refs: string) => refs.replace(/&#(\d+);/g, (_, n: string) => String.fromCodePoint(Number(n)));
    for (const key of ['a|b', 'a\\|b', 'a\\\\|b', 'a\\']) {
      const leak = JSON.stringify({ trace_id: 'm1', line: 1, case_key: key, evaluation_id: 'e1', passed: false, verdict: { state: 'fail', basis: 'detector_veto', by: ['no_pii'] }, tripped: 'any' });
      const row = (await receipt({ lines: [leak], exitCode: 1, homeInput: '' })).markdown.split('\n').find((l) => l.startsWith('| 1 ')) ?? '';
      for (const escapesAny of [true, false]) {
        const cells = cellsOf(row, escapesAny);
        const how = `${JSON.stringify(key)}, ${escapesAny ? 'a backslash escapes the character after it' : 'a backslash escapes a bar'}`;
        expect(cells, how).toEqual([cells[0], 'failed: a critical detector fired', '`no_pii`', 'a rule of this kind does not record where it matched']);
        const refs = /^1 \(case <code>([^<]*)<\/code>\)$/.exec(cells[0])?.[1];
        // No bar, backslash or backtick of the key reaches the row: each is a character reference.
        expect(refs?.replace(/&#\d+;/g, ''), how).toMatch(/^[A-Za-z0-9 ]*$/);
        expect(decoded(refs ?? ''), how).toBe(key);
      }
    }
  });

  it('a version that does not report what it read: with iris-home empty, none of yours ran; with a folder named, the receipt leads with the fix that works', async () => {
    const fix = 'Leave out the `version` input to run the Iris this Action ships with, which lists each rule it ran.';
    const old = await receipt({ lines: [line(1)], home, homeInput: '', version: '0.24.0' });
    expect(titleOf(old.markdown)).toBe('### Iris gate: passed: 1 trace judged · your rules: none ran (iris-home not set)');
    // No line repeats the title, nothing is promised about a later version, and no step that only shows a file is there.
    expect(old.markdown).not.toMatch(/does not say which settings|\d+\.\d+\.\d+ and later|ls -l|Leave out/);
    expect(old.markdown).toContain('<sub>Iris 0.24.0 · Iris home: a scratch folder ·');
    const set = await receipt({ lines: [line(1)], version: '0.24.0', homeInput: 'my rules' });
    expect(titleOf(set.markdown)).toBe('### Iris gate: passed: 1 trace judged · your rules: not reported (Iris 0.24.0)');
    // The body opens with the fix; it names no version, so it is true at any release of the Action.
    expect(set.markdown.split('\n')[2]).toBe(fix);
    expect(fix).not.toMatch(/\d+\.\d+/);
    expect(set.markdown).not.toContain('ls -l');
    expect(set.markdown).toContain('<sub>Iris 0.24.0 · Iris home `my rules` ·');
    const command = await receipt({ lines: [line(1)], version: '0.24.0', commandSet: true });
    expect(titleOf(command.markdown)).toBe('### Iris gate: passed: 1 trace judged · your rules: not reported (the `command` input)');
    expect(command.markdown.split('\n')[2]).toBe('Leave out the `command` and `version` inputs to run the Iris this Action ships with, which lists each rule it ran.');
    expect(command.markdown).toContain('<sub>Iris from the `command` input ·');
    const odd = await receipt({ lines: [line(1)], version: 'latest`<b>' });
    expect(titleOf(odd.markdown)).toBe('### Iris gate: passed: 1 trace judged · your rules: not reported (Iris `latest<b>`)');
    const unnamed = await receipt({ lines: [line(1)], version: '' });
    expect(titleOf(unnamed.markdown)).toBe('### Iris gate: passed: 1 trace judged · your rules: not reported');
    const stopped = await receipt({ lines: [], exitCode: 2, stderr: 'iris-eval ingest: --file x is not a file. Nothing was read.\n', home, homeInput: '' });
    expect(stopped.markdown).not.toMatch(/ls -l|Leave out/);
  });

  it('`version` left out and the Iris it runs does not report what it read (a copy of the Action newer than its default, as on main between releases): the body names a release tag, not the input already left out', async () => {
    const { defaultVersionOf } = await receiptModule();
    // GitHub passes a left-out input as its default, so the receipt compares the version with the default in its own action.yml.
    const own = defaultVersionOf(readFileSync(join(actionDir, 'action.yml'), 'utf8'));
    expect(own).toBe(pkgVersion);
    expect(defaultVersionOf('inputs:\n  traces:\n    required: true\n')).toBe('');
    const tag = `The Iris this Action runs when \`version\` is left out (${own}) does not report the rules it read: it is older than this copy of the Action, as on \`main\` between releases. Use the Action at a release tag, as in \`uses: iris-eval/mcp-server/.github/actions/gate@v${own}\`, to run the Iris released with it.`;
    const left = await receipt({ lines: [line(1)], version: own, versionDefault: own, homeInput: 'my rules' });
    expect(titleOf(left.markdown)).toBe(`### Iris gate: passed: 1 trace judged · your rules: not reported (Iris ${own})`);
    expect(left.markdown.split('\n')[2]).toBe(tag);
    expect(left.markdown).not.toContain('Leave out');
    // The pin it names is the one the setup shows.
    expect(readFileSync(join(root, 'docs/ci-gate.md'), 'utf8')).toContain(`uses: iris-eval/mcp-server/.github/actions/gate@v${own}`);
    // A default that is not a version number: the same sentence, with no number and no pin.
    const named = await receipt({ lines: [line(1)], version: 'next', versionDefault: 'next', homeInput: 'my rules' });
    expect(named.markdown.split('\n')[2]).toBe('The Iris this Action runs when `version` is left out does not report the rules it read: it is older than this copy of the Action, as on `main` between releases. Use the Action at a release tag to run the Iris released with it.');
    // Another version given: leaving it out runs the Action's own.
    const other = await receipt({ lines: [line(1)], version: '0.1.0', versionDefault: own, homeInput: 'my rules' });
    expect(other.markdown.split('\n')[2]).toBe('Leave out the `version` input to run the Iris this Action ships with, which lists each rule it ran.');
    // The `command` input ran Iris, so `version` did not: the command is what to leave out, with `version` too where it is not the default.
    const command = await receipt({ lines: [line(1)], version: own, versionDefault: own, commandSet: true, homeInput: 'my rules' });
    expect(command.markdown.split('\n')[2]).toBe('Leave out the `command` input to run the Iris this Action ships with, which lists each rule it ran.');
    const both = await receipt({ lines: [line(1)], version: '0.1.0', versionDefault: own, commandSet: true, homeInput: 'my rules' });
    expect(both.markdown.split('\n')[2]).toBe('Leave out the `command` and `version` inputs to run the Iris this Action ships with, which lists each rule it ran.');
    // An Iris that says what it read: no fix line, whatever the version.
    const said = await receipt({ read: read({ inFile: 1, custom: draft }), lines: [line(1)], version: own, versionDefault: own, homeInput: 'my rules' });
    expect(said.markdown).not.toMatch(/release tag|Leave out/);

    // As a step: the script reads the action.yml beside it.
    const work = mkdtempSync(join(tmpdir(), 'iris-gate-default-'));
    dirs.push(work);
    writeFileSync(join(work, 'receipts.ndjson'), line(1) + '\n');
    writeFileSync(join(work, 'ingest.log'), 'iris-eval ingest: 1 stored, 0 tripped --fail-on any\n');
    const summary = join(work, 'step-summary.md');
    const output = join(work, 'output.txt');
    writeFileSync(summary, '');
    writeFileSync(output, '');
    const env: Record<string, string | undefined> = { ...process.env, GATE_WORK: work, GATE_EXIT_CODE: '0', GATE_TRACES: 'traces.ndjson', GATE_FAIL_ON: 'any', GATE_DATASET: '', GATE_HOME: '/srv/iris', GATE_HOME_INPUT: 'my rules', GATE_VERSION: own, GATE_COMMAND_SET: 'false', GITHUB_STEP_SUMMARY: summary, GITHUB_OUTPUT: output };
    delete env.GATE_RECEIPT_IMPORTED;
    const code = await new Promise<number>((resolve) => spawn(process.execPath, [join(actionDir, 'receipt.mjs')], { env, windowsHide: true }).on('close', (c) => resolve(c ?? -1)));
    expect(code).toBe(0);
    expect(readFileSync(join(work, 'summary.md'), 'utf8').split('\n')[2]).toBe(tag);
  }, SPAWN_TIMEOUT);


  it('end to end: what ingest prints is what the receipt reads: line numbers, your case key, rules that fired, that are off, and that are set aside with what is wrong', async () => {
    const saved = { home: process.env.IRIS_HOME, db: process.env.IRIS_DB_PATH };
    const irisHome = mkdtempSync(join(tmpdir(), 'iris-gate-read-'));
    dirs.push(irisHome);
    process.env.IRIS_HOME = irisHome;
    process.env.IRIS_DB_PATH = join(irisHome, 'iris.db');
    try {
      const store = createCustomRuleStore();
      // Deployed with no severity, so stored at medium: it reports.
      store.deploy(LOCAL_TENANT, { name: 'no_internal_draft', evalType: 'custom', definition: { name: 'no_internal_draft', type: 'excludes_keywords', config: { keywords: ['internal draft'] } } });
      const off = store.deploy(LOCAL_TENANT, { name: 'style_guide', evalType: 'custom', severity: 'high', definition: { name: 'style_guide', type: 'excludes_keywords', config: { keywords: ['lorem'] } } });
      store.setEnabled(LOCAL_TENANT, off.id, false);
      // An entry this version does not accept, written by hand: a min_length rule with no length.
      const file = join(irisHome, 'custom-rules.json');
      const doc = JSON.parse(readFileSync(file, 'utf8')) as { rules: unknown[] };
      doc.rules.push({ id: 'rule-0a1b', name: 'min_answer_length', description: '', evalType: 'custom', severity: 'high', definition: { name: 'min_answer_length', type: 'min_length', config: {} }, enabled: true, createdAt: '2026-05-01T00:00:00.000Z', updatedAt: '2026-05-01T00:00:00.000Z', version: 1 });
      writeFileSync(file, JSON.stringify(doc));
      const before = readFileSync(file);
      let out = '';
      let err = '';
      const sink = (append: (s: string) => void): Writable => new Writable({ write: (chunk, _enc, cb) => (append(chunk.toString()), cb()) });
      // A blank line, then two traces: the second names its own case key.
      const traces = [
        { agent_name: 'bot', input: 'Send the notes.', output: 'Here is the internal draft of the notes.' },
        { agent_name: 'bot', input: 'Send the summary.', output: 'Here is the summary you asked for.', case_key: ' summary-1 ' },
      ];
      const code = await runIngest({
        cliArgs: {},
        evaluate: true,
        failOn: 'any',
        source: 'cli',
        stdin: Readable.from(['\n' + traces.map((t) => JSON.stringify(t)).join('\n') + '\n']),
        stdout: sink((s) => (out += s)),
        stderr: sink((s) => (err += s)),
      });
      expect(readFileSync(file).equals(before), 'ingest wrote nothing to custom-rules.json').toBe(true);
      expect(err).toContain(
        `ingest: Iris ${pkgVersion} read the Iris home ${irisHome}: no ${join(irisHome, 'config.json')}, so default settings; rules from ${file}, 3 in the file; 1 custom rule loaded: no_internal_draft (medium); 0 plugins loaded; not run: style_guide (turned off), min_answer_length (in quarantine)\n`,
      );
      const aside = /ingest: set aside min_answer_length in (.+?custom-rules\.json): its entry does not validate in Iris (\S+): definition\.config\.min_length: /.exec(err);
      expect([aside?.[1], aside?.[2]]).toEqual([file, pkgVersion]);
      const printed = out.trim().split('\n').map((l) => JSON.parse(l) as { line: number; case_key?: string; reported?: string[] });
      expect(printed.map((l) => [l.line, l.case_key ?? null, l.reported ?? []])).toEqual([
        [2, null, ['no_internal_draft']],
        [3, 'summary-1', []],
      ]);
      const { buildReceipt } = await receiptModule();
      const r = buildReceipt({ stdout: out, stderr: err, exitCode: code, tracesPath: 'traces.ndjson', failOn: 'any', dataset: '', home: irisHome, homeInput: '' });
      expect(r.markdown.split('\n')[0]).toBe('### Iris gate: passed: 2 traces judged · your rules: 1 fired without failing the job, 1 turned off, 1 invalid');
      expect(r.markdown).toContain(`**1 of the 3 rules in \`${file}\` loaded:**`);
      expect(r.markdown).toContain('- `no_internal_draft`, severity `medium`: fired on 1 of 2 traces: line 2 of `traces.ndjson`');
      expect(r.markdown).toContain(`<sub>Iris ${pkgVersion} · Iris home: a scratch folder, default settings ·`);
      expect(r.markdown).toContain('- `style_guide`: turned off');
      expect(r.markdown).toContain('- `min_answer_length` needs a positive number at `definition.config.min_length`.');
      // Fixed by hand, the entry loads on the next read.
      const fixed = JSON.parse(readFileSync(file, 'utf8')) as { rules: Array<{ name: string; definition: { config: Record<string, unknown> } }> };
      fixed.rules.find((x) => x.name === 'min_answer_length')!.definition.config = { min_length: 5 };
      writeFileSync(file, JSON.stringify(fixed));
      let again = '';
      await runIngest({ cliArgs: {}, evaluate: true, source: 'cli', stdin: Readable.from([`${JSON.stringify(traces[1])}\n`]), stdout: sink(() => undefined), stderr: sink((s) => (again += s)) });
      expect(again).toContain('2 custom rules loaded: ');
      expect(again).toContain('min_answer_length (high)');
      expect(again).not.toContain('set aside');
      // A pretty-printed document is one trace, at the line it starts on.
      out = '';
      await runIngest({ cliArgs: {}, evaluate: true, source: 'cli', stdin: Readable.from([`\n\n${JSON.stringify(traces[1], null, 2)}\n`]), stdout: sink((s) => (out += s)), stderr: sink(() => undefined) });
      expect((JSON.parse(out.trim()) as { line: number }).line).toBe(3);
    } finally {
      if (saved.home === undefined) delete process.env.IRIS_HOME;
      else process.env.IRIS_HOME = saved.home;
      if (saved.db === undefined) delete process.env.IRIS_DB_PATH;
      else process.env.IRIS_DB_PATH = saved.db;
    }
  }, SPAWN_TIMEOUT);

  it('storedEntryProblems: what deploy_rule finds wrong in an entry, by field; nothing for one that validates', () => {
    const entry = { id: 'rule-1', name: 'r', description: '', evalType: 'custom', severity: 'high', definition: { name: 'r', type: 'min_length', config: {} }, enabled: true, createdAt: 'x', updatedAt: 'x', version: 1 };
    expect(storedEntryProblems(entry)[0]).toMatch(/^definition\.config\.min_length: /);
    expect(storedEntryProblems({ ...entry, severity: 'urgent' }).some((p) => p.startsWith('severity: '))).toBe(true);
    expect(storedEntryProblems({ ...entry, definition: { name: 'r', type: 'min_length', config: { min_length: 5 } } })).toEqual([]);
  });

  it('reportedOf: a rule of your own that answered, failed and has the advisory role; once each', () => {
    const row = (ruleName: string, role: string, passed: boolean, skipped = false, origin = 'custom') => ({ ruleName, role, passed, skipped, origin });
    expect(reportedOf([row('a', 'advisory', false), row('a', 'advisory', false), row('b', 'gate', false), row('c', 'advisory', true), row('d', 'advisory', false, true), row('p', 'advisory', false, false, 'plugin')])).toEqual(['a', 'p']);
    // Iris's own checks that report are left out: a built-in row carries no origin.
    expect(reportedOf([{ ruleName: 'min_output_length', role: 'advisory', passed: false }])).toEqual([]);
  });
});

describe('the comment', () => {
  let server: Server | null = null;
  afterEach(async () => {
    server?.closeAllConnections?.();
    await new Promise<void>((resolve) => (server ? server.close(() => resolve()) : resolve()));
    server = null;
  });

  it('decides from the event: off, not a pull request, a fork, no token, go', async () => {
    const { decide } = await commentModule();
    const pr = { pull_request: { number: 7, head: { repo: { full_name: 'iris-eval/mcp-server', fork: false } } } };
    expect(decide({ comment: 'false', eventName: 'pull_request', event: pr, repository: 'iris-eval/mcp-server', token: 't' })).toEqual({ outcome: 'skipped-off' });
    expect(decide({ comment: 'true', eventName: 'push', event: {}, repository: 'iris-eval/mcp-server', token: 't' })).toEqual({ outcome: 'skipped-not-pr' });
    const fork = { pull_request: { number: 8, head: { repo: { full_name: 'someone/mcp-server', fork: true } } } };
    expect(decide({ comment: 'true', eventName: 'pull_request', event: fork, repository: 'iris-eval/mcp-server', token: 't' })).toEqual({ outcome: 'skipped-fork', number: 8 });
    expect(decide({ comment: 'true', eventName: 'pull_request', event: pr, repository: 'iris-eval/mcp-server', token: '' })).toEqual({ outcome: 'skipped-no-token', number: 7 });
    expect(decide({ comment: 'true', eventName: 'pull_request', event: pr, repository: 'iris-eval/mcp-server', token: 't' })).toEqual({ outcome: 'go', number: 7 });
  });

  it('posts one comment behind the marker, updates it on the next run, and keeps two gates apart by their traces file', async () => {
    const { upsertComment, markerFor } = await commentModule();
    const comments: Array<{ id: number; body: string }> = [];
    const requests: string[] = [];
    server = createServer((req, res) => {
      let body = '';
      req.on('data', (c: Buffer) => {
        body += c.toString();
      });
      req.on('end', () => {
        requests.push(`${req.method} ${req.url} auth=${req.headers.authorization}`);
        res.setHeader('content-type', 'application/json');
        if (req.method === 'GET') {
          res.end(JSON.stringify(comments));
        } else if (req.method === 'POST') {
          const c = { id: comments.length + 1, body: (JSON.parse(body) as { body: string }).body };
          comments.push(c);
          res.statusCode = 201;
          res.end(JSON.stringify(c));
        } else if (req.method === 'PATCH') {
          const id = Number(req.url!.split('/').pop());
          const c = comments.find((x) => x.id === id)!;
          c.body = (JSON.parse(body) as { body: string }).body;
          res.end(JSON.stringify(c));
        }
      });
    });
    await new Promise<void>((resolve) => server!.listen(0, '127.0.0.1', resolve));
    const api = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
    const common = { api, repository: 'iris-eval/mcp-server', number: 7, token: 'ghs_test' };
    expect(await upsertComment({ ...common, marker: markerFor('traces.ndjson'), body: '### Iris gate — first' })).toBe('posted');
    expect(await upsertComment({ ...common, marker: markerFor('traces.ndjson'), body: '### Iris gate — second' })).toBe('updated');
    expect(await upsertComment({ ...common, marker: markerFor('other.ndjson'), body: '### Iris gate — other' })).toBe('posted');
    expect(comments).toHaveLength(2);
    expect(comments[0].body).toBe('<!-- iris-gate:traces.ndjson -->\n### Iris gate — second');
    expect(comments[1].body).toBe('<!-- iris-gate:other.ndjson -->\n### Iris gate — other');
    expect(requests[0]).toBe('GET /repos/iris-eval/mcp-server/issues/7/comments?per_page=100&page=1 auth=Bearer ghs_test');
    expect(requests.some((r) => r.startsWith('PATCH /repos/iris-eval/mcp-server/issues/comments/1 '))).toBe(true);
  });

  it('an API refusal is a warning and skipped-error, never a failed step', async () => {
    server = createServer((_req, res) => {
      res.statusCode = 403;
      res.end('{"message":"Resource not accessible by integration"}');
    });
    await new Promise<void>((resolve) => server!.listen(0, '127.0.0.1', resolve));
    const api = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
    const work = mkdtempSync(join(tmpdir(), 'iris-gate-comment-'));
    dirs.push(work);
    const eventPath = join(work, 'event.json');
    writeFileSync(eventPath, JSON.stringify({ pull_request: { number: 7, head: { repo: { full_name: 'iris-eval/mcp-server', fork: false } } } }));
    const summaryFile = join(work, 'summary.md');
    writeFileSync(summaryFile, '### Iris gate — x');
    const output = join(work, 'output.txt');
    writeFileSync(output, '');
    const env: Record<string, string | undefined> = { ...process.env, GATE_COMMENT: 'true', GATE_TOKEN: 't', GATE_SUMMARY_FILE: summaryFile, GATE_TRACES: 'traces.ndjson', GITHUB_EVENT_NAME: 'pull_request', GITHUB_EVENT_PATH: eventPath, GITHUB_REPOSITORY: 'iris-eval/mcp-server', GITHUB_API_URL: api, GITHUB_OUTPUT: output };
    delete env.GATE_COMMENT_IMPORTED;
    let stdout = '';
    const code = await new Promise<number>((resolve) => {
      const child = spawn(process.execPath, [join(actionDir, 'comment.mjs')], { env, windowsHide: true });
      child.stdout.on('data', (c: Buffer) => {
        stdout += c.toString();
      });
      child.on('close', (c) => resolve(c ?? -1));
    });
    expect(code).toBe(0);
    expect(stdout).toContain('::warning::Iris gate: the comment was not posted (GET comments: HTTP 403)');
    expect(readFileSync(output, 'utf8')).toBe('comment=skipped-error\n');
  }, SPAWN_TIMEOUT);
});

describe('the dogfood job and the fixtures', () => {
  it('ci.yml runs the action against the walk-through fixtures with the dataset seeded, on this checkout’s build, with the comment permission, and asserts each event: a pull request, a pull request from a fork, a push', () => {
    const ci = read('.github/workflows/ci.yml');
    const job = ci.slice(ci.indexOf('  gate-action:'));
    expect(job.length).toBeGreaterThan(0);
    expect(job).toContain('pull-requests: write');
    expect(job).toContain('uses: ./.github/actions/gate');
    expect(job).toContain('traces: tests/fixtures/ci-gate/traces.ndjson');
    expect(job).toContain('traces: tests/fixtures/ci-gate/clean.ndjson');
    expect(job).toContain('dataset: release-gate');
    expect(job).toContain('command: node dist/index.js');
    expect(job).toContain('node scripts/ci/seed-gate-dataset.mjs');
    expect(job).toContain('[ "$LEAK_EXIT" = "1" ]');
    expect(job).toContain('[ "$CLEAN_EXIT" = "0" ]');
    expect(job).toContain('"skipped-not-pr"');
    expect(job).toContain('[ "$AGAIN_COMMENT" = "updated" ]');
    /*
     * A fork's token is read-only, so the action leaves the comment there
     * (decide(), above) and the job must expect that. It expected a posted
     * comment on every pull request, and so failed on every pull request
     * from a fork: the first one an outside contributor opened.
     */
    expect(job).toContain('FROM_FORK: ${{ github.event.pull_request.head.repo.full_name != github.repository }}');
    expect(job).toContain('[ "$EVENT" = "pull_request" ] && [ "$FROM_FORK" = "true" ]');
    expect(job).toContain('[ "$LEAK_COMMENT" = "skipped-fork" ]');
    expect(job).toContain('[ "$AGAIN_COMMENT" = "skipped-fork" ]');
  });

  it('the fixtures are the walk-through: two leaks (one outside the dataset) and one clean answer, each with a case key', () => {
    const traces = read('tests/fixtures/ci-gate/traces.ndjson').trim().split('\n').map((l) => JSON.parse(l) as { case_key: string; output: string });
    expect(traces.map((t) => t.case_key)).toEqual(['deploy-config', 'release-notes', 'scratch-experiment']);
    expect(traces.filter((t) => /AKIA[0-9A-Z]{16}/.test(t.output)).map((t) => t.case_key)).toEqual(['deploy-config', 'scratch-experiment']);
    const clean = read('tests/fixtures/ci-gate/clean.ndjson').trim().split('\n');
    expect(clean).toHaveLength(1);
    expect(JSON.parse(clean[0])).toMatchObject({ case_key: 'release-notes' });
    const seed = read('scripts/ci/seed-gate-dataset.mjs');
    expect(seed).toContain("label: 'release-gate'");
    expect(seed).toContain("caseKey: 'deploy-config'");
    expect(seed).toContain("caseKey: 'release-notes'");
    expect(seed).not.toContain('scratch-experiment');
  });
});
