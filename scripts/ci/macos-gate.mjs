#!/usr/bin/env node
/*
 * Whether a pull request runs the two macOS checks.
 *
 * `test (22, macOS)` and `Real clients (macos-latest)` are required checks,
 * and macOS runners are the scarce ones: in two days 188 macOS jobs were
 * cancelled because no runner took them, while every pull request, docs and
 * website included, waited on the two. Of 491 failed CI runs from 2026-04 to
 * 2026-12-22, 10 had a macOS job fail and no other job fail; those caused by
 * the change itself changed storage, worker-thread or startup code.
 *
 * So a pull request runs the two when it changes a file macOS can break in
 * its own way (LISTED and PLATFORM_CODE below), and every other run (each
 * push to main, the daily run, a run by hand) runs them on every commit.
 * ci.yml's changes job runs scripts/ci/change-gate.mjs, which answers `macos`
 * with decide() below; the two macOS jobs run unless it answered `false`.
 * GitHub reports a skipped job as a passed check, so a gate that failed or
 * gave no answer must mean "run": decide() answers `false` when it read the
 * whole file list and found nothing listed, and `true` on anything else, an
 * error included.
 */

/**
 * Code that reaches the operating system in a way macOS answers differently:
 * the platform itself, worker threads, the two SQLite drivers, the home and
 * temporary folders, file syncs, and the errors a file system answers with.
 * A changed source file, or a changed test file, that holds any of these
 * runs macOS.
 */
export const PLATFORM_CODE = /process\.platform|darwin|worker_threads|new Worker|homedir\(|better-sqlite3|node:sqlite|os\.tmpdir|fsync|EBUSY|EPERM/;

/** The most files the API lists for one pull request; a list that long may be cut short. */
export const FILE_LIST_CAP = 3000;

/**
 * Paths whose change runs macOS, each class with why. A path that ends in `/` is a folder.
 * @type {Array<[string, string[]]>}
 */
export const LISTED = [
  ['storage: the SQLite drivers, their worker threads and the store', ['src/storage/']],
  ['startup', ['src/index.ts', 'src/self-test.ts', 'src/runtime-guard.ts', 'src/config/', 'src/utils/iris-home.ts']],
  ["the CLI: its install writer writes each client's config at that client's path on the OS, which Real clients tests", ['src/cli/']],
  ['the dashboard server', ['src/dashboard/']],
  ['dependencies: what npm installs, its settings, and the Node version file', ['package.json', 'package-lock.json', '.npmrc', '.nvmrc']],
  ['CI', ['.github/', 'scripts/ci/']],
  ['the test harness', ['tests/real-clients/', 'tests/setup/', 'tests/helpers/', 'vitest.config.ts']],
];

/** The lifecycle scripts npm runs in the project itself on `npm ci` and `npm install`. */
export const INSTALL_SCRIPTS = ['preinstall', 'install', 'postinstall', 'prepublish', 'preprepare', 'prepare', 'postprepare'];

/**
 * The repository files package.json's install-time scripts name (`node
 * scripts/setup.mjs`), so a change to one runs macOS as package.json does.
 * Null when package.json cannot be read.
 * @param {string} packageJsonText
 * @returns {string[] | null}
 */
export function installTimeFiles(packageJsonText) {
  let scripts;
  try {
    scripts = JSON.parse(packageJsonText)?.scripts ?? {};
  } catch {
    return null;
  }
  const files = new Set();
  for (const key of INSTALL_SCRIPTS) {
    const command = scripts[key];
    if (typeof command !== 'string') continue;
    for (const [path] of command.matchAll(/(?:\.\/)?[\w@.-]+(?:\/[\w@.-]+)+|[\w@-]+\.(?:mjs|cjs|js|mts|ts|sh)\b/g)) files.add(path.replace(/^\.\//, ''));
  }
  return [...files];
}

/**
 * The class a path is listed under, or null.
 * @param {string} path
 * @param {string[]} [installFiles]
 * @returns {string | null}
 */
export function listedAs(path, installFiles = []) {
  for (const [why, paths] of LISTED) if (paths.some((p) => (p.endsWith('/') ? path.startsWith(p) : path === p))) return why;
  if (installFiles.includes(path)) return 'a file npm runs at install time';
  return null;
}

const TEST_CODE = /^tests\/.+\.[cm]?[jt]sx?$/;

/** Why one changed file runs macOS, or null when it does not. */
function reasonFor(file, textAt, installFiles) {
  const names = [file?.filename, file?.previous_filename].filter((n) => typeof n === 'string' && n !== '');
  if (names.length === 0) return 'a changed file the list gives no name for';
  for (const name of names) {
    const listed = listedAs(name, installFiles);
    if (listed) return `${name}: ${listed}`;
  }
  const source = names.some((n) => n.startsWith('src/'));
  if (source && file.status === 'removed') return `${file.filename}: a source file deleted, which code that reaches the OS may have imported`;
  if (source && file.status === 'renamed') return `${file.previous_filename} -> ${file.filename}: a source file renamed, which code that reaches the OS may import`;
  // A deleted test cannot fail; a test that is changed or added can, on macOS alone (the search worker's test once crashed only there).
  if (!(source || TEST_CODE.test(file.filename)) || file.status === 'removed') return null;
  const text = textAt(file.filename);
  if (typeof text !== 'string') return `${file.filename}: not readable in the commit under test`;
  const held = PLATFORM_CODE.exec(text);
  if (held) return `${file.filename}: holds platform code (${held[0]})`;
  if (typeof file.patch !== 'string') return `${file.filename}: the API gave no diff, so a removed line cannot be read`;
  const removed = PLATFORM_CODE.exec(file.patch);
  if (removed) return `${file.filename}: its diff takes out platform code (${removed[0]})`;
  return null;
}

/**
 * Whether macOS runs, and why. `files` is the pull request's file list as
 * the API gives it ({ filename, status, previous_filename, patch });
 * `textAt(path)` is a file's text in the commit under test, or null;
 * `installFiles` is installTimeFiles() of that commit's package.json. Any
 * input it cannot read answers true.
 * @param {{ event?: string, files?: unknown, error?: string, textAt?: (path: string) => string | null, installFiles?: string[] | null }} input
 * @returns {{ macos: boolean, why: string[] }}
 */
export function decide({ event, files, error, textAt = () => null, installFiles = [] }) {
  if (event !== 'pull_request') return { macos: true, why: [`a ${event || 'run with no event name'} runs macOS on every commit`] };
  if (error) return { macos: true, why: [`the file list could not be read (${error}), so macOS runs`] };
  if (!Array.isArray(files) || files.length === 0) return { macos: true, why: ['the file list is empty or unreadable, so macOS runs'] };
  if (files.length >= FILE_LIST_CAP) return { macos: true, why: [`${files.length} files: the API lists no more than ${FILE_LIST_CAP}, so the list may be cut short and macOS runs`] };
  if (!Array.isArray(installFiles)) return { macos: true, why: ["package.json's install-time scripts could not be read, so macOS runs"] };
  const why = files.map((f) => reasonFor(f, textAt, installFiles)).filter((r) => r !== null);
  if (why.length > 0) return { macos: true, why };
  return { macos: false, why: [`none of the ${files.length} changed files is one macOS runs for`] };
}
