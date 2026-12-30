#!/usr/bin/env node
/*
 * npm run preflight — the checks a branch fails CI on, before you push.
 *
 * By default it runs the fast ones, in a few minutes: the claims and render
 * checks, lint, the type checks, the dashboard's and the website's checks
 * when the branch touches them, and the test files the change reaches: those
 * that import a changed file and those that read one as text. CI then runs
 * everything, in parallel, in about eleven minutes.
 *
 * Not the whole suite, and not every test a change reaches: on a Windows
 * desktop the suite takes 12 minutes (most of it starting git and node
 * processes), and a change to a module every test imports reaches all of
 * it. A test elsewhere that a change breaks is what CI is for; the fast
 * checks are the ones that failed branches for no reason but a missed step.
 *
 * `--full` runs every check CI runs that can run here, one after another:
 * the whole suite with coverage, the builds, the proofs. On a desktop that is
 * 25 minutes and more, which is why it is not the default: run it when a
 * change is wide enough that you want CI's answer before CI gives it.
 *
 *   npm run preflight             the fast checks; on success, record the tree it verified
 *   npm run preflight -- --full   every check that can run here
 *   npm run preflight -- --list   the steps, and the CI jobs that only CI runs, with why
 *
 * It verifies a commit, not a working tree: it refuses to start with
 * uncommitted changes, and fails if a step changes a tracked file. On
 * success it writes `preflight-ok` in this checkout's git directory with the
 * tree it verified. A pre-push hook can refuse a branch whose tree is not
 * that one (scripts/git-hooks/pre-push does).
 *
 * Every job of every workflow that runs on a pull request is either a step
 * here or in CI_ONLY with the reason; tests/preflight-mirrors-ci.test.ts fails
 * when a job is neither.
 *
 * Before its steps it prints which CI jobs a pull request of this branch
 * runs and skips, and why: the answer of ci.yml's changes job, from the same
 * function (scripts/ci/change-gate.mjs), read from git instead of the API.
 */
import { spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, posix, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe as describePlan, planHere } from './ci/change-gate.mjs';

const root = resolve(fileURLToPath(new URL('..', import.meta.url)));
/** Where the root suite's JSON report goes; replaced with a fresh temporary path when it runs. */
const ROOT_REPORT = '{root-report}';
/** The root-suite test files the fast run executes; replaced when a step runs. */
const TEST_FILES = '{test-files}';
/**
 * The most test files the fast run executes. A change reaches every test
 * file that imports what it touched (vitest list --changed); a narrow change
 * reaches a handful, and one to a module most files import reaches hundreds,
 * which is the whole suite and CI's job. Above this, the fast run executes
 * the branch's own test files and the ones testsToRun keeps past the cap, and
 * says so. 60 files run in about 2 minutes on a desktop; 105, which one
 * storage change reached, in about 4.
 */
export const REACHED_CAP = 60;
/** The route types `next build` and `next dev` generate, which the website's tsconfig includes. */
export const NEXT_TYPES = ['.next/types', '.next/dev/types'];
const ACTIONLINT = 'rhysd/actionlint@sha256:b1934ee5f1c509618f2508e6eb47ee0d3520686341fec936f3b79331f9315667';
/** zizmor 1.31.1, the image ci.yml's zizmor job runs. Offline here: its online audits need a GitHub token, and CI runs them. */
const ZIZMOR = 'ghcr.io/zizmorcore/zizmor@sha256:42d409dbb851d4c5d35a058cf042b828bea1e3f2884378c526eb0974780e18d9';

/** Checks the pack list carries the dashboard, as the build job does with jq. */
function packCarriesDashboard() {
  const r = spawnSync('npm pack --dry-run --json', { cwd: root, shell: true, encoding: 'utf-8', maxBuffer: 64 * 1024 * 1024 });
  if (r.status !== 0) return { ok: false, why: 'npm pack --dry-run failed' };
  const files = JSON.parse(r.stdout)[0]?.files ?? [];
  return files.some((f) => f.path === 'dist/dashboard/index.html') ? { ok: true } : { ok: false, why: 'dist/dashboard/index.html is not in the pack list' };
}

/** The build job's last step: the files an install needs, and a server that starts. */
function packageIntegrity() {
  for (const f of ['dist/dashboard/server.js', 'dist/dashboard/index.html', 'dist/index.js']) if (!existsSync(join(root, f))) return { ok: false, why: `${f} missing after build` };
  const r = spawnSync(process.execPath, ['dist/index.js', '--help'], { cwd: root, encoding: 'utf-8' });
  return r.status === 0 ? { ok: true } : { ok: false, why: 'node dist/index.js --help failed' };
}

