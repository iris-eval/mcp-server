/*
 * The two required macOS checks run on a pull request when it changes code
 * macOS can break in its own way, on every other run, and whenever the gate
 * that decides cannot say.
 *
 * GitHub reports a skipped job as a passed check, even a required one. So
 * the gate must fail closed: a pull request skips `test (22, macOS)` and
 * `Real clients (macos-latest)` only when scripts/ci/macos-gate.mjs read the
 * whole file list and answered `false` (ci.yml's changes job asks it, through
 * scripts/ci/change-gate.mjs; tests/change-gate.test.ts holds the other jobs). A skipped matrix job reports its
 * name unexpanded, so the required name does not report and the merge waits;
 * the two are jobs of their own with literal names. This file holds the
 * gate's decision, the workflow's conditions and names, and the copies of
 * the steps the two jobs share with the matrix jobs they came from.
 *
 * Shape (line-based, no YAML parser in the tree): jobs are the blocks under
 * `jobs:` at two-space indent, as tests/preflight-mirrors-ci.test.ts reads them.
 */
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import { MACOS } from '../scripts/ci/change-gate.mjs';
import { decide, FILE_LIST_CAP, installTimeFiles, LISTED, listedAs, PLATFORM_CODE } from '../scripts/ci/macos-gate.mjs';
import { judge, PULL_REQUEST_ONLY } from '../scripts/ci/require-checks-passed.mjs';

const root = resolve(__dirname, '..');
const read = (rel: string): string => readFileSync(join(root, rel), 'utf8').replace(/\r\n/g, '\n');

interface ChangedFile {
  filename: string;
  status?: string;
  previous_filename?: string | null;
  patch?: string | null;
}

const pr = (files: ChangedFile[], text: Record<string, string> = {}, installFiles: string[] | null = []) =>
  decide({ event: 'pull_request', files, textAt: (p: string) => text[p] ?? null, installFiles });
const changed = (filename: string, patch = '@@ -1 +1 @@\n-a\n+b'): ChangedFile => ({ filename, status: 'modified', patch });

