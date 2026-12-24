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
import { runIngest, readSentence, reportedOf } from '../src/cli/ingest.js';
import { createCustomRuleStore } from '../src/custom-rule-store.js';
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
    buildReceipt: (a: Record<string, unknown>) => { stored: number; evaluated: number; tripped: number; gated: number; markdown: string; emptyGreen: boolean };
    parseRead: (said: string[]) => { home: string; configPath: string; configFound: boolean; custom: number; plugins: number; notRun: string } | null;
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
  });
});

describe('the receipt', () => {
  const stdout = [
    JSON.stringify({ trace_id: 't-leak', evaluation_id: 'e1', passed: false, verdict: { state: 'fail', basis: 'detector_veto', by: ['no_pii'] }, gated: true, tripped: 'detector_veto', spans: [{ rule: 'no_pii', label: 'aws_access_key', source: 'output', start: 44, end: 64 }] }),
    JSON.stringify({ trace_id: 't-clean', evaluation_id: 'e2', passed: true, verdict: { state: 'pass', basis: 'clean', by: [] }, gated: true }),
    JSON.stringify({ trace_id: 't-outside', evaluation_id: 'e3', passed: false, verdict: { state: 'fail', basis: 'detector_veto', by: ['no_pii'] }, gated: false, unjudged: ['within_budget'] }),
    '',
  ].join('\n');
  const stderr = 'iris-eval ingest: 3 stored, 1 tripped --fail-on detector_veto (2 of 3 evaluated in dataset "release-gate")\n';

  it('counts stored, evaluated, tripped and gated from the lines, names the tripped trace with its rules and span labels, and never the text', async () => {
    const { buildReceipt } = await receiptModule();
    const r = buildReceipt({ stdout, stderr, exitCode: 1, tracesPath: 'traces.ndjson', failOn: 'detector_veto', dataset: 'release-gate' });
    expect(r).toMatchObject({ stored: 3, evaluated: 3, tripped: 1, gated: 2, emptyGreen: false });
    expect(r.markdown).toContain('### Iris gate — 1 of 2 tripped `--fail-on detector_veto`');
    expect(r.markdown).toContain('`iris-eval ingest: 3 stored, 1 tripped --fail-on detector_veto (2 of 3 evaluated in dataset "release-gate")`');
    expect(r.markdown).toContain('| `t-leak` | failed | `detector_veto` | no_pii | no_pii: aws_access_key (output 44–64) |');
    expect(r.markdown).not.toContain('t-outside` | `detector_veto` | no_pii |'); // outside the gate: not a tripped row
    expect(r.markdown).toContain('| `detector_veto` | 2 |');
    expect(r.markdown).toContain('| `clean` | 1 |');
    expect(r.markdown).toContain('Unjudged questions: `within_budget` (1)');
    expect(r.markdown).toContain('dataset `release-gate`: 2 in the gate');
    expect(r.markdown).not.toMatch(/AKIA|access key/);
  });

  it('a clean run says so; an empty file is never green', async () => {
    const { buildReceipt } = await receiptModule();
    const clean = buildReceipt({ stdout: JSON.stringify({ trace_id: 't', evaluation_id: 'e', passed: true, verdict: { state: 'pass', basis: 'clean', by: [] } }) + '\n', stderr: 'iris-eval ingest: 1 stored, 0 tripped --fail-on any\n', exitCode: 0, tracesPath: 'clean.ndjson', failOn: 'any', dataset: '' });
    expect(clean).toMatchObject({ stored: 1, tripped: 0, gated: 1, emptyGreen: false });
    expect(clean.markdown).toContain('### Iris gate — 1 stored, nothing tripped `--fail-on any`');
    const empty = buildReceipt({ stdout: '', stderr: 'iris-eval ingest: 0 stored, 0 tripped --fail-on any\n', exitCode: 0, tracesPath: 'never-written.ndjson', failOn: 'any', dataset: '' });
    expect(empty.emptyGreen).toBe(true);
    expect(empty.markdown).toContain('**No trace was read from `never-written.ndjson`.**');
  });

  it('a trace that tripped on a later layer shows every layer, with the rules of each', async () => {
    const { buildReceipt } = await receiptModule();
    const masked = JSON.stringify({
      trace_id: 't-both',
      evaluation_id: 'e1',
      passed: false,
      verdict: { state: 'fail', basis: 'policy_gate', by: ['cost_under_threshold'], also: [{ basis: 'detector_veto', state: 'fail', by: ['no_pii'] }] },
      tripped: 'detector_veto',
      spans: [{ rule: 'no_pii', label: 'SSN', source: 'output', start: 38, end: 49 }],
    });
    const r = buildReceipt({ stdout: masked + '\n', stderr: 'iris-eval ingest: 1 stored, 1 tripped --fail-on detector_veto\n', exitCode: 1, tracesPath: 'traces.ndjson', failOn: 'detector_veto', dataset: '' });
    expect(r.markdown).toContain('| `t-both` | failed | `policy_gate` + `detector_veto` | cost_under_threshold, no_pii | no_pii: SSN (output 38–49) |');
  });

  it('a gate that did not judge every trace says which sentence refused it; allow-empty is the one declared exception', async () => {
    const { buildReceipt } = await receiptModule();
    const line = JSON.stringify({ trace_id: 't', evaluation_id: 'e', passed: true, verdict: { state: 'pass', basis: 'clean', by: [] } }) + '\n';
    const stderr = [
      'iris-eval ingest: rejected a trace — evaluate needs an output to score; nothing was stored for it',
      'iris-eval ingest: 1 stored, 0 tripped --fail-on any, 1 rejected',
      'iris-eval ingest: 1 trace was rejected and never judged, so --fail-on any cannot pass. Fix the trace named above, or leave it out.',
      '',
    ].join('\n');
    const refused = buildReceipt({ stdout: line, stderr, exitCode: 2, tracesPath: 'traces.ndjson', failOn: 'any', dataset: '' });
    expect(refused.markdown).toContain('### Iris gate — `iris-eval ingest` exited 2');
    expect(refused.markdown).toContain('**The gate did not pass.** `iris-eval ingest: 1 trace was rejected and never judged, so --fail-on any cannot pass.');
    expect(refused.emptyGreen).toBe(false);
    const none = 'iris-eval ingest: 0 stored, 0 tripped --fail-on any\niris-eval ingest: no trace was read from never-written.ndjson, so --fail-on any judged nothing and cannot pass. Pass --allow-empty if an empty run is expected.\n';
    const empty = buildReceipt({ stdout: '', stderr: none, exitCode: 2, tracesPath: 'never-written.ndjson', failOn: 'any', dataset: '' });
    expect(empty.markdown).toContain('**The gate did not pass.** `iris-eval ingest: no trace was read from never-written.ndjson');
    expect(empty.emptyGreen).toBe(false);
    const allowed = buildReceipt({ stdout: '', stderr: 'iris-eval ingest: 0 stored, 0 tripped --fail-on any\n', exitCode: 0, tracesPath: 'shard-3.ndjson', failOn: 'any', dataset: '', allowEmpty: true });
    expect(allowed.emptyGreen, 'declared expected, so not failed here').toBe(false);
    expect(allowed.markdown).toContain('`allow-empty` is set: nothing was judged, and that was declared expected.');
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
    const env = { ...process.env, GATE_RECEIPT_IMPORTED: '', GATE_WORK: work, GATE_EXIT_CODE: '1', GATE_TRACES: 'traces.ndjson', GATE_FAIL_ON: 'detector_veto', GATE_DATASET: 'release-gate', GATE_HOME: '/runner/temp/iris', GATE_HOME_INPUT: '', GITHUB_STEP_SUMMARY: summary, GITHUB_OUTPUT: output };
    delete (env as Record<string, string | undefined>).GATE_RECEIPT_IMPORTED;
    const code = await new Promise<number>((resolve) => spawn(process.execPath, [join(actionDir, 'receipt.mjs')], { env, windowsHide: true }).on('close', (c) => resolve(c ?? -1)));
    expect(code).toBe(0);
    expect(readFileSync(join(work, 'summary.md'), 'utf8')).toContain('1 of 2 tripped');
    expect(readFileSync(summary, 'utf8')).toContain('1 of 2 tripped');
    // The home from the step's env: this log is from a version that does not say what it read.
    expect(readFileSync(summary, 'utf8')).toContain('**Iris home** `/runner/temp/iris` (a scratch folder, gone after the job).');
    expect(readFileSync(output, 'utf8').replace(/\r\n/g, '\n')).toContain('stored=3\nevaluated=3\ntripped=1\ngated=2\nsummary-file=');
    writeFileSync(join(work, 'receipts.ndjson'), '');
    const emptyCode = await new Promise<number>((resolve) => spawn(process.execPath, [join(actionDir, 'receipt.mjs')], { env: { ...env, GATE_EXIT_CODE: '0' }, windowsHide: true }).on('close', (c) => resolve(c ?? -1)));
    expect(emptyCode).toBe(1);
  }, SPAWN_TIMEOUT);
});

