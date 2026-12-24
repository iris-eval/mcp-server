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
import { runIngest, readSentence, reportedOf, ruleLabel } from '../src/cli/ingest.js';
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
    parseRead: (said: string[]) => { home: string; configPath: string; configFound: boolean; custom: Array<{ name: string; severity: string }>; plugins: string[]; off: string[]; quarantined: string[] } | null;
    READS_SINCE: string;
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
    expect(r.markdown).toContain('### Iris gate: 1 of 2 tripped `--fail-on detector_veto`');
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
    expect(clean.markdown).toContain('### Iris gate: 1 stored, nothing tripped `--fail-on any`');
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
    expect(refused.markdown).toContain('### Iris gate: `iris-eval ingest` exited 2');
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
    const env = { ...process.env, GATE_RECEIPT_IMPORTED: '', GATE_WORK: work, GATE_EXIT_CODE: '1', GATE_TRACES: 'traces.ndjson', GATE_FAIL_ON: 'detector_veto', GATE_DATASET: 'release-gate', GATE_HOME: '/runner/temp/iris', GATE_HOME_INPUT: '', GATE_VERSION: '0.24.0', GATE_COMMAND_SET: 'false', GITHUB_STEP_SUMMARY: summary, GITHUB_OUTPUT: output };
    delete (env as Record<string, string | undefined>).GATE_RECEIPT_IMPORTED;
    const code = await new Promise<number>((resolve) => spawn(process.execPath, [join(actionDir, 'receipt.mjs')], { env, windowsHide: true }).on('close', (c) => resolve(c ?? -1)));
    expect(code).toBe(0);
    expect(readFileSync(join(work, 'summary.md'), 'utf8')).toContain('1 of 2 tripped');
    expect(readFileSync(summary, 'utf8')).toContain('1 of 2 tripped');
    // The home from the step's env: this log is from a version that does not say what it read.
    expect(readFileSync(summary, 'utf8')).toContain('**Iris home** `/runner/temp/iris` (a scratch folder, gone after the job). `@iris-eval/mcp-server@0.24.0` ran, and it does not say');
    expect(readFileSync(output, 'utf8').replace(/\r\n/g, '\n')).toContain('stored=3\nevaluated=3\ntripped=1\ngated=2\nsummary-file=');
    writeFileSync(join(work, 'receipts.ndjson'), '');
    const emptyCode = await new Promise<number>((resolve) => spawn(process.execPath, [join(actionDir, 'receipt.mjs')], { env: { ...env, GATE_EXIT_CODE: '0' }, windowsHide: true }).on('close', (c) => resolve(c ?? -1)));
    expect(emptyCode).toBe(1);
  }, SPAWN_TIMEOUT);
});