/**
 * The steps, cheapest first. `ci` names the job each one stands for, as
 * `<workflow file>#<job id>`. A step is a shell command run from `cwd`, or a
 * function returning { ok, why }. `fresh` lists generated folders under `cwd`
 * a step deletes first: CI runs on a fresh checkout, and a local `next build`
 * leaves route types behind that fail the type check once a route is gone.
 */
export const STEPS = [
  { name: 'versions agree', ci: ['ci.yml#lint-and-typecheck'], run: 'bash scripts/check-version.sh' },
  { name: 'product claims', ci: ['ci.yml#lint-and-typecheck'], run: 'bash scripts/check-product-claims.sh' },
  { name: 'no hardcoded claims', fast: true, ci: ['claims-alignment.yml#check-no-hardcoded'], run: 'node scripts/claims/check-no-hardcoded.mjs' },
  { name: 'llms.txt matches its templates', fast: true, ci: ['ci.yml#lint-and-typecheck', 'claims-alignment.yml#check-truthbase-regen'], run: 'npm run -s llms:check' },
  { name: 'the release narrative matches CHANGELOG.md', fast: true, ci: ['claims-alignment.yml#check-truthbase-regen'], run: 'npm run -s changelog:check' },
  { name: 'lint', fast: true, ci: ['ci.yml#lint-and-typecheck'], run: 'npm run -s lint' },
  { name: 'typecheck', fast: true, ci: ['ci.yml#lint-and-typecheck'], run: 'npm run -s typecheck' },
  { name: 'typecheck the tests', fast: true, ci: ['ci.yml#typecheck-tests'], run: 'npm run -s typecheck:tests' },
  { name: 'typecheck the proof runner', ci: ['ci.yml#proof'], run: 'npm run -s proof:typecheck' },
  { name: 'CUSUM thresholds', ci: ['ci.yml#cusum-thresholds'], run: 'npm run -s cusum:check' },
  { name: 'search tokenizer table', ci: ['ci.yml#search-tokenizer-table'], run: 'npm run -s unicode61:check' },
  { name: 'security exposure coverage', ci: ['ci.yml#security-exposure'], run: 'node scripts/security/check-exposure-coverage.mjs' },
  { name: 'workflows lint (actionlint, in Docker)', ci: ['ci.yml#actionlint'], run: `docker run --rm -v "${root.replace(/\\/g, '/')}:/repo" -w /repo ${ACTIONLINT} -color` },
  { name: 'workflows security (zizmor, in Docker)', ci: ['ci.yml#zizmor'], run: `docker run --rm -v "${root.replace(/\\/g, '/')}:/repo:ro" -w /repo ${ZIZMOR} --offline .` },
  { name: 'dashboard typecheck and lint', fast: ['dashboard/', 'src/'], ci: ['ci.yml#lint-and-typecheck'], cwd: 'dashboard', run: 'npm run -s typecheck && npm run -s lint' },
  { name: 'dashboard tests', fast: ['dashboard/', 'src/'], ci: ['ci.yml#lint-and-typecheck'], cwd: 'dashboard', run: 'npm test --silent' },
  { name: 'dashboard Storybook build', ci: ['ci.yml#lint-and-typecheck'], cwd: 'dashboard', run: 'npm run -s build-storybook' },
  { name: 'website lint and types', fast: 'website/', fastOnly: true, ci: ['ci.yml#website-lint-and-typecheck'], cwd: 'website', fresh: NEXT_TYPES, run: 'npm run -s lint && npx tsc --noEmit' },
  { name: 'website lint, types and build', ci: ['ci.yml#website-lint-and-typecheck'], cwd: 'website', fresh: NEXT_TYPES, run: 'npm run -s lint && npx tsc --noEmit && npm run -s build' },
  { name: 'build', ci: ['ci.yml#build'], run: 'npm run -s build' },
  { name: 'the pack carries the dashboard', ci: ['ci.yml#build'], check: packCarriesDashboard },
  { name: 'exports', ci: ['ci.yml#build'], run: 'node scripts/check-exports.mjs' },
  { name: 'bundle size', ci: ['ci.yml#build'], run: 'node scripts/check-bundle-size.mjs' },
  { name: 'package integrity', ci: ['ci.yml#build'], check: packageIntegrity },
  { name: '.well-known/mcp.json matches the built server', ci: ['claims-alignment.yml#check-truthbase-regen'], run: 'npm run -s mcp-json:check' },
  { name: 'proof: rule accuracy', ci: ['ci.yml#proof'], run: 'npm run -s proof -- --check' },
  { name: 'proof: the composite corpus', ci: ['ci.yml#proof'], run: 'npm run -s proof -- --check --composite' },
  { name: 'proof: the real transcripts', ci: ['ci.yml#proof'], run: 'npm run -s proof -- --check --transcripts' },
  { name: 'proof: evidence left out, a failure added', ci: ['ci.yml#proof'], run: 'npm run -s proof -- --check --invariants' },
  { name: 'proof: runs Iris did not write', ci: ['ci.yml#proof'], run: 'npm run -s proof -- --check --outside' },
  { name: 'stall guard (native driver)', ci: ['ci.yml#stall-guard'], run: 'npx vitest run --config tests/stall/vitest.config.ts' },
  {
    name: 'every test, with the coverage floors',
    ci: ['ci.yml#test', 'ci.yml#test-macos', 'ci.yml#test-windows-1', 'ci.yml#test-windows-2', 'ci.yml#test-node', 'ci.yml#integration', 'ci.yml#search-index'],
    run: `npx vitest run --coverage --reporter=dot --reporter=json --outputFile.json="${ROOT_REPORT}"`,
  },
  { name: 'truthbase regenerated matches the committed one', fast: true, ci: ['claims-alignment.yml#check-truthbase-regen'], run: 'node scripts/claims/generate.mjs --check' },
  {
    name: 'the tests this change reaches',
    fast: true,
    fastOnly: true,
    ci: ['ci.yml#test'],
    run: `node node_modules/vitest/vitest.mjs run ${TEST_FILES} --reporter=dot --passWithNoTests`,
  },
];

