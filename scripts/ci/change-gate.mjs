#!/usr/bin/env node
/*
 * Which CI jobs a pull request runs.
 *
 * A pull request runs every job its change can affect. It skips a job only
 * when that job is not a required check and no file the pull request changed
 * is one the job reads. Every other run (each push to main, the daily run, a
 * run by hand) runs every job on every commit, so a wrong skip shows as a red
 * job in main's run after the merge.
 *
 * The two required macOS checks keep their own rule, unchanged: decide() in
 * ./macos-gate.mjs answers `macos`. Every other required check runs on every
 * pull request, with no `needs:` on this job. macosRunner() below answers
 * `macos-label`, the runner Real clients (macos-latest) runs on: Intel on a
 * pull request that does not change what npm builds for each architecture,
 * Apple Silicon on every other run. test (22, macOS) runs on Apple Silicon
 * on every run.
 *
 * The root suite on Windows answers `windows`: it runs where macOS runs, and
 * where a changed source file holds or takes out code Windows answers in its
 * own way (WINDOWS_CODE). Its two jobs, test (22, windows, 1/2) and (2/2),
 * are not required checks.
 *
 * ci.yml's `changes` job runs this script. It writes one output per gated job,
 * `true` or `false`, and for a matrix that runs some of its legs, the matrix
 * key's narrowed list. It also writes `release`, the answer the release
 * rehearsal's own `changes` job reads (.github/workflows/release-rehearsal.yml). A gated job runs unless its output is `false`, and a
 * matrix falls back to its full list when the list output is empty, so a gate
 * that failed, and gave no answer, runs everything. This writes `false` only
 * when it read the whole file list and every file is one a row below names.
 *
 *   node scripts/ci/change-gate.mjs            in CI (env below)
 *   node scripts/ci/change-gate.mjs --local    this branch against origin/main, as npm run preflight prints it
 *
 * Env: EVENT (github.event_name), REPO (owner/name), PR (the pull request's
 * number), GH_TOKEN (for gh; the job grants pull-requests: read),
 * GITHUB_OUTPUT and GITHUB_STEP_SUMMARY (written when set).
 */
