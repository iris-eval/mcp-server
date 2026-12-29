/*
 * The release rehearsal (.github/workflows/release-rehearsal.yml): release.yml's
 * jobs and steps, run on a pull request with nothing published, derived from
 * release.yml by scripts/ci/release-rehearsal.mjs.
 *
 * Two things hold it:
 *   - the committed file is the script's output for the committed release.yml,
 *     so a pull request that changes release.yml rehearses the change, or
 *     fails here;
 *   - the file cannot publish. cannotPublish() reads every line GitHub runs
 *     for each way a workflow publishes, and each of those ways, added to the
 *     file, is caught (the controls below).
 * Which pull requests run it, and the jobs that wait for that answer, are in
 * tests/change-gate.test.ts.
 *
 * Shape (line-based, no YAML parser in the tree), as the other workflow tests
 * read workflows.
 */
import { readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import { derive, MAIN_VERSION, OVERLAY, readJobs, REHEARSAL_WORKFLOW, RELEASE_WORKFLOW, STEPS, TAG, treatments } from '../scripts/ci/release-rehearsal.mjs';

const root = resolve(__dirname, '..');
const read = (rel: string): string => readFileSync(join(root, rel), 'utf8').replace(/\r\n/g, '\n');
const release = read(RELEASE_WORKFLOW);
const rehearsal = read(REHEARSAL_WORKFLOW);

/** The lines GitHub runs: every line but blank lines and comment lines. */
const live = (text: string): string[] => text.split('\n').filter((l) => l.trim() !== '' && !/^\s*#/.test(l));

const SCOPES = /^\s*(actions|attestations|checks|contents|deployments|discussions|id-token|issues|models|packages|pages|pull-requests|repository-projects|security-events|statuses):\s*(\S+)/;
const PUBLISHING_ACTION = /^(actions\/attest\b[\w-]*|softprops\/action-gh-release|docker\/login-action|ncipollo\/release-action|pypa\/gh-action-pypi-publish|js-devtools\/npm-publish)$/i;
const PUBLISHING_COMMANDS: [string, RegExp][] = [
  ['npm publishes', /\bnpm\s+publish\b/],
  ['cosign signs or attests', /\bcosign\s+(sign|sign-blob|attest|attest-blob)\b/],
  ['mcp-publisher logs in or publishes', /\bmcp-publisher\s+(login|publish)\b/],
  ['gh writes a release', /\bgh\s+release\s+(create|edit|upload|delete)\b/],
  ['docker logs in or pushes', /\bdocker\s+(login|push)\b/],
  ['git pushes', /\bgit\s+push\b/],
];

/** Each way the workflow could publish, one line each: none, for a workflow that cannot. */
function cannotPublish(text: string): string[] {
  const found: string[] = [];
  const lines = text.split('\n');
  const on = lines.findIndex((l) => /^on:/.test(l));
  if (on < 0 || !/^on:\s*$/.test(lines[on])) found.push(`triggers: ${on < 0 ? 'none read' : lines[on]}`);
  else {
    const triggers: string[] = [];
    for (const l of lines.slice(on + 1)) {
      if (/^\S/.test(l)) break;
      const m = /^ {2}([A-Za-z_]+):/.exec(l);
      if (m) triggers.push(m[1]);
    }
    if (triggers.join(', ') !== 'pull_request') found.push(`triggers: ${triggers.join(', ')}`);
  }
  for (const l of live(text)) {
    const p = /^\s*permissions:\s*(.*)$/.exec(l);
    const inline = p?.[1].replace(/\s+#.*$/, '').trim();
    if (inline && !['{}', 'read-all'].includes(inline)) found.push(`permissions: ${inline}`);
    const s = SCOPES.exec(l);
    if (s && !['read', 'none'].includes(s[2])) found.push(`a write: ${s[1]}: ${s[2]}`);
    if (/^\s*id-token\s*:/.test(l)) found.push(`an OIDC identity: ${l.trim()}`);
    if (/^\s*environment\s*:/.test(l)) found.push(`an environment: ${l.trim()}`);
    if (/\bsecrets\s*[.[]/.test(l) || /^\s*secrets\s*:/.test(l)) found.push(`a secret: ${l.trim()}`);
    if (/^ {4}uses:/.test(l)) found.push(`a called workflow: ${l.trim()}`);
    const action = /\buses:\s*([^@\s]+)@/.exec(l)?.[1];
    if (action && PUBLISHING_ACTION.test(action)) found.push(`a publishing action: ${action}`);
    for (const [what, re] of PUBLISHING_COMMANDS) if (re.test(l)) found.push(`${what}: ${l.trim()}`);
    if (TAG.test(l)) found.push(`the run's own ref: ${l.trim()}`);
  }
  for (const [i, l] of lines.entries()) {
    if (!/^\s*(- )?uses:\s*docker\/build-push-action@/.test(l)) continue;
    const body: string[] = [];
    for (const c of lines.slice(i + 1)) {
      if (/^ {0,6}\S/.test(c)) break;
      body.push(c);
    }
    const push = body.flatMap((c) => /^\s+push:\s*(\S+)/.exec(c)?.[1] ?? []);
    if (push.join(', ') !== 'false') found.push(`an image build with push: ${push.join(', ') || 'unset'}`);
    if (body.some((c) => !/^\s*#/.test(c) && /type=registry|push=true/.test(c))) found.push('an image build whose output pushes');
  }
  return found;
}

/** The text with one line put in after the first line `after` matches, at or past the line `from` matches. */
function insert(text: string, after: RegExp, line: string, from = /^/): string {
  const ls = text.split('\n');
  const start = ls.findIndex((l) => from.test(l));
  const at = ls.findIndex((l, i) => i >= start && after.test(l));
  if (start < 0 || at < 0) throw new Error(`no line ${after} after ${from}`);
  ls.splice(at + 1, 0, line);
  return ls.join('\n');
}
/** The text with a line `old` matches replaced: the one line, or with `from`, the first at or past the line `from` matches. */
function swap(text: string, old: RegExp, line: string, from?: RegExp): string {
  const ls = text.split('\n');
  const start = from ? ls.findIndex((l) => from.test(l)) : 0;
  const at = ls.flatMap((l, i) => (i >= start && old.test(l) ? [i] : []));
  if (start < 0 || at.length === 0 || (!from && at.length !== 1)) throw new Error(`${at.length} lines match ${old}`);
  ls[at[0]] = line;
  return ls.join('\n');
}

describe('the release rehearsal: release.yml, run on a pull request with nothing published', () => {
  it("is the script's output for the committed release.yml", () => {
    expect(rehearsal, 'run node scripts/ci/release-rehearsal.mjs --write, and commit the file').toBe(derive(release));
  });

  it('cannot publish: pull_request alone, reads alone, no OIDC identity, environment, secret or called workflow, no publishing action or command, push: false, and none of the run\'s own ref', () => {
    expect(cannotPublish(rehearsal)).toEqual([]);
  });

  it('turns each way of publishing it could gain into a finding (the controls)', () => {
    const controls: [string, string, RegExp][] = [
      ['id-token: write, in a job release.yml gives it', insert(rehearsal, /^ {4}permissions:$/, '      id-token: write', /^ {2}github-release:$/), /an OIDC identity: id-token: write/],
      ["id-token: write, in the rehearsal's own summing job", swap(rehearsal, /^ {4}permissions: \{\}$/, '    permissions:\n      id-token: write', /^ {2}rehearsal:$/), /an OIDC identity/],
      ["id-token: write, in the rehearsal's identity job", insert(rehearsal, /^ {4}permissions:$/, '      id-token: write', /^ {2}identity:$/), /an OIDC identity/],
      ['contents: write', insert(rehearsal, /^ {4}permissions:$/, '      contents: write', /^ {2}validate:$/), /a write: contents: write/],
      ['permissions: write-all', insert(rehearsal, /^ {4}runs-on:/, '    permissions: write-all', /^ {2}build-npm:$/), /permissions: write-all/],
      ['environment: release', insert(rehearsal, /^ {2}publish-npm:$/, '    environment: release'), /an environment: environment: release/],
      ['a secret', insert(rehearsal, /^ {10}GH_TOKEN: \$\{\{ github\.token \}\}$/, '          NPM_TOKEN: ${{ secrets.NPM_TOKEN }}', /^ {2}identity:$/), /a secret: NPM_TOKEN/],
      ['the trigger switched to pull_request_target', swap(rehearsal, /^ {2}pull_request:$/, '  pull_request_target:'), /triggers: pull_request_target/],
      ['a push trigger added', insert(rehearsal, /^on:$/, '  push:'), /triggers: push, pull_request/],
      ['the image pushed', swap(rehearsal, /^ {10}push: false$/, '          push: true'), /an image build with push: true/],
      ['a publishing action', insert(rehearsal, /^ {4}steps:$/, '      - uses: actions/attest-build-provenance@4d101475d8b20a2381f78447822ac1eab6504dd8', /^ {2}build-npm:$/), /a publishing action: actions\/attest-build-provenance/],
      ['a publishing command', insert(rehearsal, /^ {4}steps:$/, '      - run: npm publish ./x.tgz', /^ {2}build-npm:$/), /npm publishes/],
      ["the run's own ref", insert(rehearsal, /^ {4}steps:$/, '      - run: echo "$GITHUB_REF_NAME"', /^ {2}build-npm:$/), /the run's own ref/],
    ];
    for (const [what, text, finding] of controls) {
      expect(text, what).not.toBe(rehearsal);
      const found = cannotPublish(text);
      expect(found.some((f) => finding.test(f)), `${what}: ${JSON.stringify(found)}`).toBe(true);
    }
  });

  it('fails the first test when release.yml changes and the rehearsal is not written again', () => {
    const edited = swap(release, /^ {10}node-version: 22$/, '          node-version: 24');
    expect(derive(edited)).not.toBe(rehearsal);
  });
});

describe('scripts/ci/release-rehearsal.mjs: every release.yml step has its row, and its rules hold', () => {
  const steps = readJobs(release).flatMap((j) => j.steps.map((s) => ({ job: j.id, label: s.label })));
  const rows = treatments(release);

  it('reads every release.yml step, and has a row for each, in order', () => {
    expect(steps.length).toBeGreaterThan(100);
    expect(rows.map((r) => `${r.job}: ${r.label}`)).toEqual(steps.map((s) => `${s.job}: ${s.label}`));
    expect(Object.keys(STEPS)).toEqual([...new Set(steps.map((s) => s.job))]);
  });

  it('stops on a step with no row, a row with no step, a job with no rows, and a replaced step whose text changed', () => {
    const added = insert(release, /^ {6}- run: npm run clean$/, '      - run: npm run lint', /^ {2}build-npm:$/);
    expect(() => derive(added)).toThrow(/build-npm, step 6: release\.yml has "npm run lint" and STEPS has "cd dashboard && npm ci"/);
    const removed = swap(release, /^ {6}- run: npm run typecheck$/, '');
    expect(() => derive(removed)).toThrow(/validate, step 7: release\.yml has "npm test" and STEPS has "npm run typecheck"/);
    const job = `${release.trimEnd()}\n\n  extra:\n    runs-on: ubuntu-latest\n    steps:\n      - run: echo hi\n`;
    expect(() => derive(job)).toThrow(/job extra has no rows in STEPS/);
    const stamp = swap(release, /^ {10}mv "\$RUNNER_TEMP\/server\.json" server\.json$/, '          cp "$RUNNER_TEMP/server.json" server.json');
    expect(() => derive(stamp)).toThrow(/is not the text its replacement was written for/);
  });

  it("stops on a step marked as written that reads the tag, a job key it has no rule for, and a read-back of this run's own output", () => {
    const tagged = insert(release, /^ {10}echo "Package integrity check passed"$/, '          echo "$GITHUB_REF_NAME"');
    expect(() => derive(tagged)).toThrow(/"Verify package integrity" \(build-npm\) reads the tag/);
    const container = insert(release, /^ {4}runs-on: ubuntu-latest$/, '    container: node:24', /^ {2}build-mcpb:$/);
    expect(() => derive(container)).toThrow(/`container:`, a job key the rehearsal has no rule for/);
    const readBack = insert(release, /^ {10}WANT: \$\{\{ steps\.rt\.outputs\.version \}\}$/, '          SHA: ${{ needs.build-mcpb.outputs.sha256 }}', /^ {6}- name: MCP Registry/);
    expect(() => derive(readBack)).toThrow(/reads a release back from needs\.build-mcpb\.outputs\.sha256/);
    const site = swap(release, /^ {10}WANT: \$\{\{ steps\.rt\.outputs\.version \}\}$/, '          WANT: 1.2.3', /^ {6}- name: Website/);
    expect(() => derive(site)).toThrow(/expected one line `WANT: \$\{\{ steps\.rt\.outputs\.version \}\}`, found 0/);
  });

  it("keeps each step it can run, in release.yml's order, and leaves each other out where it stood, with the reason", () => {
    const rehearsed = new Map(readJobs(rehearsal).map((j) => [j.id, j.steps.map((s) => s.label)]));
    const own = (lines: string[]): string | undefined => /^ {6}- name: "(.*)"$/.exec(lines[0])?.[1];
    for (const [job, list] of Object.entries(STEPS)) {
      const want = (list as [string, { kind: string; lines?: string[] }][]).flatMap(([label, t]) =>
        t.kind === 'out'
          ? []
          : t.kind === 'replaced'
            ? [own(t.lines as string[])]
            : t.kind === 'last' && label === 'actions/checkout'
              ? [label, own(OVERLAY)]
              : t.kind === 'site'
                ? [own(MAIN_VERSION), label]
                : [label],
      );
      expect(rehearsed.get(job), job).toEqual(want);
    }
    const left = rehearsal.split('\n').filter((l) => /^ {6}# Left out, ".+": .+\.$/.test(l));
    expect(left.length).toBe(rows.filter((r) => r.kind === 'out').length);
    for (const r of rows.filter((x) => x.kind === 'out')) expect(left, r.label).toContain(`      # Left out, "${r.label}": ${r.why}.`);
  });

  // The two steps of the rehearsal's own inside a job release.yml has. Written
  // out here rather than read from the script, so a change to what they do is a
  // change to this test.
  const OVERLAY_TEXT = [
    '      - name: "Rehearsal: this change\'s scripts/release, over the last release\'s checkout"',
    '        run: |',
    '          git fetch --no-tags --depth=1 origin "$GITHUB_SHA"',
    '          git checkout FETCH_HEAD -- scripts/release',
    '          git ls-files -s -- scripts/release',
  ];

  const MAIN_TEXT = [
    '      - name: "Rehearsal: the version main carries, which is the one the website shows"',
    '        id: main',
    '        run: |',
    '          git fetch --no-tags --depth=1 origin main',
    "          version=\"$(git show FETCH_HEAD:package.json | jq -r '.version')\"",
    '          [[ "$version" =~ ^[0-9]+\\.[0-9]+\\.[0-9]+(-[0-9A-Za-z.-]+)?$ ]] || { echo "FATAL: main\'s package.json gives the version \'$version\'" && exit 1; }',
    '          echo "version=$version" >> "$GITHUB_OUTPUT"',
    '          echo "main carries $version"',
  ];

  it("copies this change's scripts/release/ over verify-release's checkout of the last release: that path alone, nothing deleted, once, right after the checkout", () => {
    expect(OVERLAY).toEqual(OVERLAY_TEXT);
    expect(rows.filter((r) => r.kind === 'last' && r.label === 'actions/checkout').map((r) => r.job)).toEqual(['verify-release']);
    const text = rehearsal.split('\n');
    const at = text.indexOf(OVERLAY_TEXT[0]);
    expect(at).toBeGreaterThan(0);
    expect(text.slice(at, at + OVERLAY_TEXT.length)).toEqual(OVERLAY_TEXT);
    expect(text.slice(at - 4, at)).toEqual([
      '      - uses: actions/checkout@3d3c42e5aac5ba805825da76410c181273ba90b1  # v7.0.1',
      '        with:',
      '          ref: ${{ needs.identity.outputs.last }}',
      '          persist-credentials: false',
    ]);
    const label = /^ {6}- name: "(.*)"$/.exec(OVERLAY_TEXT[0])?.[1];
    expect(readJobs(rehearsal).filter((j) => j.steps.some((s) => s.label === label)).map((j) => j.id)).toEqual(['verify-release']);
    expect(text.filter((l) => l === OVERLAY_TEXT[0])).toHaveLength(1);
    // No other line of the rehearsal fetches or checks out a path, and none removes or moves scripts/release.
    expect(live(rehearsal).filter((l) => /FETCH_HEAD|\bgit\s+(fetch|checkout|restore|reset|clean|rm)\b/.test(l))).toEqual([OVERLAY_TEXT[2], OVERLAY_TEXT[3], MAIN_TEXT[3], MAIN_TEXT[4]]);
    expect(live(rehearsal).filter((l) => l.includes('scripts/release') && /\b(rm|mv|cp|rsync)\s/.test(l))).toEqual([]);
  });

  // v0.26.0 was merged and never published: the site carried it, the last
  // release was 0.25.0, and the rehearsal of the release that repaired it
  // asked the site for 0.25.0 for fifteen minutes and failed.
  it("is the rehearsal's alone: release.yml has no such step, and asks the website for the version it releases, where the rehearsal asks for the one main carries", () => {
    expect(release).not.toMatch(/FETCH_HEAD|over the last release's checkout|the version main carries/);
    expect(MAIN_VERSION).toEqual(MAIN_TEXT);
    expect(rows.filter((r) => r.kind === 'site').map((r) => `${r.job}: ${r.label}`)).toEqual(['verify-release: Website — the live pages carry this version (F5)']);
    const verify = readJobs(rehearsal).find((j) => j.id === 'verify-release');
    const asks = (verify?.steps ?? []).flatMap((s) => s.lines.filter((l) => /^ {10}WANT: /.test(l)).map((l) => `${s.label.split(' ')[0]} ${l.trim()}`));
    expect(asks).toEqual(['npm WANT: ${{ steps.rt.outputs.version }}', 'MCP WANT: ${{ steps.rt.outputs.version }}', 'Website WANT: ${{ steps.main.outputs.version }}']);
    // release.yml asks the website for the version it releases.
    expect(readJobs(release).find((j) => j.id === 'verify-release')?.steps.find((s) => s.label.startsWith('Website'))?.lines).toContain('          WANT: ${{ steps.rt.outputs.version }}');
    expect(live(release).filter((l) => /\bgit\s+(fetch|checkout)\b/.test(l))).toEqual(['          git fetch --no-tags origin main']);
  });

  it('runs every step but those that publish, need a secret or the identity, or need the real tag', () => {
    const by = (kind: string) => rows.filter((r) => r.kind === kind).length;
    const ran = by('run') + by('version') + by('last') + by('site') + by('no-push');
    expect(ran + by('out') + by('replaced')).toBe(steps.length);
    expect(by('no-push')).toBe(1);
    expect(by('replaced')).toBe(2);
    expect(ran).toBeGreaterThan(80);
  });
});