describe('the gate: which pull requests run the macOS checks', () => {
  it('a docs-only change does not', () => {
    const r = pr([changed('docs/proof.md'), changed('README.md'), changed('CHANGELOG.md'), { filename: 'docs/blog/040-new.md', status: 'added', patch: '+x' }]);
    expect(r).toEqual({ macos: false, why: ['none of the 4 changed files is one macOS runs for'] });
  });

  it("a website-only change does not, its own package.json and lockfile included", () => {
    expect(pr([changed('website/src/app/page.tsx'), changed('website/package.json'), changed('website/package-lock.json')]).macos).toBe(false);
  });

  it("a dashboard UI change does not, and neither does an eval rule or a test without platform code", () => {
    const text = { 'src/eval/rules/safety.ts': 'export const rule = 1;\n', 'tests/unit/eval/safety.test.ts': "import { it } from 'vitest';\n" };
    const r = pr([changed('dashboard/src/App.tsx'), changed('dashboard/package-lock.json'), changed('src/eval/rules/safety.ts'), changed('tests/unit/eval/safety.test.ts')], text);
    expect(r.macos).toBe(false);
  });

  it('each listed class does, every path it lists', () => {
    for (const [why, paths] of LISTED as [string, string[]][]) {
      for (const path of paths) {
        const file = path.endsWith('/') ? `${path}some/file.ts` : path;
        const r = pr([changed('docs/x.md'), changed(file)]);
        expect(r.macos, `${file} (${why})`).toBe(true);
        expect(r.why, file).toEqual([`${file}: ${why}`]);
      }
    }
  });

  it('the listed classes are the ones the decision names: storage, startup, the CLI, the dashboard server, dependencies, CI, the test harness', () => {
    const at = (p: string) => listedAs(p);
    expect(at('src/storage/driver.ts')).toMatch(/^storage/);
    for (const p of ['src/index.ts', 'src/self-test.ts', 'src/runtime-guard.ts', 'src/config/index.ts', 'src/utils/iris-home.ts']) expect(at(p), p).toBe('startup');
    expect(at('src/cli/install/clients.ts')).toMatch(/^the CLI/);
    expect(at('src/dashboard/server.ts')).toBe('the dashboard server');
    for (const p of ['package.json', 'package-lock.json', '.nvmrc', '.npmrc']) expect(at(p), p).toMatch(/^dependencies/);
    for (const p of ['.github/workflows/ci.yml', '.github/dependabot.yml', 'scripts/ci/macos-gate.mjs']) expect(at(p), p).toBe('CI');
    for (const p of ['tests/real-clients/clients/package-lock.json', 'tests/setup/iris-home.ts', 'tests/helpers/busy-host.ts', 'vitest.config.ts']) expect(at(p), p).toBe('the test harness');
    // Near misses: a sub-package's manifest, a file that only starts like a listed one.
    for (const p of ['website/package.json', 'dashboard/package-lock.json', 'src/indexer.ts', 'src/storage-notes.md', 'scripts/check-version.sh']) expect(at(p), p).toBeNull();
  });

  it('every folder and file it lists exists, so a move cannot quietly turn it off', () => {
    const absentAllowed = new Set(['.nvmrc', '.npmrc']);
    for (const [, paths] of LISTED as [string, string[]][]) for (const p of paths) if (!absentAllowed.has(p)) expect(existsSync(join(root, p)), p).toBe(true);
  });

  it('a source file that holds platform code does, wherever it is', () => {
    const text = { 'src/eval/rules/regex-sandbox.ts': "import { Worker } from 'node:worker_threads';\n" };
    const r = pr([changed('src/eval/rules/regex-sandbox.ts')], text);
    expect(r).toEqual({ macos: true, why: ['src/eval/rules/regex-sandbox.ts: holds platform code (worker_threads)'] });
  });

  it('a source file whose diff takes platform code out does', () => {
    const r = pr([changed('src/tools/errors.ts', "@@ -3,1 +3,1 @@\n-  if (err.code === 'EPERM') return busy;\n+  return busy;")], { 'src/tools/errors.ts': 'export const busy = 1;\n' });
    expect(r.why).toEqual(['src/tools/errors.ts: its diff takes out platform code (EPERM)']);
  });

  it('a source file with no diff from the API, or unreadable in the commit, does', () => {
    expect(pr([{ filename: 'src/eval/big.ts', status: 'modified' }], { 'src/eval/big.ts': 'x' }).macos).toBe(true);
    expect(pr([changed('src/eval/gone.ts')], {}).why).toEqual(['src/eval/gone.ts: not readable in the commit under test']);
  });

  it('a deleted source file does, and a renamed one, in either direction', () => {
    expect(pr([{ filename: 'src/eval/old.ts', status: 'removed' }]).why[0]).toMatch(/^src\/eval\/old\.ts: a source file deleted/);
    expect(pr([{ filename: 'src/eval/new.ts', previous_filename: 'src/eval/old.ts', status: 'renamed', patch: '' }], { 'src/eval/new.ts': 'x' }).macos).toBe(true);
    expect(pr([{ filename: 'lib/old.ts', previous_filename: 'src/eval/old.ts', status: 'renamed' }]).macos).toBe(true);
    expect(pr([{ filename: 'src/storage/a.ts', previous_filename: 'lib/a.ts', status: 'renamed' }]).why[0]).toMatch(/^src\/storage\/a\.ts: storage/);
  });

  it('a test file that holds platform code does; a deleted test, a test without it and a fixture that only names a platform do not', () => {
    expect(pr([changed('tests/unit/storage/search-worker.test.ts')], { 'tests/unit/storage/search-worker.test.ts': "new Worker(url)\n" }).macos).toBe(true);
    expect(pr([{ filename: 'tests/unit/storage/old.test.ts', status: 'removed' }]).macos).toBe(false);
    expect(pr([changed('tests/unit/eval/a.test.ts')], { 'tests/unit/eval/a.test.ts': 'expect(1).toBe(1);\n' }).macos).toBe(false);
    expect(pr([changed('tests/fixtures/traces.json', '+{"os":"darwin"}')], { 'tests/fixtures/traces.json': '{"os":"darwin"}' }).macos).toBe(false);
  });

  it('a file npm runs at install time does, as package.json does', () => {
    const files = installTimeFiles(JSON.stringify({ scripts: { postinstall: 'node scripts/setup.mjs && ./bin/link.sh', test: 'node scripts/other.mjs' } }));
    expect(files).toEqual(['scripts/setup.mjs', 'bin/link.sh']);
    expect(pr([changed('scripts/setup.mjs')], {}, files).why).toEqual(['scripts/setup.mjs: a file npm runs at install time']);
    expect(pr([changed('scripts/other.mjs')], {}, files).macos).toBe(false);
    expect(installTimeFiles('{ not json')).toBeNull();
    expect(pr([changed('docs/x.md')], {}, null).macos).toBe(true);
    expect(Array.isArray(installTimeFiles(read('package.json')))).toBe(true);
  });

  it('an error, an empty or unreadable list, or a list at the API cap, runs macOS', () => {
    expect(decide({ event: 'pull_request', error: 'gh api exited 1: HTTP 502' })).toEqual({ macos: true, why: ['the file list could not be read (gh api exited 1: HTTP 502), so macOS runs'] });
    expect(pr([]).macos).toBe(true);
    expect(decide({ event: 'pull_request', files: undefined }).macos).toBe(true);
    expect(decide({ event: 'pull_request', files: null }).macos).toBe(true);
    const docs = (n: number) => Array.from({ length: n }, (_, i) => changed(`docs/${i}.md`));
    expect(pr(docs(FILE_LIST_CAP - 1)).macos).toBe(false);
    expect(FILE_LIST_CAP).toBe(3000);
    expect(pr(docs(FILE_LIST_CAP)).macos).toBe(true);
    expect(pr([{ filename: '' } as ChangedFile]).macos).toBe(true);
  });

  it('every event but a pull request runs macOS, whatever changed', () => {
    for (const event of ['push', 'schedule', 'workflow_dispatch', 'merge_group', '', undefined]) {
      expect(decide({ event, files: [changed('docs/x.md')] }).macos, String(event)).toBe(true);
    }
  });

  it('the platform rule reads the code that reaches the OS in the source today', () => {
    for (const f of ['src/storage/driver.ts', 'src/storage/search-worker.ts', 'src/eval/rules/regex-sandbox.ts', 'src/utils/write-atomic.ts', 'src/utils/open-browser.ts', 'src/custom-rule-store.ts']) {
      expect(PLATFORM_CODE.test(read(f)), f).toBe(true);
    }
  });
});