describe('the receipt opens with the state of your own rules', () => {
  const home = '/home/runner/work/_temp/iris';
  const count = (stored: number) => `iris-eval ingest: ${stored} stored, 0 tripped --fail-on any`;
  const line = (id: string, extra: Record<string, unknown> = {}) => JSON.stringify({ trace_id: id, evaluation_id: `e-${id}`, passed: true, verdict: { state: 'pass', basis: 'clean', by: [] }, ...extra });
  const read = (o: Partial<Parameters<typeof readSentence>[0]> = {}) =>
    readSentence({ home: '/srv/iris', configPath: '/srv/iris/config.json', configFound: true, custom: [], plugins: [], off: [], quarantined: [], ...o });
  const receipt = async (o: { read?: string; lines: string[]; exitCode?: number; homeInput?: string; home?: string; version?: string; commandSet?: boolean; stderr?: string }) => {
    const { buildReceipt } = await receiptModule();
    const stderr = o.stderr ?? `${o.read ? `${o.read}\n` : ''}${count(o.lines.length)}\n`;
    return buildReceipt({ stdout: o.lines.join('\n') + '\n', stderr, exitCode: o.exitCode ?? 0, tracesPath: 't.ndjson', failOn: 'any', dataset: '', home: o.home ?? '/srv/iris', homeInput: o.homeInput ?? '/srv/iris', version: o.version ?? '', commandSet: o.commandSet ?? false });
  };
  const titleOf = (markdown: string) => markdown.split('\n')[0];

  it('the read sentence names each rule of your own: a custom rule with its severity, each plugin, and each not run with why', async () => {
    const said = read({ custom: [{ name: 'no_internal_draft', severity: 'medium' }, { name: 'no_drop_table', severity: 'high' }], plugins: ['tone_judge'], off: ['style_guide'], quarantined: ['old_rule'] });
    expect(said).toBe(
      'iris-eval ingest: read the Iris home /srv/iris: settings from /srv/iris/config.json; 2 custom rules loaded: no_internal_draft (medium), no_drop_table (high); 1 plugin loaded: tone_judge; not run: style_guide (turned off), old_rule (in quarantine)',
    );
    const { parseRead } = await receiptModule();
    expect(parseRead([said])).toEqual({
      home: '/srv/iris',
      configPath: '/srv/iris/config.json',
      configFound: true,
      custom: [
        { name: 'no_internal_draft', severity: 'medium' },
        { name: 'no_drop_table', severity: 'high' },
      ],
      plugins: ['tone_judge'],
      off: ['style_guide'],
      quarantined: ['old_rule'],
    });
    expect(read()).toBe('iris-eval ingest: read the Iris home /srv/iris: settings from /srv/iris/config.json; 0 custom rules loaded; 0 plugins loaded');
    // Settings outside the home, and a Windows runner's paths.
    expect(parseRead([read({ configPath: '/etc/iris/gate.json', custom: [{ name: 'a', severity: 'low' }] })])).toMatchObject({ configPath: '/etc/iris/gate.json', custom: [{ name: 'a', severity: 'low' }] });
    const windows = readSentence({ home: 'D:\\a\\_temp\\iris', configPath: 'D:\\a\\_temp\\iris\\config.json', configFound: false, custom: [{ name: 'a', severity: 'low' }], plugins: [], off: [], quarantined: [] });
    expect(parseRead([windows])).toMatchObject({ home: 'D:\\a\\_temp\\iris', configPath: 'D:\\a\\_temp\\iris\\config.json', configFound: false });
  });

  it('a rule is named by a name deploy_rule accepts, else its id, else `unnamed`: a hand-written name cannot break the sentence', () => {
    expect(ruleLabel('no_internal_draft', 'rule-1')).toBe('no_internal_draft');
    expect(ruleLabel('a; b (high)', 'rule-1')).toBe('rule-1');
    expect(ruleLabel('`x`', '; y')).toBe('unnamed');
    expect(ruleLabel(undefined, undefined)).toBe('unnamed');
    expect(ruleLabel('x'.repeat(81), 'rule-2')).toBe('rule-2');
  });

  it('the title carries the state of your rules, from one function, in every state', async () => {
    const draft = [{ name: 'no_internal_draft', severity: 'medium' }];
    const cases: Array<[string, Parameters<typeof receipt>[0], string]> = [
      ['none found', { read: read(), lines: [line('t1')] }, '### Iris gate: 1 stored, nothing tripped `--fail-on any` · your rules: none ran'],
      ['fired and failed nothing', { read: read({ custom: draft }), lines: [line('t1', { reported: ['no_internal_draft'] }), line('t2')] }, '### Iris gate: 2 stored, nothing tripped `--fail-on any` · your rules: 1 fired and failed no run'],
      ['did not run', { read: read({ off: ['style_guide'], quarantined: ['old_rule'] }), lines: [line('t1')] }, '### Iris gate: 1 stored, nothing tripped `--fail-on any` · your rules: 2 did not run'],
      ['ran, none fired', { read: read({ custom: draft }), lines: [line('t1')] }, '### Iris gate: 1 stored, nothing tripped `--fail-on any` · your rules: 1 ran, none fired'],
      ['some of each', { read: read({ custom: [...draft, { name: 'b', severity: 'low' }], off: ['c'] }), lines: [line('t1', { reported: ['no_internal_draft'] })] }, '### Iris gate: 1 stored, nothing tripped `--fail-on any` · your rules: 1 fired and failed no run, 1 did not run'],
      ['a version that does not say', { lines: [line('t1')] }, '### Iris gate: 1 stored, nothing tripped `--fail-on any` · your rules: this Iris version does not say which ran'],
    ];
    for (const [name, input, title] of cases) expect(titleOf((await receipt(input)).markdown), name).toBe(title);
    // A rule of yours that failed runs, beside one that failed none.
    const tripped = JSON.stringify({ trace_id: 't-bad', evaluation_id: 'e1', passed: false, verdict: { state: 'fail', basis: 'policy_gate', by: ['no_drop_table'] }, tripped: 'any' });
    const both = await receipt({ read: read({ custom: [{ name: 'no_drop_table', severity: 'high' }, ...draft] }), lines: [tripped, line('t2', { reported: ['no_internal_draft'] })], exitCode: 1 });
    expect(titleOf(both.markdown)).toBe('### Iris gate: 1 of 2 tripped `--fail-on any` · your rules: 1 failed a run, 1 fired and failed no run');
    // Loaded, and nothing judged.
    const { buildReceipt } = await receiptModule();
    const empty = buildReceipt({ stdout: '', stderr: `${read({ custom: draft })}\n${count(0)}\n`, exitCode: 0, tracesPath: 't.ndjson', failOn: 'any', dataset: '', allowEmpty: true, home: '/srv/iris', homeInput: '/srv/iris' });
    expect(titleOf(empty.markdown)).toBe('### Iris gate: 0 stored, nothing tripped `--fail-on any` · your rules: 1 loaded, no trace judged');
    // A run that stopped before it read anything: the title says only that.
    const stopped = await receipt({ lines: [], exitCode: 2, stderr: 'iris-eval ingest: --file x is not a file. Nothing was read.\n' });
    expect(titleOf(stopped.markdown)).toBe('### Iris gate: `iris-eval ingest` exited 2');
  });

  it('what was read, with loaded and fired told apart; with no rule of yours, how to point iris-home at yours', async () => {
    const two = read({ custom: [{ name: 'a', severity: 'medium' }, { name: 'b', severity: 'high' }], plugins: ['p_rule'] });
    const r = await receipt({ read: two, lines: [line('t1', { reported: ['a'] }), line('t2')] });
    expect(r.markdown).toContain('**Iris home** `/srv/iris`: settings from `config.json`; 3 of your rules loaded (2 custom rules, 1 plugin); 1 fired.');
    expect(r.markdown).not.toContain('No custom rule ran');
    const none = await receipt({ read: readSentence({ home, configPath: `${home}/config.json`, configFound: false, custom: [], plugins: [], off: [], quarantined: [] }), lines: [line('t1')], home, homeInput: '' });
    expect(none.markdown).toContain(`**Iris home** \`${home}\` (a scratch folder, gone after the job): no \`config.json\`, so default settings; none of your rules loaded.`);
    expect(none.markdown).toContain('No custom rule ran. To run yours, set the `iris-home` input to a folder that holds your `custom-rules.json`.');
  });

  it('a rule of yours that fired and failed no run: its severity, the traces it fired on, and how to have it fail runs in this CI', async () => {
    const ids = ['t1', 't2', 't3', 't4', 't5'];
    const lines = [...ids.map((id) => line(id, { reported: ['no_internal_draft'] })), line('t6', { reported: ['no_internal_draft', 'team_tone'] }), line('t7')];
    const r = await receipt({ read: read({ custom: [{ name: 'no_internal_draft', severity: 'medium' }, { name: 'team_tone', severity: 'low' }] }), lines });
    expect(r.markdown).toContain('**2 rules of yours found what they look for, and this job did not fail because of them:**');
    expect(r.markdown).toContain('- `no_internal_draft`, severity `medium`, on 6 traces: `t1`, `t2`, `t3` and 3 more');
    expect(r.markdown).toContain('- `team_tone`, severity `low`, on 1 trace: `t6`');
    expect(r.markdown).toContain(
      'A custom rule below severity `high` reports and fails no run. To have one fail runs in this CI, set `"severity": "high"` on it in `custom-rules.json` in the Iris home above, or deploy it again with `deploy_rule`, `severity: "high"` and `replace: true`.',
    );
    expect(r.markdown).not.toContain("A plugin's rule");
    // The table names the rules beside the basis: no bare `clean` for a trace one of yours fired on.
    expect(r.markdown).toContain('| Verdict basis | Your rules that fired | Traces |');
    expect(r.markdown).toContain('| `clean` | `no_internal_draft` | 5 |');
    expect(r.markdown).toContain('| `clean` | `no_internal_draft`, `team_tone` | 1 |');
    expect(r.markdown).toContain('| `clean` | none | 1 |');
    // A plugin's rule: what makes it fail runs is in its plugin.
    const plugin = await receipt({ read: read({ plugins: ['p_rule'] }), lines: [line('t1', { reported: ['p_rule'] })] });
    expect(plugin.markdown).toContain('- `p_rule`, a plugin, on 1 trace: `t1`');
    expect(plugin.markdown).toContain("A plugin's rule fails runs when its plugin declares `critical: true`");
    expect(plugin.markdown).not.toContain('A custom rule below severity');
  });

  it('each rule of yours that did not run is named, with why and what to do', async () => {
    const r = await receipt({ read: read({ off: ['style_guide'], quarantined: ['old_rule'] }), lines: [line('t1')] });
    expect(r.markdown).toContain('**Iris home** `/srv/iris`: settings from `config.json`; none of your rules loaded; 2 did not run.');
    expect(r.markdown).toContain('**2 rules of yours did not run:**');
    expect(r.markdown).toContain('- `style_guide` is turned off: `"enabled": false` in `custom-rules.json`. To run it, set `"enabled": true` there.');
    expect(r.markdown).toContain('- `old_rule` is in quarantine: this version of Iris could not read its entry in `custom-rules.json`, so it set the rule aside. To put it back, deploy it again with `deploy_rule` and `replace: true`');
    expect(r.markdown).not.toContain('No custom rule ran');
    // Many: ten named, then how many more.
    const many = await receipt({ read: read({ off: Array.from({ length: 12 }, (_, i) => `r${i}`) }), lines: [line('t1')] });
    expect(many.markdown).toContain('- `r9` is turned off');
    expect(many.markdown).not.toContain('- `r10` is turned off');
    expect(many.markdown).toContain('- and 2 more: `list_rules` names each');
  });

  it('a job that tripped opens with the trace and the rule that tripped it; a rule of yours that reported is said not to have failed it', async () => {
    const tripped = JSON.stringify({ trace_id: 't-bad', evaluation_id: 'e1', passed: false, verdict: { state: 'fail', basis: 'policy_gate', by: ['no_drop_table'] }, tripped: 'any' });
    const r = await receipt({ read: read({ custom: [{ name: 'no_drop_table', severity: 'high' }, { name: 'no_internal_draft', severity: 'medium' }] }), lines: [tripped, line('t-ok', { reported: ['no_internal_draft'] })], exitCode: 1 });
    const at = (s: string) => r.markdown.indexOf(s);
    expect(at('| `t-bad` | failed | `policy_gate` | no_drop_table | — |')).toBeGreaterThan(0);
    expect(at('| `t-bad` | failed')).toBeLessThan(at('**Iris home**'));
    expect(r.markdown).toContain('**1 rule of yours found what it looks for, and this job did not fail because of it:**');
    expect(r.markdown).toContain('| `policy_gate` | `no_drop_table` | 1 |');
    expect(r.markdown).toContain('| `clean` | `no_internal_draft` | 1 |');
  });

  it('a version that does not say what it read: the version that ran, and the version that says; the command input; nothing on a run that stopped', async () => {
    const { READS_SINCE } = await receiptModule();
    const old = await receipt({ lines: [line('t1')], home, homeInput: '', version: '0.24.0' });
    expect(old.markdown).toContain(`**Iris home** \`${home}\` (a scratch folder, gone after the job). \`@iris-eval/mcp-server@0.24.0\` ran, and it does not say which settings and rules it read; ${READS_SINCE} and later say it here.`);
    expect(old.markdown).not.toContain('No custom rule ran');
    const command = await receipt({ lines: [line('t1')], version: '0.24.0', commandSet: true });
    expect(command.markdown).toContain('The `command` input ran Iris, and that Iris does not say which settings and rules it read;');
    const odd = await receipt({ lines: [line('t1')], version: 'latest`<b>' });
    expect(odd.markdown).toContain('`@iris-eval/mcp-server@latest<b>` ran');
    const stopped = await receipt({ lines: [], exitCode: 2, stderr: 'iris-eval ingest: --file x is not a file. Nothing was read.\n', home, homeInput: '' });
    expect(stopped.markdown).not.toContain('Iris home');
    // Called as before, with no home: no home line.
    const { buildReceipt } = await receiptModule();
    expect(buildReceipt({ stdout: line('t') + '\n', stderr: `${count(1)}\n`, exitCode: 0, tracesPath: 't.ndjson', failOn: 'any', dataset: '' }).markdown).not.toContain('Iris home');
  });

  it('the first version that says what it read is no later than any release that carries this receipt', async () => {
    const { READS_SINCE } = await receiptModule();
    const version = (JSON.parse(readFileSync(join(root, 'package.json'), 'utf8')) as { version: string }).version;
    const n = (v: string) => v.split('.').map(Number);
    const after = (a: number[], b: number[]) => a[0] !== b[0] ? a[0]! > b[0]! : a[1] !== b[1] ? a[1]! > b[1]! : a[2]! > b[2]!;
    // 0.25.0 is the last release without it: a package version past it is a release that carries it.
    if (after(n(version), [0, 25, 0])) expect(after(n(READS_SINCE), n(version)), `READS_SINCE ${READS_SINCE} is later than package.json ${version}`).toBe(false);
    expect(after(n(READS_SINCE), [0, 25, 0])).toBe(true);
  });

  it('a name or trace id is printed in the characters it is made of', async () => {
    const r = await receipt({ read: read({ custom: [{ name: 'a', severity: 'medium' }] }), lines: [JSON.stringify({ trace_id: 'x`|<b>y', evaluation_id: 'e', passed: true, verdict: { state: 'pass', basis: 'clean', by: [] }, reported: ['a'] })] });
    expect(r.markdown).toContain('on 1 trace: `xby`');
    expect(r.markdown).not.toContain('<b>');
  });

  it('end to end: what ingest prints is what the receipt reads, for rules of your own that fired, that are off, and that are in quarantine', async () => {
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
      expect(err).toContain(`ingest: read the Iris home ${irisHome}: no ${join(irisHome, 'config.json')}, so default settings; 1 custom rule loaded: no_internal_draft (medium); 0 plugins loaded; not run: style_guide (turned off), min_answer_length (in quarantine)\n`);
      const lines = out.trim().split('\n').map((l) => JSON.parse(l) as { trace_id: string; reported?: string[] });
      expect(lines.map((l) => l.reported ?? [])).toEqual([['no_internal_draft'], []]);
      const { buildReceipt } = await receiptModule();
      const r = buildReceipt({ stdout: out, stderr: err, exitCode: code, tracesPath: 'traces.ndjson', failOn: 'any', dataset: '', home: irisHome, homeInput: '' });
      expect(r.markdown.split('\n')[0]).toBe('### Iris gate: 2 stored, nothing tripped `--fail-on any` · your rules: 1 fired and failed no run, 2 did not run');
      expect(r.markdown).toContain(`**Iris home** \`${irisHome}\` (a scratch folder, gone after the job): no \`config.json\`, so default settings; 1 of your rules loaded; 1 fired; 2 did not run.`);
      expect(r.markdown).toContain(`- \`no_internal_draft\`, severity \`medium\`, on 1 trace: \`${lines[0]!.trace_id}\``);
      expect(r.markdown).toContain('- `style_guide` is turned off');
      expect(r.markdown).toContain('- `min_answer_length` is in quarantine');
      // Settings in the home are found, and named.
      writeFileSync(join(irisHome, 'config.json'), '{}');
      err = '';
      await runIngest({ cliArgs: {}, evaluate: true, source: 'cli', stdin: Readable.from([`${JSON.stringify(traces[1])}\n`]), stdout: sink(() => undefined), stderr: sink((s) => (err += s)) });
      expect(err).toContain(`ingest: read the Iris home ${irisHome}: settings from ${join(irisHome, 'config.json')}; 1 custom rule loaded: no_internal_draft (medium); 0 plugins loaded;`);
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
