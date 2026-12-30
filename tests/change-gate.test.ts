/*
 * Which CI jobs a pull request runs (scripts/ci/change-gate.mjs), and the
 * workflow wiring that makes a skip safe.
 *
 * A pull request skips a job only when the job is not a required check and
 * no changed file is one the job reads. It runs the release rehearsal
 * (.github/workflows/release-rehearsal.yml) only when it changes a file the
 * release reads. This file holds three things:
 *   - the decision, on the kinds of change a pull request makes, on every
 *     event, and when the gate cannot read what changed (it runs everything);
 *   - ci.yml: every gated job waits for the gate and runs unless the answer is
 *     `false`, every narrowed matrix falls back to its full list, and no job
 *     that reports a required check (but the two macOS ones) waits for it;
 *     release-rehearsal.yml: every job waits for its own gate's answer;
 *   - the drift guard: each gated job's import closure, computed from its
 *     entry files, must lie inside the paths that run it, and each path its
 *     code reads by string must too, or be listed below with the reason; and
 *     each path release.yml names, and each file the scripts it runs import or
 *     name, runs the release rehearsal or is listed with the reason. A
 *     hand-kept path table goes stale; this is what notices.
 *
 * Shape (line-based, no YAML parser in the tree): jobs are the blocks under
 * `jobs:` at two-space indent, as tests/macos-gate.test.ts reads them.
 */
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, rmdirSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { join, posix, resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import { BUILT_PER_ARCHITECTURE, describe as describePlan, GATED, known, MACOS, macosRunner, named, OUTPUTS, outputLines, plan, RELEASE, SERVER, WINDOWS_CODE } from '../scripts/ci/change-gate.mjs';
import { decide, FILE_LIST_CAP } from '../scripts/ci/macos-gate.mjs';

const root = resolve(__dirname, '..');
/*
 * The checkout's files, each asked once for this file's run: nothing here
 * writes the tree. The drift guard walks each gated job's import closure and
 * asks the gate about every file in it; asked afresh each time, that was
 * about 40,000 existence checks, stats and reads, 3.7 to 4.6 s on a Windows
 * desktop against 0.65 s on CI's Linux, and past vitest's 5 s on a cold one.
 */
const once = <T>(get: (rel: string) => T): ((rel: string) => T) => {
  const answers = new Map<string, T>();
  return (rel) => {
    if (!answers.has(rel)) answers.set(rel, get(rel));
    return answers.get(rel) as T;
  };
};
const read = once((rel: string): string => readFileSync(join(root, rel), 'utf8').replace(/\r\n/g, '\n'));
const exists = once((rel: string): boolean => existsSync(join(root, rel)));
const isFile = once((rel: string): boolean => exists(rel) && statSync(join(root, rel)).isFile());
const tracked: string[] = execFileSync('git', ['ls-files'], { cwd: root, encoding: 'utf8' }).split('\n').filter(Boolean);

interface ChangedFile {
  filename: string;
  status?: string;
  previous_filename?: string | null;
  patch?: string | null;
}
type Plan = ReturnType<typeof plan>;

const changed = (filename: string, patch = '@@ -1 +1 @@\n-a\n+b'): ChangedFile => ({ filename, status: 'modified', patch });
/** A pull request's plan; a file's text is the given one, else its text in this checkout. */
const pr = (files: (string | ChangedFile)[], text: Record<string, string> = {}, installFiles: string[] | null = []): Plan =>
  plan({
    event: 'pull_request',
    files: files.map((f) => (typeof f === 'string' ? changed(f) : f)),
    textAt: (p: string) => text[p] ?? (exists(p) ? read(p) : null),
    installFiles,
  });
const running = (p: Plan) => Object.keys(p.jobs).filter((id) => p.jobs[id].runs);
const ALL_JOBS = Object.keys(GATED);

describe('the gate: which jobs a pull request runs', () => {
  it('a docs-only, website-only or dashboard-UI-only change runs none of them', () => {
    for (const files of [['docs/guide.md', 'README.md', 'CHANGELOG.md'], ['docs/blog/041-new.md'], ['website/src/app/page.tsx', 'website/package-lock.json'], ['dashboard/src/components/layout/Header.tsx'], ['proof/results.json']]) {
      const p = pr(files);
      expect(running(p), files.join(' ')).toEqual([]);
      expect(p.macos, files.join(' ')).toBe(false);
      expect(p.windows, files.join(' ')).toBe(false);
      expect(p.everything).toBeNull();
    }
  });

  it("a test-only change runs the main suite's built-in-driver cells, and the job whose suite the test is", () => {
    expect(running(pr(['tests/unit/eval/verdict.test.ts']))).toEqual(['test-node']);
    expect(running(pr(['tests/stall/event-loop.test.ts']))).toEqual(['stall-guard']);
    expect(running(pr(['tests/upgrade/from-previous-release.test.ts']))).toEqual(['upgrade']);
    expect(running(pr(['tests/unit/storage/erasure.test.ts']))).toEqual(['test-node', 'search-index']);
    expect(pr(['tests/unit/storage/erasure.test.ts']).jobs['search-index'].legs).toBeNull();
  });

  it('a server change runs the jobs that build or start the server, on Linux, and one leg of each client', () => {
    const p = pr(['src/tools/get-traces.ts'], { 'src/tools/get-traces.ts': 'export const x = 1;\n' });
    expect(p.macos).toBe(false);
    expect(running(p).sort()).toEqual(
      ['test-node', 'search-index', 'stall-guard', 'upgrade', 'no-native-sqlite', 'mcpb-pack', 'mcpb', 'fresh-clone-build', 'gate-action', 'python-client', 'sdk-js', 'langchain-js', 'otel-recipes'].sort(),
    );
    expect(p.jobs['search-index'].legs).toEqual(['ubuntu-latest']);
    expect(p.jobs.upgrade.legs).toEqual(['ubuntu-latest']);
    expect(p.jobs.mcpb.legs).toEqual(['ubuntu-latest']);
    expect(p.jobs['python-client'].legs).toEqual(['3.12']);
    expect(p.jobs['sdk-js'].legs).toEqual([22]);
    expect(p.jobs['langchain-js'].legs).toEqual([22]);
    expect(p.jobs['test-node'].legs).toBeNull();
    expect(p.jobs['mcpb-electron'].runs).toBe(false);
  });

  it('an eval rule also runs the CUSUM table, and a storage file the tokenizer table', () => {
    expect(running(pr(['src/eval/rules/safety.ts']))).toContain('cusum-thresholds');
    expect(running(pr(['src/eval/rules/safety.ts']))).not.toContain('search-tokenizer-table');
    expect(running(pr(['src/storage/unicode61.generated.ts']))).toContain('search-tokenizer-table');
  });

  it('server code that reaches Windows in its own way runs every leg, Electron included; a file that only names a module in a string does not', () => {
    const win = pr(['src/tools/x.ts'], { 'src/tools/x.ts': "import { join } from 'node:path';\n" });
    expect(win.macos).toBe(false);
    for (const id of ['search-index', 'upgrade', 'mcpb']) expect(win.jobs[id].legs, id).toBeNull();
    expect(win.jobs['mcpb-electron'].runs).toBe(true);
    expect(win.jobs['mcpb-electron'].why).toMatch(/node:path/);
    expect(win.jobs['python-client'].legs).toEqual(['3.12']);
    const words = pr(['src/eval/rules/x.ts'], { 'src/eval/rules/x.ts': "const LOOKS_FOR = ['child_process', 'rename('];\n" });
    expect(words.jobs.mcpb.legs).toEqual(['ubuntu-latest']);
    const removed = pr([changed('src/tools/y.ts', "@@ -1,2 +1,1 @@\n-import { sep } from 'node:path';\n const y = 1;")], { 'src/tools/y.ts': 'const y = 1;\n' });
    expect(removed.jobs['mcpb-electron'].why).toMatch(/takes out/);
  });

  it("whatever runs macOS runs the Windows legs too: storage, the CLI, startup", () => {
    for (const f of ['src/storage/driver.ts', 'src/cli/install/clients.ts', 'src/index.ts']) {
      const p = pr([f]);
      expect(p.macos, f).toBe(true);
      expect(p.jobs['search-index'].legs, f).toBeNull();
      expect(p.jobs['mcpb-electron'].runs, f).toBe(true);
    }
  });

  it('the root suite runs on Windows wherever macOS runs, and where a changed source file reaches Windows in its own way; nowhere else', () => {
    for (const f of ['src/storage/driver.ts', 'src/cli/install/clients.ts', 'src/index.ts', 'tests/setup/iris-home.ts', 'vitest.config.ts']) {
      const p = pr([f]);
      expect([p.macos, p.windows], f).toEqual([true, true]);
      expect(p.windowsWhy, f).toBe(`${p.macosWhy[0]} (it runs macOS)`);
    }
    const path = pr(['src/tools/x.ts'], { 'src/tools/x.ts': "import { join } from 'node:path';\n" });
    expect([path.macos, path.windows]).toEqual([false, true]);
    expect(path.windowsWhy).toBe("src/tools/x.ts: holds code Windows answers in its own way (from 'node:path')");
    const removed = pr([changed('src/tools/y.ts', "@@ -1,2 +1,1 @@\n-import { sep } from 'node:path';\n const y = 1;")], { 'src/tools/y.ts': 'const y = 1;\n' });
    expect([removed.macos, removed.windows]).toEqual([false, true]);
    expect(removed.windowsWhy).toMatch(/^src\/tools\/y\.ts: its diff takes out code Windows answers in its own way/);
    const none: [string, Record<string, string>][] = [
      ['src/tools/get-traces.ts', { 'src/tools/get-traces.ts': 'export const x = 1;\n' }],
      ['src/eval/rules/x.ts', { 'src/eval/rules/x.ts': "const LOOKS_FOR = ['child_process', 'rename('];\n" }],
      // A test file's own imports do not: the Windows rule reads source files, as it does for the Windows legs above.
      ['tests/unit/eval/a.test.ts', { 'tests/unit/eval/a.test.ts': "import { join } from 'node:path';\n" }],
      ['docs/x.md', {}],
    ];
    for (const [f, text] of none) {
      const p = pr([f], text);
      expect([p.macos, p.windows], f).toEqual([false, false]);
      expect(p.windowsWhy, f).toBe('no changed file reaches Windows or macOS in its own way');
    }
  });

  it('reads each changed file once in a plan, and afresh in the next', () => {
    const asked: string[] = [];
    const input = {
      event: 'pull_request',
      files: [changed('src/tools/x.ts'), changed('tests/unit/eval/a.test.ts')],
      installFiles: [],
      textAt: (p: string) => {
        asked.push(p);
        return 'export const x = 1;\n';
      },
    };
    const first = plan(input);
    expect([first.macos, first.windows]).toEqual([false, false]);
    expect([...asked].sort()).toEqual(['src/tools/x.ts', 'tests/unit/eval/a.test.ts']);
    expect(plan(input)).toEqual(first);
    expect(asked).toHaveLength(4);
  });

  it("a change to a client's own package runs every leg of it", () => {
    const sdk = pr(['packages/sdk/src/recorder.ts']);
    expect(running(sdk).sort()).toEqual(['langchain-js', 'sdk-js', 'sdk-js-exit']);
    expect(sdk.jobs['sdk-js'].legs).toBeNull();
    expect(running(pr(['packages/python/src/iris_eval/client.py']))).toEqual(['python-client']);
    expect(running(pr(['docs/otel-recipes.md']))).toEqual(['python-client']);
    expect(running(pr(['examples/otel-recipes/js/package-lock.json']))).toEqual(['otel-recipes']);
    expect(running(pr(['packages/langchain/src/handler.ts']))).toEqual(['langchain-js']);
  });

  it('the release rehearsal runs for a change to a file the release reads, and for every change that runs every job', () => {
    for (const path of RELEASE) {
      const file = typeof path === 'string' && path.endsWith('/') ? tracked.find((f) => f.startsWith(path)) : path;
      expect(file, String(path)).toBeDefined();
      const p = pr(['docs/x.md', file as string]);
      expect(p.release.runs, String(path)).toBe(true);
      if (p.everything === null) expect(p.release.why, String(path)).toBe(`${file}: a file the release reads`);
    }
    for (const f of ['docs/x.md', 'CHANGELOG.md', 'src/tools/get-traces.ts', 'tests/unit/eval/verdict.test.ts', 'dashboard/src/components/layout/Header.tsx', 'website/src/app/page.tsx', 'packages/sdk/src/index.ts']) {
      expect(pr([f]).release, f).toEqual({ runs: false, why: 'no file the release reads changed' });
    }
    for (const f of ['.github/workflows/ci.yml', 'package.json', 'package-lock.json', 'newdir/x.ts']) expect(pr([f]).release.runs, f).toBe(true);
    expect(plan({ event: 'push', files: [changed('docs/x.md')] }).release.runs).toBe(true);
    expect(plan({ event: 'pull_request', error: 'gh api exited 1: HTTP 502' }).release.runs).toBe(true);
  });

  it('the MCPB pack runs exactly when a job that tests its bundle runs', () => {
    expect(pr(['scripts/mcpb/pack.mjs']).jobs['mcpb-pack'].runs).toBe(true);
    expect(pr(['docs/x.md']).jobs['mcpb-pack'].runs).toBe(false);
    for (const files of [['src/tools/get-traces.ts'], ['tests/mcpb/bundle.test.ts'], ['docs/x.md'], ['src/storage/driver.ts']]) {
      const p = pr(files);
      expect(p.jobs['mcpb-pack'].runs, files[0]).toBe(p.jobs.mcpb.runs || p.jobs['mcpb-electron'].runs);
    }
  });

  it('CI itself, what every job installs, and a file npm runs at install time run every job, every leg', () => {
    for (const f of ['.github/workflows/ci.yml', 'scripts/ci/change-gate.mjs', 'scripts/ci/macos-gate.mjs', 'package.json', 'package-lock.json', '.npmrc', '.nvmrc', '.gitattributes']) {
      const p = pr(['docs/x.md', f]);
      expect(p.everything?.startsWith(`${f}:`), `${f}: ${p.everything}`).toBe(true);
      expect(running(p), f).toEqual(ALL_JOBS);
      for (const id of ALL_JOBS) expect(p.jobs[id].legs, `${f} ${id}`).toBeNull();
    }
    expect(pr(['scripts/setup.mjs'], {}, ['scripts/setup.mjs']).everything).toMatch(/install time/);
  });

  it('a path no row names runs every job, and every file in the repository today is one some row names', () => {
    expect(pr(['newdir/x.ts']).everything).toMatch(/^newdir\/x\.ts: a path no row/);
    expect(pr([{ filename: 'docs/new.md', previous_filename: 'newdir/old.ts', status: 'renamed' }]).everything).toMatch(/^newdir\/old\.ts/);
    expect(tracked.length).toBeGreaterThan(3000);
    expect(tracked.filter((f) => !known(f))).toEqual([]);
  });

  it('every event but a pull request runs every job, every leg', () => {
    for (const event of ['push', 'schedule', 'workflow_dispatch', 'merge_group', '', undefined]) {
      const p = plan({ event, files: [changed('docs/x.md')] });
      expect(running(p), String(event)).toEqual(ALL_JOBS);
      expect(p.macos).toBe(true);
      expect(p.windows).toBe(true);
      expect(outputLines(p).filter((l) => !/=true$/.test(l)), String(event)).toEqual([`macos-label=${MACOS.appleSilicon}`]);
    }
  });

  it('a list it cannot read whole runs every job: an error, an empty or missing list, the API cap, a nameless file, an unreadable package.json', () => {
    const docs = (n: number) => Array.from({ length: n }, (_, i) => changed(`docs/${i}.md`));
    const cases: [string, Plan][] = [
      ['error', plan({ event: 'pull_request', error: 'gh api exited 1: HTTP 502' })],
      ['empty', plan({ event: 'pull_request', files: [] })],
      ['missing', plan({ event: 'pull_request', files: undefined })],
      ['cap', plan({ event: 'pull_request', files: docs(FILE_LIST_CAP), textAt: () => null, installFiles: [] })],
      ['nameless', plan({ event: 'pull_request', files: [{ filename: '' }], installFiles: [] })],
      ['package.json', plan({ event: 'pull_request', files: [changed('docs/x.md')], installFiles: null })],
    ];
    for (const [what, p] of cases) {
      expect(running(p), what).toEqual(ALL_JOBS);
      expect(p.macos, what).toBe(true);
      expect(p.windows, what).toBe(true);
    }
    expect(running(plan({ event: 'pull_request', files: docs(FILE_LIST_CAP - 1), textAt: () => null, installFiles: [] }))).toEqual([]);
  });

  it("the macOS answer is decide()'s, unchanged, on every input above", () => {
    const inputs = [
      { event: 'pull_request', files: [changed('docs/x.md')], textAt: () => null, installFiles: [] },
      { event: 'pull_request', files: [changed('src/storage/driver.ts')], textAt: () => 'x', installFiles: [] },
      { event: 'pull_request', files: [changed('src/eval/x.ts')], textAt: () => "new Worker('x')", installFiles: [] },
      { event: 'push', files: [] },
      { event: 'pull_request', error: 'boom' },
    ];
    for (const input of inputs) {
      const p = plan(input);
      const d = decide(input);
      expect(p.macos).toBe(d.macos);
      expect(p.macosWhy).toEqual(d.why);
    }
  });

  it('a pull request runs Real clients (macos-latest) on Intel, and on Apple Silicon when it changes what npm builds for each architecture', () => {
    // Changes that run macOS, and CI itself, which runs every job: Intel.
    for (const f of ['src/storage/driver.ts', 'src/cli/export.ts', 'tests/real-clients/real-clients.test.ts', '.github/workflows/ci.yml', 'scripts/ci/change-gate.mjs', '.gitattributes']) {
      const p = pr(['docs/x.md', f]);
      expect([p.macosLabel, p.macosLabelWhy], f).toEqual([MACOS.intel, 'no changed file changes what npm builds for each architecture']);
    }
    expect(pr(['src/storage/driver.ts']).macos).toBe(true);
    // What npm builds for each architecture: Apple Silicon, with the file named. A path under tests/ must exist,
    // so a misspelt one fails here; a root file (.npmrc) counts once it is added.
    for (const f of BUILT_PER_ARCHITECTURE) {
      if (f.startsWith('tests/')) expect(isFile(f), `${f} exists`).toBe(true);
      const p = pr(['docs/x.md', f]);
      expect(p.macos, f).toBe(true);
      expect([p.macosLabel, p.macosLabelWhy], f).toEqual([MACOS.appleSilicon, `${f}: what npm builds for each architecture`]);
    }
    expect(pr(['scripts/setup.mjs'], {}, ['scripts/setup.mjs']).macosLabel).toBe(MACOS.appleSilicon);
    expect(pr([{ filename: 'docs/old-lockfile.json', previous_filename: 'package-lock.json', status: 'renamed' }]).macosLabel).toBe(MACOS.appleSilicon);
    expect(outputLines(pr(['src/storage/driver.ts']))).toContain(`macos-label=${MACOS.intel}`);
    expect(describePlan(pr(['src/storage/driver.ts']))).toContain(`Real clients (macos-latest) runs on ${MACOS.intel}: no changed file changes what npm builds for each architecture`);
    expect(describePlan(pr(['docs/x.md'])).filter((l) => l.startsWith('Real clients (macos-latest) runs on'))).toEqual([]);
  });

  it('a pull request that changes the real clients\' manifest or lockfile alone, as a Dependabot bump does, runs Real clients on Apple Silicon', () => {
    for (const f of ['tests/real-clients/clients/package-lock.json', 'tests/real-clients/clients/package.json']) {
      const p = pr([f]);
      expect([p.macos, p.macosLabel, p.macosLabelWhy], f).toEqual([true, MACOS.appleSilicon, `${f}: what npm builds for each architecture`]);
    }
  });

  it('every event but a pull request, and a pull request whose list it cannot read whole, runs them on Apple Silicon', () => {
    for (const event of ['push', 'schedule', 'workflow_dispatch', 'merge_group', '', undefined]) {
      expect(plan({ event, files: [changed('docs/x.md')] }).macosLabel, String(event)).toBe(MACOS.appleSilicon);
    }
    expect(macosRunner({ event: 'push' })).toEqual({ label: MACOS.appleSilicon, why: 'a push tests Apple Silicon' });
    expect(macosRunner({ event: 'schedule' })).toEqual({ label: MACOS.appleSilicon, why: 'a schedule tests Apple Silicon' });
    const docs = (n: number) => Array.from({ length: n }, (_, i) => changed(`docs/${i}.md`));
    const unread: [string, Plan][] = [
      ['error', plan({ event: 'pull_request', error: 'gh api exited 1: HTTP 502' })],
      ['empty', plan({ event: 'pull_request', files: [] })],
      ['missing', plan({ event: 'pull_request', files: undefined })],
      ['cap', plan({ event: 'pull_request', files: docs(FILE_LIST_CAP), textAt: () => null, installFiles: [] })],
      ['nameless', plan({ event: 'pull_request', files: [{ filename: '' }], installFiles: [] })],
      ['package.json', plan({ event: 'pull_request', files: [changed('docs/x.md')], installFiles: null })],
    ];
    for (const [what, p] of unread) expect(p.macosLabel, what).toBe(MACOS.appleSilicon);
    expect(plan({ event: 'pull_request', files: docs(FILE_LIST_CAP - 1), textAt: () => null, installFiles: [] }).macosLabel).toBe(MACOS.intel);
  });

  it('writes every job, and a leg list only where it narrows one, never an empty list', () => {
    for (const files of [['docs/x.md'], ['src/tools/get-traces.ts'], ['src/storage/driver.ts'], ['tests/unit/eval/a.test.ts'], ['.github/workflows/ci.yml']]) {
      const lines = outputLines(pr(files));
      const keys = lines.map((l) => l.slice(0, l.indexOf('=')));
      expect(keys.every((k) => [...OUTPUTS, 'release'].includes(k)), files[0]).toBe(true);
      for (const id of ['macos', 'macos-label', 'windows', ...ALL_JOBS, 'release']) expect(keys, `${files[0]} ${id}`).toContain(id);
      for (const l of lines) {
        const value = l.slice(l.indexOf('=') + 1);
        expect(value, l).not.toBe('');
        if (l.startsWith('macos-label=')) expect(Object.values(MACOS), l).toContain(value);
        else if (value.startsWith('[')) expect((JSON.parse(value) as unknown[]).length, l).toBeGreaterThan(0);
        else expect(['true', 'false'], l).toContain(value);
      }
    }
  });

  it('says why for each job, in lines a person reads', () => {
    const lines = describePlan(pr(['src/tools/get-traces.ts'], { 'src/tools/get-traces.ts': 'export const x = 1;\n' }));
    expect(lines[0]).toMatch(/^macOS: the two macOS checks are skipped/);
    expect(lines[1]).toBe('Windows: the root suite on Windows is skipped: no changed file reaches Windows or macOS in its own way');
    expect(describePlan(pr(['src/storage/driver.ts']))[1]).toMatch(/^Windows: test \(22, windows, 1\/2\) and \(2\/2\) run: src\/storage\/driver\.ts: .+ \(it runs macOS\)$/);
    expect(lines).toContain('runs  search-index (os ubuntu-latest only): src/tools/get-traces.ts: server code, and no changed file reaches Windows or macOS in its own way');
    expect(lines).toContain('skips zizmor: no file it reads changed');
    expect(lines).toContain('skips the release rehearsal (release-rehearsal.yml): no file the release reads changed');
    expect(describePlan(pr(['server.json']))).toContain('runs  the release rehearsal (release-rehearsal.yml): server.json: a file the release reads');
    expect(lines[lines.length - 1]).toMatch(/every required check/);
  });

  it('the Windows rule reads imports, not words', () => {
    for (const t of ["import { join } from 'node:path';", "import fs from 'fs';", "const { spawn } = require('child_process');", 'x.replace(/\\//g, path.sep)', 'process.env.APPDATA', "await import('node:os')"]) expect(WINDOWS_CODE.test(t), t).toBe(true);
    for (const t of ["'child_process'", 'rename(a, b)', 'spawn the worker', 'const os = 1;']) expect(WINDOWS_CODE.test(t), t).toBe(false);
  });
});

/** A workflow's jobs, by id, each with its body (the lines under its id). */
function jobsOf(text: string): Map<string, string> {
  const jobs = new Map<string, string>();
  const at = text.search(/^jobs:\s*$/m);
  let current: string | null = null;
  let body: string[] = [];
  for (const line of text.slice(at).split('\n').slice(1)) {
    const id = /^ {2}([A-Za-z0-9_-]+):\s*$/.exec(line);
    if (id) {
      if (current) jobs.set(current, body.join('\n'));
      current = id[1];
      body = [];
    } else if (/^\S/.test(line)) break;
    else body.push(line);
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
  return lines;
}
/** Whether a job's name, matrix expressions and all, can report this check. */
function reports(name: string, context: string): boolean {
  if (!name.includes('${{')) return name === context;
  const parts = name.split(/\$\{\{[^}]*\}\}/).map((p) => p.replace(/[.*+?^${}()|[\]\\]/g, (c) => `\\${c}`));
  return new RegExp(`^${parts.join('.+')}$`).test(context);
}
const key = (body: string, name: string): string | null => own(body).find((l) => l.startsWith(`    ${name}:`))?.slice(`    ${name}:`.length).trim() ?? null;
const needsOf = (body: string): string[] => (key(body, 'needs') ?? '').replace(/^\[|\]$/g, '').split(',').map((s) => s.trim()).filter(Boolean);

describe('ci.yml: the gate, and the jobs that wait for it', () => {
  const ci = read('.github/workflows/ci.yml');
  const jobs = jobsOf(ci);
  const job = (id: string): string => {
    const body = jobs.get(id);
    expect(body, `ci.yml has a job ${id}`).toBeDefined();
    return body as string;
  };
  const required = new Set((JSON.parse(read('.github/required-checks.json')) as { contexts: string[] }).contexts);

  it('the changes job runs the gate on every event, with a read-only token, and lists every answer as an output', () => {
    const gate = job('changes');
    expect(key(gate, 'runs-on')).toBe('ubuntu-latest');
    expect(key(gate, 'if')).toBeNull();
    expect(key(gate, 'needs')).toBeNull();
    const lines = own(gate);
    const at = lines.indexOf('    outputs:');
    const outputs = lines.slice(at + 1, lines.findIndex((l, i) => i > at && /^ {4}\S/.test(l)));
    expect(outputs).toEqual(OUTPUTS.map((o: string) => `      ${o}: \${{ steps.decide.outputs.${o} }}`));
    expect(lines.join('\n')).toMatch(/\n {4}permissions:\n {6}contents: read\n {6}pull-requests: read\b/);
    expect(lines.join('\n')).toMatch(/^ {8}run: node scripts\/ci\/change-gate\.mjs$/m);
    expect(lines.join('\n')).toMatch(/^ {8}id: decide$/m);
  });

  it('test (22, macOS) runs on Apple Silicon on every run, and Real clients on the Mac the gate names; any answer but Intel, none included, runs Apple Silicon', () => {
    expect(key(job('test-macos'), 'runs-on')).toBe(MACOS.appleSilicon);
    const runner = `\${{ needs.changes.outputs.macos-label == '${MACOS.intel}' && '${MACOS.intel}' || '${MACOS.appleSilicon}' }}`;
    for (const id of ['real-clients-macos']) {
      expect(key(job(id), 'runs-on'), id).toBe(runner);
      expect(needsOf(job(id)), id).toContain('changes');
      // Each lockfile the job installs from with `npm ci` is one whose change runs it on Apple Silicon.
      const installs = own(job(id))
        .join('\n')
        .split(/\n(?= {6}- )/)
        .map((step) => step.split('\n').filter((l) => !/^\s*#/.test(l)).join('\n'))
        .filter((step) => /\bnpm ci\b/.test(step))
        .map((step) => /^\s+cd (\S+)\s*$/m.exec(step)?.[1] ?? '.');
      expect(installs.length, id).toBeGreaterThan(0);
      for (const dir of installs) expect(named(BUILT_PER_ARCHITECTURE, dir === '.' ? 'package-lock.json' : `${dir}/package-lock.json`), `${id}: npm ci in ${dir}`).toBe(true);
    }
  });

  it("every gated job waits for it and runs unless its answer is `false`, and a job it also needs must have succeeded", () => {
    for (const id of ALL_JOBS) {
      const body = job(id);
      const needs = needsOf(body);
      expect(needs, id).toContain('changes');
      const producers = needs.filter((n) => n !== 'changes').map((n) => `needs.${n}.result == 'success' && `).join('');
      expect(key(body, 'if'), id).toBe(`\${{ !cancelled() && ${producers}needs.changes.outputs.${id} != 'false' }}`);
    }
  });

  it('each narrowed matrix reads its list from the gate and falls back to the full one, which holds the narrowed legs', () => {
    for (const [id, g] of Object.entries(GATED)) {
      if (!g.key) continue;
      const line = own(job(id)).find((l) => l.startsWith(`        ${g.key}: `));
      expect(line, `${id} ${g.key}`).toBeDefined();
      const m = new RegExp(`^ {8}${g.key}: \\$\\{\\{ fromJSON\\(needs\\.changes\\.outputs\\.${id}-${g.key} \\|\\| (.+)\\) \\}\\}$`).exec(line as string);
      expect(m, line).not.toBeNull();
      const fallback = (m as RegExpExecArray)[1];
      const lists = [...fallback.matchAll(/'(\[[^']*\])'/g)].map((x) => JSON.parse(x[1]) as unknown[]);
      expect(lists.length, fallback).toBeGreaterThan(0);
      for (const list of lists) for (const leg of (g.server === 'one' ? g.one : g.linux) ?? []) expect(list, `${id}: ${fallback}`).toContain(leg);
    }
  });

  it('no job that reports a required check waits for it, but the two macOS ones; nor does a job one of those needs', () => {
    const waits = [...jobs].filter(([, body]) => needsOf(body).includes('changes')).map(([id]) => id);
    expect(waits.sort()).toEqual([...ALL_JOBS, 'test-macos', 'real-clients-macos', 'test-windows-1', 'test-windows-2'].sort());
    for (const [id, body] of jobs) {
      const name = key(body, 'name') ?? id;
      if (![...required].some((c) => reports(name, c)) || ['test-macos', 'real-clients-macos'].includes(id)) continue;
      expect(needsOf(body), `${id} (${name}) reports a required check`).not.toContain('changes');
      for (const n of needsOf(body)) expect(needsOf(job(n)), `${id} needs ${n}`).not.toContain('changes');
    }
    for (const id of ['test', 'lint-and-typecheck', 'security-exposure', 'real-clients-pack', 'changes']) expect(key(job(id), 'needs'), id).toBeNull();
  });

  it('a pull request that sets a new version is asked for every open advisory, as main is: a release is told before its merge', () => {
    const steps = own(job('security-exposure')).join('\n').split(/\n(?= {6}- )/).slice(1);
    const step = (has: string): string => {
      const found = steps.filter((s) => s.includes(has));
      expect(found, has).toHaveLength(1);
      return found[0];
    };
    const sets = step('name: Does this pull request set a new version?');
    expect(sets).toContain("if: github.event_name == 'pull_request'");
    expect(sets).toContain('id: release');
    expect(sets).toContain('echo "version=$is" >> "$GITHUB_OUTPUT"');
    const asked = "if: github.event_name != 'pull_request' || steps.release.outputs.version != ''";
    for (const has of ['uses: actions/setup-node@', 'run: npm ci', 'name: Every open advisory has a triage row']) expect(step(has), has).toContain(asked);
    expect(steps.indexOf(sets)).toBeLessThan(steps.indexOf(step('run: npm ci')));
    expect(step('name: Every open advisory has a triage row')).toMatch(/run: node scripts\/security\/check-exposure-coverage\.mjs\s*$/);
  });

  it('the root suite on Windows is two jobs with literal names, run unless the gate answered `false` for Windows, each one half of the same command', () => {
    const halves = ['test-windows-1', 'test-windows-2'];
    const stepsOf = (id: string): string => {
      const lines = own(job(id));
      return lines.slice(lines.indexOf('    steps:')).join('\n').trimEnd();
    };
    for (const [i, id] of halves.entries()) {
      const body = job(id);
      expect(key(body, 'name'), id).toBe(`test (22, windows, ${i + 1}/2)`);
      expect(key(body, 'runs-on'), id).toBe('windows-latest');
      expect(key(body, 'needs'), id).toBe('[changes]');
      expect(key(body, 'if'), id).toBe("${{ !cancelled() && needs.changes.outputs.windows != 'false' }}");
      expect(key(body, 'strategy'), id).toBeNull();
      const lines = own(body);
      const env = lines.slice(lines.indexOf('    env:') + 1, lines.findIndex((l, j) => j > lines.indexOf('    env:') && !/^ {6}\S/.test(l)));
      expect(env, id).toEqual(['      IRIS_SQLITE_DRIVER: native', '      NODE_LINE: 22', `      SHARD: ${i + 1}/2`]);
      expect(lines.join('\n'), id).not.toContain('INTEGRATION_IN_ITS_OWN_JOB');
    }
    expect(stepsOf(halves[1])).toBe(stepsOf(halves[0]));
    const runs = stepsOf(halves[0]).split('\n').filter((l) => /^ {6}- run: /.test(l));
    expect(runs).toEqual(['      - run: npm ci', '      - run: bash scripts/ci/native-sqlite-installed.sh', '      - run: npx vitest run --shard="$SHARD" --testTimeout=30000']);
  });

  it('a job that does not wait for the gate does not read its answers', () => {
    for (const [id, body] of jobs) if (!needsOf(body).includes('changes')) expect(own(body).join('\n'), id).not.toContain('needs.changes');
  });
});

describe('release-rehearsal.yml: its gate, and the jobs that wait for it', () => {
  const jobs = jobsOf(read('.github/workflows/release-rehearsal.yml'));
  const job = (id: string): string => {
    const body = jobs.get(id);
    expect(body, `release-rehearsal.yml has a job ${id}`).toBeDefined();
    return body as string;
  };
  const OWN = ['changes', 'identity', 'rehearsal'];

  it('its changes job runs the gate with a read-only token, and gives the release answer alone', () => {
    const gate = job('changes');
    expect(key(gate, 'runs-on')).toBe('ubuntu-latest');
    expect(key(gate, 'if')).toBeNull();
    expect(key(gate, 'needs')).toBeNull();
    const lines = own(gate);
    const at = lines.indexOf('    outputs:');
    expect(lines.slice(at + 1, lines.findIndex((l, i) => i > at && /^ {4}\S/.test(l)))).toEqual(['      release: ${{ steps.decide.outputs.release }}']);
    expect(lines.join('\n')).toMatch(/\n {4}permissions:\n {6}contents: read\n {6}pull-requests: read\b/);
    expect(lines.join('\n')).toMatch(/^ {8}run: node scripts\/ci\/change-gate\.mjs$/m);
    expect(lines.join('\n')).toMatch(/^ {8}id: decide$/m);
  });

  it("the identity job runs unless the answer is `false`, and every job release.yml gives waits for it and for nothing of the gate's", () => {
    expect(needsOf(job('identity'))).toEqual(['changes']);
    expect(key(job('identity'), 'if')).toBe("${{ !cancelled() && needs.changes.outputs.release != 'false' }}");
    const derived = [...jobs.keys()].filter((id) => !OWN.includes(id));
    expect(derived.length).toBeGreaterThan(5);
    for (const id of derived) {
      const body = job(id);
      expect(needsOf(body), id).toContain('identity');
      expect(own(body).join('\n'), id).not.toContain('needs.changes');
      // A status function lifts the default rule that skips a job when a job it needs was skipped: then it must ask for a needed job's success itself.
      const cond = key(body, 'if') ?? '';
      if (/\b(always|cancelled|failure)\(\)/.test(cond)) expect(needsOf(body).some((n) => cond.includes(`needs.${n}.result == 'success'`)), `${id}: ${cond}`).toBe(true);
    }
  });

  it('one check sums the run: it needs every other job, and runs unless the run was cancelled', () => {
    const sum = job('rehearsal');
    expect(key(sum, 'name')).toBe('Release rehearsal');
    expect(key(sum, 'if')).toBe('${{ !cancelled() }}');
    expect(needsOf(sum).sort()).toEqual([...jobs.keys()].filter((id) => id !== 'rehearsal').sort());
  });
});

/*
 * The drift guard. Each gated job's entry files are what its steps run: a
 * vitest config's include, the files a step names, a script. Their import
 * closure (relative imports, `.js` read as `.ts`) must lie inside the paths
 * that run the job, and so must every repository path their code names in a
 * string; a path the job reads and the gate does not know of is a skip that
 * should have been a run.
 *
 * It reads what a pull request's checkout holds, the files git tracks. A
 * build's output (`dist/`) and every other file the repository ignores are not
 * in that checkout, so a tree built locally gets the answer CI gets.
 */
const TOP = new Set(tracked.map((f) => f.split('/')[0]));
const CODE = /\.(m?[jt]sx?|cjs|py)$/;
const inCheckout = new Set(tracked);

/** The file a relative import names, as the resolver finds it in a checkout, or null. */
function resolveFrom(from: string, spec: string): string | null {
  const base = posix.normalize(posix.join(posix.dirname(from), spec));
  const tries = [base, base.replace(/\.js$/, '.ts'), base.replace(/\.mjs$/, '.mts'), base.replace(/\.js$/, '.tsx'), `${base}.ts`, `${base}.mjs`, `${base}.js`, `${base}/index.ts`, `${base}/index.js`];
  return tries.find((t) => inCheckout.has(t) && isFile(t)) ?? null;
}

/** The files one file imports by a relative path, found once for this file's run. */
const importsOf = once((f: string): string[] => {
  if (!/\.(m?[jt]sx?|cjs|mts)$/.test(f)) return [];
  const found: string[] = [];
  for (const m of read(f).matchAll(/(?:\bfrom\s*|\bimport\s*\(\s*|\brequire\s*\(\s*|\bimport\s+)['"](\.{1,2}\/[^'"]+)['"]/g)) {
    const r = resolveFrom(f, m[1]);
    if (r) found.push(r);
  }
  return found;
});

function importClosure(entries: string[]): Set<string> {
  const seen = new Set<string>();
  const stack = [...entries];
  while (stack.length) {
    const f = stack.pop() as string;
    if (seen.has(f) || !exists(f)) continue;
    seen.add(f);
    stack.push(...importsOf(f));
  }
  return seen;
}

/**
 * The repository paths a file's code names in strings: a literal path, or the
 * literal parts of one built on a line (`join(root, 'docs', 'x.md')`,
 * `ROOT / "docs" / "x.md"`, `'../fixtures/' + name`). A path that starts
 * `./` or `../` is read from the file's folder, any other from the root.
 */
function pathsNamedIn(file: string): string[] {
  const found = new Set<string>();
  for (const line of read(file).split('\n')) {
    const lits = [...line.matchAll(/'([^'\\\n]*)'|"([^"\\\n]*)"|`([^`\\\n$]*)`/g)].map((m) => ({ text: m[1] ?? m[2] ?? m[3], at: m.index as number, end: (m.index as number) + m[0].length }));
    for (let i = 0, j = 0; i < lits.length; i = j + 1) {
      j = i;
      let path = lits[i].text;
      // Commas join only the arguments of a join() or resolve(); in a list they part paths.
      const before = line.slice(0, lits[i].at);
      const inJoin = /\b(join|resolve)\([^)]*$/.test(before) || /\b(join|resolve)\(.*\)\s*,\s*$/.test(before);
      const sep = inJoin ? /^\s*[,/+]\s*$/ : /^\s*[/+]\s*$/;
      while (j + 1 < lits.length && sep.test(line.slice(lits[j].end, lits[j + 1].at))) {
        j++;
        path = `${path.replace(/\/$/, '')}/${lits[j].text}`;
      }
      // Only folder steps, or steps from a base the line does not show (`join(dir, '..', 'x')`): no repository path.
      if (path.split('/').every((x) => x === '..' || x === '.' || x === '')) continue;
      if (/^\.\.?(\/|$)/.test(path) && inJoin && !/(__dirname|import\.meta\.dirname|dirname\(.*\))\s*,\s*$/.test(before)) continue;
      const fromFile = /^\.\.?\//.test(path) ? posix.normalize(posix.join(posix.dirname(file), path)) : path;
      const clean = (fromFile.startsWith('../') ? path.replace(/^(\.\.?\/)+/, '') : fromFile).replace(/\/$/, '');
      // A bare folder name counts only as an argument of a join or a path operand, not as a word.
      const joined = j > i || /[,/]\s*$/.test(before);
      if (TOP.has(clean.split('/')[0]) && (clean.includes('/') || tracked.includes(clean) || joined)) found.add(clean);
    }
  }
  return [...found];
}

/** The file that a path names: itself, the `.ts` that a `.js` stands for, or one in it where it is a folder. */
function fileNamed(path: string): string {
  const ts = path.replace(/\.js$/, '.ts');
  return tracked.includes(path) ? path : tracked.includes(ts) ? ts : (tracked.find((f) => f.startsWith(`${path}/`)) ?? path);
}

/** Whether a pull request that changes only the file that this path names runs the job. */
function runsFor(id: string, path: string): boolean {
  const p = pr([fileNamed(path)]);
  return p.everything !== null || p.jobs[id].runs;
}

const SETUP = ['tests/setup/runtime-guard.ts', 'tests/setup/iris-home.ts'];
const under = (dir: string, re = CODE) => tracked.filter((f) => f.startsWith(dir) && re.test(f));
/** The files the search-index job's step names. */
const searchFiles = (own(jobsOf(read('.github/workflows/ci.yml')).get('search-index') ?? '').find((l) => / - run: npx vitest run /.test(l)) ?? '')
  .replace(/.*npx vitest run /, '')
  .split(/\s+/)
  .filter((f) => f.startsWith('tests/'));

/** Each gated job's entry files: what its steps run, in this repository. */
const ENTRIES: Record<string, string[]> = {
  zizmor: [...under('.github/workflows/', /\.yml$/), ...under('.github/actions/', /./), '.github/dependabot.yml', '.github/zizmor.yml'],
  'test-node': [...tracked.filter((f) => /^tests\/.*\.test\.ts$/.test(f) && !/^tests\/(real-clients|mcpb|stall|upgrade)\//.test(f)), ...SETUP, 'vitest.config.ts'],
  'search-index': [...searchFiles, ...SETUP],
  'stall-guard': [...under('tests/stall/'), ...SETUP],
  'cusum-thresholds': ['scripts/cusum/render-thresholds.ts'],
  'search-tokenizer-table': ['scripts/search/render-unicode61.ts'],
  upgrade: [...under('tests/upgrade/'), ...SETUP],
  'no-native-sqlite': ['src/index.ts'],
  'mcpb-pack': ['scripts/mcpb/pack.mjs', 'scripts/mcpb/verify.mjs', 'src/index.ts'],
  mcpb: [...under('tests/mcpb/'), 'scripts/mcpb/pack.mjs', ...SETUP],
  'mcpb-electron': ['tests/mcpb/electron-host/main.mjs'],
  'fresh-clone-build': ['scripts/check-tools-listed.mjs', 'scripts/build-dashboard.mjs', 'src/index.ts'],
  'gate-action': [...under('.github/actions/gate/'), 'scripts/ci/seed-gate-dataset.mjs', 'src/index.ts'],
  'python-client': under('packages/python/', /\.py$/),
  'sdk-js': [...under('packages/sdk/src/'), ...under('packages/sdk/test/')],
  'sdk-js-exit': ['packages/sdk/test/exit-delivery.test.ts'],
  'langchain-js': [...under('packages/langchain/src/'), ...under('packages/langchain/test/')],
  // The recipes' test puts packages/python/tests on its import path and imports live.py from it (tests/otel-recipes/test_recipes_e2e.py).
  'otel-recipes': [...under('tests/otel-recipes/', /\.py$/), ...under('examples/otel-recipes/'), 'packages/python/tests/live.py'],
};

/*
 * Paths a job's code names in a string that do not run it, each with why
 * that is safe. Keyed by job, then by the path as the code names it.
 */
const COPIED = 'copied from the npm tarball into the bundle as it is; no check reads its text, and the bundle is compared with the tarball it came from';
const READ_BUT_NOT_RUN: Record<string, Record<string, string>> = {
  mcpb: { LICENSE: COPIED, 'README.md': COPIED },
  'mcpb-pack': { LICENSE: COPIED, 'README.md': COPIED },
};

describe('the drift guard: what each gated job reads runs it', () => {
  it('every gated job has its entry files, and they exist', () => {
    expect(Object.keys(ENTRIES).sort()).toEqual([...ALL_JOBS].sort());
    for (const [id, files] of Object.entries(ENTRIES)) {
      expect(files.length, id).toBeGreaterThan(0);
      for (const f of files) expect(existsSync(join(root, f)), `${id}: ${f}`).toBe(true);
    }
    expect(ENTRIES['search-index'].length, "the search-index step's file list").toBeGreaterThan(SETUP.length + 5);
  });

  it("every file in a job's import closure runs it", () => {
    const missed: string[] = [];
    for (const [id, entries] of Object.entries(ENTRIES)) {
      for (const f of importClosure(entries)) {
        if (runsFor(id, f)) continue;
        // test (22, node) and test (24, node) add only the built-in SQLite driver to the suite test (22) and test (24)
        // run on every pull request: a file that cannot reach the store runs the same there.
        if (id === 'test-node' && ![...importClosure([f])].some((x) => x.startsWith('src/storage/'))) continue;
        missed.push(`${id}: ${f}`);
      }
    }
    expect(missed).toEqual([]);
  });

  it("every repository path a gated job's code names in a string runs it, or is listed with why not", () => {
    const missed: string[] = [];
    for (const [id, entries] of Object.entries(ENTRIES)) {
      // The main suite reads hundreds of files by name, and test (22) and test (24) run it on every pull request.
      if (id === 'test-node') continue;
      // Server code's own reads are what the package ships; build, a required check, packs them on every pull request.
      const files = [...new Set([...importClosure(entries), ...entries])].filter((f) => CODE.test(f) && !named(SERVER, f));
      for (const f of files) for (const p of pathsNamedIn(f)) if (!runsFor(id, p) && !READ_BUT_NOT_RUN[id]?.[p]) missed.push(`${id}: ${f} names ${p}`);
    }
    expect(missed).toEqual([]);
  });

  it('reads a checkout, not a local build: a file the repository ignores is not followed, whatever it names', () => {
    // scripts/ci/seed-gate-dataset.mjs imports ../../dist/storage/*.js: CI's test job has no dist/, a tree built
    // locally does, and dist/eval/ names docs/api/reference.md, which runs no gate-action job. A folder of its own
    // here, so no build output is touched and no path in it was read before this test.
    const dir = `dist/change-gate-plant-${process.pid}-${Date.now()}`;
    const hadDist = existsSync(join(root, 'dist'));
    mkdirSync(join(root, dir), { recursive: true });
    try {
      writeFileSync(join(root, dir, 'entry.mjs'), "import { reference } from './built.js';\nexport default reference;\n");
      writeFileSync(join(root, dir, 'built.js'), "export const reference = 'docs/api/reference.md';\n");
      expect(isFile(`${dir}/built.js`)).toBe(true);
      expect(inCheckout.has(`${dir}/built.js`)).toBe(false);
      expect(runsFor('gate-action', 'docs/api/reference.md')).toBe(false);
      const closure = [...importClosure([`${dir}/entry.mjs`])];
      expect(closure).toEqual([`${dir}/entry.mjs`]);
      expect(closure.flatMap(pathsNamedIn)).toEqual([]);
    } finally {
      rmSync(join(root, dir), { recursive: true, force: true });
      if (!hadDist) {
        try {
          rmdirSync(join(root, 'dist'));
        } catch {
          // Not empty: a build written meanwhile stays.
        }
      }
    }
  });

  it('each listed exception is still named by its job', () => {
    for (const [id, paths] of Object.entries(READ_BUT_NOT_RUN)) {
      const seen = new Set([...importClosure(ENTRIES[id]), ...ENTRIES[id]].filter((f) => CODE.test(f)).flatMap(pathsNamedIn));
      for (const p of Object.keys(paths)) expect(seen.has(p), `${id}: ${p}`).toBe(true);
    }
  });
});

/*
 * The same guard for the release rehearsal: each repository path a line of
 * release.yml or of its rehearsal names, each file the scripts they run
 * import, and each path those scripts name in a string runs it, or is listed
 * below with why it need not.
 */
const FOLDERS = new Set(tracked.flatMap((f) => f.split('/').slice(0, -1).map((_, i, parts) => parts.slice(0, i + 1).join('/'))));
const releaseRuns = (path: string): boolean => pr([fileNamed(path)]).release.runs;

/**
 * The repository paths a workflow's lines (not its comments) name: a tracked
 * file, or a tracked folder written as a path (with a `/`) or after `cd`. A
 * bare word that happens to name a folder is prose; URLs and expressions are
 * not paths.
 */
function pathsInWorkflow(text: string): string[] {
  const found = new Set<string>();
  for (const line of text.split('\n')) {
    if (/^\s*#/.test(line)) continue;
    const words = line.replace(/https?:\/\/\S+/g, ' ').replace(/\$\{\{[^}]*\}\}/g, ' ').split(/[\s"'`()<>|;&=,{}[\]$]+/);
    for (const [i, word] of words.entries()) {
      const clean = word.replace(/^(\.\.?\/)+/, '').replace(/[/:]+$/, '');
      if (clean === '') continue;
      if (tracked.includes(clean) || (FOLDERS.has(clean) && (clean.includes('/') || words[i - 1] === 'cd'))) found.add(clean);
    }
  }
  return [...found];
}

/** Paths the release reads that do not run the rehearsal, each with why that is safe. */
const RELEASE_READ_BUT_NOT_RUN: Record<string, string> = {
  'CHANGELOG.md': 'the release reads the section for the version package.json carries, and a pull request that names a new version changes package.json',
  dashboard: 'its manifest and lockfile run it; build and docker-build, on every pull request, install and build the rest as the release does',
  'packages/sdk': 'its manifest and lockfile run it; sdk-js builds, typechecks and packs the rest on every pull request that changes it',
  'packages/langchain': 'its manifest and lockfile run it; langchain-js builds, typechecks and packs the rest on every pull request that changes it',
  'docs/launch/release-checklist.md': 'a line of output names it for the person releasing; no step reads it',
  'packages/iris-eval': 'the release reads its package.json, which runs it',
  // scripts/check-npm-packages.mjs imports the package list's constants and reads the package.json of the SDK, the LangChain.js handler and the launcher.
  'packages/python': "the package list names it for the claims; what the release imports from the list reads nothing in it (publish-python.yml releases it)",
  examples: "a folder the package list's manifest walk leaves out; the release does not run that walk",
  tests: "a folder the package list's manifest walk leaves out; the release does not run that walk",
  LICENSE: COPIED,
  'README.md': COPIED,
  '.github/required-checks.json': "the step that reads it needs the real tag (main's check runs on the tagged commit), so the rehearsal leaves it out",
};

describe('the drift guard: what the release reads runs the release rehearsal', () => {
  const named = [...new Set(['.github/workflows/release.yml', '.github/workflows/release-rehearsal.yml'].flatMap((f) => pathsInWorkflow(read(f))))];
  // The scripts release.yml runs, and the bundle tests its vitest config runs. The rehearsal's own jobs add the gate, whose paths are its tables, not its reads.
  const entries = [...pathsInWorkflow(read('.github/workflows/release.yml')).filter((p) => CODE.test(p)), ...under('tests/mcpb/')];
  const closure = [...importClosure(entries)];

  it('every path release.yml or its rehearsal names runs it, or is listed with why not', () => {
    expect(entries.length).toBeGreaterThan(5);
    expect(named.filter((p) => !releaseRuns(p) && !RELEASE_READ_BUT_NOT_RUN[p])).toEqual([]);
  });

  it('every file the scripts they run import, and every path those name, runs it, or is listed with why not', () => {
    const missed = [
      ...closure.filter((f) => !releaseRuns(f)).map((f) => `imported: ${f}`),
      ...closure.filter((f) => CODE.test(f)).flatMap((f) => pathsNamedIn(f).filter((p) => !releaseRuns(p) && !RELEASE_READ_BUT_NOT_RUN[p]).map((p) => `${f} names ${p}`)),
    ];
    expect(missed).toEqual([]);
  });

  it('each listed exception is still named, and each path the gate lists for the release exists', () => {
    const seen = new Set([...named, ...closure.filter((f) => CODE.test(f)).flatMap(pathsNamedIn)]);
    for (const p of Object.keys(RELEASE_READ_BUT_NOT_RUN)) expect(seen.has(p), p).toBe(true);
    for (const p of RELEASE) expect(typeof p === 'string' && (tracked.includes(p) || (p.endsWith('/') && tracked.some((f) => f.startsWith(p)))), String(p)).toBe(true);
  });
});


describe('tests/integration runs once in each configuration, not twice in one', () => {
  const ci = read('.github/workflows/ci.yml');
  const jobs = jobsOf(ci);

  it("the integration job is the test job's Node 22 cell: ubuntu, Node 22, the native driver (the default when IRIS_SQLITE_DRIVER is unset)", () => {
    const body = own(jobs.get('integration') ?? '').join('\n');
    expect(key(jobs.get('integration') ?? '', 'runs-on')).toBe('ubuntu-latest');
    expect(body).toMatch(/\n {10}node-version: 22\n/);
    expect(body).not.toMatch(/IRIS_SQLITE_DRIVER/);
    expect(body).toMatch(/\n {6}- run: npm run test:integration\n?/);
    expect(read('src/storage/driver.ts')).toMatch(/IRIS_SQLITE_DRIVER/);
  });

  it('so that cell, and only it, leaves tests/integration out of the main suite; every other cell, the preflight and npm test run it', () => {
    expect(read('vitest.config.ts')).toContain("...(process.env.INTEGRATION_IN_ITS_OWN_JOB === 'true' ? ['tests/integration/**'] : []),");
    const setters = ci.split('\n').filter((l) => /^\s+INTEGRATION_IN_ITS_OWN_JOB:/.test(l));
    expect(setters).toEqual(['      INTEGRATION_IN_ITS_OWN_JOB: ${{ matrix.node-version == 22 }}']);
    expect(own(jobs.get('test') ?? '').join('\n')).toContain(setters[0]);
    expect(read('scripts/preflight.mjs')).not.toContain('INTEGRATION_IN_ITS_OWN_JOB');
  });
});
