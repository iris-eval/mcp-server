/*
 * scripts/release/readback.mjs, held to gh's own output for 0.24.0.
 *
 * The fixtures in tests/fixtures/release-readback/ are what
 * `gh attestation verify --format json` (gh 2.83.0) printed for each
 * statement 0.24.0's release signed, with each predicate's body dropped
 * (the checks read the statement's type, its subjects and the signing
 * certificate, never the predicate). One more is the image 0.23.0
 * published, verified with the workflow pinned and the tag left open: gh
 * passed it, and the read-back must not.
 *
 * Each read-back passes against its own release, and fails for a wrong
 * digest, a wrong workflow and a wrong tag.
 */
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import { digestOf, ghArgs, ISSUER, parseArgs, PREDICATES, problems, readBack, WORKFLOW } from '../../../scripts/release/readback.mjs';

const dir = resolve(__dirname, '../../fixtures/release-readback');
type Certificate = Record<string, string>;
type Result = { verificationResult: { statement: { predicateType: string; subject: { name?: string; digest: Record<string, string> }[] }; signature: { certificate: Certificate } } };
const raw = (name: string): string => readFileSync(join(dir, `${name}.json`), 'utf8');
const fixture = (name: string): Result[] => JSON.parse(raw(name));

const REPO = 'iris-eval/mcp-server';
const REF = 'refs/tags/v0.24.0';
const SLSA = 'https://slsa.dev/provenance/v1';
const SIGNER = `https://github.com/${REPO}/${WORKFLOW}@${REF}`;

/** The digests of what 0.24.0 published: the image index on GHCR, the tarball npm serves, and the files on the release page. */
const IMAGE = '44cc9ace6a01ea680c1a0d91a44d0e6d19bd7d9c3b5921a4c07cb25c8684d813';
const IMAGE_0_23_0 = '9871403544494f4b34d1208993d089a935fe5794a7a6813fe17ca47eeb5afbbe';
const TARBALL = '24ea0e04ceb2dfd099950bb7e2e08863a72e55cea15d9a777343a2727276d0fe01e5e6a9947d0442245317bc165df619fe81eebcfbd7bd400f89b5ac1eac073d';
const NPM_SBOM = 'fefdf0695e157846a79fb2f31deb219774d325182681362bf9909256de6c4b58';
const DOCKER_SBOM = 'a18c4ce549e5ddb6404716977812e8e942140897f4026be019c0409373885ec1';
const MCPB = 'a8f1b19af2c2df51c440429a22170ffae386736314c96ebf56e4302d025cf14d';

type Want = { repo: string; ref: string; predicateType: string; alg: 'sha256' | 'sha512'; digest: string; alone?: boolean };
const want = (w: Partial<Want> & Pick<Want, 'digest'>): Want => ({ repo: REPO, ref: REF, predicateType: SLSA, alg: 'sha256', ...w });

/** The six read-backs verify-release makes, each with its recorded output. */
const CASES: [string, string, Want][] = [
  ["the image's signature (cosign sign, read from GHCR)", 'image-signature-0.24.0', want({ predicateType: PREDICATES['cosign-sign'], digest: IMAGE })],
  ["the image's build provenance", 'image-provenance-0.24.0', want({ digest: IMAGE })],
  ["the server's npm provenance", 'npm-provenance-0.24.0', want({ alg: 'sha512', digest: TARBALL })],
  ["the npm SBOM's attestation (publish-npm's, alone)", 'npm-sbom-0.24.0', want({ digest: NPM_SBOM, alone: true })],
  ["the MCPB bundle's provenance, from the store", 'mcpb-0.24.0', want({ digest: MCPB })],
  ["the MCPB bundle's provenance, from the attached file", 'mcpb-attached-0.24.0', want({ digest: MCPB })],
];

/** A copy of the results with every certificate field `key` set to `value`. */
function withCertificate(results: Result[], key: string, value: string): Result[] {
  const copy: Result[] = structuredClone(results);
  for (const r of copy) r.verificationResult.signature.certificate[key] = value;
  return copy;
}