/** A workflow's jobs, by id, each with its body (the lines under its id). */
function jobsOf(text: string): Map<string, string> {
  const jobs = new Map<string, string>();
  const at = text.search(/^jobs:\s*$/m);
  if (at < 0) return jobs;
  let current: string | null = null;
  let body: string[] = [];
  for (const line of text.slice(at).split('\n').slice(1)) {
    const id = /^ {2}([A-Za-z0-9_-]+):\s*$/.exec(line);
    if (id) {
      if (current) jobs.set(current, body.join('\n'));
      current = id[1];
      body = [];
    } else if (/^\S/.test(line)) {
      break;
    } else {
      body.push(line);
    }
  }
  if (current) jobs.set(current, body.join('\n'));
  return jobs;
}

/** The job's own lines: its body up to the comment that opens the next job. */
function own(body: string): string[] {
  const lines: string[] = [];
  for (const line of body.split('\n')) {
    if (/^ {0,3}\S/.test(line)) break;
    lines.push(line);
  }
  while (lines.length && lines[lines.length - 1].trim() === '') lines.pop();
  return lines;
}

/** The job's steps, as text. */
function stepsOf(body: string): string {
  const lines = own(body);
  const at = lines.findIndex((l) => /^ {4}steps:\s*$/.test(l));
  return at < 0 ? '' : lines.slice(at + 1).join('\n');
}

/** A job-level key's value (four-space indent), or null. */
const key = (body: string, name: string): string | null => own(body).find((l) => l.startsWith(`    ${name}:`))?.slice(`    ${name}:`.length).trim() ?? null;