import { spawnSync } from 'node:child_process';
import { appendFileSync, readFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { decide, FILE_LIST_CAP, installTimeFiles } from './macos-gate.mjs';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..');

/**
 * A row names a path: a string ending in `/` is a folder, any other string
 * one file, and a RegExp what it matches.
 * @typedef {string | RegExp} Path
 */

/** @param {Path} p @param {string} path */
const names = (p, path) => (typeof p === 'string' ? (p.endsWith('/') ? path.startsWith(p) : path === p) : p.test(path));
/** @param {Path[]} list @param {string} path */
export const named = (list, path) => list.some((p) => names(p, path));

/**
 * Paths whose change runs every job: this workflow and its gate, and what
 * every job installs (the root manifest and lockfile, npm's settings, the
 * Node version file, and line endings, which a Windows checkout applies).
 * The files package.json's install-time scripts name run everything too.
 */
export const EVERYTHING = ['.github/workflows/ci.yml', 'scripts/ci/', 'package.json', 'package-lock.json', '.npmrc', '.nvmrc', '.gitattributes'];

/**
 * The two runners Real clients (macos-latest) runs on: Apple Silicon, what
 * most Macs run, and Intel, the same macOS on the other architecture, whose
 * runners GitHub hands out sooner (ci.yml, above real-clients-macos, has the
 * figures).
 */
export const MACOS = { appleSilicon: 'macos-latest', intel: 'macos-26-intel' };

/**
 * What npm builds for each architecture, for Real clients (macos-latest): the root
 * manifest and lockfile, npm's settings and the Node version file (the native
 * SQLite driver's prebuilt binary is one per architecture), and the real
 * clients' manifest and lockfile, which pin each client's binary per
 * architecture. The files package.json's install-time scripts name count too.
 * A pull request that changes one runs it on Apple Silicon.
 */
export const BUILT_PER_ARCHITECTURE = ['package.json', 'package-lock.json', '.npmrc', '.nvmrc', 'tests/real-clients/clients/package.json', 'tests/real-clients/clients/package-lock.json'];

/**
 * The runner Real clients (macos-latest) runs on, and why: Apple Silicon on every
 * event but a pull request, on a pull request whose file list it cannot read
 * whole, and on one that changes what npm builds for each architecture; Intel
 * on every other pull request. ci.yml runs Apple Silicon on any answer but
 * Intel, so a gate that failed tests Apple Silicon.
 * @param {{ event?: string, files?: unknown, error?: string, installFiles?: string[] | null }} input
 * @returns {{ label: string, why: string }}
 */
export function macosRunner({ event, files, error, installFiles = [] }) {
  const appleSilicon = (why) => ({ label: MACOS.appleSilicon, why });
  if (event !== 'pull_request') return appleSilicon(`a ${event || 'run with no event name'} tests Apple Silicon`);
  if (error || !Array.isArray(files) || files.length === 0 || files.length >= FILE_LIST_CAP || !Array.isArray(installFiles)) return appleSilicon('the file list could not be read whole');
  for (const f of files) {
    const n = [f?.filename, f?.previous_filename].filter((x) => typeof x === 'string' && x !== '');
    if (n.length === 0) return appleSilicon('a changed file the list gives no name for');
    const built = n.find((p) => named(BUILT_PER_ARCHITECTURE, p) || installFiles.includes(p));
    if (built) return appleSilicon(`${built}: what npm builds for each architecture`);
  }
  return { label: MACOS.intel, why: 'no changed file changes what npm builds for each architecture' };
}

/**
 * Server code: what the package is built from, and the harness its suites run
 * under. A job marked `server` below runs when one of these changed.
 */
export const SERVER = [
  'src/',
  '.claims.json',
  'tests/helpers/',
  'tests/setup/',
  'vitest.config.ts',
  'tsconfig.json',
  'tsconfig.build.json',
  'eslint.config.js',
  'scripts/build-dashboard.mjs',
  'scripts/check-pack.mjs',
  'scripts/check-exports.mjs',
  'scripts/check-bundle-size.mjs',
  'scripts/check-tools-listed.mjs',
];

/**
 * Code Windows answers in its own way: file paths and their separators,
 * child processes, the OS module, line endings, .cmd shims, and the profile
 * folders. A changed source file that holds any of these, or whose diff takes
 * one out, runs the Windows legs below, and so does everything that runs
 * macOS. Imports, not words: src/eval/rules/safety.ts names child_process in
 * the strings it looks for, and runs no process.
 */
export const WINDOWS_CODE =
  /from ['"](node:)?(path|child_process|fs|fs\/promises|os)['"]|(require|import)\(['"](node:)?(path|child_process|fs|fs\/promises|os)['"]\)|path\.(sep|win32|delimiter)|os\.EOL|\.cmd\b|APPDATA|USERPROFILE/;

/** tests/, less the folders whose suites run in jobs of their own, or in none. */
const MAIN_SUITE = /^tests\/(?!(real-clients|mcpb|stall|upgrade|e2e|otel-recipes|uat)\/)/;
const SEARCH_TESTS = [
  'tests/unit/storage/migration-015.test.ts',
  'tests/unit/storage/trace-search.test.ts',
  'tests/unit/storage/search-query.test.ts',
  'tests/unit/tools/get-traces-search.test.ts',
  'tests/unit/storage/stepped-maintenance.test.ts',
  'tests/unit/storage/checkpointer.test.ts',
  'tests/unit/storage/driver.test.ts',
  'tests/unit/storage/erasure.test.ts',
  'tests/unit/storage/retention-and-purge.test.ts',
  'tests/unit/storage/index-forfeit.test.ts',
];

/**
 * The jobs a pull request may skip, by ci.yml job id. None reports a required
 * check. Each runs every leg when a file in `reads` changed, and on a change
 * to server code, by `server`:
 *   all      every leg
 *   linux    the legs in `linux` (its matrix key `key`), and every leg when the
 *            change reaches Windows (WINDOWS_CODE) or macOS (decide())
 *   windows  only when the change reaches Windows or macOS (a Windows-only job)
 *   one      the legs in `one`: its legs vary the client's runtime, which a
 *            server change does not touch
 *   none     not at all
 * A job with `needs` runs when a job it builds for runs. `reads` is checked
 * against each job's import closure by tests/change-gate.test.ts.
 * @type {Record<string, { reads: Path[], server: 'all' | 'linux' | 'windows' | 'one' | 'none', key?: string, linux?: (string | number)[], one?: (string | number)[], needs?: string[] }>}
 */
export const GATED = {
  zizmor: { reads: ['.github/workflows/', '.github/actions/', '.github/dependabot.yml', '.github/zizmor.yml'], server: 'none' },
  // test (22, node) and test (24, node): the main suite on node:sqlite. test (22) and test (24) run it on every pull
  // request; these add the driver, so they run for code, and for the proof runner's code, which opens a store.
  'test-node': { reads: [MAIN_SUITE, 'scripts/', /^proof\/.+\.(ts|mjs)$/], server: 'all' },
  'search-index': {
    reads: [...SEARCH_TESTS, 'tests/unit/storage/fts5-here.ts', 'tests/unit/storage/places-holding.ts', 'tests/fixtures/worker-exit/', 'tests/fixtures/no-fts5-store.ts'],
    server: 'linux',
    key: 'os',
    linux: ['ubuntu-latest'],
  },
  'stall-guard': { reads: ['tests/stall/', 'tests/fixtures/db/', 'tests/unit/storage/fts5-here.ts'], server: 'all' },
  'cusum-thresholds': { reads: ['scripts/cusum/', 'src/eval/', 'src/runtime-guard.ts', 'src/apply-runtime-guard.ts'], server: 'none' },
  'search-tokenizer-table': { reads: ['scripts/search/', 'src/storage/unicode61.generated.ts'], server: 'none' },
  upgrade: { reads: ['tests/upgrade/', 'tests/fixtures/db/', '.claude-plugin/', 'claude-plugin-capture/'], server: 'linux', key: 'os', linux: ['ubuntu-latest'] },
  'no-native-sqlite': { reads: [], server: 'all' },
  // Builds the bundle the two jobs after it test: it runs when one of them runs.
  'mcpb-pack': { reads: [], server: 'none', needs: ['mcpb', 'mcpb-electron'] },
  mcpb: { reads: ['tests/mcpb/', 'scripts/mcpb/', 'mcpb/'], server: 'linux', key: 'os', linux: ['ubuntu-latest'] },
  'mcpb-electron': { reads: ['tests/mcpb/', 'scripts/mcpb/', 'mcpb/'], server: 'windows' },
  'fresh-clone-build': { reads: ['pnpm-workspace.yaml', 'dashboard/package.json', 'dashboard/package-lock.json', 'dashboard/.npmrc'], server: 'all' },
  'gate-action': { reads: ['.github/actions/gate/', 'tests/fixtures/ci-gate/'], server: 'all' },
  'python-client': {
    reads: [
      'packages/python/',
      '.github/requirements/build.txt',
      '.github/requirements/oldest-provider-sdks.txt',
      'docs/otel-recipes.md',
      'tests/fixtures/scripted-provider/',
      'tests/fixtures/genai-parity/',
      'tests/fixtures/langchain-usage-parity/',
      'tests/fixtures/otlp/',
    ],
    server: 'one',
    key: 'python',
    one: ['3.12'],
  },
  'sdk-js': { reads: ['packages/sdk/', 'tests/fixtures/scripted-provider/', 'tests/fixtures/genai-parity/'], server: 'one', key: 'node-version', one: [22] },
  'sdk-js-exit': { reads: ['packages/sdk/', 'tests/fixtures/scripted-provider/'], server: 'none' },
  'langchain-js': { reads: ['packages/langchain/', 'packages/sdk/', 'tests/fixtures/langchain-usage-parity/'], server: 'one', key: 'node-version', one: [22] },
  'otel-recipes': {
    reads: ['examples/otel-recipes/', 'tests/otel-recipes/', 'packages/python/tests/', '.github/requirements/otel-recipe-test.txt', 'tests/fixtures/scripted-provider/', 'tests/fixtures/otlp/'],
    server: 'all',
  },
};

/**
 * Paths no gated job reads, each with the jobs that do: all of them run on
 * every pull request. A path in no row of this file runs every job.
 * @type {Array<[string, Path[]]>}
 */
export const ALWAYS_RUN_ONLY = [
  ['docs and the repository\'s Markdown: the main suite, lint-and-typecheck\'s claims checks and the website', ['docs/', /\.md$/]],
  ['the website: website-lint-and-typecheck, and the main suite', ['website/']],
  ['the dashboard: lint-and-typecheck, build, docker-build and e2e', ['dashboard/']],
  ['the proof corpus and its results: Proof, and the main suite', ['proof/']],
  ['the container: docker-build, and integration (docker-compose.yml)', ['Dockerfile', '.dockerignore', 'docker-compose.yml']],
  ['the browser tests and the test type checks: e2e and typecheck-tests', ['playwright.config.ts', 'tsconfig.e2e.json', 'tsconfig.tests.json', 'tests/e2e/']],
  [
    'manifests, listings and repository metadata: lint-and-typecheck\'s claims checks, the main suite and actionlint',
    [
      'server.json',
      'clients.json',
      'capability-map.json',
      'glama.json',
      '.mcp.json',
      'CITATION.cff',
      'osv-scanner.toml',
      'lighthouserc.json',
      'LICENSE',
      '.gitignore',
      '.prettierrc',
      'schemas/',
      'skills/',
      'claude-plugin/',
      '.cursor-plugin/',
      '.github/',
    ],
  ],
  ['the real-client tests and the npm launcher: Real clients, on every pull request', ['tests/real-clients/', 'packages/iris-eval/']],
  ['the other examples, which no CI job runs', ['examples/']],
  ['the user acceptance script, which no CI job runs', ['tests/uat/']],
];

/**
 * What the release rehearsal reads: release.yml, its rehearsal and the script
 * that derives one from the other; the scripts release.yml runs, and what they
 * import; and the files those open for the release: the bundle's manifest and
 * test, server.json, the image's Dockerfile and context, and the manifests and
 * lockfiles the release installs and packs from. A change to one of these runs
 * the rehearsal, and so does every change that runs every job.
 *
 * Read by the release (tests/change-gate.test.ts names each), and left out:
 *   - server code, dashboard code and the tests: ci.yml builds, tests and packs
 *     them on every pull request that changes them (build, test (22) and
 *     test (24), docker-build, mcpb, sdk-js, langchain-js);
 *   - the files scripts/check-version.sh compares: lint-and-typecheck runs the
 *     same script on every pull request;
 *   - CHANGELOG.md: the release reads the section for the version package.json
 *     carries, and a pull request that names a new version changes
 *     package.json, which runs the rehearsal. Nearly half of all pull requests
 *     change CHANGELOG.md.
 * @type {Path[]}
 */
export const RELEASE = [
  '.github/workflows/release.yml',
  '.github/workflows/release-rehearsal.yml',
  'scripts/ci/release-rehearsal.mjs',
  'scripts/check-version.sh',
  'scripts/changelog-section.mjs',
  'scripts/check-npm-packages.mjs',
  'scripts/claims/packages.mjs',
  'scripts/check-pack.mjs',
  'scripts/mcpb/',
  'scripts/release/',
  'tests/mcpb/',
  'tests/helpers/free-port.ts',
  'mcpb/',
  'server.json',
  'Dockerfile',
  '.dockerignore',
  'dashboard/package.json',
  'dashboard/package-lock.json',
  'packages/sdk/package.json',
  'packages/sdk/package-lock.json',
  'packages/langchain/package.json',
  'packages/langchain/package-lock.json',
  'packages/iris-eval/package.json',
];

/** Every output the gate writes for ci.yml, in the order ci.yml's `changes` job lists them. `release` follows them. */
export const OUTPUTS = ['macos', 'macos-label', 'windows', ...Object.keys(GATED).flatMap((job) => [job, ...(GATED[job].key ? [`${job}-${GATED[job].key}`] : [])])];

/** Whether a file is one some row of this file names. */
export function known(path, installFiles = []) {
  return named(EVERYTHING, path) || installFiles.includes(path) || named(SERVER, path) || named(RELEASE, path) || Object.values(GATED).some((g) => named(g.reads, path)) || ALWAYS_RUN_ONLY.some(([, paths]) => named(paths, path));
}

/** Why one changed file reaches Windows in its own way, or null. */
function windowsReason(file, textAt) {
  if (!file.filename?.startsWith('src/') || file.status === 'removed') return null;
  const held = WINDOWS_CODE.exec(textAt(file.filename) ?? '');
  if (held) return `${file.filename}: holds code Windows answers in its own way (${held[0]})`;
  const removed = typeof file.patch === 'string' ? WINDOWS_CODE.exec(file.patch) : null;
  return removed ? `${file.filename}: its diff takes out code Windows answers in its own way (${removed[0]})` : null;
}

/**
 * A file's text, read once for one plan. decide() reads each changed source
 * and test file, and the Windows rule reads a changed source file again; in
 * CI each read is a file on disk. Each plan makes its own, so the next plan,
 * in this process or another, reads the commit's files afresh.
 * @param {(path: string) => string | null} textAt
 * @returns {(path: string) => string | null}
 */
function readOnce(textAt) {
  const read = new Map();
  return (path) => {
    if (!read.has(path)) read.set(path, textAt(path));
    return read.get(path);
  };
}

/**
 * Which gated jobs a run runs, which legs, and why, and whether the root suite
 * runs on Windows. The input is decide()'s: the event, the pull request's file
 * list as the API gives it, an error, the text of a file in the commit under
 * test, and package.json's install-time files. `jobs[id].legs` is null for
 * every leg, or the matrix key's narrowed list. `release` is the release
 * rehearsal's answer.
 * @param {{ event?: string, files?: unknown, error?: string, textAt?: (path: string) => string | null, installFiles?: string[] | null }} input
 * @returns {{ macos: boolean, macosWhy: string[], macosLabel: string, macosLabelWhy: string, windows: boolean, windowsWhy: string, everything: string | null, jobs: Record<string, { runs: boolean, legs: (string | number)[] | null, why: string }>, release: { runs: boolean, why: string } }}
 */
export function plan(input) {
  const { event, files, error, installFiles = [] } = input;
  const textAt = readOnce(input.textAt ?? (() => null));
  const mac = decide({ ...input, textAt });
  const runner = macosRunner(input);
  const every = (why) => ({
    macos: mac.macos,
    macosWhy: mac.why,
    macosLabel: runner.label,
    macosLabelWhy: runner.why,
    windows: true,
    windowsWhy: why,
    everything: why,
    jobs: Object.fromEntries(Object.keys(GATED).map((id) => [id, { runs: true, legs: null, why }])),
    release: { runs: true, why },
  });
  if (event !== 'pull_request') return every(`a ${event || 'run with no event name'} runs every job`);
  if (error) return every(`the file list could not be read (${error})`);
  if (!Array.isArray(files) || files.length === 0) return every('the file list is empty or unreadable');
  if (files.length >= FILE_LIST_CAP) return every(`${files.length} files: the API lists no more than ${FILE_LIST_CAP}, so the list may be cut short`);
  if (!Array.isArray(installFiles)) return every("package.json's install-time scripts could not be read");
  const paths = [];
  for (const f of files) {
    const n = [f?.filename, f?.previous_filename].filter((x) => typeof x === 'string' && x !== '');
    if (n.length === 0) return every('a changed file the list gives no name for');
    paths.push(...n);
  }
  for (const p of paths) {
    if (named(EVERYTHING, p)) return every(`${p}: CI itself, or what every job installs`);
    if (installFiles.includes(p)) return every(`${p}: a file npm runs at install time`);
    if (!known(p, installFiles)) return every(`${p}: a path no row of scripts/ci/change-gate.mjs names, so every job runs until one does`);
  }
  const windowsWhy = mac.macos ? `${mac.why[0]} (it runs macOS)` : files.map((f) => windowsReason(f, textAt)).find((r) => r !== null) ?? null;
  const server = paths.find((p) => named(SERVER, p)) ?? null;
  const jobs = {};
  for (const [id, g] of Object.entries(GATED)) {
    if (g.needs) continue;
    const own = paths.find((p) => named(g.reads, p));
    if (own) jobs[id] = { runs: true, legs: null, why: `${own}: a file it reads` };
    else if (!server || g.server === 'none') jobs[id] = { runs: false, legs: null, why: 'no file it reads changed' };
    else if (g.server === 'all') jobs[id] = { runs: true, legs: null, why: `${server}: server code` };
    else if (g.server === 'one') jobs[id] = { runs: true, legs: g.one, why: `${server}: server code, which its other legs (the client's runtime) do not vary` };
    else if (windowsWhy) jobs[id] = { runs: true, legs: null, why: `${server}: server code, and ${windowsWhy}` };
    else if (g.server === 'linux') jobs[id] = { runs: true, legs: g.linux, why: `${server}: server code, and no changed file reaches Windows or macOS in its own way` };
    else jobs[id] = { runs: false, legs: null, why: `${server}: server code, and no changed file reaches Windows or macOS in its own way` };
  }
  for (const [id, g] of Object.entries(GATED)) {
    if (!g.needs) continue;
    const by = g.needs.filter((n) => jobs[n].runs);
    jobs[id] = by.length ? { runs: true, legs: null, why: `${by.join(' and ')} ${by.length > 1 ? 'need' : 'needs'} what it builds` } : { runs: false, legs: null, why: 'no job that needs it runs' };
  }
  const rel = paths.find((p) => named(RELEASE, p));
  const release = rel ? { runs: true, why: `${rel}: a file the release reads` } : { runs: false, why: 'no file the release reads changed' };
  return { macos: mac.macos, macosWhy: mac.why, macosLabel: runner.label, macosLabelWhy: runner.why, windows: windowsWhy !== null, windowsWhy: windowsWhy ?? 'no changed file reaches Windows or macOS in its own way', everything: null, jobs, release };
}

/** The `name=value` lines for GITHUB_OUTPUT: the macOS answer and its runner, every job's answer, a list only where it is narrowed, and the release rehearsal's answer. */
export function outputLines(p) {
  const lines = [`macos=${p.macos}`, `macos-label=${p.macosLabel}`, `windows=${p.windows}`];
  for (const [id, g] of Object.entries(GATED)) {
    const j = p.jobs[id];
    lines.push(`${id}=${j.runs}`);
    if (g.key && j.runs && j.legs) lines.push(`${id}-${g.key}=${JSON.stringify(j.legs)}`);
  }
  lines.push(`release=${p.release.runs}`);
  return lines;
}

/** The plan, as lines a person reads. */
export function describe(p) {
  const lines = [
    p.macos ? `macOS: test (22, macOS) and Real clients (macos-latest) run: ${p.macosWhy[0]}` : `macOS: the two macOS checks are skipped: ${p.macosWhy[0]}`,
    p.windows ? `Windows: test (22, windows, 1/2) and (2/2) run: ${p.windowsWhy}` : `Windows: the root suite on Windows is skipped: ${p.windowsWhy}`,
  ];
  if (p.macos) lines.push(`Real clients (macos-latest) runs on ${p.macosLabel}: ${p.macosLabelWhy}`);
  if (p.everything) return [...lines, `every job runs, and the release rehearsal: ${p.everything}`];
  for (const [id, g] of Object.entries(GATED)) {
    const j = p.jobs[id];
    const legs = j.legs ? ` (${g.key} ${j.legs.join(', ')} only)` : '';
    lines.push(`${j.runs ? 'runs ' : 'skips'} ${id}${legs}: ${j.why}`);
  }
  lines.push(`${p.release.runs ? 'runs ' : 'skips'} the release rehearsal (release-rehearsal.yml): ${p.release.why}`);
  return [...lines, 'every required check and the jobs they need run on every pull request'];
}

/** The pull request's files, every page, from the API through gh. */
function listFiles(repo, pr) {
  if (!/^[\w.-]+\/[\w.-]+$/.test(repo ?? '')) throw new Error(`REPO is not owner/name: ${JSON.stringify(repo)}`);
  if (!/^\d+$/.test(pr ?? '')) throw new Error(`PR is not a pull request number: ${JSON.stringify(pr)}`);
  const r = spawnSync('gh', ['api', `repos/${repo}/pulls/${pr}/files`, '--paginate', '--jq', '.[] | {filename, status, previous_filename, patch}'], {
    encoding: 'utf8',
    maxBuffer: 1024 * 1024 * 1024,
  });
  if (r.error) throw r.error;
  if (r.status !== 0) throw new Error(`gh api exited ${r.status}: ${(r.stderr ?? '').trim().slice(0, 300)}`);
  return r.stdout
    .split('\n')
    .filter((line) => line.trim() !== '')
    .map((line) => JSON.parse(line));
}

/**
 * This branch's files against a base, in the API's shape: what GitHub would
 * list for a pull request from it. Used by --local and npm run preflight.
 * @param {string} base a commit
 * @param {string} [cwd]
 */
export function gitFiles(base, cwd = root) {
  const git = (args) => {
    const r = spawnSync('git', args, { cwd, encoding: 'utf8', maxBuffer: 1024 * 1024 * 1024 });
    if (r.status !== 0) throw new Error(`git ${args.join(' ')} exited ${r.status}: ${(r.stderr ?? '').trim().slice(0, 300)}`);
    return r.stdout;
  };
  const STATUS = { A: 'added', M: 'modified', D: 'removed', R: 'renamed', C: 'copied', T: 'changed' };
  return git(['diff', '--name-status', '-M', `${base}...HEAD`])
    .split('\n')
    .filter(Boolean)
    .map((line) => {
      const [code, a, b] = line.split('\t');
      const file = code.startsWith('R') ? { filename: b, previous_filename: a } : { filename: a };
      const diff = git(['diff', '-M', `${base}...HEAD`, '--', file.filename, ...(file.previous_filename ? [file.previous_filename] : [])]);
      const at = diff.indexOf('\n@@');
      return { ...file, status: STATUS[code[0]] ?? 'modified', patch: at < 0 ? '' : diff.slice(at + 1) };
    });
}

function textAt(path) {
  try {
    return readFileSync(join(root, path), 'utf8');
  } catch {
    return null;
  }
}

/** The plan for this checkout: in CI from the API, with --local from git against origin/main. */
export function planHere({ local = false, base } = {}) {
  const installFiles = installTimeFiles(textAt('package.json') ?? '');
  if (local) {
    try {
      const at = base ?? spawnSync('git', ['merge-base', 'HEAD', 'origin/main'], { cwd: root, encoding: 'utf8' }).stdout.trim();
      return plan({ event: 'pull_request', files: gitFiles(at), textAt, installFiles });
    } catch (err) {
      return plan({ event: 'pull_request', error: err instanceof Error ? err.message : String(err) });
    }
  }
  const event = process.env.EVENT ?? '';
  try {
    return event === 'pull_request' ? plan({ event, files: listFiles(process.env.REPO, process.env.PR), textAt, installFiles }) : plan({ event });
  } catch (err) {
    return plan({ event, error: err instanceof Error ? err.message : String(err) });
  }
}

function main() {
  const p = planHere({ local: process.argv.includes('--local') });
  const said = describe(p);
  for (const line of said) console.log(`[changes] ${line}`);
  if (process.env.GITHUB_OUTPUT) appendFileSync(process.env.GITHUB_OUTPUT, `${outputLines(p).join('\n')}\n`);
  if (process.env.GITHUB_STEP_SUMMARY) {
    const more = p.macosWhy.length > 1 ? p.macosWhy.slice(1, 20).map((w) => `  - ${w}`) : [];
    appendFileSync(process.env.GITHUB_STEP_SUMMARY, `**Which jobs this change runs**\n\n${said.map((l, i) => `- ${l}${i === 0 && more.length ? `\n${more.join('\n')}` : ''}`).join('\n')}\n`);
  }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) main();