describe('the read-backs pass against the release that signed them', () => {
  for (const [what, name, w] of CASES) {
    it(what, () => {
      const results = fixture(name);
      expect(results.length).toBeGreaterThan(0);
      expect(problems(results, w)).toEqual([]);
    });
  }

  it('the npm SBOM carries two statements, and only the release-wide one for the Docker SBOM: --alone tells them apart', () => {
    expect(fixture('npm-sbom-0.24.0').map((r) => r.verificationResult.statement.subject.length).sort()).toEqual([1, 3]);
    expect(problems(fixture('docker-sbom-0.24.0'), want({ digest: DOCKER_SBOM }))).toEqual([]);
    expect(problems(fixture('docker-sbom-0.24.0'), want({ digest: DOCKER_SBOM, alone: true }))).toEqual([`no statement names sha256:${DOCKER_SBOM} alone`]);
  });
});

describe('each read-back fails for a wrong digest, a wrong workflow and a wrong tag', () => {
  for (const [what, name, w] of CASES) {
    describe(what, () => {
      it('a wrong digest: the statement is about other bytes', () => {
        const other = w.digest.replace(/^./, (c) => (c === '0' ? '1' : '0'));
        const found = problems(fixture(name), { ...w, digest: other });
        expect(found.length).toBeGreaterThan(0);
        expect(found.every((p: string) => p.includes(`names no subject with ${w.alg}:${other}`) || p.includes('alone'))).toBe(true);
      });

      it('a wrong workflow: signed by another workflow of the same repository, at the same tag', () => {
        const ci = `https://github.com/${REPO}/.github/workflows/ci.yml@${REF}`;
        const found = problems(withCertificate(fixture(name), 'subjectAlternativeName', ci), w);
        expect(found.length).toBe(fixture(name).length);
        for (const p of found) expect(p).toContain(`it was signed by ${ci}, not ${SIGNER}`);
      });

      it('a wrong tag: the read-back asks for another release than the one that signed it', () => {
        const found = problems(fixture(name), { ...w, ref: 'refs/tags/v0.23.0' });
        expect(found).toContain(`${fixture(name).length > 1 ? 'statement 1 of 2: ' : ''}it was built from ${REF}, not refs/tags/v0.23.0`);
      });
    });
  }

  it("0.23.0's image, which gh passed as 0.24.0's with the tag left open, fails on the tag", () => {
    const results = fixture('image-provenance-0.23.0-ref-unpinned');
    expect(problems(results, want({ digest: IMAGE_0_23_0, ref: 'refs/tags/v0.23.0' }))).toEqual([]);
    expect(problems(results, want({ digest: IMAGE_0_23_0 }))).toEqual([
      `it was signed by https://github.com/${REPO}/${WORKFLOW}@refs/tags/v0.23.0, not ${SIGNER}`,
      `it was built from refs/tags/v0.23.0, not ${REF}`,
    ]);
    expect(problems(results, want({ digest: IMAGE }))).toContain(`it names no subject with sha256:${IMAGE}`);
  });

  it('a statement of another kind: the signature held as provenance, and provenance held as the signature', () => {
    expect(problems(fixture('image-signature-0.24.0'), want({ digest: IMAGE }))).toEqual([`its predicate type is ${PREDICATES['cosign-sign']}, not ${SLSA}`]);
    expect(problems(fixture('image-provenance-0.24.0'), want({ digest: IMAGE, predicateType: PREDICATES['cosign-sign'] }))).toEqual([
      `its predicate type is ${SLSA}, not ${PREDICATES['cosign-sign']}`,
    ]);
  });

  it('another repository, another issuer, or no statement at all', () => {
    const w = want({ digest: IMAGE });
    const fork = withCertificate(fixture('image-provenance-0.24.0'), 'sourceRepositoryURI', 'https://github.com/someone/mcp-server');
    expect(problems(fork, w)).toEqual(['it was built in https://github.com/someone/mcp-server, not https://github.com/iris-eval/mcp-server']);
    const issuer = withCertificate(fixture('image-provenance-0.24.0'), 'issuer', 'https://example.com');
    expect(problems(issuer, w)).toEqual([`its identity was issued by https://example.com, not ${ISSUER}`]);
    expect(problems([], w)).toEqual(['gh verified no statement']);
    expect(problems(null, w)).toEqual(['gh verified no statement']);
  });

  it('every statement is held, not only the first: a second one from another tag fails', () => {
    const [publishNpm, release] = fixture('npm-sbom-0.24.0');
    const stale = withCertificate([release], 'sourceRepositoryRef', 'refs/tags/v0.23.0');
    expect(problems([publishNpm, ...stale], want({ digest: NPM_SBOM, alone: true }))).toEqual([`statement 2 of 2: it was built from refs/tags/v0.23.0, not ${REF}`]);
  });
});