/** The job's env block, as `KEY: value` lines, comments left out. */
function envOf(body: string): string[] {
  const lines = own(body);
  const at = lines.findIndex((l) => /^ {4}env:\s*$/.test(l));
  if (at < 0) return [];
  const out: string[] = [];
  for (const l of lines.slice(at + 1)) {
    if (!/^ {6}\S/.test(l)) break;
    if (!l.trim().startsWith('#')) out.push(l.trim());
  }
  return out;
}

type Cell = Record<string, string>;

/** The matrix's cells: the lists crossed, then each include as a cell of its own. Values a fromJSON() can give are all taken. */
function cellsOf(body: string): Cell[] | null {
  const lines = own(body);
  const at = lines.findIndex((l) => /^ {6}matrix:\s*$/.test(l));
  if (at < 0) return null;
  const lists: [string, string[]][] = [];
  const include: Cell[] = [];
  let mode = 'top';
  const unquote = (s: string) => s.trim().replace(/^['"]|['"]$/g, '');
  for (const line of lines.slice(at + 1)) {
    if (line.trim() === '' || line.trim().startsWith('#')) continue;
    if (/^ {0,6}\S/.test(line)) break;
    const top = /^ {8}([\w-]+):\s*(.*)$/.exec(line);
    if (top) {
      const [, k, v] = top;
      if (k === 'include' || k === 'exclude') {
        mode = k;
        continue;
      }
      mode = 'top';
      const values = v.startsWith('[') ? v.slice(1, v.lastIndexOf(']')).split(',').map(unquote).filter(Boolean) : [...new Set([...v.matchAll(/"([^"]+)"/g)].map((m) => m[1]))];
      lists.push([k, values]);
      continue;
    }
    if (mode !== 'include') continue;
    const item = /^ {10}- ([\w-]+):\s*(.*)$/.exec(line);
    const more = /^ {12}([\w-]+):\s*(.*)$/.exec(line);
    if (item) include.push({ [item[1]]: unquote(item[2]) });
    else if (more && include.length) include[include.length - 1][more[1]] = unquote(more[2]);
  }
  let cells: Cell[] = [{}];
  for (const [k, values] of lists) cells = cells.flatMap((c) => values.map((v) => ({ ...c, [k]: v })));
  return [...(lists.length ? cells : []), ...include];
}

const TEST_NAME = "${{ matrix.driver == 'native' && format('test ({0})', matrix.node-version) || format('test ({0}, {1})', matrix.node-version, matrix.driver) }}";

/** Every check name a workflow's jobs report on a pull request or a push (a superset where a matrix comes from fromJSON). */
function namesOf(file: string, text: string): string[] {
  const names: string[] = [];
  for (const [id, body] of jobsOf(text)) {
    const name = key(body, 'name');
    const cells = cellsOf(body);
    if (file === 'ci.yml' && id === 'test') {
      expect(name, 'the test job names its cells with this expression, which the next line reads').toBe(TEST_NAME);
      for (const c of cells ?? []) names.push(c.driver === 'native' ? `test (${c['node-version']})` : `test (${c['node-version']}, ${c.driver})`);
      continue;
    }
    if (!cells) {
      names.push(name ?? id);
      continue;
    }
    for (const c of cells) {
      if (name === null) {
        names.push(`${id} (${Object.values(c).join(', ')})`);
        continue;
      }
      const filled = name.replace(/\$\{\{ matrix\.([\w-]+) \}\}/g, (m, k: string) => c[k] ?? m);
      if (!filled.includes('${{')) names.push(filled);
    }
  }
  return names;
}

describe('ci.yml: the two macOS checks fail closed', () => {
  const ci = read('.github/workflows/ci.yml');
  const jobs = jobsOf(ci);
  const job = (id: string): string => {
    const body = jobs.get(id);
    expect(body, `ci.yml has a job ${id}`).toBeDefined();
    return body as string;
  };
  const FAIL_CLOSED = "${{ !cancelled() && needs.changes.outputs.macos != 'false' }}";

  const RUNNER = `\${{ needs.changes.outputs.macos-label == '${MACOS.intel}' && '${MACOS.intel}' || '${MACOS.appleSilicon}' }}`;

  it('a pull request runs every job of the workflow: no paths filter, which would leave a required check pending', () => {
    const on = ci.slice(ci.indexOf('\non:'), ci.indexOf('\npermissions:'));
    expect(on).toMatch(/\n {2}pull_request:/);
    expect(on).not.toMatch(/paths(-ignore)?:/);
  });

  it('the gate reads the file list with a read-only token, through env, on every event, and answers in an output', () => {
    const gate = job('changes');
    expect(key(gate, 'runs-on')).toBe('ubuntu-latest');
    expect(key(gate, 'if')).toBeNull();
    expect(own(gate).join('\n')).toMatch(/\n {4}permissions:\n {6}contents: read\n {6}pull-requests: read\b/);
    expect(own(gate).join('\n')).toMatch(/\n {4}outputs:\n {6}macos: \$\{\{ steps\.decide\.outputs\.macos \}\}/);
    const steps = stepsOf(gate);
    expect(steps).toMatch(/^ {8}id: decide$/m);
    expect(steps).toMatch(/^ {8}run: node scripts\/ci\/change-gate\.mjs$/m);
    for (const v of ['GH_TOKEN: ${{ github.token }}', 'EVENT: ${{ github.event_name }}', 'REPO: ${{ github.repository }}', 'PR: ${{ github.event.pull_request.number }}']) expect(steps).toContain(v);
    // Nothing a pull request controls is written into the script itself.
    for (const l of steps.split('\n').filter((x) => /^\s+run:/.test(x))) expect(l).not.toContain('${{');
  });

  it('test (22, macOS) is a job of its own: literal name, macOS runner, run unless the gate answered false, and when it failed', () => {
    const mac = job('test-macos');
    expect(key(mac, 'name')).toBe('test (22, macOS)');
    expect(key(mac, 'runs-on')).toBe(MACOS.appleSilicon);
    expect(key(mac, 'needs')).toBe('[changes]');
    expect(key(mac, 'if')).toBe(FAIL_CLOSED);
    expect(key(mac, 'strategy')).toBeNull();
  });

  it('Real clients (macos-latest) is a job of its own, run as test (22, macOS) is, and it fails, not skips, when the pack did not succeed', () => {
    const mac = job('real-clients-macos');
    expect(key(mac, 'name')).toBe('Real clients (macos-latest)');
    expect(key(mac, 'runs-on')).toBe(RUNNER);
    expect(key(mac, 'needs')).toBe('[changes, real-clients-pack]');
    expect(key(mac, 'if')).toBe(FAIL_CLOSED);
    expect(key(mac, 'strategy')).toBeNull();
    const first = stepsOf(mac).split(/\n(?= {6}- )/)[0];
    expect(first).toContain('PACK: ${{ needs.real-clients-pack.result }}');
    expect(first).toContain('if [ "$PACK" != "success" ]; then');
    expect(first).toContain('exit 1');
    expect(first).not.toMatch(/^ {8}if:/m);
  });

  it('every ci.yml job on a macOS runner that reports a required check carries the fail-closed condition', () => {
    const required = new Set((JSON.parse(read('.github/required-checks.json')) as { contexts: string[] }).contexts);
    const gated = [...jobs].filter(([, body]) => /macos/.test(key(body, 'runs-on') ?? '') && required.has(key(body, 'name') ?? ''));
    expect(gated.map(([id]) => id).sort()).toEqual(['real-clients-macos', 'test-macos']);
    for (const [id, body] of gated) expect(key(body, 'if'), id).toBe(FAIL_CLOSED);
  });

  it('the matrices keep their cells and names, with no macOS cell in either; the built-in driver\'s cells are a job of their own', () => {
    const test = job('test');
    expect(key(test, 'runs-on')).toBe('ubuntu-latest');
    expect(own(test).filter((l) => !l.trim().startsWith('#')).join('\n')).not.toMatch(/macos/i);
    expect(cellsOf(test)).toEqual([
      { 'node-version': '22', driver: 'native' },
      { 'node-version': '24', driver: 'native' },
    ]);
    // test (22) and test (24) are required and wait for nothing; the node cells are not, and wait for the gate.
    expect(key(test, 'needs')).toBeNull();
    const node = job('test-node');
    expect(key(node, 'name')).toBe('test (${{ matrix.node-version }}, node)');
    expect(cellsOf(node)).toEqual([{ 'node-version': '22' }, { 'node-version': '24' }]);
    const rc = job('real-clients');
    expect(key(rc, 'name')).toBe('Real clients (${{ matrix.os }})');
    expect(cellsOf(rc)).toEqual([{ os: 'ubuntu-latest' }, { os: 'windows-latest' }]);
    const names = namesOf('ci.yml', ci);
    const touched = ['test (22)', 'test (24)', 'test (22, node)', 'test (24, node)', 'test (22, macOS)', 'Real clients (ubuntu-latest)', 'Real clients (windows-latest)', 'Real clients (macos-latest)'];
    for (const n of touched) expect(names.filter((x) => x === n), n).toHaveLength(1);
    expect(names.filter((n) => /^test \(/.test(n)).sort()).toEqual(['test (22)', 'test (22, macOS)', 'test (22, node)', 'test (22, windows, 1/2)', 'test (22, windows, 2/2)', 'test (24)', 'test (24, node)']);
  });

  it("each macOS job's steps are its matrix job's, line for line, and its env sets what that job's matrix sets", () => {
    expect(stepsOf(job('test-macos'))).toBe(stepsOf(job('test')));
    expect(stepsOf(job('test-node'))).toBe(stepsOf(job('test')));
    expect(stepsOf(job('test')).length).toBeGreaterThan(200);
    expect(envOf(job('test'))).toEqual(['IRIS_SQLITE_DRIVER: ${{ matrix.driver }}', 'NODE_LINE: ${{ matrix.node-version }}', 'INTEGRATION_IN_ITS_OWN_JOB: ${{ matrix.node-version == 22 }}']);
    expect(envOf(job('test-node'))).toEqual(['IRIS_SQLITE_DRIVER: node', 'NODE_LINE: ${{ matrix.node-version }}']);
    // The one difference from the Node 22 cell, on purpose: the integration job runs on ubuntu only, so macOS runs tests/integration here.
    expect(envOf(job('test-macos'))).toEqual(['IRIS_SQLITE_DRIVER: native', 'NODE_LINE: 22']);
    const [, ...rest] = stepsOf(job('real-clients-macos')).split(/\n(?= {6}- )/);
    expect(rest.join('\n')).toBe(stepsOf(job('real-clients')));
    expect(stepsOf(job('real-clients')).length).toBeGreaterThan(200);
  });
});

describe('the required checks: every context is still reported, and a release still refuses a skipped one', () => {
  const required = (JSON.parse(read('.github/required-checks.json')) as { contexts: string[] }).contexts;
  const dir = join(root, '.github', 'workflows');

  it('every context in .github/required-checks.json is a name some job reports', () => {
    const names = readdirSync(dir)
      .filter((f) => f.endsWith('.yml'))
      .flatMap((f) => namesOf(f, read(`.github/workflows/${f}`)));
    // `CodeQL` is the check GitHub's code scanning reports for the analysis job's upload, not a job of ours.
    const missing = required.filter((c) => c !== 'CodeQL' && !names.includes(c));
    expect(missing).toEqual([]);
    expect(required).toContain('test (22, macOS)');
    expect(required).toContain('Real clients (macos-latest)');
  });

  it("a release refuses a commit whose macOS checks were skipped: require-checks-passed.mjs takes success and nothing else", () => {
    for (const context of ['test (22, macOS)', 'Real clients (macos-latest)']) {
      expect(PULL_REQUEST_ONLY.has(context), context).toBe(false);
      const skipped = judge([context], [{ name: context, status: 'completed', conclusion: 'skipped' }]);
      expect(skipped.failed, context).toEqual([`${context} (skipped)`]);
      expect(judge([context], [{ name: context, status: 'completed', conclusion: 'success' }])).toEqual({ failed: [], waiting: [] });
    }
  });
});
