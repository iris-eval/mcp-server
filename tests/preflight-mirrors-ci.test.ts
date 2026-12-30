import { spawnSync } from 'node:child_process';
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  bumpedCustomTypes,
  bumpedRules,
  catalogueReadersOf,
  CI_ONLY,
  CORPUS_DRAWS,
  corpusVersionIn,
  CUSTOM_RULES,
  customVersionsIn,
  movedByTheCorpus,
  namersOf,
  NEXT_TYPES,
  PUBLISHED_ACCURACY,
  REACHED_CAP,
  READBACK_FIXTURES,
  readersOf,
  ruleVersionsIn,
  STEPS,
  startsOf,
  stepsFor,
  testsToRun,
} from '../scripts/preflight.mjs';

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
    expect(testsToRun(['tests/upgrade/x.test.ts', 'tests/stall/y.test.ts', 'tests/http-example-python/w.test.ts', 'tests/z.test.ts'], []).files).toEqual(['tests/z.test.ts']);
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

describe('the picked tests are started, however many there are', () => {
  /** That many names of 40 characters. */
  const names = (n: number): string[] => Array.from({ length: n }, (_, i) => `tests/${String(i).padStart(26, '0')}.test.ts`);
  const lineOf = ({ command, args }: { command: string; args: string[] }): number => [command, ...args].join(' ').length;

  it('in one run of the test runner, without a shell', () => {
    const step = STEPS.find((s: { name: string }) => s.name === 'the tests this change reaches');
    const starts = startsOf(step?.run ?? '', ['tests/a.test.ts', 'tests/b.test.ts'], 'unused.json');
    expect(starts).toEqual([
      { command: process.execPath, args: ['node_modules/vitest/vitest.mjs', 'run', 'tests/a.test.ts', 'tests/b.test.ts', '--reporter=dot', '--passWithNoTests'], shell: false },
    ]);
    expect(existsSync(join(root, starts[0].args[0]))).toBe(true);
  });

  it('in more runs than one where the list is longer than a line can be, with each file in one of them', () => {
    const files = names(2_000);
    const starts = startsOf('node run {test-files} --once', files, 'unused.json');
    expect(starts.length).toBe(3);
    for (const start of starts) {
      expect(lineOf(start)).toBeLessThan(32_767);
      expect([start.args[0], start.args[start.args.length - 1]]).toEqual(['run', '--once']);
    }
    expect(starts.flatMap((s: { args: string[] }) => s.args.slice(1, -1))).toEqual(files);
  });

  it('by a system whose shell takes no such line', () => {
    // 30,000 characters in the first run: cmd.exe takes 8,191.
    const starts = startsOf('node -p process.argv.length {test-files}', names(800), 'unused.json');
    expect(starts.map((s: { command: string; args: string[]; shell: boolean }) => spawnSync(s.command, s.args, { shell: s.shell, encoding: 'utf-8' }).stdout.trim())).toEqual(['732', '70']);
  });

  it('and every other step is a line for the shell', () => {
    for (const run of STEPS.map((s) => s.run ?? '').filter((line) => line !== '' && !line.includes('{test-files}'))) {
      expect(startsOf(run, names(3), 'the-report.json')).toEqual([{ command: run.replaceAll('{root-report}', 'the-report.json'), args: [], shell: true }]);
    }
    expect(startsOf('vitest --outputFile.json="{root-report}"', [], 'C:/a b/root-tests.json')[0].command).toBe('vitest --outputFile.json="C:/a b/root-tests.json"');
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
    expect(r.why).toMatch(/running the branch's own 1, and 1 more that read a changed file, and 1 more that name a rule or custom type whose version changed; CI runs the rest$/);
  });

  it('below the cap, adds the ones the import graph did not reach', () => {
    const r = testsToRun(['tests/a.test.ts'], [], [], ['tests/a.test.ts', 'tests/pins.test.ts']);
    expect(r.files).toEqual(['tests/a.test.ts', 'tests/pins.test.ts']);
    expect(r.why).toBe('1 test file(s) this change reaches, and 1 more that name a rule or custom type whose version changed');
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

describe('a test that holds the version of a custom type the change moved runs, past the cap', () => {
  const TYPES = ['regex_match', 'excludes_keywords', 'action_policy', 'json_schema'];
  const custom = (version: string, sets = '', types = TYPES): string =>
    `const CUSTOM_TYPE_META: Record<CustomRuleType, { mechanism: Mechanism; needs: readonly Need[] }> = {\n${types.map((t) => `  ${t}: { mechanism: 'pattern', needs: ['output'] },\n`).join('')}};\n\n${sets}\n\nexport function createCustomRule(definition: CustomRuleDefinition): EvalRule {\n  const decodes = readsDecoded(definition);\n  return {\n    name: definition.name,\n    version: ${version},\n  };\n}\n`;
  const atTwo = "const VERSION_2: ReadonlySet<CustomRuleType> = new Set<CustomRuleType>(['action_policy', 'regex_match', 'json_schema']);";
  const atTwoRenamed = "const AT_2: ReadonlySet<CustomRuleType> = new Set<CustomRuleType>(['action_policy', 'regex_match', 'json_schema']);";
  const fromTheSet = 'VERSION_2.has(definition.type) ? 2 : 1';
  const besideTheSet = "VERSION_2.has(definition.type) || (definition.type === 'excludes_keywords' && decodes) ? 2 : 1";

  it('reads the version line, the types it and the sets it names quote, and every type the file declares', () => {
    const r = customVersionsIn(custom(besideTheSet, atTwo));
    expect(r?.types).toEqual(new Set(['excludes_keywords', 'action_policy', 'regex_match', 'json_schema']));
    expect(r?.all).toEqual(TYPES);
    expect(customVersionsIn('export const x = 1;\n')).toBeNull();
  });

  it('reads a file checked out with CRLF line ends as one with LF, a set written over several lines too', () => {
    const atTwoOverLines = "const VERSION_2: ReadonlySet<CustomRuleType> = new Set<CustomRuleType>([\n  'action_policy',\n  'regex_match',\n  'json_schema',\n]);";
    for (const sets of [atTwo, atTwoOverLines]) expect(customVersionsIn(custom(besideTheSet, sets).replaceAll('\n', '\r\n'))).toEqual(customVersionsIn(custom(besideTheSet, sets)));
  });

  it('a type the declaration names on one side and not the other moved: one named beside the set, three moved into a set', () => {
    expect(bumpedCustomTypes(custom(fromTheSet, atTwo), custom(besideTheSet, atTwo))).toEqual(['excludes_keywords']);
    expect(bumpedCustomTypes(custom("definition.type === 'action_policy' ? 2 : 1"), custom(fromTheSet, atTwo))).toEqual(['regex_match', 'json_schema']);
  });

  it('the same types at a new number: every type; a new name or layout, or no change: none', () => {
    expect(bumpedCustomTypes(custom(fromTheSet, atTwo), custom('VERSION_2.has(definition.type) ? 3 : 1', atTwo))).toEqual(TYPES);
    expect(bumpedCustomTypes(custom(fromTheSet, atTwo), custom('AT_2.has(definition.type) ? 2 : 1', atTwoRenamed))).toEqual([]);
    expect(bumpedCustomTypes(custom(fromTheSet, atTwo), custom('VERSION_2.has( definition.type ) ? 2 : 1', atTwo))).toEqual([]);
    expect(bumpedCustomTypes(custom(fromTheSet, atTwo), custom(fromTheSet, atTwo))).toEqual([]);
  });

  it('a type the change adds or deletes moves nothing, and a file with no declaration on either side moves nothing', () => {
    const withCost = [...TYPES, 'cost_threshold'];
    expect(bumpedCustomTypes(custom(fromTheSet, atTwo), custom("VERSION_2.has(definition.type) || definition.type === 'cost_threshold' ? 2 : 1", atTwo, withCost))).toEqual([]);
    expect(bumpedCustomTypes(custom("VERSION_2.has(definition.type) || definition.type === 'cost_threshold' ? 2 : 1", atTwo, withCost), custom(fromTheSet, atTwo))).toEqual([]);
    expect(bumpedCustomTypes('', custom(fromTheSet, atTwo))).toEqual([]);
  });

  it('on this repository, the declaration is read, and the file declares every custom type the type lists', () => {
    const root = resolve(__dirname, '..');
    const r = customVersionsIn(readFileSync(join(root, CUSTOM_RULES), 'utf8'));
    const union = readFileSync(join(root, 'src', 'types', 'eval.ts'), 'utf8').match(/export type CustomRuleType =([^;]*);/)?.[1] ?? '';
    expect([...(r?.all ?? [])].sort()).toEqual([...union.matchAll(/'([a-z_]+)'/g)].map((m) => m[1]).sort());
    expect(r?.types.size).toBeGreaterThan(0);
    for (const t of r?.types ?? []) expect(r?.all, t).toContain(t);
  });
});

describe('a test that holds what a tool says runs, past the cap', () => {
  const texts: Record<string, string> = {
    'tests/unit/tools/budget.test.ts': "const bytes = Buffer.byteLength(JSON.stringify(await client.listTools()), 'utf8');",
    'tests/severity.test.ts': "import { registerDeployRuleTool } from '../src/tools/deploy-rule.js';",
    'tests/unit/tools/mocked.test.ts': "vi.mock('../../../src/tools/deploy-rule.js', () => ({}));",
    'tests/unit/tools/other-tool.test.ts': "import { registerGetTracesTool } from '../../../src/tools/get-traces.js';",
    'tests/unit/eval/engine.test.ts': "import { EvalEngine } from '../../../src/eval/engine.js'; // the listTools name, and no call",
    'tests/stall/lists.test.ts': 'await client.listTools();',
  };
  const read = (t: string): string => texts[t];

  it('of the tests the change reaches, takes those that list the tools or import a changed tool file, and no other', () => {
    expect(catalogueReadersOf(['src/tools/deploy-rule.ts', 'src/eval/engine.ts'], Object.keys(texts), read)).toEqual([
      'tests/unit/tools/budget.test.ts',
      'tests/severity.test.ts',
      'tests/unit/tools/mocked.test.ts',
    ]);
    expect(catalogueReadersOf(['src/tools/deploy-rule.ts'], ['tests/unit/eval/engine.test.ts', 'tests/unit/tools/other-tool.test.ts'], read)).toEqual([]);
  });

  it('above the cap, runs them beside the branch\'s own and says so; below it, they are among the reached already', () => {
    const many = Array.from({ length: REACHED_CAP + 1 }, (_, i) => `tests/t${i}.test.ts`);
    const r = testsToRun(many, ['tests/mine.test.ts'], [], [], undefined, ['tests/t3.test.ts', 'tests/mine.test.ts']);
    expect(r.files).toEqual(['tests/mine.test.ts', 'tests/t3.test.ts']);
    expect(r.why).toMatch(/running the branch's own 1, and 1 more that hold what a tool says; CI runs the rest$/);
    expect(testsToRun(['tests/a.test.ts'], [], [], [], undefined, ['tests/a.test.ts']).why).toBe('1 test file(s) this change reaches');
  });

  it("on this repository, the guard of the tools/list budget lists the tools, and the guard of deploy_rule's severity line imports its tool", () => {
    const root = resolve(__dirname, '..');
    const guards = ['tests/unit/tools/descriptions.test.ts', 'tests/severity-copy.test.ts'];
    expect(catalogueReadersOf(['src/tools/deploy-rule.ts'], guards, (t: string) => readFileSync(join(root, t), 'utf8'))).toEqual(guards);
  });
});

describe('a test a move of the corpus reaches runs, past the cap, though it imports nothing that moved', () => {
  const accuracy = (version: string): string => `// Generated by npm run proof.\nexport const PUBLISHED_ACCURACY_CORPUS_VERSION = '${version}';\nexport const PUBLISHED_ACCURACY_RELEASE = '0.24.0';\n`;
  const texts: Record<string, string> = {
    'tests/unit/storage/reads-rows.test.ts': "const rows = JSON.parse(readFileSync(resolve(__dirname, '../../fixtures/readback/rows.json'), 'utf8'));",
    'tests/unit/storage/names-version.test.ts': "expect(stored.corpus).toBe('e777f6add399');",
    'tests/proof/blind-sample.test.ts': "import { loadCorpus, drawSample } from '../../proof/blind-sample.mjs';",
    'tests/unit/other.test.ts': "expect(compose(rows).risk).toBeDefined(); // e777f6add3990 is not the version",
  };
  const fixtures = [`${READBACK_FIXTURES}/rows.json`, `${READBACK_FIXTURES}/make-rows.mts`];
  const exists = (p: string): boolean => fixtures.includes(p) || p === READBACK_FIXTURES;
  const moved = (changed: string[], before: string | null, after: string | null) =>
    movedByTheCorpus({ changed, before, after, fixtures, tests: Object.keys(texts), readText: (t: string) => texts[t], exists });

  it('reads the corpus version a source declares, and none from a text that declares none', () => {
    expect(corpusVersionIn(accuracy('e777f6add399'))).toBe('e777f6add399');
    expect(corpusVersionIn(accuracy('e777f6add399').replaceAll('\n', '\r\n'))).toBe('e777f6add399');
    expect(corpusVersionIn('')).toBeNull();
    expect(corpusVersionIn("const PUBLISHED_ACCURACY_CORPUS_VERSION = 'e777f6add399';")).toBeNull();
  });

  it('a new corpus version runs the tests that read the stored rows or name the version it moved from, and not the blind sample', () => {
    expect(moved(['src/eval/published-accuracy.ts'], 'e777f6add399', 'f4026b38e5ab')).toEqual({
      readback: ['tests/unit/storage/names-version.test.ts', 'tests/unit/storage/reads-rows.test.ts'],
      draws: [],
    });
  });

  it('a changed family file runs both, before the version is regenerated as after', () => {
    const both = { readback: ['tests/unit/storage/names-version.test.ts', 'tests/unit/storage/reads-rows.test.ts'], draws: ['tests/proof/blind-sample.test.ts'] };
    expect(moved(['proof/corpus/no_silent_tool_failure.json'], 'e777f6add399', 'e777f6add399')).toEqual(both);
    expect(moved(['proof/corpus/no_silent_tool_failure.json', 'src/eval/published-accuracy.ts'], 'e777f6add399', 'f4026b38e5ab')).toEqual(both);
  });

  it('a change that moves neither runs nothing more: other source, a corpus folder below the family files, the results', () => {
    const none = { readback: [], draws: [] };
    expect(moved(['src/eval/rules/safety.ts', 'tests/unit/eval/x.test.ts'], 'e777f6add399', 'e777f6add399')).toEqual(none);
    expect(moved(['proof/corpus/custom/regex_match.json', 'proof/results.json', 'proof/RESULTS.md'], 'e777f6add399', 'e777f6add399')).toEqual(none);
  });

  it('above the cap, runs them beside the others and says which', () => {
    const many = Array.from({ length: REACHED_CAP + 1 }, (_, i) => `tests/t${i}.test.ts`);
    const r = testsToRun(many, ['tests/mine.test.ts'], [], [], { readback: ['tests/unit/storage/reads-rows.test.ts', 'tests/mine.test.ts'], draws: ['tests/proof/blind-sample.test.ts'] });
    expect(r.files).toEqual(['tests/mine.test.ts', 'tests/proof/blind-sample.test.ts', 'tests/unit/storage/reads-rows.test.ts']);
    expect(r.why).toMatch(/running the branch's own 1, and 1 more that read back rows stored under the corpus version this change moves, and 1 more that draw from the corpus this change edits; CI runs the rest$/);
  });

  it('a file in two groups is counted once, in the first', () => {
    const r = testsToRun(['tests/a.test.ts'], [], ['tests/b.test.ts'], ['tests/b.test.ts', 'tests/c.test.ts'], { readback: ['tests/c.test.ts', 'tests/d.test.ts'], draws: [] });
    expect(r.files).toEqual(['tests/a.test.ts', 'tests/b.test.ts', 'tests/c.test.ts', 'tests/d.test.ts']);
    expect(r.why).toBe('1 test file(s) this change reaches, and 1 more that read a changed file, and 1 more that name a rule or custom type whose version changed, and 1 more that read back rows stored under the corpus version this change moves');
  });

  it('on this repository: the version is read from the file that declares it, the readback tests read the fixtures, and the blind sample is a test', () => {
    const root = resolve(__dirname, '..');
    expect(corpusVersionIn(readFileSync(join(root, PUBLISHED_ACCURACY), 'utf8'))).toMatch(/^[0-9a-f]{12}$/);
    const suite = readdirSync(join(root, 'tests'), { recursive: true, encoding: 'utf8' })
      .map((f) => `tests/${f.replaceAll('\\', '/')}`)
      .filter((f) => f.endsWith('.test.ts'));
    const onDisk = readdirSync(join(root, READBACK_FIXTURES)).map((f) => `${READBACK_FIXTURES}/${f}`);
    const r = movedByTheCorpus({ changed: ['proof/corpus/pii.json'], before: 'e777f6add399', after: 'e777f6add399', fixtures: onDisk, tests: suite, readText: (t: string) => readFileSync(join(root, t), 'utf8'), exists: (p: string) => existsSync(join(root, p)) });
    expect(r.readback).toEqual(expect.arrayContaining(['tests/unit/storage/composer-rules-readback.test.ts', 'tests/unit/storage/stored-label-keeps-its-table.test.ts']));
    expect(r.draws).toEqual(CORPUS_DRAWS);
    for (const t of CORPUS_DRAWS) expect(existsSync(join(root, t)), t).toBe(true);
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
