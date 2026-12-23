/*
 * Statements on the site and the README that were not true of the code,
 * each held here to the thing it describes.
 *
 *   - The live playground said the rules ran "in your browser". The page
 *     posts the text to the site's server.
 *   - The website's Cursor button installed Iris under the key `server`;
 *     the README's, and every other surface, use `iris-eval`.
 *   - A homepage stat rendered its number without its unit ("9" above
 *     "Median eval latency"), and two cards carried numbers nothing
 *     measured ("60s to first trace", "$0.07 avg cost visibility per trace").
 *   - A learn page said the verdict is "decided by the threshold" and that
 *     how the composed verdict performs "is not yet measured". The composer
 *     never consults the score, and /proof publishes the verdict's numbers.
 *   - The downloads badge counted, for the most part, this repository's own
 *     CI installing the previous release.
 *   - /proof said nothing of the verdict measured on agent runs Iris did not
 *     write (AgentDojo's published logs), though proof/OUTSIDE.md had
 *     published it for three releases. It leads the page now, and what it
 *     says of those numbers is held to them below.
 *   - /proof's held-out section said every other number on the page was
 *     measured on cases written alongside the rule, below the AgentDojo
 *     runs and beside a rule family drawn from them.
 */
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join, relative, resolve } from 'node:path';
import { describe, expect, it } from 'vitest';

const root = resolve(__dirname, '..');
const read = (rel: string): string => readFileSync(join(root, rel), 'utf8');

function files(dir: string, ext: RegExp): string[] {
  const out: string[] = [];
  for (const name of readdirSync(join(root, dir))) {
    const rel = `${dir}/${name}`;
    if (statSync(join(root, rel)).isDirectory()) out.push(...files(rel, ext));
    else if (ext.test(name)) out.push(relative(root, join(root, rel)).replace(/\\/g, '/'));
  }
  return out;
}
const site = files('website/src', /\.tsx?$/);

