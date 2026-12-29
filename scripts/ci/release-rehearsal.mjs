#!/usr/bin/env node
/*
 * The release rehearsal: release.yml's jobs and steps, run on a pull request
 * with nothing published.
 *
 * This script reads .github/workflows/release.yml and writes
 * .github/workflows/release-rehearsal.yml by the rules below and the table
 * STEPS, which holds a row for each of release.yml's steps, in order. A step
 * with no row, or a row with no step, stops it, so a step added to
 * release.yml is classified in the pull request that adds it.
 * tests/release-rehearsal.test.ts requires the committed file to equal this
 * script's output, and reads it for anything that could publish.
 *
 * The rules:
 *   1. The trigger is pull_request to main, and nothing else. The rehearsal's
 *      `changes` job runs scripts/ci/change-gate.mjs, and the rest runs
 *      unless its `release` answer is `false`.
 *   2. Every permission is a read: `contents: write` becomes `contents: read`,
 *      and every other write (id-token, packages, attestations) is removed.
 *   3. No job names an environment.
 *   4. A step that publishes, needs a secret or the OIDC identity, or needs
 *      the real tag is left out, with a comment where it stood that says why.
 *      Two are replaced by a step of the rehearsal's own.
 *   5. The tag is v plus the version package.json carries or, in a step that
 *      reads a published release back, the last release's tag: for
 *      `github.ref_name` and `github.ref` in expressions, and for the
 *      variables GITHUB_REF_NAME and GITHUB_REF in scripts, which become
 *      RELEASE_REF_NAME and RELEASE_REF, set by each job (a workflow cannot
 *      overwrite the GITHUB_* variables). A job that reads a release back
 *      checks out that release's tag, and reads that release's image digest
 *      in place of the one this run would have pushed. Over that checkout it
 *      takes this change's scripts/release/, the checks that read a release
 *      back, so the checks under review run against a published release.
 *      The website is read against the version main carries: it deploys from
 *      main, so between a release's merge and its publish it is ahead of the
 *      last release, and stays there while a release has stopped halfway.
 *   6. The image is built with push: false.
 *   7. The rehearsal adds three jobs of its own: `changes` (rule 1),
 *      `identity` (the version, the last release, and its image's digest),
 *      and `rehearsal`, which fails when any job failed or was cancelled.
 *
 *   node scripts/ci/release-rehearsal.mjs            exit 1 when the committed file differs
 *   node scripts/ci/release-rehearsal.mjs --write    write it
 *   node scripts/ci/release-rehearsal.mjs --summary  each step's treatment, and the totals
 *
 * Shape (line-based, no YAML parser in the tree): release.yml's jobs are the
 * blocks under `jobs:` at two-space indent, their keys at four and their
 * steps the items under `steps:` at six. Comment lines above a job, a key or
 * a step go with it.
 */
