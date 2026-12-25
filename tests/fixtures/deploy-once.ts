/*
 * One rule deployed in a process of its own, timed, with how MCP and the
 * dashboard answer it when it is refused, as one line of JSON.
 * tests/integration/rules-file-refused.test.ts runs it with a time limit, so
 * a wait that does not end is killed rather than waited on. It prints
 * "starting" just before the deploy, which is synchronous from there.
 *
 *   node --import tsx tests/fixtures/deploy-once.ts <rules.json> <audit.log> <name>
 */
import { createCustomRuleStore } from '../../src/custom-rule-store.js';
import { LOCAL_TENANT } from '../../src/types/tenant.js';
import { answersTo } from '../helpers/rule-change-answers.js';

const [rulesPath, auditPath, name] = process.argv.slice(2);
const store = createCustomRuleStore({ pathFor: () => rulesPath, auditPath });
process.stdout.write('starting\n');
const started = Date.now();
try {
  store.deploy(LOCAL_TENANT, { name, evalType: 'custom', severity: 'low', definition: { name, type: 'regex_no_match', config: { pattern: 'Acme' } } });
  process.stdout.write(`${JSON.stringify({ ok: true, ms: Date.now() - started })}\n`);
} catch (err) {
  const e = err as NodeJS.ErrnoException;
  process.stdout.write(`${JSON.stringify({ ok: false, ms: Date.now() - started, name: e.name, code: e.code, syscall: e.syscall, path: e.path, message: e.message, answers: answersTo(err) })}\n`);
}