describe('the command line, and the run', () => {
  const base = ['--repo', REPO, '--ref', REF];
  const image = `oci://ghcr.io/${REPO}@sha256:${IMAGE}`;

  it('gh is given every pin: the signer workflow, the tag and the predicate type', () => {
    const args = ghArgs(parseArgs([...base, '--predicate', 'cosign-sign', '--from-oci', '--subject', image]));
    expect(args).toEqual([
      'attestation', 'verify', image, '-R', REPO,
      '--signer-workflow', `${REPO}/${WORKFLOW}`,
      '--source-ref', REF,
      '--predicate-type', PREDICATES['cosign-sign'],
      '--bundle-from-oci',
      '--format', 'json',
    ]);
    const npm = ghArgs(parseArgs([...base, '--predicate', 'slsa', '--digest-alg', 'sha512', '--bundle', 'p.jsonl', '--subject', 'package.tgz']));
    expect(npm.slice(-6)).toEqual(['--bundle', 'p.jsonl', '--digest-alg', 'sha512', '--format', 'json']);
  });

  it('refuses a missing pin, a ref that is not a release tag, and a kind it does not know', () => {
    expect(() => parseArgs(['--repo', REPO, '--predicate', 'slsa', '--subject', image])).toThrow(/--ref is required/);
    expect(() => parseArgs([...base.slice(0, 2), '--ref', 'refs/heads/main', '--predicate', 'slsa', '--subject', image])).toThrow(/--ref is a release tag ref/);
    expect(() => parseArgs([...base, '--predicate', 'spdx', '--subject', image])).toThrow(/--predicate is one of slsa, cosign-sign/);
    expect(() => parseArgs([...base, '--predicate', 'slsa', '--subject', image, '--signer-workflow', 'x'])).toThrow(/unknown or incomplete argument: --signer-workflow/);
  });

  it("an image's digest comes from its reference, and a file's from its bytes", () => {
    expect(digestOf(image)).toBe(IMAGE);
    expect(() => digestOf(`oci://ghcr.io/${REPO}:v0.24.0`)).toThrow(/read by its sha256 digest/);
    const file = join(mkdtempSync(join(tmpdir(), 'readback-')), 'f.txt');
    writeFileSync(file, 'iris\n');
    // sha256sum and sha512sum of the same five bytes.
    expect(digestOf(file)).toBe('bf788bebc2bb8efbb4fc4709324f4c31a85c11b5ed7c58c71334ac392339c894');
    expect(digestOf(file, 'sha512')).toBe('c9269ba0de4b71598461b0e60f3430038e5ba49e459022694a8d404596a50934781f056526e04a7b8c7396f8a0fc511d65e2fc90ce17421033a9d04960f952a2');
  });

  it('passes on the recorded output, and fails on gh refusing or on a statement for another tag', () => {
    const run = (name: string) => (args: string[]) => {
      expect(args).toContain('--source-ref');
      return raw(name);
    };
    const ok = readBack([...base, '--predicate', 'slsa', '--subject', image], run('image-provenance-0.24.0'));
    expect(ok.ok).toBe(true);
    expect(ok.lines).toEqual([`✓ ${image}: a statement of ${SLSA}, sha256:${IMAGE.slice(0, 16)}…, signed by ${WORKFLOW} at ${REF}`]);
    const refused = readBack([...base, '--predicate', 'slsa', '--subject', image], () => {
      throw Object.assign(new Error('exit 1'), { stderr: 'Loaded digest sha256:44cc…\nError: expected SourceRepositoryRef to be refs/tags/v0.24.0, got refs/tags/v0.23.0\n' });
    });
    expect(refused).toEqual({ ok: false, lines: [`✗ ${image}: gh refused it (Error: expected SourceRepositoryRef to be refs/tags/v0.24.0, got refs/tags/v0.23.0)`] });
    const old = `oci://ghcr.io/${REPO}@sha256:${IMAGE_0_23_0}`;
    const stale = readBack([...base, '--predicate', 'slsa', '--subject', old], run('image-provenance-0.23.0-ref-unpinned'));
    expect(stale.ok).toBe(false);
    expect(stale.lines).toContain(`✗ ${old}: it was built from refs/tags/v0.23.0, not ${REF}`);
  });
});
