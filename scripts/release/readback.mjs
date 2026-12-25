#!/usr/bin/env node
/*
 * Reads back a statement the release signed, and holds it to the release:
 * signed by release.yml in this repository, built from this tag, of the kind
 * asked for, and about the digest of the thing in hand.
 *
 * `gh attestation verify` checks the signature and its transparency-log entry,
 * and is given the same three pins (the workflow, the tag, the predicate
 * type). This reads gh's JSON again, so a pin dropped from a command line, or
 * a statement about another digest, still fails here; and so the checks can
 * be held to recorded output (tests/unit/scripts/release-readback.test.ts).
 * The tag matters: with the workflow pinned and the tag left open, an older
 * release's image passes as this one's.
 *
 *   node scripts/release/readback.mjs --repo <owner/repo> --ref refs/tags/vX.Y.Z \
 *     --predicate slsa|cosign-sign --subject <file | oci://<image>@sha256:<hex>> \
 *     [--bundle <file>] [--from-oci] [--digest-alg sha512] [--alone]
 *
 * --predicate slsa         a SLSA build-provenance statement
 * --predicate cosign-sign  the signature `cosign sign` writes beside an image,
 *                          read from the registry (--from-oci)
 * --bundle                 the statement from a file instead of GitHub's
 *                          attestation store (npm's provenance, for one)
 * --digest-alg sha512      for a subject named by its sha512 (an npm tarball)
 * --alone                  one of the statements names this subject and no
 *                          other: a file that two steps attest, once alone and
 *                          once beside other files, is held to both
 */
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';

export const WORKFLOW = '.github/workflows/release.yml';
export const ISSUER = 'https://token.actions.githubusercontent.com';
export const PREDICATES = {
  slsa: 'https://slsa.dev/provenance/v1',
  'cosign-sign': 'https://sigstore.dev/cosign/sign/v1',
};

/** The digest of a subject: from an image reference, or of a file's bytes. */
export function digestOf(subject, alg = 'sha256') {
  if (subject.startsWith('oci://')) {
    const m = /@sha256:([0-9a-f]{64})$/.exec(subject);
    if (!m || alg !== 'sha256') throw new Error(`${subject}: an image is read by its sha256 digest (…@sha256:<hex>)`);
    return m[1];
  }
  return createHash(alg).update(readFileSync(subject)).digest('hex');
}

/**
 * What is wrong with gh's verified results, held to `want`: { repo, ref,
 * predicateType, alg, digest, alone }. Empty when every result is a
 * statement of that kind, about that digest, signed by release.yml in that
 * repository and built from that ref (and, with `alone`, one of them names
 * that digest and nothing else).
 */
export function problems(results, { repo, ref, predicateType, alg, digest, alone = false }) {
  if (!Array.isArray(results) || results.length === 0) return ['gh verified no statement'];
  const signer = `https://github.com/${repo}/${WORKFLOW}@${ref}`;
  const out = [];
  results.forEach((r, i) => {
    const at = results.length > 1 ? `statement ${i + 1} of ${results.length}: ` : '';
    const st = r?.verificationResult?.statement ?? {};
    const c = r?.verificationResult?.signature?.certificate ?? {};
    if (st.predicateType !== predicateType) out.push(`${at}its predicate type is ${st.predicateType}, not ${predicateType}`);
    if (!(st.subject ?? []).some((s) => s?.digest?.[alg] === digest)) out.push(`${at}it names no subject with ${alg}:${digest}`);
    if (c.issuer !== ISSUER) out.push(`${at}its identity was issued by ${c.issuer}, not ${ISSUER}`);
    if (c.sourceRepositoryURI !== `https://github.com/${repo}`) out.push(`${at}it was built in ${c.sourceRepositoryURI}, not https://github.com/${repo}`);
    if (c.subjectAlternativeName !== signer) out.push(`${at}it was signed by ${c.subjectAlternativeName}, not ${signer}`);
    if (c.sourceRepositoryRef !== ref) out.push(`${at}it was built from ${c.sourceRepositoryRef}, not ${ref}`);
  });
  const sole = (r) => {
    const subjects = r?.verificationResult?.statement?.subject ?? [];
    return subjects.length === 1 && subjects[0]?.digest?.[alg] === digest;
  };
  if (alone && !results.some(sole)) out.push(`no statement names ${alg}:${digest} alone`);
  return out;
}