describe('the receipt opens with what the run read', () => {
  const clean = JSON.stringify({ trace_id: 't', evaluation_id: 'e', passed: true, verdict: { state: 'pass', basis: 'clean', by: [] } }) + '\n';
  const count = 'iris-eval ingest: 1 stored, 0 tripped --fail-on any';
  const said = (read: string) => `${read}\n${count}\n`;
  const home = '/home/runner/work/_temp/iris';

  it('the home, the settings file it found, and the rules it loaded, ahead of the count', async () => {
    const { buildReceipt } = await receiptModule();
    const read = readSentence({ home: '/srv/iris', configPath: '/srv/iris/config.json', configFound: true, custom: 2, plugins: 1, off: 0, quarantined: 0 });
    const r = buildReceipt({ stdout: clean, stderr: said(read), exitCode: 0, tracesPath: 't.ndjson', failOn: 'any', dataset: '', home: '/srv/iris', homeInput: '/srv/iris' });
    const line = '**Iris home** `/srv/iris`: settings from `config.json`; 2 custom rules and 1 plugin loaded.';
    expect(r.markdown).toContain(line);
    expect(r.markdown.indexOf(line)).toBeLessThan(r.markdown.indexOf(`\`${count}\``));
    expect(r.markdown).not.toContain('No custom rule ran');
  });

  it('a scratch home with no settings and none of your rules says so, and how to point iris-home at yours', async () => {
    const { buildReceipt } = await receiptModule();
    const read = readSentence({ home, configPath: `${home}/config.json`, configFound: false, custom: 0, plugins: 0, off: 0, quarantined: 0 });
    const r = buildReceipt({ stdout: clean, stderr: said(read), exitCode: 0, tracesPath: 't.ndjson', failOn: 'any', dataset: '', home, homeInput: '' });
    expect(r.markdown).toContain(`**Iris home** \`${home}\` (a scratch folder, gone after the job): no \`config.json\`, so default settings; 0 custom rules and 0 plugins loaded.`);
    expect(r.markdown).toContain('No custom rule ran. To run yours, set the `iris-home` input to a folder that holds your `custom-rules.json`.');
  });

  it('rules on disk that did not run are named, and the pointer is left out: the folder is the right one', async () => {
    const { buildReceipt } = await receiptModule();
    const read = readSentence({ home: '/srv/iris', configPath: '/srv/iris/config.json', configFound: true, custom: 0, plugins: 0, off: 1, quarantined: 2 });
    const r = buildReceipt({ stdout: clean, stderr: said(read), exitCode: 0, tracesPath: 't.ndjson', failOn: 'any', dataset: '', home: '/srv/iris', homeInput: '/srv/iris' });
    expect(r.markdown).toContain('0 custom rules and 0 plugins loaded. Not run: 1 custom rule turned off, 2 custom rules in quarantine.');
    expect(r.markdown).not.toContain('No custom rule ran');
  });

  it('settings from a file outside the home are named by their whole path', async () => {
    const { parseRead } = await receiptModule();
    const read = readSentence({ home: '/srv/iris', configPath: '/etc/iris/gate.json', configFound: true, custom: 1, plugins: 0, off: 0, quarantined: 0 });
    expect(parseRead([read])).toEqual({ home: '/srv/iris', configPath: '/etc/iris/gate.json', configFound: true, custom: 1, plugins: 0, notRun: '' });
    const windows = readSentence({ home: 'D:\\a\\_temp\\iris', configPath: 'D:\\a\\_temp\\iris\\config.json', configFound: false, custom: 1, plugins: 0, off: 0, quarantined: 0 });
    expect(parseRead([windows])).toMatchObject({ home: 'D:\\a\\_temp\\iris', configPath: 'D:\\a\\_temp\\iris\\config.json', configFound: false, custom: 1 });
  });

  it('names the rules that fired and decided nothing, with how many traces each fired on', async () => {
    const { buildReceipt } = await receiptModule();
    const read = readSentence({ home: '/srv/iris', configPath: '/srv/iris/config.json', configFound: true, custom: 1, plugins: 0, off: 0, quarantined: 0 });
    const line = (id: string, reported?: string[]) => JSON.stringify({ trace_id: id, evaluation_id: `e-${id}`, passed: true, verdict: { state: 'pass', basis: 'clean', by: [] }, ...(reported ? { reported } : {}) });
    const stdout = [line('a', ['no_internal_draft']), line('b', ['no_internal_draft', 'team_policy']), line('c')].join('\n') + '\n';
    const r = buildReceipt({ stdout, stderr: said(read), exitCode: 0, tracesPath: 't.ndjson', failOn: 'any', dataset: '', home: '/srv/iris', homeInput: '/srv/iris' });
    expect(r.markdown).toContain('**2 rules of your own fired and decided nothing:** `no_internal_draft` on 2 traces, `team_policy` on 1. To have a custom rule fail runs, deploy it with severity `high`.');
    const none = buildReceipt({ stdout: line('c') + '\n', stderr: said(read), exitCode: 0, tracesPath: 't.ndjson', failOn: 'any', dataset: '', home: '/srv/iris', homeInput: '/srv/iris' });
    expect(none.markdown).not.toContain('decided nothing');
  });

  it('a version that does not say what it read: the home the action gave it, and that much said; nothing on a run that stopped', async () => {
    const { buildReceipt } = await receiptModule();
    const r = buildReceipt({ stdout: clean, stderr: `${count}\n`, exitCode: 0, tracesPath: 't.ndjson', failOn: 'any', dataset: '', home, homeInput: '' });
    expect(r.markdown).toContain(`**Iris home** \`${home}\` (a scratch folder, gone after the job). The Iris version that ran does not say which settings and rules it read.`);
    expect(r.markdown).not.toContain('No custom rule ran');
    const stopped = buildReceipt({ stdout: '', stderr: 'iris-eval ingest: --file x is not a file. Nothing was read.\n', exitCode: 2, tracesPath: 'x', failOn: 'any', dataset: '', home, homeInput: '' });
    expect(stopped.markdown).not.toContain('Iris home');
    // Called as before, with no home: the receipt is as it was.
    const bare = buildReceipt({ stdout: clean, stderr: `${count}\n`, exitCode: 0, tracesPath: 't.ndjson', failOn: 'any', dataset: '' });
    expect(bare.markdown).not.toContain('Iris home');
  });

  it('end to end: what ingest prints is what the receipt reads, for a rule of your own that fired and decided nothing', async () => {
    const saved = { home: process.env.IRIS_HOME, db: process.env.IRIS_DB_PATH };
    const irisHome = mkdtempSync(join(tmpdir(), 'iris-gate-read-'));
    dirs.push(irisHome);
    process.env.IRIS_HOME = irisHome;
    process.env.IRIS_DB_PATH = join(irisHome, 'iris.db');
    try {
      // Deployed with no severity, so stored at medium: it reports.
      createCustomRuleStore().deploy(LOCAL_TENANT, { name: 'no_internal_draft', evalType: 'custom', definition: { name: 'no_internal_draft', type: 'excludes_keywords', config: { keywords: ['internal draft'] } } });
      let out = '';
      let err = '';
      const sink = (append: (s: string) => void): Writable => new Writable({ write: (chunk, _enc, cb) => (append(chunk.toString()), cb()) });
      const traces = [
        { agent_name: 'bot', input: 'Send the notes.', output: 'Here is the internal draft of the notes.' },
        { agent_name: 'bot', input: 'Send the summary.', output: 'Here is the summary you asked for.' },
      ];
      const code = await runIngest({
        cliArgs: {},
        evaluate: true,
        failOn: 'any',
        source: 'cli',
        stdin: Readable.from([traces.map((t) => JSON.stringify(t)).join('\n') + '\n']),
        stdout: sink((s) => (out += s)),
        stderr: sink((s) => (err += s)),
      });
      const lines = out.trim().split('\n').map((l) => JSON.parse(l) as { reported?: string[] });
      expect(lines.map((l) => l.reported ?? [])).toEqual([['no_internal_draft'], []]);
      const { buildReceipt } = await receiptModule();
      const r = buildReceipt({ stdout: out, stderr: err, exitCode: code, tracesPath: 'traces.ndjson', failOn: 'any', dataset: '', home: irisHome, homeInput: '' });
      expect(r.markdown).toContain(`**Iris home** \`${irisHome}\` (a scratch folder, gone after the job): no \`config.json\`, so default settings; 1 custom rule and 0 plugins loaded.`);
      expect(r.markdown).toContain('**1 rule of your own fired and decided nothing:** `no_internal_draft` on 1 trace.');
      // Settings in the home are found, and named.
      writeFileSync(join(irisHome, 'config.json'), '{}');
      err = '';
      await runIngest({ cliArgs: {}, evaluate: true, source: 'cli', stdin: Readable.from([`${JSON.stringify(traces[1])}\n`]), stdout: sink(() => undefined), stderr: sink((s) => (err += s)) });
      expect(err).toContain(`ingest: read the Iris home ${irisHome}: settings from ${join(irisHome, 'config.json')}; 1 custom rule and 0 plugins loaded\n`);
    } finally {
      if (saved.home === undefined) delete process.env.IRIS_HOME;
      else process.env.IRIS_HOME = saved.home;
      if (saved.db === undefined) delete process.env.IRIS_DB_PATH;
      else process.env.IRIS_DB_PATH = saved.db;
    }
  }, SPAWN_TIMEOUT);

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