/**
 * Jobs that run on a pull request and not here, with why. The test holds
 * this list and the workflows together.
 */
export const CI_ONLY = {
  'ci.yml#native-from-source': 'compiles better-sqlite3 from source on each OS; it needs a clean npm cache and a compiler',
  'ci.yml#upgrade': 'downloads the previous release from npm and upgrades its store',
  'ci.yml#real-clients-pack': 'packs a throwaway version for the real-client jobs',
  'ci.yml#no-native-sqlite': 'installs the packed server into an empty project without better-sqlite3',
  'ci.yml#real-clients': 'installs Claude Code, Gemini CLI and the other MCP clients and drives them',
  'ci.yml#real-clients-macos': 'the real-clients job on a macOS runner',
  'ci.yml#changes': "reads the pull request's file list from GitHub's API to decide which jobs run; this prints the same answer from git, before the steps",
  'ci.yml#mcpb-pack': 'packs the MCPB bundle for the bundle jobs',
  'ci.yml#mcpb': 'unpacks and validates the MCPB bundle on each OS',
  'ci.yml#mcpb-electron': "runs the bundle inside Electron's Node",
  'ci.yml#docker-build': 'builds the container image and runs it',
  'ci.yml#fresh-clone-build': 'a fresh clone built with pnpm',
  'ci.yml#e2e': 'Playwright drives the dashboard in Chromium and Firefox',
  'ci.yml#e2e-webkit': "Playwright drives the dashboard in WebKit, on a macOS runner; WebKit's Linux and Windows builds are not Safari's",
  'ci.yml#gate-action': 'runs the gate action itself on a seeded dataset',
  'ci.yml#python-client': 'the Python client against a running server, on each Python',
  'ci.yml#sdk-js': 'the JavaScript SDK, its own install, build and tests, and a packed consumer',
  'ci.yml#sdk-js-exit': "the JavaScript SDK's delivery at process exit, repeated on each OS and Node",
  'ci.yml#langchain-js': 'the LangChain.js handler, its own install, build and tests, and a packed consumer',
  'ci.yml#otel-recipes': 'the OpenTelemetry recipes against a running server, in Python and JavaScript',
  'ci.yml#http-example-python': "the HTTP walkthrough's Python client, with the MCP Python SDK installed",
  'claims-alignment.yml#required-checks': "reads branch protection, which needs the repository's API",
  'codeql.yml#analyze': "GitHub's CodeQL analysis",
  'lighthouse.yml#lighthouse': 'Lighthouse against a built site in a browser',
  'worker-exit.yml#worker-exit': 'worker threads started and ended thousands of times per OS and Node; 20 to 60 minutes a cell',
  'publish-python.yml#build': 'builds the Python sdist and wheel',
  'publish-python.yml#publish': 'publishes to PyPI on a tag; skipped on a pull request',
  'release-rehearsal.yml#changes': "decides from the pull request's file list whether the release rehearsal runs; this prints the same answer from git, before the steps",
  'release-rehearsal.yml#identity': "reads the last release from GitHub and its image's digest from GHCR, for the rehearsed jobs",
  ...Object.fromEntries(
    ['validate', 'build-npm', 'build-mcpb', 'publish-npm', 'build-packages', 'publish-packages', 'publish-docker', 'github-release', 'publish-registry', 'verify-release'].map((job) => [
      `release-rehearsal.yml#${job}`,
      `release.yml's ${job} job with nothing published; it needs a fresh runner, and its steps that read a release read the last one`,
    ]),
  ),
  'release-rehearsal.yml#rehearsal': 'passes when every rehearsed job passed or was skipped',
};