/**
 * @typedef {{ repo: string, ref: string, predicate: string, subject: string, bundle?: string, fromOci: boolean, alg: string, alone: boolean }} Options
 */

/**
 * The command line for gh, with every pin.
 * @param {Options} o
 */
export function ghArgs({ repo, ref, predicate, subject, bundle, fromOci, alg }) {
  const args = ['attestation', 'verify', subject, '-R', repo, '--signer-workflow', `${repo}/${WORKFLOW}`, '--source-ref', ref, '--predicate-type', PREDICATES[predicate]];
  if (bundle) args.push('--bundle', bundle);
  if (fromOci) args.push('--bundle-from-oci');
  if (alg === 'sha512') args.push('--digest-alg', 'sha512');
  args.push('--format', 'json');
  return args;
}

/**
 * The flags, read and checked.
 * @param {string[]} argv
 * @returns {Options}
 */
export function parseArgs(argv) {
  /** @type {Record<string, any>} */
  const o = { alg: 'sha256', fromOci: false, alone: false };
  const names = { '--repo': 'repo', '--ref': 'ref', '--predicate': 'predicate', '--subject': 'subject', '--bundle': 'bundle', '--digest-alg': 'alg' };
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === '--from-oci') o.fromOci = true;
    else if (argv[i] === '--alone') o.alone = true;
    else if (argv[i] in names && i + 1 < argv.length) o[names[argv[i]]] = argv[++i];
    else throw new Error(`unknown or incomplete argument: ${argv[i]}`);
  }
  for (const k of ['repo', 'ref', 'predicate', 'subject']) if (!o[k]) throw new Error(`--${k} is required`);
  if (!(o.predicate in PREDICATES)) throw new Error(`--predicate is one of ${Object.keys(PREDICATES).join(', ')}`);
  if (!/^refs\/tags\/v/.test(o.ref)) throw new Error(`--ref is a release tag ref (refs/tags/v…), not ${o.ref}`);
  if (o.alg !== 'sha256' && o.alg !== 'sha512') throw new Error('--digest-alg is sha256 or sha512');
  return /** @type {Options} */ (o);
}

/** One read-back: gh, then the same checks on its JSON. `run` takes gh's arguments and returns its stdout. */
export function readBack(argv, run) {
  const o = parseArgs(argv);
  const want = { repo: o.repo, ref: o.ref, predicateType: PREDICATES[o.predicate], alg: o.alg, digest: digestOf(o.subject, o.alg), alone: o.alone };
  let results;
  try {
    results = JSON.parse(run(ghArgs(o)));
  } catch (e) {
    return { ok: false, lines: [`✗ ${o.subject}: gh refused it (${String(e.stderr ?? e.message).trim().split('\n').pop()})`] };
  }
  const found = problems(results, want);
  if (found.length > 0) return { ok: false, lines: found.map((p) => `✗ ${o.subject}: ${p}`) };
  const n = results.length === 1 ? 'a statement' : `${results.length} statements`;
  return { ok: true, lines: [`✓ ${o.subject}: ${n} of ${want.predicateType}, ${want.alg}:${want.digest.slice(0, 16)}…, signed by ${WORKFLOW} at ${o.ref}`] };
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? '').href) {
  try {
    const { ok, lines } = readBack(process.argv.slice(2), (args) => execFileSync('gh', args, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], maxBuffer: 64 * 1024 * 1024 }));
    process.stdout.write(`${lines.join('\n')}\n`);
    process.exit(ok ? 0 : 1);
  } catch (e) {
    process.stderr.write(`readback: ${e.message}\n`);
    process.exit(2);
  }
}
