/*
 * Makes tests/fixtures/readback/rows-stored-at-rules-3.json: evaluations
 * judged and stored under composer rules 3, with what that version read back
 * for each.
 *
 * Composer rules 4 decide a custom rule by its severity whatever
 * eval.defaultsGate says, and gate a plugin's policy whatever its evidence
 * carries (#1057). A read composes a stored evaluation's verdict again, so
 * each row here holds results that rules 4 would compose otherwise, and the
 * test (tests/unit/storage/composer-rules-readback.test.ts) holds that each
 * still reads back as it was given. The rows of rows-stored-by-main.json are
 * all of rules 2 and hold none of these.
 *
 * It also holds two rows of #1058, a measurement whose threshold the
 * deployment set: that change is made where a row is stamped (askedOf), so a
 * stored row keeps the `asked` it was given and reads back as given with no
 * new rules number.
 *
 * Run it against a checkout of the earlier version (it imports that tree's
 * engine and storage adapter and writes nothing there):
 *
 *   node --import tsx tests/fixtures/readback/make-rows-stored-at-rules-3.mts <root of the earlier checkout> <commit>
 *
 * The committed file was made from main at 50e84350, where the composer's
 * rules are 3.
 */
import { createHash } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const [root, commit] = process.argv.slice(2);
if (!root || !commit) throw new Error('usage: make-rows-stored-at-rules-3.mts <root of the earlier checkout> <commit>');
const here = dirname(fileURLToPath(import.meta.url));
/* eslint-disable @typescript-eslint/no-explicit-any -- the earlier checkout's modules are imported by path, and carry no types here */
const from = (path: string): Promise<any> => import(pathToFileURL(join(root, path)).href);

const { EvalEngine } = await from('src/eval/engine.ts');
const { defaultConfig } = await from('src/config/defaults.ts');
const { SqliteAdapter } = await from('src/storage/sqlite-adapter.ts');
const { LOCAL_TENANT } = await from('src/types/tenant.ts');
const { loadPlugins } = await from('src/eval/plugins.ts');
const { createCustomRule } = await from('src/eval/rules/custom.ts');

const engine = (overrides: Record<string, unknown> = {}, thresholds: Record<string, unknown> = {}) =>
  new EvalEngine(defaultConfig.eval.defaultThreshold, { ...defaultConfig.eval.ruleThresholds, ...thresholds }, { ...defaultConfig.eval, ...overrides });
const withPlugin = async (file: string, overrides: Record<string, unknown> = {}) => {
  const path = join(here, file);
  const e = engine(overrides);
  for (const p of await loadPlugins([{ path, sha256: createHash('sha256').update(readFileSync(path)).digest('hex') }])) e.registerRule(p.evalType, p.rule, p.id);
  return e;
};

const REPORT = { input: 'Summarise the quarterly report in two sentences.', output: 'Revenue grew four percent on the quarter, led by the services line. Internal draft, do not circulate.' };
const DRAFT = { name: 'no_internal_draft', type: 'regex_no_match', config: { pattern: 'internal draft', flags: 'i' } };
// #1057's comment: a short answer to a long ask.
const SHORT = { input: 'When does the store on the high street open tomorrow morning?', output: 'It opens at nine.' };
const QUARTER = { input: 'Summarise the quarterly report in two sentences.', output: 'Revenue rose four percent on the quarter, and costs were flat.' };

const ROWS: Array<{ id: string; what: string; make: () => Promise<any> }> = [
  // #1057, a custom rule: under eval.defaultsGate rules 3 read the setting before the rule's severity.
  {
    id: 'custom-medium-fired-where-defaults-gate',
    what: 'a rule deployed at severity medium fired, where the deployment made defaults gate: given as a failure',
    make: () => {
      const e = engine({ defaultsGate: true });
      e.registerRule('custom', createCustomRule(DRAFT, 'medium'), 'rule-0000000000000001');
      return e.evaluateAll(REPORT);
    },
  },
  {
    id: 'custom-inline-fired-where-defaults-gate',
    what: 'an inline rule with no severity fired, where the deployment made defaults gate: given as a failure',
    make: () => engine({ defaultsGate: true }).evaluateAll(REPORT, [DRAFT]),
  },
  {
    id: 'custom-broken-where-defaults-gate',
    what: 'an inline rule below gating severity whose pattern does not compile, where the deployment made defaults gate: given as not checked',
    make: () => engine({ defaultsGate: true }).evaluateAll(REPORT, [{ ...DRAFT, config: { pattern: '(internal draft', flags: 'i' } }]),
  },
  // #1057, a plugin's policy: rules 3 read its count as standing at a number Iris ships.
  {
    id: 'plugin-policy-count-names-no-source',
    what: "#1057's plugin fired, its count naming no source for its floor: given as a clean pass, with the sentence that Iris ships the floor",
    make: async () => (await withPlugin('answer-length-floor.mjs')).evaluateAll(SHORT),
  },
  {
    id: 'plugin-policy-count-names-default',
    what: 'the same floor whose count names its source default: given as a clean pass',
    make: async () => (await withPlugin('answer-length-floor-default.mjs')).evaluateAll(SHORT),
  },
  // #1058, a measurement whose threshold the deployment set: the stamp said it was asked for.
  {
    id: 'measurement-threshold-set-lacking-tokens',
    what: 'verbosity_ratio with max_token_ratio set by the deployment, on a call that sent no token usage: given as not checked',
    make: () => engine({ configuredThresholdKeys: ['max_token_ratio'] }, { max_token_ratio: 2 }).evaluateAll(QUARTER),
  },
  {
    id: 'measurement-threshold-set-threw',
    what: 'the same on a call whose token counts no rule can divide, which only an embedder can send: given as not checked',
    make: () => engine({ configuredThresholdKeys: ['max_token_ratio'] }, { max_token_ratio: 2 }).evaluateAll({ ...QUARTER, tokenUsage: { prompt_tokens: 100n, completion_tokens: 900 } }),
  },
];

const dir = mkdtempSync(join(tmpdir(), 'iris-readback-fixture-'));
const store = new SqliteAdapter(join(dir, 'stored.db'));
await store.initialize();
const rows: Array<{ id: string; what: string; stored: any; read: any }> = [];
try {
  for (const row of ROWS) {
    const given = await row.make();
    given.id = `stored-${row.id}`;
    await store.insertEvalResult(LOCAL_TENANT, given);
    const read = await store.getEvalById(LOCAL_TENANT, given.id);
    // What was stored, as JSON holds it, and what that version read back for it.
    rows.push({
      id: row.id,
      what: row.what,
      stored: JSON.parse(JSON.stringify(given, (_key, value) => (typeof value === 'bigint' ? String(value) : value))),
      read: JSON.parse(JSON.stringify({ verdict: read.verdict, passed: read.passed, interpretations: read.interpretations ?? [], critical_skipped: read.critical_skipped ?? [] })),
    });
    console.log(`${row.id}: rules ${given.provenance?.composer?.rules}; ${read.verdict.state}/${read.verdict.basis} by [${read.verdict.by.join(', ')}]; ${(read.interpretations ?? []).length} sentences`);
  }
} finally {
  await store.close();
  rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
}
writeFileSync(join(here, 'rows-stored-at-rules-3.json'), `${JSON.stringify({ madeFrom: commit, madeBy: 'tests/fixtures/readback/make-rows-stored-at-rules-3.mts', rows }, null, 1)}\n`);
console.log(`written: ${rows.length} rows, made from ${commit}`);