function git(args) {
  return spawnSync('git', args, { cwd: root, encoding: 'utf-8' }).stdout.trim();
}

/** Where the branch left main: the merge base with origin/main, else the parent commit. */
function baseOf() {
  return git(['merge-base', 'HEAD', 'origin/main']) || git(['rev-parse', 'HEAD~1']);
}

/** The steps a mode runs. Fast: the marked ones, and a folder's only when the branch touched one of its prefixes. */
export function stepsFor(full, changed) {
  if (full) return STEPS.filter((s) => !s.fastOnly);
  const prefixes = (s) => (typeof s.fast === 'string' ? [s.fast] : Array.isArray(s.fast) ? s.fast : []);
  return STEPS.filter((s) => s.fast === true || prefixes(s).some((p) => changed.some((f) => f.startsWith(p))));
}

/** A test file of the root suite; the other folders run under their own CI jobs. */
const rootSuite = (f) => /^tests\/.*\.test\.ts$/.test(f) && !/^tests\/(real-clients|mcpb|stall|upgrade|http-example-python)\//.test(f);

/**
 * The tests that read a changed file as text. vitest's import graph sees what
 * a test imports, not what it reads, so a test that holds a page's sentence
 * word for word (tests/site-says-what-the-code-does.test.ts reads
 * website/src/app/proof/page.tsx) was left to CI, and CI failed it. A test is
 * taken to read each file or folder it names in a string, from the
 * repository's root or from its own folder, that exists or that the change
 * deletes; a change to that file, or under that folder, reaches it. A path a
 * test builds from parts is not seen.
 */