import { createHash } from 'node:crypto';
import { readFileSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..');

export const RELEASE_WORKFLOW = '.github/workflows/release.yml';
export const REHEARSAL_WORKFLOW = '.github/workflows/release-rehearsal.yml';

/** As written. */
const RUN = { kind: 'run' };
/** As written, with the version package.json carries for the tag. */
const VERSION = { kind: 'version' };
/** Against the last release: the step reads what a release published. */
const LAST = { kind: 'last' };
/** Against the website as it stands: as LAST, with the version main carries for the last release's. */
const SITE = { kind: 'site' };
/** As written, with `push: false`. */
const NO_PUSH = { kind: 'no-push' };
/** Left out, and why. */
const out = (why) => ({ kind: 'out', why });
/**
 * Replaced by a step of the rehearsal's own. `hash` pins the text of the
 * release.yml step it stands in for: when that step changes, the script
 * stops until the replacement is read against the new text.
 */
const replaced = (hash, why, lines) => ({ kind: 'replaced', hash, why, lines });

const HARDEN = 'Harden the runner (audit outbound network calls)';

/** One row for each release.yml step, by job, in release.yml's order: the step's name (or its action, or its one-line run), and its treatment. */
export const STEPS = {
  validate: [
    [HARDEN, RUN],
    ['actions/checkout', RUN],
    ['Verify the tagged commit is on main', out('it needs the real tag, a tagged commit on main')],
    ["Main's required checks passed on the tagged commit", out("it needs the real tag, main's check runs on the tagged commit")],
    ['actions/setup-node', RUN],
    ['npm ci', RUN],
    ['npm run typecheck', RUN],
    ['npm test', RUN],
    ['npm run clean', RUN],
    ['cd dashboard && npm ci --no-audit --no-fund', RUN],
    ['npm run build', RUN],
    ['Verify tag matches package.json version', VERSION],
    ['Verify all version-carrying files agree', RUN],
    ['Verify CHANGELOG.md carries a section for this version', VERSION],
    ["Verify the release page's notes fit", VERSION],
    ['Whether this tag is the newest production release', VERSION],
  ],
  'build-npm': [
    [HARDEN, RUN],
    ['actions/checkout', RUN],
    ['actions/setup-node', RUN],
    ['npm ci', RUN],
    ['npm run clean', RUN],
    ['cd dashboard && npm ci', RUN],
    ['npm run build', RUN],
    ['Verify package integrity', RUN],
    ['Generate npm package SBOM', VERSION],
    ['Pack the tarball', RUN],
    ['Upload tarball artifact', RUN],
    ['Upload SBOM artifact', RUN],
  ],
  'build-mcpb': [
    [HARDEN, RUN],
    ['actions/checkout', RUN],
    ['actions/setup-node', RUN],
    ['npm ci', RUN],
    ['actions/download-artifact', RUN],
    ['Build the bundle from the npm tarball', RUN],
    ['The reference tooling unpacks it and validates the manifest', RUN],
    ["It starts from the host's launch config and lists every tool", RUN],
    ['Upload the bundle', RUN],
  ],
  'publish-npm': [
    [HARDEN, RUN],
    ['actions/setup-node', RUN],
    ['actions/download-artifact', RUN],
    ['actions/download-artifact', RUN],
    ['Determine npm dist-tag', VERSION],
    ['Publish to npm (Trusted Publishing / OIDC)', out('it publishes to npm, as the OIDC identity')],
    ['Attest npm SBOM', out('it writes an attestation, as the OIDC identity')],
  ],
  'build-packages': [
    [HARDEN, RUN],
    ['actions/checkout', RUN],
    ['actions/setup-node', RUN],
    ['The packages can be published, and agree with each other', RUN],
    ['Build and typecheck the SDK, then the LangChain.js handler', RUN],
    ['Pack each package, in publish order', RUN],
    ['actions/upload-artifact', RUN],
  ],
  'publish-packages': [
    [HARDEN, RUN],
    ['actions/setup-node', RUN],
    ['actions/download-artifact', RUN],
    ['Publish each new version (Trusted Publishing / OIDC, provenance)', out('it publishes to npm, as the OIDC identity or with a secret')],
  ],
  'publish-docker': [
    [HARDEN, RUN],
    ['actions/checkout', RUN],
    ['docker/setup-qemu-action', RUN],
    ['docker/setup-buildx-action', RUN],
    ['docker/login-action', out('it needs a secret, the token GHCR takes for the push')],
    ['Determine Docker tags', VERSION],
    ['Build + push multi-arch image', NO_PUSH],
    ['Install cosign', RUN],
    ['Sign Docker image by digest', out('it signs the pushed image, as the OIDC identity')],
    ['Generate Docker image SBOM', LAST],
    ['Attest Docker SBOM', out('it writes an attestation to GHCR, as the OIDC identity')],
    ['Upload Docker SBOM artifact', LAST],
  ],
  'github-release': [
    [HARDEN, RUN],
    ['actions/checkout', RUN],
    ['actions/download-artifact', RUN],
    ['actions/download-artifact', LAST],
    ['actions/download-artifact', RUN],
    ['The MCPB bundle is the one build-mcpb built', RUN],
    ['Install cosign', RUN],
    ['Sign SBOMs with cosign (keyless)', out('it signs, as the OIDC identity')],
    ['Sign the MCPB bundle with cosign (keyless)', out('it signs, as the OIDC identity')],
    [
      'Attest the MCPB bundle and the SBOMs',
      replaced('2f8e958ce79fa10f', "it writes an attestation, as the OIDC identity. The last release's attached provenance stands in for it, so the next step's checks run on a real one", [
        "      - name: \"Rehearsal: the last release's provenance, in place of a new attestation\"",
        '        id: provenance',
        '        env:',
        '          GH_TOKEN: ${{ github.token }}',
        '          LAST: ${{ needs.identity.outputs.last }}',
        '        run: |',
        '          gh release download "$LAST" -R "$GITHUB_REPOSITORY" -p iris-eval.intoto.jsonl -D "$RUNNER_TEMP/provenance"',
        '          echo "bundle-path=$RUNNER_TEMP/provenance/iris-eval.intoto.jsonl" >> "$GITHUB_OUTPUT"',
      ]),
    ],
    ['Attach the provenance to the release assets', LAST],
    ['Determine release type', VERSION],
    ['Compose release body from CHANGELOG.md', VERSION],
    ['softprops/action-gh-release', out('it creates the GitHub release')],
    ["Publish the release candidate's draft", out('it publishes the GitHub release')],
  ],
  'publish-registry': [
    [HARDEN, RUN],
    ['actions/checkout', RUN],
    ['Install mcp-publisher (pinned)', RUN],
    ['Resolve server name + version from server.json', VERSION],
    [
      "Stamp the MCPB bundle's hash into server.json",
      replaced('c6e194e09f9066b7', 'it downloads the bundle this release attached. The hash of the bundle build-mcpb built stands in, after the same check of the URL server.json names', [
        '      - name: "Rehearsal: stamp the hash of the bundle build-mcpb built into server.json"',
        '        env:',
        '          WANT: ${{ needs.build-mcpb.outputs.sha256 }}',
        '        run: |',
        '          url="$(jq -r \'[.packages[] | select(.registryType == "mcpb")] | if length == 1 then .[0].identifier else error("expected one mcpb package") end\' server.json)"',
        '          expected="https://github.com/${GITHUB_REPOSITORY}/releases/download/${RELEASE_REF_NAME}/iris-eval.mcpb"',
        '          [ "$url" = "$expected" ] || { echo "FATAL: server.json names $url, this release would attach $expected" && exit 1; }',
        '          [ -n "$WANT" ] || { echo "FATAL: build-mcpb recorded no hash" && exit 1; }',
        '          jq --arg h "$WANT" \'(.packages[] | select(.registryType == "mcpb")).fileSha256 = $h\' server.json > "$RUNNER_TEMP/server.json"',
        '          mv "$RUNNER_TEMP/server.json" server.json',
        '          jq \'.packages[] | select(.registryType == "mcpb")\' server.json',
      ]),
    ],
    ['Validate server.json', RUN],
    ['Wait for npm to serve this version', out('it waits for a version a publish makes. verify-release reads npm back, against the last release')],
    ['Check whether this version is already on the registry', VERSION],
    ['Authenticate to the MCP Registry (GitHub OIDC)', out('it needs the OIDC identity')],
    ['Publish server.json to the MCP Registry', out('it publishes to the MCP Registry')],
    ["Verify the registry's latest IS this version", out('it reads back a version a publish makes. verify-release reads the registry back, against the last release')],
  ],
  'verify-release': [
    [HARDEN, LAST],
    ['actions/checkout', LAST],
    ['Determine release type', LAST],
    ['npm — the dist-tag resolves to this version', LAST],
    ['npm — each library and launcher this release publishes, at this commit\'s versions, with provenance', LAST],
    ['GHCR — the version tag and :latest resolve to the pushed digest', LAST],
    ['GHCR — the pushed image starts and passes its self-test', LAST],
    ['GitHub release — published, right type, SBOMs and notes attached', LAST],
    ['Install cosign', LAST],
    ['GitHub release — the SBOM signatures verify', LAST],
    ['actions/setup-node', LAST],
    ['GitHub release — the MCPB bundle verifies and holds the published package', LAST],
    ["GHCR — the image's signature and build provenance name this tag", LAST],
    ["npm — the server's provenance and the SBOM's attestation name this tag", LAST],
    ['MCP Registry — latest is this version', LAST],
    ['Website — the live pages carry this version (F5)', SITE],
    ['All external surfaces agree', out("it says the website carries the release's version, and here the website is read against main's")],
  ],
};

/** The job keys the rehearsal has a rule for. Any other (a called workflow, `secrets`, a container) stops the script. */
const JOB_KEYS = new Set(['needs', 'if', 'runs-on', 'environment', 'permissions', 'outputs', 'env', 'name', 'timeout-minutes', 'defaults', 'strategy', 'continue-on-error']);

/** Where the tag comes from: the identity job's outputs. */
const IDENTITY = {
  self: { name: 'needs.identity.outputs.tag', ref: 'needs.identity.outputs.ref' },
  last: { name: 'needs.identity.outputs.last', ref: 'needs.identity.outputs.last-ref' },
};
/** What a step that reads a release back reads in place of this run's own output. */
const READ_BACK = { 'needs.publish-docker.outputs.image-digest': 'needs.identity.outputs.last-digest' };
/**
 * Rule 5: after a job's checkout of the last release, this change's
 * scripts/release/ copied over it, and no other path. The files checked are
 * the last release's; the checks run are this change's. A file the last
 * release has there and this change does not is left in place.
 */
export const OVERLAY = [
  '      - name: "Rehearsal: this change\'s scripts/release, over the last release\'s checkout"',
  '        run: |',
  '          git fetch --no-tags --depth=1 origin "$GITHUB_SHA"',
  '          git checkout FETCH_HEAD -- scripts/release',
  '          git ls-files -s -- scripts/release',
];
/** Rule 5: the version main carries, read right before the step that asks the website for it. */
export const MAIN_VERSION = [
  '      - name: "Rehearsal: the version main carries, which is the one the website shows"',
  '        id: main',
  '        run: |',
  '          git fetch --no-tags --depth=1 origin main',
  "          version=\"$(git show FETCH_HEAD:package.json | jq -r '.version')\"",
  '          [[ "$version" =~ ^[0-9]+\\.[0-9]+\\.[0-9]+(-[0-9A-Za-z.-]+)?$ ]] || { echo "FATAL: main\'s package.json gives the version \'$version\'" && exit 1; }',
  '          echo "version=$version" >> "$GITHUB_OUTPUT"',
  '          echo "main carries $version"',
];
/** The line that names the version a read-back step asks for, and the one that asks for main's. */
const ASKS = { release: '          WANT: ${{ steps.rt.outputs.version }}', main: '          WANT: ${{ steps.main.outputs.version }}' };
/** The treatments that read what is published. */
const READS_BACK = new Set(['last', 'site']);
/** A reference to the run's ref, in an expression or a script. */
export const TAG = /\bgithub\.ref(?:_name)?\b(?![\w-])|\bGITHUB_REF(?:_NAME)?\b/;

const lf = (text) => text.replace(/\r\n/g, '\n');
const blank = (line) => line.trim() === '';

/** A job's steps (each with the comment and blank lines above it, its own lines, and its label), and the comment lines after the last. */
function stepsOf(id, lines) {
  const steps = [];
  let pending = [];
  for (const line of lines) {
    if (/^ {6}- /.test(line)) {
      steps.push({ lead: pending, lines: [line] });
      pending = [];
    } else if (blank(line) || /^ {6}#/.test(line)) pending.push(line);
    else if (/^ {8}/.test(line) && steps.length) {
      steps[steps.length - 1].lines.push(...pending, line);
      pending = [];
    } else throw new Error(`release.yml: job ${id}: a line in its steps the rehearsal cannot place: ${JSON.stringify(line)}`);
  }
  return { steps: steps.map((s) => ({ ...s, label: labelOf(id, s.lines) })), tail: pending.some((l) => !blank(l)) ? pending : [] };
}

/** A key of a step: `- key: value` or `  key: value` at the step's own indent. */
function field(lines, key) {
  const re = new RegExp(`^ {6}- ${key}:\\s*(.*)$|^ {8}${key}:\\s*(.*)$`);
  for (const l of lines) {
    const m = re.exec(l);
    if (m) return (m[1] ?? m[2]).trim();
  }
  return null;
}

/** A step's label: its name, else its action without the pin, else its one-line run. */
function labelOf(id, lines) {
  const name = field(lines, 'name');
  if (name) return name.replace(/^(['"])(.*)\1$/, '$2');
  const uses = field(lines, 'uses');
  if (uses) return uses.replace(/@.*$/, '');
  const run = field(lines, 'run');
  if (run && !/^[|>]/.test(run)) return run;
  throw new Error(`release.yml: job ${id}: a step with no name, action or one-line run: ${lines[0]}`);
}

/** A job's keys before `steps:`, each with the comment lines above it. Comment lines above `steps:` come back with key null. */
function keysOf(id, lines) {
  const keys = [];
  let pending = [];
  for (const line of lines) {
    const key = /^ {4}([A-Za-z0-9_-]+):(.*)$/.exec(line);
    if (key) {
      keys.push({ key: key[1], value: key[2].trim(), lead: pending, lines: [line] });
      pending = [];
    } else if (blank(line) || /^ {4}#/.test(line)) pending.push(line);
    else if (/^ {6}/.test(line) && keys.length) {
      keys[keys.length - 1].lines.push(...pending, line);
      pending = [];
    } else throw new Error(`release.yml: job ${id}: a line the rehearsal cannot place: ${JSON.stringify(line)}`);
  }
  if (pending.length) keys.push({ key: null, value: '', lead: pending, lines: [] });
  return keys;
}

/** A workflow's jobs, in order: each with the comment lines above it, its keys, its steps and any comment lines after them. */
export function readJobs(text) {
  const lines = lf(text).split('\n');
  const at = lines.findIndex((l) => /^jobs:\s*$/.test(l));
  if (at < 0) throw new Error('release.yml: no `jobs:` line');
  const raw = [];
  let pending = [];
  for (const line of lines.slice(at + 1)) {
    const id = /^ {2}([A-Za-z0-9_-]+):\s*$/.exec(line);
    if (id) {
      raw.push({ id: id[1], lead: pending, body: [] });
      pending = [];
    } else if (blank(line) || /^ {2}#/.test(line)) pending.push(line);
    else if (/^ {4}/.test(line) && raw.length) {
      raw[raw.length - 1].body.push(...pending, line);
      pending = [];
    } else throw new Error(`release.yml: a line outside any job: ${JSON.stringify(line)}`);
  }
  return raw.map(({ id, lead, body }) => {
    const s = body.indexOf('    steps:');
    if (s < 0) throw new Error(`release.yml: job ${id} has no \`steps:\` line`);
    return { id, lead, keys: keysOf(id, body.slice(0, s)), ...stepsOf(id, body.slice(s + 1)) };
  });
}

/** Every release.yml job has its rows, every row its step, in order. */
function checkTable(jobs) {
  const ids = jobs.map((j) => j.id);
  for (const id of ids) if (!STEPS[id]) throw new Error(`release.yml's job ${id} has no rows in STEPS (scripts/ci/release-rehearsal.mjs): give each of its steps a row`);
  for (const id of Object.keys(STEPS)) if (!ids.includes(id)) throw new Error(`STEPS (scripts/ci/release-rehearsal.mjs) has rows for ${id}, a job release.yml does not have`);
  for (const job of jobs) {
    const rows = STEPS[job.id];
    for (let i = 0; i < Math.max(rows.length, job.steps.length); i++) {
      const have = job.steps[i]?.label;
      const row = rows[i]?.[0];
      if (have !== row) {
        throw new Error(
          `${job.id}, step ${i + 1}: release.yml has ${have === undefined ? 'no step' : JSON.stringify(have)} and STEPS has ${row === undefined ? 'no row' : JSON.stringify(row)}. ` +
            'Give each release.yml step its row, in order, in STEPS (scripts/ci/release-rehearsal.mjs), then run it with --write.',
        );
      }
    }
  }
}

const hashOf = (lines) => createHash('sha256').update(lines.join('\n')).digest('hex').slice(0, 16);

/** Rule 5: the tag, from the identity job. A step that reads a release back reads the last one. */
function retag(line, mode) {
  let text = line
    .replace(/\bgithub\.ref_name\b/g, IDENTITY[mode].name)
    .replace(/\bgithub\.ref\b(?![\w-])/g, IDENTITY[mode].ref)
    .replace(/\bGITHUB_REF_NAME\b/g, 'RELEASE_REF_NAME')
    .replace(/\bGITHUB_REF\b/g, 'RELEASE_REF');
  if (mode === 'last') for (const [from, to] of Object.entries(READ_BACK)) text = text.split(from).join(to);
  return text;
}

/** Rule 2: reads alone. */
function readOnly(id, key) {
  if (key.value !== '') throw new Error(`release.yml: job ${id}: \`permissions: ${key.value}\`; the rehearsal reads a block of permissions`);
  const kept = [];
  for (const line of key.lines.slice(1)) {
    const m = /^ {6}([a-z-]+):\s*(read|write|none)\b/.exec(line);
    if (!m) throw new Error(`release.yml: job ${id}: a permission the rehearsal cannot read: ${JSON.stringify(line)}`);
    if (m[2] !== 'write') kept.push(line);
    else if (m[1] === 'contents') kept.push('      contents: read');
  }
  return kept.length ? ['    permissions:', ...kept] : ['    permissions: {}'];
}

/** One step, by its row. */
function renderStep(job, jobMode, step, [label, t]) {
  const blanks = step.lead.filter(blank);
  if (t.kind === 'out') return [...blanks, `      # Left out, "${label}": ${t.why}.`];
  if (t.kind === 'replaced') {
    const h = hashOf(step.lines);
    if (h !== t.hash) throw new Error(`release.yml's step "${label}" (${job}) is not the text its replacement was written for: read the replacement in STEPS (scripts/ci/release-rehearsal.mjs) against it, then set its hash to '${h}'`);
    return [...blanks, `      # In place of "${label}": ${t.why}.`, ...t.lines];
  }
  const mode = READS_BACK.has(t.kind) ? 'last' : 'self';
  if (t.kind === 'run' && step.lines.some((l) => TAG.test(l))) throw new Error(`release.yml's step "${label}" (${job}) reads the tag: mark it VERSION or LAST in STEPS (scripts/ci/release-rehearsal.mjs)`);
  const text = [...step.lead, ...step.lines].map((l) => retag(l, mode));
  if (mode !== jobMode && text.some((l) => /\bRELEASE_REF(?:_NAME)?\b/.test(l))) throw new Error(`release.yml's step "${label}" (${job}) reads the tag in a script, and its job rehearses another tag`);
  if (mode === 'last') {
    const other = text.map((l) => /\bneeds\.(?!identity\.)[\w-]+\.outputs\.[\w-]+/.exec(l)?.[0]).find(Boolean);
    if (other) throw new Error(`release.yml's step "${label}" (${job}) reads a release back from ${other}, an output of this run: give it a READ_BACK in scripts/ci/release-rehearsal.mjs`);
  }
  if (t.kind === 'no-push') {
    if (!field(step.lines, 'uses')?.startsWith('docker/build-push-action@')) throw new Error(`release.yml's step "${label}" (${job}) is marked NO_PUSH and is not docker/build-push-action`);
    const at = text.flatMap((l, i) => (/^ {10}push:\s*true\s*$/.test(l) ? [i] : []));
    if (at.length !== 1) throw new Error(`release.yml's step "${label}" (${job}): expected one \`push: true\`, found ${at.length}`);
    text[at[0]] = '          push: false';
  }
  if (t.kind === 'site') {
    const at = text.flatMap((l, i) => (l === ASKS.release ? [i] : []));
    if (at.length !== 1) throw new Error(`release.yml's step "${label}" (${job}): expected one line \`${ASKS.release.trim()}\`, found ${at.length}`);
    text[at[0]] = ASKS.main;
    return [...MAIN_VERSION, ...text];
  }
  if (mode === 'last' && label === 'actions/checkout') {
    const w = text.findIndex((l) => /^ {8}with:\s*$/.test(l));
    const ref = `          ref: \${{ ${IDENTITY.last.name} }}`;
    if (w < 0) text.push('        with:', ref);
    else text.splice(w + 1, 0, ref);
    text.push(...OVERLAY);
  }
  return text;
}

/** One release.yml job, by rules 2 to 6. */
function renderJob(job) {
  const rows = STEPS[job.id];
  const kept = rows.filter(([, t]) => t.kind !== 'out');
  const mode = kept.length > 0 && kept.every(([, t]) => READS_BACK.has(t.kind)) ? 'last' : 'self';
  const steps = job.steps.flatMap((step, i) => renderStep(job.id, mode, step, rows[i]));
  const vars = new Set(steps.flatMap((l) => [...l.matchAll(/\bRELEASE_REF(?:_NAME)?\b/g)].map((m) => m[0])));
  const env = [
    ...(vars.has('RELEASE_REF_NAME') ? [`      RELEASE_REF_NAME: \${{ ${IDENTITY[mode].name} }}`] : []),
    ...(vars.has('RELEASE_REF') ? [`      RELEASE_REF: \${{ ${IDENTITY[mode].ref} }}`] : []),
  ];
  const head = [];
  if (!job.keys.some((k) => k.key === 'needs')) head.push('    needs: identity');
  let envDone = env.length === 0;
  for (const k of job.keys) {
    if (k.key !== null && !JOB_KEYS.has(k.key)) throw new Error(`release.yml: job ${job.id}: \`${k.key}:\`, a job key the rehearsal has no rule for`);
    if (k.key === 'environment') continue;
    const lead = k.lead.map((l) => retag(l, mode));
    if (k.key === 'needs') {
      const list = k.value.startsWith('[') ? k.value.slice(1, -1).split(',').map((s) => s.trim()) : [k.value];
      head.push(...lead, `    needs: [${[...list, 'identity'].join(', ')}]`);
    } else if (k.key === 'permissions') head.push(...lead, ...readOnly(job.id, k));
    else if (k.key === 'env') {
      head.push(...lead, ...k.lines.map((l) => retag(l, mode)), ...env);
      envDone = true;
    } else head.push(...lead, ...k.lines.map((l) => retag(l, mode)));
  }
  if (!envDone) head.push('    env:', ...env);
  return [...job.lead.map((l) => retag(l, mode)), `  ${job.id}:`, ...head, '    steps:', ...steps, ...job.tail.map((l) => retag(l, mode))];
}

/** The pinned `uses:` value release.yml gives an action, so a bump there reaches the rehearsal's own steps. */
function pinOf(text, action) {
  const m = new RegExp(`uses: (${action.replace(/[/.-]/g, (c) => `\\${c}`)}@[0-9a-f]{40}[^\\n]*)`).exec(text);
  if (!m) throw new Error(`release.yml pins no ${action}`);
  return m[1].trimEnd();
}

const HEADER = [
  '# Generated from release.yml by scripts/ci/release-rehearsal.mjs. Do not edit',
  '# it by hand: after a change to release.yml, run',
  '#   node scripts/ci/release-rehearsal.mjs --write',
  '# and commit both files. tests/release-rehearsal.test.ts fails while they differ.',
  '#',
  "# The release workflow's jobs and steps, run on a pull request that changes a",
  '# file the release reads, with nothing published. It holds no write',
  '# permission, no OIDC identity, no environment and no secret, and it builds',
  '# the image with push: false. A step that publishes, or needs a secret or the',
  '# real tag, is left out where it stood, with the reason. The tag is v plus the',
  "# version package.json carries, from the identity job; scripts read it as",
  '# RELEASE_REF_NAME and RELEASE_REF, since a workflow cannot overwrite the',
  '# GITHUB_* variables. The steps that read a published release back read the',
  '# last release, and the one that reads the website asks for the version main',
  '# carries, which is the version it deploys from.',
  'name: Release rehearsal',
  '',
  'on:',
  '  pull_request:',
  '    branches: [main]',
  '',
  'permissions:',
  '  contents: read',
  '',
  '# One run per pull request: a new push cancels the run it replaces.',
  'concurrency:',
  '  group: ${{ github.workflow }}-pr-${{ github.event.pull_request.number }}',
  '  cancel-in-progress: true',
  '',
  'jobs:',
];

/** Rule 1 and the identity: the rehearsal's own jobs before release.yml's. */
function ownJobsBefore(text) {
  const checkout = pinOf(text, 'actions/checkout');
  return [
    "  # Whether this change reaches the release: the `release` answer of",
    '  # scripts/ci/change-gate.mjs, the script ci.yml runs to choose its jobs. When',
    '  # it is `false` every job below is skipped, which GitHub counts as passed.',
    '  # When the script fails and gives no answer, the rehearsal runs.',
    '  changes:',
    '    name: Whether this change reaches the release',
    '    runs-on: ubuntu-latest',
    '    timeout-minutes: 10',
    '    permissions:',
    '      contents: read',
    "      pull-requests: read   # the pull request's file list",
    '    outputs:',
    '      release: ${{ steps.decide.outputs.release }}',
    '    steps:',
    `      - uses: ${checkout}`,
    '        with:',
    '          persist-credentials: false',
    `      - uses: ${pinOf(text, 'actions/setup-node')}`,
    '        with:',
    '          node-version: 22',
    '          package-manager-cache: false',
    '      - name: The changed files, and the jobs they reach',
    '        id: decide',
    '        env:',
    '          GH_TOKEN: ${{ github.token }}',
    '          EVENT: ${{ github.event_name }}',
    '          REPO: ${{ github.repository }}',
    '          PR: ${{ github.event.pull_request.number }}',
    '        run: node scripts/ci/change-gate.mjs',
    '',
    '  # The tag a release of this change would carry (v, then the version',
    "  # package.json carries), and the last release, with its image's digest,",
    '  # for the steps that read a published release back.',
    '  identity:',
    '    name: The version it rehearses, and the last release',
    '    needs: changes',
    "    if: ${{ !cancelled() && needs.changes.outputs.release != 'false' }}",
    '    runs-on: ubuntu-latest',
    '    timeout-minutes: 10',
    '    permissions:',
    '      contents: read',
    '    outputs:',
    '      tag: ${{ steps.version.outputs.tag }}',
    '      ref: ${{ steps.version.outputs.ref }}',
    '      last: ${{ steps.last.outputs.tag }}',
    '      last-ref: ${{ steps.last.outputs.ref }}',
    '      last-digest: ${{ steps.last.outputs.digest }}',
    '    steps:',
    `      - name: ${HARDEN}`,
    `        uses: ${pinOf(text, 'step-security/harden-runner')}`,
    '        with:',
    '          egress-policy: audit',
    `      - uses: ${checkout}`,
    '        with:',
    '          persist-credentials: false',
    '      - name: The tag a release of this change would carry',
    '        id: version',
    '        run: |',
    "          version=\"$(jq -r '.version' package.json)\"",
    '          [[ "$version" =~ ^[0-9]+\\.[0-9]+\\.[0-9]+(-[0-9A-Za-z.-]+)?$ ]] || { echo "FATAL: package.json\'s version \'$version\' is not one a release tag carries" && exit 1; }',
    '          { echo "tag=v$version"; echo "ref=refs/tags/v$version"; } >> "$GITHUB_OUTPUT"',
    '          echo "Rehearsing v$version"',
    "      - name: The last release, and its image's digest",
    '        id: last',
    '        env:',
    '          GH_TOKEN: ${{ github.token }}',
    '          IMAGE_PATH: ${{ github.repository }}',
    '        run: |',
    "          tag=\"$(gh release view -R \"$GITHUB_REPOSITORY\" --json tagName --jq '.tagName')\"",
    '          [[ "$tag" =~ ^v[0-9]+\\.[0-9]+\\.[0-9]+$ ]] || { echo "FATAL: the latest release is \'$tag\', not a production tag" && exit 1; }',
    "          token=\"$(curl -fsSL \"https://ghcr.io/token?scope=repository:${IMAGE_PATH}:pull\" | jq -r '.token')\"",
    '          digest="$(curl -fsSL -I -H "Authorization: Bearer $token" \\',
    '            -H "Accept: application/vnd.oci.image.index.v1+json, application/vnd.docker.distribution.manifest.list.v2+json" \\',
    "            \"https://ghcr.io/v2/${IMAGE_PATH}/manifests/${tag}\" | tr -d '\\r' | awk 'tolower($1)==\"docker-content-digest:\"{print $2}')\"",
    '          [[ "$digest" =~ ^sha256:[0-9a-f]{64}$ ]] || { echo "FATAL: ghcr.io/${IMAGE_PATH}:${tag} gave no digest" && exit 1; }',
    '          { echo "tag=$tag"; echo "ref=refs/tags/$tag"; echo "digest=$digest"; } >> "$GITHUB_OUTPUT"',
    '          echo "The last release: $tag, image $digest"',
  ];
}

/** The check that sums the run. */
function ownJobAfter(ids) {
  return [
    '',
    '  # The check that sums the run: it fails when a job above failed or was',
    '  # cancelled, and passes when each one passed or was skipped (on a change',
    '  # that does not reach the release, every one is skipped).',
    '  rehearsal:',
    '    name: Release rehearsal',
    `    needs: [${['changes', 'identity', ...ids].join(', ')}]`,
    '    if: ${{ !cancelled() }}',
    '    runs-on: ubuntu-latest',
    '    timeout-minutes: 5',
    '    permissions: {}',
    '    steps:',
    '      - name: Every job passed, or was skipped',
    '        env:',
    '          RESULTS: ${{ toJSON(needs) }}',
    '        run: |',
    '          echo "$RESULTS" | jq -r \'to_entries[] | "\\(.key): \\(.value.result)"\'',
    '          failed="$(echo "$RESULTS" | jq -r \'[to_entries[] | select(.value.result == "failure" or .value.result == "cancelled") | .key] | join(", ")\')"',
    '          [ -z "$failed" ] || { echo "FATAL: $failed" && exit 1; }',
  ];
}

/** The rehearsal for this release.yml text. */
export function derive(releaseText) {
  const text = lf(releaseText);
  const jobs = readJobs(text);
  checkTable(jobs);
  return [...HEADER, ...ownJobsBefore(text), ...jobs.flatMap(renderJob), ...ownJobAfter(jobs.map((j) => j.id))].join('\n') + '\n';
}

/** Each release.yml step and its treatment, in order. */
export function treatments(releaseText) {
  const jobs = readJobs(lf(releaseText));
  checkTable(jobs);
  return jobs.flatMap((j) => STEPS[j.id].map(([label, t], i) => ({ job: j.id, step: i + 1, label, kind: t.kind, why: t.why ?? null })));
}

function main() {
  const release = readFileSync(join(root, RELEASE_WORKFLOW), 'utf8');
  const want = derive(release);
  const file = join(root, REHEARSAL_WORKFLOW);
  if (process.argv.includes('--summary')) {
    const rows = treatments(release);
    for (const r of rows) console.log(`${r.job} ${r.step}\t${r.kind}\t${r.label}${r.why ? `\t${r.why}` : ''}`);
    const by = {};
    for (const r of rows) by[r.kind] = (by[r.kind] ?? 0) + 1;
    console.log(`\n${rows.length} steps: ${Object.entries(by).map(([k, n]) => `${k} ${n}`).join(', ')}`);
    return;
  }
  if (process.argv.includes('--write')) {
    writeFileSync(file, want);
    console.log(`wrote ${REHEARSAL_WORKFLOW}`);
    return;
  }
  let have = null;
  try {
    have = lf(readFileSync(file, 'utf8'));
  } catch {
    // No file yet: it differs.
  }
  if (have === want) console.log(`${REHEARSAL_WORKFLOW} is what release.yml gives`);
  else {
    console.error(`${REHEARSAL_WORKFLOW} is not what release.yml gives: run node scripts/ci/release-rehearsal.mjs --write, and commit it`);
    process.exitCode = 1;
  }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) main();
