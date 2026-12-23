import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import { bumpedRules, CI_ONLY, namersOf, NEXT_TYPES, REACHED_CAP, readersOf, ruleVersionsIn, STEPS, stepsFor, testsToRun } from '../scripts/preflight.mjs';

/*
 * `npm run preflight` is only worth running if it says what CI will say.
 * These hold it to the workflows: every job a pull request runs is a step
 * there or named as CI-only with a reason, every script a mirrored job runs
 * is run there too, and nothing in it points at a job that no longer exists.
 */

const root = resolve(__dirname, '..');
const dir = join(root, '.github', 'workflows');
// LF-normalised: a Windows checkout may carry CRLF.
const read = (f: string): string => readFileSync(join(dir, f), 'utf-8').replace(/\r\n/g, '\n');

/** The workflow's jobs, by id, each with its own text. */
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

/** Whether a workflow runs on pull requests. */
function onPullRequest(text: string): boolean {
  const on = /^on:(.*)\n((?:[ #].*\n|\n)*)/m.exec(text);
  return on !== null && /\bpull_request\b/.test(`${on[1]}\n${on[2]}`);
}

const workflows = readdirSync(dir).filter((f) => f.endsWith('.yml') && onPullRequest(read(f)));
const jobs = new Map<string, string>();
for (const f of workflows) for (const [id, body] of jobsOf(read(f))) jobs.set(`${f}#${id}`, body);

const mirrored = new Set(STEPS.flatMap((s) => s.ci));
const runs = STEPS.map((s) => s.run ?? '').join('\n');

/** Whether a step runs `npm run <name>` (or `npm run -s <name>`), and not merely a script whose name starts with it. */
function runsScript(name: string): boolean {
  for (const phrase of [`npm run ${name}`, `npm run -s ${name}`]) {
    for (let at = runs.indexOf(phrase); at >= 0; at = runs.indexOf(phrase, at + 1)) {
      if (!/[\w:-]/.test(runs[at + phrase.length] ?? '')) return true;
    }
  }
  return false;
}

describe('the preflight says what the pull-request workflows say', () => {
  it('reads the workflows (guards the parser itself)', () => {
    expect(workflows).toEqual(expect.arrayContaining(['ci.yml', 'claims-alignment.yml']));
    for (const job of ['ci.yml#test', 'ci.yml#proof', 'claims-alignment.yml#check-truthbase-regen']) expect(jobs.has(job), job).toBe(true);
  });

  it('every job a pull request runs is a step or CI-only, never both', () => {
    const neither = [...jobs.keys()].filter((j) => !mirrored.has(j) && !(j in CI_ONLY));
    expect(neither, 'add a preflight step for each, or a CI_ONLY entry with the reason').toEqual([]);
    expect([...mirrored].filter((j) => j in CI_ONLY)).toEqual([]);
  });

  it('nothing in it names a job that no longer runs on a pull request', () => {
    expect([...mirrored, ...Object.keys(CI_ONLY)].filter((j) => !jobs.has(j))).toEqual([]);
  });

  it('every script a mirrored job runs, it runs', () => {
    // How CI and the preflight phrase the same check differently, and why that is the same check.
    const sameCheck: Record<string, string> = {
      'test:coverage': 'the preflight runs the same vitest --coverage, adding a JSON report the capture reads',
      'test:integration': 'tests/integration is inside the root suite the preflight runs',
    };
    // Steps that finish a runner's fresh install rather than check the tree, and why the preflight leaves them out.
    const installStep: Record<string, string> = {
      'scripts/ci/native-sqlite-installed.sh':
        "confirms the runner's npm ci kept the optional native SQLite module and, when it did not, runs npm ci again; a local checkout already has its install, and npm ci must not run in one whose node_modules other worktrees share",
    };
    const missing: string[] = [];
    for (const job of mirrored) {
      const body = jobs.get(job) ?? '';
      for (const m of body.matchAll(/npm run(?: -s)? ([\w:-]+)|(?:node|bash) (scripts\/[\w./-]+)|--config (tests\/[\w./-]+)/g)) {
        const script = m[1] ?? m[2] ?? m[3];
        if (script in sameCheck || script in installStep) continue;
        const ran = m[1] ? runsScript(script) : runs.includes(script);
        if (!ran) missing.push(`${job}: ${m[0]}`);
      }
      for (const m of body.matchAll(/npm run proof -- (--check[^\n]*)/g)) if (!runs.includes(`proof -- ${m[1].trim()}`)) missing.push(`${job}: ${m[0]}`);
    }
    expect(missing).toEqual([]);
  });

  it('runs actionlint at the version CI pins', () => {
    const pinned = /rhysd\/actionlint@sha256:[0-9a-f]{64}/.exec(jobs.get('ci.yml#actionlint') ?? '')?.[0];
    expect(pinned).toBeTruthy();
    expect(runs).toContain(pinned as string);
  });
});

describe('the default preflight is the fast one', () => {
  const names = (full: boolean, changed: string[]) => stepsFor(full, changed).map((s: { name: string }) => s.name);

  it('runs the tests a change reaches, never the whole suite or the builds', () => {
    const fast = names(false, ['src/tools/get-traces.ts']);
    expect(fast).toContain('the tests this change reaches');
    expect(fast).toContain('typecheck');
    expect(fast).not.toContain('every test, with the coverage floors');
    expect(fast).not.toContain('build');
  });

  it("runs the dashboard's checks when the branch touches it or the server source its tests import, and the website's only when it touches the website", () => {
    expect(names(false, ['docs/x.md'])).not.toContain('dashboard tests');
    expect(names(false, ['src/x.ts'])).toContain('dashboard tests');
    expect(names(false, ['src/x.ts'])).not.toContain('website lint and types');
    expect(names(false, ['dashboard/src/App.tsx'])).toContain('dashboard tests');
    expect(names(false, ['website/src/app/page.tsx'])).toContain('website lint and types');
  });

  it('--full runs every mirrored step and none of the fast-only ones', () => {
    const full = names(true, []);
    expect(full).toContain('every test, with the coverage floors');
    expect(full).not.toContain('the tests this change reaches');
    expect(full).not.toContain('website lint and types');
  });

  it("type-checks the website without the route types a local build left behind, as CI's fresh checkout does", () => {
    const tsconfig = readFileSync(join(root, 'website', 'tsconfig.json'), 'utf-8');
    const generated = [...tsconfig.matchAll(/"(\.next\/[^"*]+?)\/\*\*/g)].map((m) => m[1]).sort();
    expect(generated.length).toBeGreaterThan(0);
    expect([...NEXT_TYPES].sort()).toEqual(generated);
    const websiteTypeChecks = STEPS.filter((s: { cwd?: string; run?: string }) => s.cwd === 'website' && s.run?.includes('tsc'));
    expect(websiteTypeChecks.length).toBe(2);
    for (const s of websiteTypeChecks) expect(s.fresh).toEqual(NEXT_TYPES);
  });
});

describe('the fast run picks the tests a change reaches, within a cap', () => {
  it('runs every reached root-suite file, the branch\'s own included, when there are few', () => {
    const r = testsToRun(['tests/a.test.ts', 'tests/b.test.ts'], ['src/x.ts', 'tests/c.test.ts']);
    expect(r.files).toEqual(['tests/a.test.ts', 'tests/b.test.ts', 'tests/c.test.ts']);
  });

  it('above the cap, runs only the branch\'s own test files and says CI runs the rest', () => {
    const many = Array.from({ length: REACHED_CAP + 1 }, (_, i) => `tests/t${i}.test.ts`);
    const r = testsToRun(many, ['tests/mine.test.ts']);
    expect(r.files).toEqual(['tests/mine.test.ts']);
    expect(r.why).toMatch(/CI runs the rest/);
  });

  it('leaves out the folders that run under their own CI jobs', () => {
    expect(testsToRun(['tests/upgrade/x.test.ts', 'tests/stall/y.test.ts', 'tests/z.test.ts'], []).files).toEqual(['tests/z.test.ts']);
  });

  it('adds the tests that read a changed file as text, and says so', () => {
    const r = testsToRun(['tests/a.test.ts'], ['website/page.tsx'], ['tests/reads-page.test.ts', 'tests/a.test.ts']);
    expect(r.files).toEqual(['tests/a.test.ts', 'tests/reads-page.test.ts']);
    expect(r.why).toBe('1 test file(s) this change reaches, and 1 more that read a changed file');
  });

  it('above the cap, still runs the tests that read a changed file, beside the branch\'s own', () => {
    const many = Array.from({ length: REACHED_CAP + 1 }, (_, i) => `tests/t${i}.test.ts`);
    const r = testsToRun(many, ['tests/mine.test.ts'], ['tests/t3.test.ts']);
    expect(r.files).toEqual(['tests/mine.test.ts', 'tests/t3.test.ts']);
    expect(r.why).toMatch(/and 1 more that read a changed file; CI runs the rest/);
  });
});

describe('a test that holds the version of a rule the change bumped runs, past the cap', () => {
  const rule = (exported: string, name: string, version: number): string =>
    `export const ${exported}: EvalRule = {\n  name: '${name}',\n  description: 'x',\n  version: ${version},\n  evaluate(context) {\n    return { ruleName: '${name}', passed: true, score: 1, message: 'ok' };\n  },\n};\n`;

  it('reads each rule object a file exports, with its name, the name it is exported under and its version', () => {
    expect(ruleVersionsIn(`${rule('askCoverage', 'ask_coverage', 3)}\nconst helper = { name: 'not_a_rule', version: 9 };\n${rule('toolChoice', 'tool_choice', 2)}`)).toEqual([
      { name: 'ask_coverage', exported: 'askCoverage', version: 3 },
      { name: 'tool_choice', exported: 'toolChoice', version: 2 },
    ]);
  });

  it('reads a file checked out with CRLF line ends as one with LF', () => {
    expect(ruleVersionsIn(rule('askCoverage', 'ask_coverage', 3).replaceAll('\n', '\r\n'))).toEqual([{ name: 'ask_coverage', exported: 'askCoverage', version: 3 }]);
  });

  it('names the rules whose version moved, by both names, and not one whose version held, moved file, or is new', () => {
    const before = [rule('askCoverage', 'ask_coverage', 3) + rule('toolChoice', 'tool_choice', 2), rule('maxSteps', 'max_steps', 1)];
    const after = [rule('askCoverage', 'ask_coverage', 4), rule('maxSteps', 'max_steps', 1) + rule('toolChoice', 'tool_choice', 2) + rule('newRule', 'new_rule', 1)];
    expect(bumpedRules(before, after)).toEqual(['ask_coverage', 'askCoverage']);
  });

  it('a rule the change deletes, or a file it adds, bumps nothing', () => {
    expect(bumpedRules([rule('askCoverage', 'ask_coverage', 3)], [''])).toEqual([]);
    expect(bumpedRules([''], [rule('askCoverage', 'ask_coverage', 1)])).toEqual([]);
  });

  it('finds the tests that name a bumped rule as a whole word, by its name or the name it is exported under', () => {
    const texts: Record<string, string> = {
      'tests/a.test.ts': "expect(rule(r, 'tool_sequence')).toMatchObject({ ruleVersion: 3 });",
      'tests/b.test.ts': 'expect(askCoverage.version).toBe(3);',
      'tests/c.test.ts': "expect(rule(r, 'tool_sequence_extra')).toBeDefined(); const myaskCoverage = 1;",
      'tests/d.test.ts': 'nothing about rules here',
    };
    expect(namersOf(['tool_sequence', 'toolSequence', 'ask_coverage', 'askCoverage'], Object.keys(texts), (t: string) => texts[t])).toEqual(['tests/a.test.ts', 'tests/b.test.ts']);
    expect(namersOf([], Object.keys(texts), (t: string) => texts[t])).toEqual([]);
  });

  it('above the cap, runs them beside the branch\'s own and the ones that read a changed file, and says so', () => {
    const many = Array.from({ length: REACHED_CAP + 1 }, (_, i) => `tests/t${i}.test.ts`);
    const r = testsToRun(many, ['tests/mine.test.ts'], ['tests/t3.test.ts'], ['tests/t3.test.ts', 'tests/pins.test.ts', 'tests/mine.test.ts', 'tests/stall/x.test.ts']);
    expect(r.files).toEqual(['tests/mine.test.ts', 'tests/pins.test.ts', 'tests/t3.test.ts']);
    expect(r.why).toMatch(/running the branch's own 1, and 1 more that read a changed file, and 1 more that name a rule whose version changed; CI runs the rest$/);
  });

  it('below the cap, adds the ones the import graph did not reach', () => {
    const r = testsToRun(['tests/a.test.ts'], [], [], ['tests/a.test.ts', 'tests/pins.test.ts']);
    expect(r.files).toEqual(['tests/a.test.ts', 'tests/pins.test.ts']);
    expect(r.why).toBe('1 test file(s) this change reaches, and 1 more that name a rule whose version changed');
  });

  it('on this repository, every built-in rule is read with its version, as the truthbase lists it', () => {
    const root = resolve(__dirname, '..');
    const claims = JSON.parse(readFileSync(join(root, '.claims.json'), 'utf8')) as { evalRules: { roster: Array<{ name: string; version: number }> } };
    const rulesDir = join(root, 'src', 'eval', 'rules');
    const read = readdirSync(rulesDir).filter((f) => f.endsWith('.ts')).flatMap((f) => ruleVersionsIn(readFileSync(join(rulesDir, f), 'utf8')));
    const byName = Object.fromEntries(read.map((r) => [r.name, r.version]));
    for (const r of claims.evalRules.roster) expect(byName[r.name], r.name).toBe(r.version);
  });
});

describe('a test that reads a changed file as text is reached, though it imports nothing of it', () => {
  const files = new Set(['website/src/app/page.tsx', 'docs/blog/001.md', 'tests/fixtures/run.json', 'CHANGELOG.md', 'src/x.ts']);
  const exists = (p: string): boolean => files.has(p) || [...files].some((f) => f.startsWith(`${p}/`));
  const reach = (changed: string[], text: string, test = 'tests/unit/t.test.ts'): boolean => readersOf(changed, [test], () => text, exists).length === 1;

  it('names the file from the root', () => {
    expect(reach(['website/src/app/page.tsx'], "const page = read('website/src/app/page.tsx');")).toBe(true);
  });

  it('names it from its own folder', () => {
    expect(reach(['tests/fixtures/run.json'], 'readFileSync(resolve(__dirname, "../fixtures/run.json"))')).toBe(true);
    expect(reach(['src/x.ts'], 'readFileSync(resolve(__dirname, `../../src/x.ts`))')).toBe(true);
  });

  it('names a root file with no folder, or a folder it walks', () => {
    expect(reach(['CHANGELOG.md'], "read('CHANGELOG.md')")).toBe(true);
    expect(reach(['docs/blog/001.md'], "readdirSync(join(root, 'docs/blog'))")).toBe(true);
  });

  it('names a file the change deletes', () => {
    expect(reach(['website/src/app/gone.tsx'], "read('website/src/app/gone.tsx')")).toBe(true);
  });

  it('is not reached by a file it does not name, a word that is not a path, or a path it builds from parts', () => {
    expect(reach(['website/src/app/page.tsx'], "read('website/src/app/other.tsx')")).toBe(false);
    expect(reach(['src/x.ts'], "expect(x).toBe('utf8')")).toBe(false);
    expect(reach(['website/src/app/page.tsx'], "read(join('website', 'src', 'app', 'page.tsx'))")).toBe(false);
  });

  it('on this repository, a change to the proof page reaches the test that holds its sentences', () => {
    const root = resolve(__dirname, '..');
    const suite = readdirSync(join(root, 'tests'), { recursive: true, encoding: 'utf8' })
      .map((f) => `tests/${f.replaceAll('\\', '/')}`)
      .filter((f) => f.endsWith('.test.ts'));
    const readers = readersOf(['website/src/app/proof/page.tsx'], suite, (t: string) => readFileSync(join(root, t), 'utf8'), (p: string) => existsSync(join(root, p)));
    expect(readers).toContain('tests/site-says-what-the-code-does.test.ts');
  });
});