export function readersOf(changed, tests, readText, exists) {
  const named = (test) => {
    const found = new Set();
    for (const [, lit] of readText(test).matchAll(/['"`]((?:\.{1,2}\/)*[\w.@[\]-]+(?:\/[\w.@[\]-]+)*)\/?['"`]/g)) {
      if (!lit.includes('/') && !/\.\w+$/.test(lit)) continue;
      const at = [posix.join(posix.dirname(test), lit)];
      if (!/^\.{1,2}\//.test(lit)) at.push(posix.normalize(lit));
      for (const p of at) if (p !== '.' && !p.startsWith('../') && (exists(p) || changed.includes(p))) found.add(p);
    }
    return found;
  };
  return tests.filter((test) => {
    const paths = [...named(test)];
    return changed.some((f) => paths.some((n) => f === n || f.startsWith(`${n}/`)));
  });
}

/**
 * The built-in rules in a source file and the version each declares: every
 * `export const x: EvalRule = { ... }` object, read as the truthbase's
 * generator reads it (scripts/claims/generators/eval-rules.mjs), from the
 * export to the first line that closes it. Each entry carries the rule's
 * name and the name it is exported under, since a test may name either.
 */
export function ruleVersionsIn(text) {
  const rules = [];
  for (const m of text.matchAll(/export\s+const\s+(\w+)\s*:\s*EvalRule\s*=\s*\{/g)) {
    const end = text.indexOf('\n};', m.index);
    const block = text.slice(m.index, end === -1 ? undefined : end);
    const name = block.match(/^\s*name:\s*'([a-z_]+)',/m)?.[1];
    const version = block.match(/^\s*version:\s*(\d+),/m)?.[1];
    if (name && version) rules.push({ name, exported: m[1], version: Number(version) });
  }
  return rules;
}

/**
 * The rules whose version a change moved, from the rule files as they were at
 * the base and as they are now (each a list of file texts). A rule that moved
 * from one file to another keeps its version and is not among them; a rule
 * the change adds or deletes is not either, since no test held its old
 * version. Returns each such rule's name and the name it is exported under.
 */
export function bumpedRules(before, after) {
  const was = new Map(before.flatMap(ruleVersionsIn).map((r) => [r.name, r.version]));
  return after.flatMap(ruleVersionsIn).filter((r) => was.has(r.name) && was.get(r.name) !== r.version).flatMap((r) => [r.name, r.exported]);
}

/**
 * The tests that name a rule whose version the change moved. A test that
 * holds a rule's version (`ruleVersion: 3`, `askCoverage.version`) imports
 * the engine or the rule file, which most of the suite imports too, so a
 * change that bumps a version reaches more files than REACHED_CAP and such a
 * test was left to CI, which failed it. A test is taken to name a rule when
 * its text holds the rule's name or the name it is exported under as a whole
 * word.
 */
export function namersOf(names, tests, readText) {
  if (names.length === 0) return [];
  const named = new RegExp(`\\b(?:${[...new Set(names)].join('|')})\\b`);
  return tests.filter((test) => named.test(readText(test)));
}

/** The file that builds a rule from each custom type (createCustomRule), with the version each type runs at. */
export const CUSTOM_RULES = 'src/eval/rules/custom.ts';

/**
 * The version declaration of the custom types, read from the text of
 * CUSTOM_RULES: the `version:` line of the rule createCustomRule returns
 * (`VERSION_2.has(definition.type) || definition.type === 'x' ? 2 : 1`), with
 * the body of each constant it names (`const VERSION_2 = new Set([...])`).
 * Returns that text, the types it names (each quoted name in it), and every
 * type the file declares (the keys of CUSTOM_TYPE_META); or null when the file
 * has no such line. ruleVersionsIn does not see these versions, since no
 * custom type is an `EvalRule` object with a version of its own.
 */
export function customVersionsIn(text) {
  const lf = text.replaceAll('\r\n', '\n');
  const line = lf.split('\n').find((l) => l.trimStart().startsWith('version:'));
  if (!line) return null;
  const consts = new Map([...lf.matchAll(/^(?:export\s+)?const\s+([A-Z][A-Z0-9_]*)\b[^=\n]*=([^;]*);/gm)].map((m) => [m[1], m[2]]));
  const expression = line.trim().slice('version:'.length).replace(/,$/, '').trim();
  const declaration = [expression, ...[...new Set(expression.match(/\b[A-Z][A-Z0-9_]*\b/g) ?? [])].map((c) => consts.get(c) ?? '')].join('\n');
  const quoted = (s) => [...s.matchAll(/'([a-z_]+)'/g)].map((m) => m[1]);
  const all = [...(consts.get('CUSTOM_TYPE_META') ?? '').matchAll(/^[ \t]*([a-z_]+):/gm)].map((m) => m[1]);
  return { declaration, types: new Set(quoted(declaration)), all };
}

/**
 * The custom types whose version a change moved, from the text of
 * CUSTOM_RULES at the base and now. A type the declaration names on one side
 * and not the other has moved (#1296 added
 * `definition.type === 'excludes_keywords'`; #1280 moved three types into
 * VERSION_2). Where both sides name the same types and a number in the
 * declaration changed, any type may have moved, and every type is taken;
 * where the numbers held and a name or the layout changed, none is. A type the
 * change adds or deletes is not taken, since no test held its old version. A
 * version that hangs on something else the rule reads (`decodes`) moves
 * unseen when that is what changes.
 */
export function bumpedCustomTypes(before, after) {
  const was = customVersionsIn(before);
  const now = customVersionsIn(after);
  if (!was || !now || was.declaration === now.declaration) return [];
  const kept = now.all.filter((t) => was.all.includes(t));
  const named = kept.filter((t) => was.types.has(t) !== now.types.has(t));
  if (named.length) return named;
  const numbers = (s) => (s.match(/\b\d+\b/g) ?? []).join(' ');
  return numbers(was.declaration) === numbers(now.declaration) ? [] : kept;
}

/** The folder of the files that register the tools: each tool's name, description and schemas, which tools/list returns. */
export const TOOLS_DIR = 'src/tools/';

/**
 * The tests the change reaches that hold what a tool says. A test that lists
 * the tools through a client (`listTools(`) reads every tool's description and
 * schemas, and tests/unit/tools/descriptions.test.ts holds the whole list
 * under a byte budget; a test that imports a changed file under TOOLS_DIR
 * registers that tool and reads its text (tests/severity-copy.test.ts holds
 * deploy_rule's severity line). Each imports the server or a tool, which most
 * of the suite imports too, so a change to what a tool says reached more files
 * than REACHED_CAP and the test was left to CI, which failed it. Of `reached`,
 * these are the tests that call listTools or import a changed tool file by a
 * relative path, its `.js` name read as the `.ts` file.
 */
export function catalogueReadersOf(changed, reached, readText) {
  const tools = new Set(changed.filter((f) => f.startsWith(TOOLS_DIR) && f.endsWith('.ts')));
  const importsATool = (test, text) =>
    [...text.matchAll(/(?:\bfrom|\bimport\(|\bvi\.mock\()\s*['"](\.{1,2}\/[^'"]+)['"]/g)].some((m) => tools.has(posix.join(posix.dirname(test), m[1]).replace(/\.js$/, '.ts')));
  return [...new Set(reached.filter(rootSuite))].filter((test) => {
    const text = readText(test);
    return /\blistTools\s*\(/.test(text) || importsATool(test, text);
  });
}

/** The file that declares the corpus version the published accuracy was measured on. */
export const PUBLISHED_ACCURACY = 'src/eval/published-accuracy.ts';
/** The rows an earlier build stored, which the readback tests read back under this build. */
export const READBACK_FIXTURES = 'tests/fixtures/readback';
/**
 * The tests that draw from the corpus's family files themselves:
 * tests/proof/blind-sample.test.ts draws proof/blind-sample.json again from
 * proof/corpus/ with its seed, through proof/blind-sample.mjs, which builds
 * the folder's path from parts, so readersOf does not see it.
 */
export const CORPUS_DRAWS = ['tests/proof/blind-sample.test.ts'];

/** A family file of the corpus: what proof/lib/corpus.ts hashes into the corpus version and proof/blind-sample.mjs draws from (proof/corpus/*.json, not the folders under it). */
const corpusFamily = (f) => /^proof\/corpus\/[^/]+\.json$/.test(f);

/** The corpus version a source text declares (`export const PUBLISHED_ACCURACY_CORPUS_VERSION = '…';`), or null. */
export function corpusVersionIn(text) {
  return text.match(/^export const PUBLISHED_ACCURACY_CORPUS_VERSION = '([0-9a-f]+)';/m)?.[1] ?? null;
}

/**
 * The tests a move of the corpus reaches, which the import graph does not.
 * The corpus version seeds the draws of every risk estimate
 * (src/eval/accuracy.ts, src/eval/risk.ts), so when it moves, every stored
 * row reads back with a different interval, and the tests that read back the
 * rows an earlier build stored fail; and the blind sample is a seeded draw
 * over the family files, so it moves when one of them changes. Both reach
 * past REACHED_CAP, and neither imports what moved them.
 *
 * The corpus has moved when `before` and `after` (the version
 * src/eval/published-accuracy.ts declares at the base and now) differ, or
 * when a family file changed, which moves the version once `npm run proof`
 * regenerates it. Then `readback` is every test that reads a file under
 * READBACK_FIXTURES (readersOf, given `fixtures`, those files) or names the
 * version it moved from; and `draws` is CORPUS_DRAWS when a family file
 * changed.
 */
export function movedByTheCorpus({ changed, before, after, fixtures, tests, readText, exists }) {
  const families = changed.some(corpusFamily);
  if (!families && before === after) return { readback: [], draws: [] };
  const readback = [...new Set([...readersOf(fixtures, tests, readText, exists), ...(before ? namersOf([before], tests, readText) : [])])].sort();
  return { readback, draws: families ? CORPUS_DRAWS.filter((t) => tests.includes(t)) : [] };
}

/**
 * The root-suite test files the fast run executes: every file the change
 * reaches by import when there are at most REACHED_CAP of them, else only the
 * branch's own test files; and, either way, the files that read a changed file
 * as text (readersOf), the files that name a rule or custom type whose version
 * the change moved (namersOf), the files a move of the corpus reaches
 * (movedByTheCorpus), and the reached files that hold what a tool says
 * (catalogueReadersOf), which below the cap are among the reached already.
 * Returns the files and a sentence saying which.
 *
 * @param {string[]} reached
 * @param {string[]} own
 * @param {string[]} [readers]
 * @param {string[]} [namers]
 * @param {{ readback: string[], draws: string[] }} [corpus]
 * @param {string[]} [catalogue]
 */
export function testsToRun(reached, own, readers = [], namers = [], corpus = { readback: [], draws: [] }, catalogue = []) {
  const mine = own.filter(rootSuite);
  const graph = [...new Set([...reached.filter(rootSuite), ...mine])];
  const base = graph.length <= REACHED_CAP ? graph : mine;
  const taken = new Set(base);
  const add = (list) => {
    const fresh = [...new Set(list.filter(rootSuite))].filter((f) => !taken.has(f));
    for (const f of fresh) taken.add(f);
    return fresh.length;
  };
  const counts = [
    [add(readers), 'that read a changed file'],
    [add(namers), 'that name a rule or custom type whose version changed'],
    [add(corpus.readback), 'that read back rows stored under the corpus version this change moves'],
    [add(corpus.draws), 'that draw from the corpus this change edits'],
    [add(catalogue), 'that hold what a tool says'],
  ];
  const files = [...taken].sort();
  const reading = counts.map(([n, what]) => (n ? `, and ${n} more ${what}` : '')).join('');
  if (graph.length <= REACHED_CAP) return { files, why: `${graph.length} test file(s) this change reaches${reading}` };
  return { files, why: `this change reaches ${graph.length} test files, more than ${REACHED_CAP}: running the branch's own ${mine.length}${reading}; CI runs the rest` };
}

/** The longest list of files that one run is given: Windows starts no program with a line of more than 32,767 characters. */
const LIST_CHARS = 30_000;

/**
 * The programs that a step's command starts, one after another. One that
 * takes the test files is started by Node itself and in as many runs as the
 * list needs: cmd.exe takes no line of more than 8,191 characters, which some
 * 200 test files fill. Every other command goes to the shell as it stands.
 *
 * @param {string} run
 * @param {string[]} testFiles
 * @param {string} rootReport
 */
export function startsOf(run, testFiles, rootReport) {
  if (!run.includes(TEST_FILES)) return [{ command: run.replaceAll(ROOT_REPORT, rootReport), args: [], shell: true }];
  const lists = [[]];
  let length = 0;
  for (const file of testFiles) {
    length += file.length + 1;
    if (length > LIST_CHARS) {
      lists.push([]);
      length = file.length + 1;
    }
    lists[lists.length - 1].push(file);
  }
  const [, ...words] = run.split(' ');
  return lists.map((files) => ({ command: process.execPath, args: words.flatMap((word) => (word === TEST_FILES ? files : [word])), shell: false }));
}

function main(scratch) {
  const rootReport = join(scratch, 'root-tests.json');
  const full = process.argv.includes('--full');
  if (process.argv.includes('--list')) {
    process.stdout.write('Fast (the default):\n');
    for (const s of STEPS.filter((x) => x.fast)) process.stdout.write(`  ${s.name}${typeof s.fast === 'string' ? ` (when ${s.fast} changed)` : ''}\n`);
    process.stdout.write('\n--full:\n');
    for (const s of stepsFor(true, [])) process.stdout.write(`  ${s.name}  (${s.ci.join(', ')})\n`);
    process.stdout.write('\nCI only:\n');
    for (const [job, why] of Object.entries(CI_ONLY)) process.stdout.write(`  ${job}: ${why}\n`);
    return 0;
  }
  if (git(['status', '--porcelain'])) {
    process.stderr.write('preflight — the working tree has uncommitted changes. It verifies a commit: commit them, then run it again. (In a repository with several worktrees, a stash is shared by all of them, so it is not a safe place to put them.)\n');
    return 1;
  }
  for (const dir of ['', 'dashboard', 'website']) {
    if (!existsSync(join(root, dir, 'node_modules'))) {
      process.stderr.write(`preflight — ${dir || 'the root'} has no node_modules: run npm ci${dir ? ` in ${dir}/` : ''} first.\n`);
      return 1;
    }
  }
  const tree = git(['rev-parse', 'HEAD^{tree}']);
  const commit = git(['rev-parse', 'HEAD']);
  const base = baseOf();
  const changed = git(['diff', '--name-only', `${base}...HEAD`]).split('\n').filter(Boolean);
  // What CI will run for this change, and why: the changes job's own answer (scripts/ci/change-gate.mjs), read from git here.
  if (changed.length) {
    process.stdout.write('preflight — CI on a pull request of this branch (scripts/ci/change-gate.mjs):\n');
    for (const line of describePlan(planHere({ local: true, base }))) process.stdout.write(`  ${line}\n`);
  }
  // The tests the change reaches (vitest's own import graph), capped; the dashboard runs its own, and the excluded folders run in their own CI jobs.
  let testFiles = [];
  if (!full && changed.length) {
    const code = changed.some((f) => /\.(ts|tsx|mts|mjs|js|json)$/.test(f));
    const listed = code ? spawnSync(`npx vitest list --filesOnly --changed ${base}`, { cwd: root, shell: true, encoding: 'utf-8' }) : { status: 0, stdout: '' };
    const reached = listed.status === 0 ? listed.stdout.split(/\r?\n/).map((l) => l.trim()).filter(Boolean) : [];
    const suite = git(['ls-files', 'tests']).split('\n').filter(rootSuite);
    const readers = readersOf(changed, suite, (t) => readFileSync(join(root, t), 'utf-8'), (p) => existsSync(join(root, p)));
    const ruleFiles = changed.filter((f) => /^src\/eval\/.*\.ts$/.test(f));
    const bumped = bumpedRules(
      ruleFiles.map((f) => git(['show', `${base}:${f}`])),
      ruleFiles.filter((f) => existsSync(join(root, f))).map((f) => readFileSync(join(root, f), 'utf-8')),
    );
    const custom = changed.includes(CUSTOM_RULES) ? bumpedCustomTypes(git(['show', `${base}:${CUSTOM_RULES}`]), existsSync(join(root, CUSTOM_RULES)) ? readFileSync(join(root, CUSTOM_RULES), 'utf-8') : '') : [];
    const namers = namersOf([...bumped, ...custom], suite, (t) => readFileSync(join(root, t), 'utf-8'));
    const corpus = movedByTheCorpus({
      changed,
      before: corpusVersionIn(git(['show', `${base}:${PUBLISHED_ACCURACY}`])),
      after: corpusVersionIn(existsSync(join(root, PUBLISHED_ACCURACY)) ? readFileSync(join(root, PUBLISHED_ACCURACY), 'utf-8') : ''),
      fixtures: git(['ls-files', READBACK_FIXTURES]).split('\n').filter(Boolean),
      tests: suite,
      readText: (t) => readFileSync(join(root, t), 'utf-8'),
      exists: (p) => existsSync(join(root, p)),
    });
    const catalogue = catalogueReadersOf(changed, reached, (t) => readFileSync(join(root, t), 'utf-8'));
    const chosen = testsToRun(reached, changed.filter((f) => existsSync(join(root, f))), readers, namers, corpus, catalogue);
    testFiles = chosen.files;
    if (code || testFiles.length) process.stdout.write(`preflight — tests: ${listed.status === 0 ? chosen.why : `vitest could not list what the change reaches, so the branch's own and the ones that read a changed file, ${chosen.files.length} test file(s)`}\n`);
  }
  const steps = stepsFor(full, changed).filter((s) => !(s.run?.includes(TEST_FILES) && testFiles.length === 0));
  const started = Date.now();
  for (const [i, step] of steps.entries()) {
    const at = Date.now();
    process.stdout.write(`\npreflight ${i + 1}/${steps.length} — ${step.name}\n`);
    let ok;
    let why = '';
    for (const dir of step.fresh ?? []) rmSync(join(root, step.cwd ?? '', dir), { recursive: true, force: true });
    if (step.check) {
      const r = step.check();
      ok = r.ok;
      why = r.why ?? '';
    } else {
      ok = startsOf(step.run, testFiles, rootReport).every(({ command, args, shell }) => spawnSync(command, args, { cwd: join(root, step.cwd ?? ''), shell, stdio: 'inherit' }).status === 0);
    }
    if (!ok) {
      process.stderr.write(`\npreflight — FAILED at "${step.name}"${why ? `: ${why}` : ''}. CI runs this in ${step.ci.join(', ')}; it would fail there too.\n`);
      return 1;
    }
    process.stdout.write(`preflight ${i + 1}/${steps.length} — ok (${Math.round((Date.now() - at) / 1000)} s)\n`);
  }
  const dirty = git(['status', '--porcelain', '--untracked-files=no']);
  if (dirty) {
    process.stderr.write(`\npreflight — every step passed, but a step changed tracked files, so the commit is not what was verified:\n${dirty}\n`);
    return 1;
  }
  if (git(['rev-parse', 'HEAD']) !== commit) {
    process.stderr.write('\npreflight — HEAD moved while it ran; run it again on the commit you mean to push.\n');
    return 1;
  }
  const stamp = join(resolve(root, git(['rev-parse', '--git-dir'])), 'preflight-ok');
  const mode = full ? 'full' : 'fast';
  writeFileSync(stamp, `${JSON.stringify({ tree, commit, mode, at: new Date().toISOString(), node: process.versions.node, platform: process.platform, steps: steps.length }, null, 2)}\n`);
  const took = Date.now() - started;
  const elapsed = took < 120_000 ? `${Math.round(took / 1000)} s` : `${Math.round(took / 60_000)} min`;
  process.stdout.write(`\npreflight — every ${mode} step passed in ${elapsed}. Verified tree ${tree.slice(0, 12)} (commit ${commit.slice(0, 8)}); recorded in ${stamp}.\n`);
  return 0;
}

const invokedDirectly = process.argv[1] !== undefined && resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (invokedDirectly) {
  let code = 1;
  const scratch = mkdtempSync(join(tmpdir(), 'iris-preflight-'));
  try {
    code = main(scratch);
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
  process.exit(code);
}
