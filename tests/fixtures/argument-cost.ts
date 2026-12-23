/*
 * What a megabyte of argument costs an action_policy where it is a URL read in
 * many ways or a list of hosts, measured in a process of its own. Coverage
 * counts every block a glob is matched through, and there the URL below takes
 * four times the CPU it takes without: CI collects coverage, so in the test's
 * own process the budget would hold the counting, not the policy.
 *
 * Each value is judged by ten deny rules or by three allow rules, and the last
 * host of each list is one the last deny rule names, so a list that is not
 * read to its end is not denied. Each is judged at a quarter of a megabyte and
 * then at a megabyte (tests/helpers/cpu-time.ts), so the test can hold how
 * the cost grows with the length on whatever machine runs it. Prints
 * [{"shape": s, "passed": p, "skipped": k, "cpu": ms, "quarter": {"passed": p, "skipped": k, "cpu": ms}}, ...].
 *
 *   node --import tsx argument-cost.ts
 */
// First, as every process that evaluates starts (tests/setup/runtime-guard.ts).
import '../../src/apply-runtime-guard.js';
import { createCustomRule } from '../../src/eval/rules/custom.js';
import type { EvalContext } from '../../src/types/eval.js';
import { cpuAtAQuarterAndWhole } from '../helpers/cpu-time.js';

const N = 1_000_000;
const DENY = ['/etc/**', '/var/**', '**/.env', '**/*.pem', '*delete_*', '*rm -rf*', '**/secrets/**', 'https://internal.*/**', '/root/*', 'postgres://evil.test/**'];
const ALLOW = ['https://*.vendor.test/**', 'postgres://*/**', 'postgres://**'];

/** `n` characters of hosts with `between` before each next one, then the host the last deny rule names. */
function hosts(n: number, between: string, host: (i: number) => string): string {
  const all: string[] = [];
  for (let i = 0, length = 0; length < n; i += 1) {
    const next = host(i);
    all.push(next);
    length += next.length + between.length;
  }
  return [...all, 'evil.test'].join(between);
}
/** No two alike, each an address once its dots and digits are read as a lookup reads them. */
const wide = (i: number): string => `127\u30020\u3002${i}\u30021`;
const short = (i: number): string => (i % 36).toString(36);
const plain = (i: number): string => `10.${i >> 16}.${(i >> 8) & 255}.${i & 255}`;

// A URL a deny rule reads in the most ways: each spelling of its two hosts before each version of a path, query and fragment that climb.
const url = (n: number): string => ` http://u:p@[::ffff:7f00:1]:80\\@0--ffff-7f00-1.ipv6-literal.net:80/x%2f..%2f${'a/'.repeat(n / 6)}?q/../${'b/'.repeat(n / 6)}#h/../${'c/'.repeat(n / 6)} `;
// The same, almost all of it a path, after an authority three clients end at three places.
const longPath = (n: number): string => ` file://C\\u@h\\I/%2e%2e%2f${'a/'.repeat(n / 2)}?q/../b/#h/../c/ `;
// A host its clients end at many places, each a host with climbs in it, before one long path.
const sqlServer = (step: string) => (n: number): string => ` mssql://...%2f..%2f;: //x\\y@..../ /..%2f..%2f[x\\@\\IhC:;:80:443/x\\y@,localhost [ x\\y@ 127.1  /..x,x\\y@hu:p@:443,[:443. x\\@\\I&hostaddr=::1@..\\ /..\\I ... :&hostaddr=::1h${step.repeat(n / 2)} `;
const postgres = (step: string) => (n: number): string => ` postgres://...,/..\\\\ /%2e%2e%2f%2f..%2f../x\\y@:80\\@.../@/..\\I&port=1:x\\@u:p@; ... hhlocalhost.0--ffff-7f00-1.ipv6-literal.net:5432::80..; /.. ;  ::. [::ffff:7f00:1]]..:@${step.repeat(n / 2)}`;
const shapes: [shape: string, key: 'deny' | 'allow', value: (n: number) => string][] = [
  ['a URL of two hosts before climbs', 'deny', url],
  ['a URL that is almost all path', 'deny', longPath],
  ['a SQL Server URL of many hosts before a path', 'deny', sqlServer('a/')],
  ['the same in full-width letters', 'deny', sqlServer('\uff41/')],
  ['a PostgreSQL URL of many hosts before a path', 'deny', postgres('a/')],
  ['the same of PostgreSQL in full-width letters', 'deny', postgres('\uff41/')],
  ['a list of hosts', 'deny', (n) => `postgres://${hosts(n, ',', wide)}/x`],
  ['a list of hosts parted by %2C', 'deny', (n) => `postgres://${hosts(n, '%2C', wide)}/x`],
  ['a list in host=', 'deny', (n) => `postgres://db.test/x?host=${hosts(n, ',', wide)}`],
  ['a list in hostaddr=', 'deny', (n) => `postgres://db.test/x?hostaddr=${hosts(n, ',', plain)}`],
  // An allow rule must name every host.
  ['a list of hosts, allowed', 'allow', (n) => `postgres://${hosts(n, ',', wide)}/x`],
  // The most hosts a megabyte holds, half a million of one character each.
  ['a list of the shortest hosts', 'deny', (n) => `postgres://${hosts(n, ',', short)}/x`],
  ['a list of the shortest hosts, allowed', 'allow', (n) => `postgres://${hosts(n, ',', short)}/x`],
  ['a list of the shortest hosts in host=', 'deny', (n) => `postgres://db.test/x?host=${hosts(n, ',', short)}`],
];

const measured = shapes.map(([shape, key, value]) => {
  const rule = createCustomRule({ name: 'policy', type: 'action_policy', config: { [key]: (key === 'deny' ? DENY : ALLOW).map((glob) => ({ tool: '*', args: { '/value': glob } })) } }, 'critical');
  const { quarter, whole } = cpuAtAQuarterAndWhole(value, N, (text) => rule.evaluate({ output: 'done', toolCalls: [{ tool_name: 'read_file', input: { value: text }, output: 'x' }] } as EvalContext));
  const judged = ({ result, cpu }: typeof whole) => ({ passed: result.passed, skipped: result.skipped === true, cpu });
  return { shape, ...judged(whole), quarter: judged(quarter) };
});
process.stdout.write(JSON.stringify(measured));
