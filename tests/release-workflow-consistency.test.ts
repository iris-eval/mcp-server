/*
 * The release workflow agrees with itself, and the judge workflow fails when
 * it cannot run.
 *
 * An audit on 2026-09-05 found the evaluator-of-evaluators runtime weaker
 * than its docs: the release notes told readers to `cosign verify-blob` the
 * SBOM bundles while no job ever ran that command; the bundles carried a
 * suffix OpenSSF Scorecard's Signed-Releases check does not recognise, so
 * every signed release scored 0 there; and proof-judge.yml went green when
 * no key was configured, a green that meant nothing.
 *
 * These assertions read the workflow files as text. They are not a YAML
 * parser; they pin the four places a bundle name appears (sign, notes,
 * upload, verify) to one suffix and the presence of the verification step,
 * so a rename in one place fails here instead of on the next release.
 */
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';

const root = resolve(__dirname, '..');
// LF-normalised: a Windows checkout may carry CRLF, and the assertions match on LF.
const workflow = (rel: string): string => readFileSync(resolve(root, rel), 'utf8').replace(/\r\n/g, '\n');
const release = workflow('.github/workflows/release.yml');
const judge = workflow('.github/workflows/proof-judge.yml');
const nightly = workflow('.github/workflows/nightly-real-llm-smoke.yml');

/** The suffix Scorecard's Signed-Releases check recognises for a Sigstore bundle. */
const BUNDLE_SUFFIX = '.sigstore.json';
/** The suffix the releases carried before 0.8.2, which Scorecard ignored. */
const RETIRED_SUFFIX = ['.cosign', '.bundle'].join('');
const SBOMS = ['iris-npm-sbom.spdx.json', 'iris-docker-sbom.spdx.json'];
/** The MCPB bundle (#650): attached, signed and verified the way the SBOMs are. */
const MCPB = 'iris-eval.mcpb';
/** Every release asset that has a Sigstore bundle beside it. */
const SIGNED = [...SBOMS, MCPB];
/** The build-provenance statement for the MCPB bundle and both SBOMs, attached as a release asset. */
const PROVENANCE = 'iris-eval.intoto.jsonl';
/** Every asset a release page carries. */
const ASSETS = [...SIGNED.flatMap((s) => [s, `${s}${BUNDLE_SUFFIX}`]), PROVENANCE];