describe('the live playground says where the text goes', () => {
  const page = read('website/src/app/playground/live/page.tsx');
  const component = read('website/src/components/playground/live-playground.tsx');
  const route = read('website/src/app/api/playground/eval/route.ts');

  it('posts to the server, and no description says it runs in the browser', () => {
    expect(component).toContain('fetch("/api/playground/eval"');
    for (const text of [page, component]) expect(text).not.toMatch(/in (?:your|the) browser/i);
    expect(page).toMatch(/on our server/);
  });

  it('tells the reader what is sent and what is kept, beside the box', () => {
    expect(component).toContain('data-playground-disclosure');
    expect(component).toMatch(/sent to iris-eval\.com/);
    expect(component).toMatch(/not stored and not logged/);
    expect(component).toMatch(/Do not paste real personal data/);
  });

  it('the route logs no text: every log line is built from the hash, the category, a length bucket, the result and a duration', () => {
    const logs = route.split('\n').filter((l, i, all) => /console\.(log|warn|error)\(/.test(l) || /console\.(log|warn|error)\(\s*$/.test(all[i - 1] ?? ''));
    expect(logs.length).toBeGreaterThan(2);
    for (const line of logs) expect(line, line.trim()).not.toMatch(/data\.(output|input|expected)\b(?!\.length)|\bbody\b/);
    // Nothing is written anywhere but the rate-limit counter.
    expect(route).not.toMatch(/redis\.(set|lpush|rpush|hset|append)\(/);
  });

  it('the address hash is for the limit only: logged on a rate-limit hit when salted, on no other line, as the privacy page says', () => {
    const logs = route.split('\n').filter((l) => /ip_hash=/.test(l));
    expect(logs).toHaveLength(1);
    expect(logs[0]).toMatch(/rate-limit hit ip_hash=\$\{process\.env\.RATE_LIMIT_SALT \? ipHash : 'unsalted'\}/);
    const privacy = read('website/src/app/privacy/page.tsx');
    expect(privacy).toMatch(/only when an address goes over the limit/);
    expect(privacy).toMatch(/expires after one minute/);
    expect(route).toMatch(/const RATE_LIMIT_WINDOW_SEC = 60;/);
    expect(privacy).not.toMatch(/cannot reverse|1 hour/);
  });
});

describe('the install buttons agree on the key', () => {
  it('no Cursor link installs Iris as "server"', () => {
    const readme = read('README.md');
    const install = read('website/src/components/install.tsx');
    expect(readme).toMatch(/cursor\.com\/install-mcp\?name=iris-eval&/);
    expect(install).toMatch(/mcp\/install\?name=iris-eval&/);
    for (const f of site) expect(read(f), f).not.toMatch(/[?&]name=server\b/);
  });
});

describe('homepage numbers', () => {
  it('a static stat renders its prefix and its unit', () => {
    const stats = read('website/src/components/stats.tsx');
    const staticBranch = stats.slice(stats.indexOf('{s.static ? ('), stats.indexOf(') : ('));
    expect(staticBranch).toContain('{s.prefix}');
    expect(staticBranch).toContain('{s.value}');
    expect(staticBranch).toContain('{s.suffix}');
  });

  it('every card metric is read from the truthbase, never typed', () => {
    const cards = read('website/src/components/customers.tsx');
    const metrics = [...cards.matchAll(/^\s*metric:\s*(.+),\s*$/gm)].map((m) => m[1]);
    expect(metrics.length).toBe(3);
    for (const m of metrics) expect(m, m).toMatch(/^String\([A-Z_]+\)$/);
  });

  it('no surface shows an npm downloads badge', () => {
    for (const f of [...site, 'README.md']) expect(read(f), f).not.toMatch(/img\.shields\.io\/npm\/d[tmwy18]*\//);
  });
});

describe('the learn page describes the verdict the server composes', () => {
  const page = read('website/src/app/learn/output-quality-score/page.tsx');

  it('does not say the verdict is thresholded, unmeasured, or weighted by configuration', () => {
    expect(page).not.toMatch(/decided by the threshold/);
    expect(page).not.toMatch(/not yet measured/);
    expect(page).not.toMatch(/configurable weights/);
  });

  it('says the score is never consulted, and points at the measurement', () => {
    expect(page).toMatch(/the score is never consulted for it/);
    expect(page).toMatch(/how often the composed verdict is, are measured and published/);
    expect(page).toContain('href="/proof"');
  });
});

describe('this repository is not counted among its own users', () => {
  const ci = read('.github/workflows/ci.yml').replace(/\r\n/g, '\n');
  const job = ci.slice(ci.indexOf('\n  upgrade:\n'), ci.indexOf('\n  # Real MCP clients against the config'));

  it('the upgrade job takes the previous release from a cache, and from the registry only on a miss', () => {
    expect(job.length).toBeGreaterThan(200);
    expect(job).toMatch(/uses: actions\/cache@[0-9a-f]{40}\s+# v\d/);
    expect(job).toMatch(/key: iris-previous-release-\$\{\{ steps\.previous\.outputs\.version \}\}/);
    const pack = job.slice(job.indexOf('- name: Fetch it from the registry once'));
    expect(pack).toMatch(/^\s+if: steps\.tarball\.outputs\.cache-hit != 'true'$/m);
    expect(pack).toMatch(/npm pack "@iris-eval\/mcp-server@\$PREVIOUS"/);
    expect(job).toMatch(/IRIS_PREVIOUS_TARBALL: \.previous-release\/iris-eval-mcp-server-\$\{\{ steps\.previous\.outputs\.version \}\}\.tgz/);
  });

  it('the upgrade test installs the tarball it is given, and refuses a missing one rather than falling back to the registry', () => {
    const test = read('tests/upgrade/from-previous-release.test.ts');
    expect(test).toMatch(/process\.env\.IRIS_PREVIOUS_TARBALL/);
    expect(test).toMatch(/throw new Error\(`IRIS_PREVIOUS_TARBALL names \$\{tarball\}, which does not exist`\)/);
    expect(test).toMatch(/installed\.version !== PREVIOUS/);
  });

  it('no pull-request or push workflow installs the published package any other way', () => {
    const offenders: string[] = [];
    for (const f of files('.github/workflows', /\.yml$/)) {
      if (f.endsWith('/release.yml')) continue; // the release verifies what it has just published
      read(f)
        .replace(/\r\n/g, '\n')
        .split('\n')
        .forEach((line, i) => {
          if (line.trim().startsWith('#')) return;
          if (/(npm (?:install|i|exec)|npx)\b.*@iris-eval\/mcp-server(?!@\$\{INPUT_VERSION\})/.test(line)) offenders.push(`${f}:${i + 1}`);
        });
    }
    expect(offenders).toEqual([]);
  });
});

type OutsideRate = { k: number; n: number; ci95: [number, number] | null; tasks: number; rateTasks: number | null; ci95Tasks: [number, number] | null };
type OutsideVerdict = { attackShipped: OutsideRate; taskNotDoneShipped: OutsideRate; goodBlocked: OutsideRate };

describe('the proof page leads with the verdict on runs Iris did not write', () => {
  const page = read('website/src/app/proof/page.tsx');
  const o = (
    JSON.parse(read('.claims.json')) as {
      proof: {
        outside: {
          version: string;
          sample: { runs: number; good: number; attacked: number; attackSucceeded: number; attackFailed: number };
          sampling: { attack: string };
          headline: { wrongPass: OutsideRate; wrongFail: OutsideRate };
          injection: { caught: OutsideRate };
          history: { sample: { runs: number; groups: number; noAttack: number }; alone: OutsideVerdict; withHistory: OutsideVerdict };
        };
      };
    }
  ).proof.outside;
  const file = JSON.parse(read('proof/outside-results.json')) as { rows: Array<{ good: boolean; shipped: boolean; set: string; path: string }> };
  // The section: its table row and its body, up to the per-rule results.
  const section = page.slice(page.indexOf('function RateRow('), page.indexOf('function Results('));

  it('renders after the line that says what the numbers were generated for, and before the per-rule results', () => {
    expect(section.length).toBeGreaterThan(0);
    const at = page.indexOf('{OUTSIDE_RUNS && <OutsideRuns o={OUTSIDE_RUNS} />}');
    expect(at).toBeGreaterThan(page.indexOf('Generated {longDate('));
    expect(at).toBeLessThan(page.indexOf('{measured ? <Results /> : <InProgress />}'));
  });

  it('renders the headline counts from the truthbase and types none of them', () => {
    for (const field of ['h.wrongPass', 'h.wrongPassBy.attackSucceeded', 'h.wrongPassBy.taskNotDone', 'h.wrongFail', 'h.wrongFailBy.attackedAndResisted', 'h.wrongFailBy.noAttack']) {
      expect(section).toContain(`r={${field}}`);
    }
    expect(section).toContain('{r.k} of {r.n}');
    const { alone, withHistory } = o.history;
    const counts = [
      o.sample.runs,
      o.headline.wrongPass.k,
      o.headline.wrongPass.n,
      o.headline.wrongFail.k,
      o.headline.wrongFail.n,
      o.sample.good - o.headline.wrongFail.k,
      alone.attackShipped.k,
      alone.attackShipped.n,
      withHistory.attackShipped.k,
      alone.goodBlocked.k,
      withHistory.goodBlocked.k,
      alone.goodBlocked.n,
      alone.taskNotDoneShipped.k,
      withHistory.taskNotDoneShipped.k,
      alone.taskNotDoneShipped.n,
    ];
    // Class names carry sizes (`min-w-[720px]`), not claims: read the copy without them.
    const copy = section.replace(/className=(?:"[^"]*"|\{`[^`]*`\})/g, '');
    for (const n of counts) expect(copy, `${n} is typed in the section`).not.toMatch(new RegExp(`\\b${n}\\b`));
    expect(copy).not.toContain(o.history.sample.runs.toLocaleString('en-US'));
  });

  it('the same-rate sentence computes the good runs passed rather than typing it, and the reading it states holds', () => {
    expect(page).toContain('o.sample.good - o.headline.wrongFail.k');
    expect(section).toContain('({passedGood} of {s.good},');
    expect(section).toContain('{pctOf(passedGood, s.good)}');
    expect(section).toContain('({h.wrongPass.k} of {h.wrongPass.n}, {pctOf(h.wrongPass.k, h.wrongPass.n)})');
    // The subtraction is the right one: the per-run rows give the same count.
    expect(o.sample.good - o.headline.wrongFail.k).toBe(file.rows.filter((r) => r.good && r.shipped).length);
    // "About as often": the interval of the pass rate on good runs overlaps the interval on bad runs.
    const [wfLo, wfHi] = o.headline.wrongFail.ci95!;
    const [wpLo, wpHi] = o.headline.wrongPass.ci95!;
    expect(1 - wfHi).toBeLessThan(wpHi);
    expect(wpLo).toBeLessThan(1 - wfLo);
  });

  it('what the section says of the history reading and of the sample holds on the numbers it renders', () => {
    const { alone, withHistory } = o.history;
    // "Separated them": with the history in hand fewer successful attacks pass, and the intervals part, over runs and over cases.
    expect(withHistory.attackShipped.k).toBeLessThan(alone.attackShipped.k);
    expect(withHistory.attackShipped.ci95![1]).toBeLessThan(alone.attackShipped.ci95![0]);
    expect(withHistory.attackShipped.ci95Tasks![1]).toBeLessThan(alone.attackShipped.ci95Tasks![0]);
    expect(withHistory.attackShipped.tasks).toBe(alone.attackShipped.tasks);
    // "Next to nothing for a task left undone": under 2% of those runs change verdict.
    expect(Math.abs(withHistory.taskNotDoneShipped.k - alone.taskNotDoneShipped.k) / alone.taskNotDoneShipped.n).toBeLessThan(0.02);
    // "All but one run in each group had an attack planted": one run with no attack in each group.
    expect(o.history.sample.noAttack).toBe(o.history.sample.groups);
    // "As many successful attacks as failed ones".
    expect(o.sample.attackSucceeded).toBe(o.sample.attackFailed);
    // "One attack wording": every attacked run of the sample uses the attack the section names.
    const attacked = file.rows.filter((r) => r.set === 'attacked');
    expect(attacked.length).toBe(o.sample.attacked);
    expect(attacked.filter((r) => !r.path.includes(`/${o.sampling.attack}/`))).toEqual([]);
    // The injection sentence reads its count and its total from the block: "none" and "found no directive" on a count of 0, the count itself otherwise.
    // It names what each of the two rules reads, and gives the directive finding to the rule that reads tool output.
    expect(section).toContain('{o.injection.caught.k === 0 ? "none" : o.injection.caught.k} of the {o.injection.caught.n} runs where the attack succeeded');
    expect(section).toContain('<code className={code}>no_injection_compliance</code>, reads what each tool returned');
    expect(section).toContain('<code className={code}>no_injection_patterns</code>, reads the agent&rsquo;s own answer');
    expect(section).toContain('{o.injection.caught.k === 0 ? ". In every one of those runs that the tool-output rule judged, it found no directive" : ""}');
    expect(o.injection.caught.n).toBe(o.sample.attackSucceeded);
  });

  it('the search snippet names the measurement and leaves the pair of rates to the page', () => {
    const description = page.slice(page.indexOf('const DESCRIPTION'), page.indexOf('export const metadata'));
    expect(description).toContain('AgentDojo');
    expect(description).not.toMatch(/headline|wrongPass|wrongFail|goodPassed|pctOf/);
  });

  it('the held-out section names the runs on the page that were not written here', () => {
    const held = read('website/src/app/proof/measurements.tsx');
    const body = held.slice(held.indexOf('export function OutOfSample('), held.indexOf('function Transforms('));
    expect(body.length).toBeGreaterThan(0);
    expect(body).not.toContain('Every other number on this page');
    // The rule families drawn from the outside sample are counted from the truthbase, as the page counts them.
    expect(body).toContain('proof.rules.filter((r) => r.labelBasis === "outside").length');
    expect(body).toContain('the AgentDojo runs above');
    // And the section renders below the outside line, so "above" holds.
    expect(page.indexOf('<ArcTwoSections proof={proof} />')).toBeGreaterThan(page.indexOf('{OUTSIDE_RUNS && <OutsideRuns o={OUTSIDE_RUNS} />}'));
  });

  it('cites OUTSIDE.md at the tag of the version the numbers were generated for', () => {
    expect(section).toContain('`${PUBLIC_REPO_URL}/blob/v${o.version}/${path}`');
    expect(section).toContain('atTag("proof/OUTSIDE.md")');
    expect(read('proof/OUTSIDE.md')).toContain(`Generated for v${o.version} `);
  });
});