describe('release.yml — the SBOM signature bundles', () => {
  it('carries no trace of the unrecognised suffix', () => {
    expect(release).not.toContain(RETIRED_SUFFIX);
  });

  it('signs each SBOM into a bundle with the recognised suffix', () => {
    expect(release).toContain(`--bundle "\${sbom}${BUNDLE_SUFFIX}"`);
  });

  it('uploads both SBOMs, the MCPB bundle, a signature bundle for each, and the provenance as release assets', () => {
    const files = release.match(/files: \|\n([\s\S]*?)\n\s+body_path:/);
    expect(files, 'the action-gh-release files block').not.toBeNull();
    const names = files![1].split('\n').map((l) => l.trim().replace(/^\.\/release-assets\//, '')).filter(Boolean);
    expect(names.sort()).toEqual([...ASSETS].sort());
  });

  it('verify-release checks the same seven assets are attached', () => {
    const loop = release.match(/for a in ([^;]+); do\n\s+jq -e --arg a "\$a" '\.assets\[\]/);
    expect(loop, 'the asset-presence loop').not.toBeNull();
    const names = loop![1].replace(/\\\n/g, ' ').split(/\s+/).filter(Boolean);
    expect(names.sort()).toEqual([...ASSETS].sort());
  });

  it('the release notes tell readers to verify with the same bundle name', () => {
    expect(release).toContain(`--bundle iris-npm-sbom.spdx.json${BUNDLE_SUFFIX}`);
  });

  it('verify-release runs cosign verify-blob on the bundles, not only a presence check', () => {
    const verifyJob = release.slice(release.indexOf('\n  verify-release:'));
    expect(verifyJob).toContain('cosign verify-blob');
    expect(verifyJob).toContain(`--bundle "\${sbom}${BUNDLE_SUFFIX}"`);
    expect(verifyJob).toContain('--certificate-oidc-issuer');
    expect(verifyJob).toMatch(/cosign-installer@[0-9a-f]{40}/);
  });
});

describe('the keyed measurement workflows fail loudly without a key', () => {
  const absentBranch = (text: string): string => {
    const start = text.indexOf('echo "present=false"');
    expect(start, 'the present=false branch').toBeGreaterThan(-1);
    const end = text.slice(start).search(/\n\s*fi\b/);
    expect(end, 'the closing fi').toBeGreaterThan(-1);
    return text.slice(start, start + end);
  };

  it('proof-judge.yml errors and exits 1 when the provider key is unset (it used to skip and go green)', () => {
    const branch = absentBranch(judge);
    expect(branch).toContain('::error::');
    expect(branch).toContain('exit 1');
    expect(branch).not.toContain('::notice::');
  });

  it('nightly-real-llm-smoke.yml does the same', () => {
    const branch = absentBranch(nightly);
    expect(branch).toContain('::error::');
    expect(branch).toContain('exit 1');
  });
});

describe('the image — labels, HEALTHCHECK, and the CI run that checks them', () => {
  const dockerfile = workflow('Dockerfile');
  const ci = workflow('.github/workflows/ci.yml');

  it('the Dockerfile carries the static OCI labels', () => {
    expect(dockerfile).toContain('org.opencontainers.image.source="https://github.com/iris-eval/mcp-server"');
    expect(dockerfile).toContain('org.opencontainers.image.licenses="MIT"');
    expect(dockerfile).toMatch(/org\.opencontainers\.image\.description="Stop shipping agents on vibes\./);
    expect(dockerfile).toContain('org.opencontainers.image.url="https://iris-eval.com"');
  });

  it('the release build stamps version, revision and created from the tag and the commit', () => {
    expect(release).toContain('org.opencontainers.image.version=${{ steps.docker-tags.outputs.version }}');
    expect(release).toContain('org.opencontainers.image.revision=${{ github.sha }}');
    expect(release).toContain('org.opencontainers.image.created=${{ steps.docker-tags.outputs.created }}');
    expect(release).toContain('echo "version=${GITHUB_REF_NAME#v}"');
  });

  it('the Dockerfile has a HEALTHCHECK on the transport /health that reads IRIS_PORT', () => {
    expect(dockerfile).toMatch(/^HEALTHCHECK --interval=\d+s --timeout=\d+s --start-period=\d+s --retries=\d+ /m);
    expect(dockerfile).toContain("(process.env.IRIS_PORT || 3000) + '/health'");
  });

  it('CI runs the shipped image and requires healthy, the checks block on both ports, and the labels', () => {
    expect(ci).toContain("{{.State.Health.Status}}");
    expect(ci).toContain('"http://127.0.0.1:3000/health" "http://127.0.0.1:6920/api/v1/health"');
    expect(ci).toContain(`grep -q '"migrations":{"status":"ok"'`);
    expect(ci).toContain('org.opencontainers.image.source org.opencontainers.image.description org.opencontainers.image.licenses');
  });
});

/*
 * 2026-09-23 security review. The job that held the npm
 * publishing identity also ran every dependency's code; a tag at any commit,
 * or a dispatch on any branch, could publish; and the documented signature
 * check accepted a signature from any workflow on any branch of the repo.
 */
function job(name: string): string {
  const start = release.indexOf(`\n  ${name}:\n`);
  if (start < 0) throw new Error(`no job ${name} in release.yml`);
  const next = release.slice(start + 1).search(/\n {2}[a-z][a-z0-9-]*:\n/);
  return next < 0 ? release.slice(start) : release.slice(start, start + 1 + next);
}

describe('release.yml — who can publish, and from what', () => {
  it('the build runs without the publishing identity', () => {
    const build = job('build-npm');
    expect(build).not.toContain('id-token');
    expect(build).toContain('npm ci');
    expect(build).toContain('npm pack');
  });

  it('the job with the publishing identity installs and builds nothing: it publishes the packed tarball with scripts off', () => {
    // Steps only: the job's comments explain what it does not run, in those words.
    const publish = job('publish-npm')
      .split('\n')
      .filter((line) => !/^\s*#/.test(line))
      .join('\n');
    expect(publish).toContain('id-token: write');
    // build-npm's tarball, and validate's answer to which dist-tag it takes.
    expect(publish).toContain('needs: [build-npm, validate]');
    expect(publish).not.toMatch(/npm (ci|install|run)\b/);
    expect(publish).not.toContain('actions/checkout');
    expect(publish).toMatch(/npm publish "\.\/\$TARBALL" [^\n]*--ignore-scripts/);
  });

  it('releases only a v* tag whose commit is on main', () => {
    const validate = job('validate');
    expect(validate).toContain("if: ${{ startsWith(github.ref, 'refs/tags/v') }}");
    expect(validate).toContain('git merge-base --is-ancestor "$GITHUB_SHA" origin/main');
  });

  it('every signature check names the release workflow as the signer, not just the repository', () => {
    expect(release).not.toContain('--certificate-identity-regexp');
    expect(release).toContain('.github/workflows/release.yml@refs/tags/__TAG__');
    expect(release).toContain('.github/workflows/release.yml@${GITHUB_REF}');
  });
});

/*
 * The MCPB bundle (#650). It is built from the tarball npm receives, by a
 * job with no identity; signed, attested and attached by github-release;
 * named in server.json with the hash of the attached file, which only
 * exists once github-release has run; and read back from outside by
 * verify-release. None of it touches the npm publish.
 */
describe('release.yml — the MCPB bundle', () => {
  const steps = (name: string): string =>
    job(name)
      .split('\n')
      .filter((line) => !/^\s*#/.test(line))
      .join('\n');

  it('is built without an identity, from the tarball build-npm packed, twice, and checked against it', () => {
    const build = steps('build-mcpb');
    expect(build).toContain('needs: build-npm');
    expect(build).not.toContain('id-token');
    expect(build).toContain('TARBALL: ${{ needs.build-npm.outputs.tarball }}');
    expect(build).toContain('node scripts/mcpb/pack.mjs --tarball "$TARBALL" --out iris-eval.mcpb');
    expect(build).toMatch(/cmp iris-eval\.mcpb "\$RUNNER_TEMP\/second\.mcpb"/);
    expect(build).toContain('node scripts/mcpb/verify.mjs --bundle iris-eval.mcpb --tarball "$TARBALL"');
    expect(build).toContain('sha256=$(sha256sum iris-eval.mcpb');
  });

  it('is unpacked and validated by the reference tooling the lockfile pins, and started by tests/mcpb, before it is handed on', () => {
    const build = steps('build-mcpb');
    // @anthropic-ai/mcpb comes from `npm ci`, locked with its whole tree; nothing is installed beside it.
    expect(build).toMatch(/- run: npm ci\n/);
    expect(build).not.toMatch(/npm install\b/);
    expect(build).toContain('mcpb=./node_modules/.bin/mcpb');
    expect(build).toContain('IRIS_MCPB_LIB: ${{ github.workspace }}');
    expect(build).toMatch(/"\$mcpb" unpack iris-eval\.mcpb/);
    expect(build).toMatch(/"\$mcpb" validate "\$RUNNER_TEMP\/unpacked\/manifest\.json"/);
    expect(build).toContain('npx vitest run --config tests/mcpb/vitest.config.ts');
    expect(build.indexOf('tests/mcpb/vitest.config.ts')).toBeLessThan(build.indexOf('name: mcpb-bundle'));
  });

  it('CI reads the reference tooling from the lockfile too; only Electron, the host runtime, is installed by version', () => {
    const ci = workflow('.github/workflows/ci.yml');
    expect(ci).not.toContain('@anthropic-ai/mcpb@');
    expect(ci).toContain('IRIS_MCPB_LIB: ${{ github.workspace }}');
    expect(ci.match(/npm install [^\n]*/g) ?? []).toEqual(
      expect.arrayContaining([expect.stringMatching(/^npm install --no-audit --no-fund --save-exact electron@40\.4\.1( && break)?$/)]),
    );
    for (const line of ci.match(/npm install [^\n]*/g) ?? []) expect(line, line).not.toMatch(/mcpb/);
  });

  it("CI keeps Electron's binary in a cache per version and OS, and tries its install three times", () => {
    // A 503 from the release servers once failed the job with nothing wrong in the bundle.
    const ci = workflow('.github/workflows/ci.yml');
    expect(ci).toMatch(/actions\/cache@[0-9a-f]{40}[^\n]*\n\s+with:\n\s+path: \$\{\{ runner\.temp \}\}\/electron-cache\n\s+key: electron-40\.4\.1-\$\{\{ runner\.os \}\}/);
    expect(ci).toContain('electron_config_cache: ${{ runner.temp }}/electron-cache');
    expect(ci).toContain('for attempt in 1 2 3; do');
  });

  it('leaves the npm publish alone', () => {
    expect(steps('publish-npm')).not.toMatch(/mcpb/i);
    expect(steps('build-npm')).not.toMatch(/mcpb/i);
  });

  it('github-release checks it is the file build-mcpb built, then signs it with the recognised suffix and attests it', () => {
    const gh = steps('github-release');
    expect(gh).toMatch(/needs: \[[^\]]*build-mcpb[^\]]*\]/);
    expect(gh).toContain('attestations: write');
    expect(gh).toContain('WANT: ${{ needs.build-mcpb.outputs.sha256 }}');
    expect(gh).toContain(`--bundle "${MCPB}${BUNDLE_SUFFIX}"`);
    expect(gh).toMatch(/actions\/attest-build-provenance@[0-9a-f]{40}[^\n]*\n\s+with:\n\s+subject-path: \|\n\s+release-assets\/iris-eval\.mcpb\n/);
    expect(gh.indexOf('needs.build-mcpb.outputs.sha256')).toBeLessThan(gh.indexOf(`--bundle "${MCPB}${BUNDLE_SUFFIX}"`));
  });

  it('the release notes tell readers how to verify it, under the release workflow\'s identity', () => {
    expect(release).toContain(`--bundle ${MCPB}${BUNDLE_SUFFIX}`);
    expect(release).toContain(`gh attestation verify ${MCPB} -R __REPO__`);
  });

  it('publish-registry runs after the bundle is attached and stamps the attached file\'s hash before it publishes', () => {
    const registry = steps('publish-registry');
    expect(registry).toMatch(/needs: \[[^\]]*github-release[^\]]*\]/);
    expect(registry).toContain('gh release download "$GITHUB_REF_NAME" -R "$GITHUB_REPOSITORY" -p iris-eval.mcpb');
    expect(registry).toContain('WANT: ${{ needs.build-mcpb.outputs.sha256 }}');
    expect(registry).toContain('.fileSha256 = $h');
    const stamp = registry.indexOf('.fileSha256 = $h');
    expect(stamp).toBeLessThan(registry.indexOf('./mcp-publisher validate server.json'));
    expect(stamp).toBeLessThan(registry.indexOf('./mcp-publisher publish server.json'));
  });

  it('verify-release checks its signature, its attestation, that it holds the package npm serves, and the registry\'s hash', () => {
    const verify = steps('verify-release');
    expect(verify).toContain('attestations: read');
    expect(verify).toMatch(/cosign verify-blob \\\n\s+--bundle iris-eval\.mcpb\.sigstore\.json \\\n\s+--certificate-identity="https:\/\/github\.com\/\$\{GITHUB_REPOSITORY\}\/\.github\/workflows\/release\.yml@\$\{GITHUB_REF\}"/);
    expect(verify).toContain('readback --predicate slsa --subject iris-eval.mcpb \\');
    expect(verify).toContain('https://registry.npmjs.org/@iris-eval%2Fmcp-server/${VERSION}');
    expect(verify).toContain('node ../scripts/mcpb/verify.mjs --bundle iris-eval.mcpb --tarball package.tgz');
    expect(verify).toContain('select(.registryType == "mcpb") | .fileSha256');
  });
});

/*
 * 2026-09 release review. The image kept only the database in /data, so a
 * recreated container lost the deployed rules and the audit log; and
 * the real-clients job installed its MCP clients with `npm install -g`,
 * outside any lockfile.
 */
describe('the image keeps the whole Iris home in its volume', () => {
  const dockerfile = workflow('Dockerfile');
  const compose = workflow('docker-compose.yml');
  const ci = workflow('.github/workflows/ci.yml');

  it('the Dockerfile and the compose file both set IRIS_HOME to the /data volume, owner-only', () => {
    expect(dockerfile).toContain('    IRIS_HOME=/data \\\n    IRIS_DB_PATH=/data/iris.db');
    expect(dockerfile).toContain('VOLUME ["/data"]');
    expect(dockerfile).toContain('chown iris:iris /data && chmod 700 /data');
    expect(compose).toContain('- IRIS_HOME=/data');
  });

  it('CI deploys a rule, recreates the container on the same volume, and requires the rule and its audit row', () => {
    const step = ci.slice(ci.indexOf('name: The volume holds the Iris home'));
    expect(step).toContain('-v iris-ci-home:/data');
    expect(step).toContain('/api/v1/rules/custom');
    expect(step).toContain('start iris-home-b');
    expect(step).toContain('/api/v1/audit');
  });
});

describe('the real-clients job installs its MCP clients from a lockfile', () => {
  const ci = workflow('.github/workflows/ci.yml');
  const dir = 'tests/real-clients/clients';

  it('uses npm ci in its own directory, and nothing in ci.yml installs globally with npm', () => {
    expect(ci).toContain(`cd ${dir}\n          npm ci --no-audit --no-fund`);
    expect(ci).not.toMatch(/npm install -g @anthropic-ai\/claude-code|npm install -g @google\/gemini-cli/);
  });

  it('the lockfile pins every client at the exact version package.json names, with an integrity hash', () => {
    const pkg = JSON.parse(workflow(`${dir}/package.json`));
    const lock = JSON.parse(workflow(`${dir}/package-lock.json`));
    expect(pkg.private).toBe(true);
    for (const [name, version] of Object.entries(pkg.dependencies as Record<string, string>)) {
      expect(version, name).toMatch(/^\d+\.\d+\.\d+$/);
      const entry = lock.packages[`node_modules/${name}`];
      expect(entry?.version, name).toBe(version);
      expect(entry?.integrity, name).toMatch(/^sha512-/);
    }
  });
});

/*
 * publish-python.yml reached main unparseable: a plain YAML scalar holding
 * `:all: -r` read as a mapping, and no pull-request check read the file,
 * because it ran only on a tag. Every workflow is now linted on every pull
 * request, and the Python build runs on every pull request too.
 */
describe('every workflow is linted, and the Python build runs before a tag', () => {
  const ci = workflow('.github/workflows/ci.yml');
  const py = workflow('.github/workflows/publish-python.yml');

  it('ci.yml runs actionlint over the workflows, from an image pinned by digest', () => {
    const job = ci.slice(ci.indexOf('\n  actionlint:\n'), ci.indexOf('\n  lint-and-typecheck:\n'));
    expect(job).toMatch(/docker run --rm -v "\$GITHUB_WORKSPACE:\/repo" -w \/repo rhysd\/actionlint@sha256:[0-9a-f]{64} /);
    expect(job).not.toMatch(/rhysd\/actionlint:[^@\s]/);
  });

  it('publish-python.yml builds on every pull request and publishes only for a py-v* tag', () => {
    expect(py).toMatch(/\n {2}pull_request:\n {4}branches: \[main\]\n/);
    const publish = py.slice(py.indexOf('\n  publish:\n'));
    expect(publish).toContain("if: startsWith(github.ref, 'refs/tags/py-v')");
    expect(publish).toContain('id-token: write');
    const build = py.slice(py.indexOf('\n  build:\n'), py.indexOf('\n  publish:\n'));
    expect(build).not.toContain('id-token');
  });
});

/*
 * OpenSSF Scorecard's Signed-Releases check scored every release 8 of 10:
 * each was signed, none carried its provenance as a release asset (an
 * *.intoto.jsonl file), though GitHub's attestation store held it. The
 * statement github-release already signs is now attached, and verify-release
 * verifies the attached copy, not only its presence.
 */
describe('release.yml — the build provenance, attached', () => {
  const steps = (name: string): string =>
    job(name)
      .split('\n')
      .filter((line) => !/^\s*#/.test(line))
      .join('\n');

  it('one attestation covers the MCPB bundle and both SBOMs, and its bundle becomes the release asset', () => {
    const gh = steps('github-release');
    const attest = gh.slice(gh.indexOf('id: provenance'), gh.indexOf('- name: Attach the provenance'));
    expect(attest).toMatch(/^id: provenance\n\s+uses: actions\/attest-build-provenance@[0-9a-f]{40}/);
    for (const asset of [MCPB, ...SBOMS]) expect(attest, asset).toContain(`release-assets/${asset}`);
    expect(gh).toContain('BUNDLE: ${{ steps.provenance.outputs.bundle-path }}');
    expect(gh).toContain(`cp "$BUNDLE" release-assets/${PROVENANCE}`);
    expect(gh.indexOf(`cp "$BUNDLE" release-assets/${PROVENANCE}`)).toBeLessThan(gh.indexOf('uses: softprops/action-gh-release'));
  });

  it('verify-release verifies the attached file, under the release workflow, not only its presence', () => {
    const verify = steps('verify-release');
    expect(verify).toContain(`-p ${PROVENANCE}`);
    expect(verify).toContain(`readback --predicate slsa --subject iris-eval.mcpb --bundle ${PROVENANCE} \\`);
  });

  it('the release notes tell readers how to verify against it', () => {
    expect(release).toContain(`--bundle ${PROVENANCE}`);
    expect(release).toContain('--signer-workflow __REPO__/.github/workflows/release.yml');
  });
});

/*
 * zizmor's cache-poisoning audit: a release job that restores a cache can
 * build from files another workflow run wrote. And harden-runner records
 * each release job's outbound connections, the baseline an egress
 * allow-list would be built from.
 */
describe('release.yml — no cache, and every job audited', () => {
  const jobs = [...release.matchAll(/\n {2}([a-z][a-z0-9-]*):\n/g)].map((m) => m[1]).filter((name) => job(name).includes('\n    steps:\n'));

  it('reads its jobs (guards the parser itself)', () => {
    expect(jobs).toEqual(expect.arrayContaining(['validate', 'build-npm', 'publish-npm', 'github-release', 'verify-release']));
  });

  it('no setup-node restores a cache', () => {
    expect(release).not.toMatch(/^\s+cache: /m);
    const setups = release.match(/actions\/setup-node@[0-9a-f]{40}[^\n]*\n\s+with:\n(?: {10}[^\n]*\n)+/g) ?? [];
    expect(setups.length).toBeGreaterThan(0);
    expect(setups.length).toBe((release.match(/actions\/setup-node@/g) ?? []).length);
    for (const setup of setups) expect(setup).toContain('package-manager-cache: false');
  });

  it('every job starts with harden-runner in audit mode, pinned by commit', () => {
    for (const name of jobs) {
      const first = job(name).split('\n    steps:\n')[1].split('\n      - ')[0];
      expect(first, name).toMatch(/^ {6}- name: [^\n]+\n {8}uses: step-security\/harden-runner@[0-9a-f]{40} {2}# v[\d.]+\n {8}with:\n {10}egress-policy: audit(\n|$)/);
    }
  });
});

/*
 * Every statement the release signs is read back by verify-release through
 * scripts/release/readback.mjs, which pins the signer workflow, the tag and
 * the predicate type on gh's command line and checks gh's JSON for each again
 * (tests/unit/scripts/release-readback.test.ts). The tag is the pin that
 * matters most: with the workflow alone, 0.23.0's image passed as 0.24.0's.
 */
describe('release.yml — every signed statement, read back', () => {
  const live = (name: string): string[] =>
    job(name)
      .split('\n')
      .filter((line) => !/^\s*#/.test(line));
  const verify = live('verify-release');

  it('verify-release reads each statement through the read-back, pinned to this tag, and calls gh attestation nowhere else', () => {
    // Every line but the permission's own, whose comment names the command.
    expect(verify.filter((l) => !/^ {6}attestations: read\b/.test(l) && /\bgh\s+attestation\b/.test(l))).toEqual([]);
    const defs = verify.filter((l) => /^\s+readback\(\) \{/.test(l));
    expect(defs).toHaveLength(3);
    for (const d of defs) expect(d).toMatch(/node "?(\$GITHUB_WORKSPACE\/)?scripts\/release\/readback\.mjs"? --repo "\$GITHUB_REPOSITORY" --ref "(\$GITHUB_REF|refs\/tags\/v0\.23\.0)" "\$@"; \}$/);
    const calls = verify.filter((l) => /^\s+readback --/.test(l)).map((l) => l.trim().replace(/ \\$/, ''));
    expect(calls).toEqual([
      'readback --predicate slsa --subject iris-eval.mcpb',
      `readback --predicate slsa --subject iris-eval.mcpb --bundle ${PROVENANCE}`,
      'readback --predicate cosign-sign --from-oci --subject "oci://${IMAGE}"',
      'readback --predicate slsa --subject "oci://${IMAGE}"',
      'readback --predicate slsa --digest-alg sha512 --bundle verify-npm/provenance.jsonl --subject verify-mcpb/package.tgz',
      'readback --predicate slsa --alone --subject verify-assets/iris-npm-sbom.spdx.json',
    ]);
    expect(verify).toContain('          IMAGE: ghcr.io/${{ github.repository }}@${{ needs.publish-docker.outputs.image-digest }}');
  });

  // gh reads the image's signature from GHCR as a Sigstore bundle, the form
  // cosign v3.1.5 writes by default; cosign-installer v4.1.4 installs that
  // version. 0.22.0 and 0.23.0 were signed with v4.1.2 (cosign v3.0.6), whose
  // signature gh does not read. A bump here is checked by running the GHCR
  // read-back against a release the new version signed.
  it('the image is signed by the cosign the read-back was proven against, with no flag that changes what it writes', () => {
    const docker = job('publish-docker');
    expect(docker).toContain(
      [
        '      - name: Install cosign',
        '        uses: sigstore/cosign-installer@881c63bd87e38389154debd8331404ce7ca8a3ab  # v4.1.4',
        '',
        '      - name: Sign Docker image by digest',
        '        env:',
        '          COSIGN_EXPERIMENTAL: 1',
        '          IMAGE_PATH: ${{ github.repository }}',
        '          DIGEST: ${{ steps.build.outputs.digest }}',
        '        run: |',
        '          cosign sign --yes \\',
        '            "ghcr.io/${IMAGE_PATH}@${DIGEST}"',
        '',
      ].join('\n'),
    );
    expect(release).not.toMatch(/cosign-release:/);
    expect(release.match(/\bCOSIGN_[A-Z_]+/g)).toEqual(['COSIGN_EXPERIMENTAL']);
  });
});

/*
 * GHCR's :latest, the GitHub release marked latest and npm's `latest`
 * dist-tag move only for the newest production tag by version
 * (scripts/release/newest.mjs, run in validate; its cases in
 * tests/unit/scripts/release-newest.test.ts). A patch to an older line
 * publishes to npm under `backport`. publish-registry and verify-release
 * still expect a production tag to be the latest everywhere, so a run on an
 * older line ends red there, with every pointer left where it was.
 */
describe('release.yml — the latest pointers follow the newest production tag', () => {
  const PRODUCTION = '[[ "${GITHUB_REF_NAME}" =~ ^v[0-9]+\\.[0-9]+\\.[0-9]+$ ]]';
  const NEWEST = '[ "$NEWEST" = "true" ]';
  /** The `if`, `elif` or `else` line a script line runs under, each line trimmed. */
  const branchOf = (text: string, line: string): string | undefined => {
    const lines = text.split('\n').map((l) => l.trim());
    const at = lines.indexOf(line);
    if (at < 0 || lines.indexOf(line, at + 1) >= 0) return `${line}: ${at < 0 ? 'absent' : 'twice'}`;
    return lines.slice(0, at).reverse().find((l) => /^(if|elif|else)\b/.test(l));
  };
  const stepOf = (text: string, name: string): string => {
    const start = text.indexOf(`- name: ${name}\n`);
    expect(start, name).toBeGreaterThan(-1);
    const end = text.indexOf('\n      - ', start + 1);
    return text.slice(start, end < 0 ? undefined : end);
  };

  it('validate computes it from every v* tag and hands it on', () => {
    const validate = job('validate');
    expect(validate).toContain('    outputs:\n      newest: ${{ steps.newest.outputs.newest }}\n');
    expect(validate).toMatch(/actions\/checkout@[0-9a-f]{40}[^\n]*\n\s+with:\n\s+persist-credentials: false\n\s+fetch-depth: 0\n/);
    expect(validate).toContain('        id: newest\n        run: node scripts/release/newest.mjs "$GITHUB_REF_NAME" >> "$GITHUB_OUTPUT"');
  });

  it("npm: `latest` for it, `backport` for an older line, `next` for anything else", () => {
    const npm = job('publish-npm');
    expect(npm).toMatch(/needs: \[[^\]]*\bvalidate\b[^\]]*\]/);
    const step = stepOf(npm, 'Determine npm dist-tag');
    expect(step).toContain('          NEWEST: ${{ needs.validate.outputs.newest }}\n');
    expect(branchOf(step, 'echo "tag=latest" >> "$GITHUB_OUTPUT"')).toBe(`if ${PRODUCTION} && ${NEWEST}; then`);
    expect(branchOf(step, 'echo "tag=backport" >> "$GITHUB_OUTPUT"')).toBe(`elif ${PRODUCTION}; then`);
    expect(branchOf(step, 'echo "tag=next" >> "$GITHUB_OUTPUT"')).toBe('else');
    expect(npm).toContain('NPM_TAG: ${{ steps.npm-tag.outputs.tag }}');
    expect(npm).toContain('--tag "$NPM_TAG"');
  });

  it('GHCR: :latest is pushed for it alone', () => {
    const docker = job('publish-docker');
    const step = stepOf(docker, 'Determine Docker tags');
    expect(step).toContain('          NEWEST: ${{ needs.validate.outputs.newest }}\n');
    expect(docker.split('\n').filter((l) => l.includes(':latest"'))).toEqual(['          ghcr.io/${{ github.repository }}:latest"']);
    expect(branchOf(step, 'ghcr.io/${{ github.repository }}:latest"')).toBe(`if ${PRODUCTION} && ${NEWEST}; then`);
  });

  it('the GitHub release is marked latest for it alone', () => {
    const gh = job('github-release');
    expect(gh).toMatch(/needs: \[[^\]]*\bvalidate\b[^\]]*\]/);
    expect(gh.split('\n').filter((l) => /^\s+make_latest:/.test(l))).toEqual([
      "          make_latest: ${{ steps.release-type.outputs.prerelease == 'false' && needs.validate.outputs.newest == 'true' && 'true' || 'false' }}",
    ]);
  });

  it('verify-release still expects a production tag to be the latest, so a run on an older line ends red', () => {
    const verify = job('verify-release');
    expect(verify).not.toContain('needs.validate');
    expect(branchOf(verify, 'echo "dist_tag=latest"')).toBe(`if ${PRODUCTION}; then`);
    expect(verify).toContain('if [ "$PRERELEASE" = "false" ]; then\n            check latest\n');
  });
});
