#!/usr/bin/env node
/*
 * verify-release — F1–F6 from outside, the local form of the release
 * workflow's `verify-release` job.
 *
 * The job in .github/workflows/release.yml is the gate; this script is the
 * instrument the release record quotes, so the record stops replicating
 * the job's steps by hand. It reads every external surface a release is
 * supposed to move and compares each with the version:
 *
 *   F1 npm       the dist-tag (`latest`, or `next` for a pre-release) resolves to it
 *   F2 GHCR      the `v<version>` tag and (production) `:latest` resolve, and to one digest
 *   F3 release   the GitHub release is published, typed right, carries the four SBOM
 *                assets, the MCPB bundle and its signature, the build provenance
 *                (iris-eval.intoto.jsonl), and the CHANGELOG section
 *                (signature verification stays the job's: it needs cosign)
 *   F4 registry  the Official MCP Registry's `latest` is this version, isLatest true, and
 *                its MCPB entry names this release's bundle with that file's hash
 *   F5 site      iris-eval.com/.well-known/mcp.json says the version, and /llms.txt,
 *                /proof, /capabilities name it; and every count the site prints of
 *                rules and tools, and the tools its manifest lists, are this
 *                version's, read from the truth file at its tag (the site deploys
 *                from main, so between releases it can describe what nobody can
 *                install yet)
 *   F6 install   `npx -y <package>@<version> --self-test` passes in an empty directory
 *                with a scratch home
 *   F7 demo      the README's first command, `npx -y <package>@<version> --demo`, in an
 *                empty directory with a scratch home: the dashboard answers as the demo at
 *                this version, its Failures query returns failures, and (on Linux) the
 *                first run opens the dashboard's address
 *
 * Usage:
 *   node scripts/verify-release.mjs                # the version in package.json
 *   node scripts/verify-release.mjs --version 0.13.0
 *   node scripts/verify-release.mjs --skip-install # F1–F5 only (no F6, no F7)
 *   node scripts/verify-release.mjs --latest       # the version npm's `latest` names
 *                                                  # (release-surfaces.yml, daily)
 *
 * Every row prints ✓ or ✗ with what it read; the exit code is 1 if any row
 * is ✗. Nothing here writes anywhere but a temp directory for F6 and F7.
 */
import { readFile } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { resolve, dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawn, spawnSync } from 'node:child_process';
import { createServer } from 'node:net';
import { once } from 'node:events';

const here = dirname(fileURLToPath(import.meta.url));
const root = resolve(here, '..');

const args = process.argv.slice(2);
const flag = (name) => {
  const i = args.indexOf(name);
  return i >= 0 ? args[i + 1] : undefined;
};
const skipInstall = args.includes('--skip-install');

const pkg = JSON.parse(await readFile(resolve(root, 'package.json'), 'utf-8'));
const serverJson = JSON.parse(await readFile(resolve(root, 'server.json'), 'utf-8'));
const claims = JSON.parse(await readFile(resolve(root, '.claims.json'), 'utf-8'));

// --latest reads the version from npm, for the daily run between releases: there the
// question is whether every surface still agrees with what `npm install` gets today.
const version = args.includes('--latest')
  ? (await getJson(`https://registry.npmjs.org/-/package/${encodeURIComponent(pkg.name)}/dist-tags`)).latest
  : (flag('--version') ?? pkg.version);
// The version goes into command lines below (`npx <package>@<version>`), and on
// Windows those run through a shell. Only a version string goes on: digits and
// dots, with an optional pre-release tag of letters, digits, dots and hyphens.
if (typeof version !== 'string' || !/^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/.test(version)) {
  throw new Error(`not a version: ${JSON.stringify(version)}`);
}
const prerelease = !/^\d+\.\d+\.\d+$/.test(version);
const distTag = prerelease ? 'next' : 'latest';
const npmPackage = pkg.name; // @iris-eval/mcp-server
const repo = claims.brand.publicRepoUrl.replace(/^https:\/\/github\.com\//, ''); // iris-eval/mcp-server
const site = claims.brand.websiteUrl;

/*
 * Windows resolves `gh` and `npx` to .cmd shims, which need a shell; the
 * command is joined into one string there so the shell sees exactly one
 * line (passing an args array with shell:true is deprecated). Elsewhere the
 * args array goes straight to the executable.
 */
function run(cmd, args, opts) {
  return process.platform === 'win32'
    ? spawnSync([cmd, ...args].join(' '), { ...opts, shell: true })
    : spawnSync(cmd, args, opts);
}

const rows = [];
function row(id, ok, detail) {
  rows.push({ id, ok, detail });
  console.log(`${ok ? '✓' : '✗'} ${id} — ${detail}`);
}

async function getJson(url, init) {
  const res = await fetch(url, init);
  if (!res.ok) throw new Error(`${url} → HTTP ${res.status}`);
  return res.json();
}

// F1 — npm
try {
  const tags = await getJson(`https://registry.npmjs.org/-/package/${encodeURIComponent(npmPackage)}/dist-tags`);
  row('F1 npm', tags[distTag] === version, `dist-tag ${distTag} = ${tags[distTag] ?? '?'} (want ${version})`);
} catch (err) {
  row('F1 npm', false, `could not read dist-tags: ${err.message}`);
}

// F2 — GHCR: anonymous pull token, HEAD on each manifest
try {
  const { token } = await getJson(`https://ghcr.io/token?scope=repository:${repo}:pull`);
  const digestOf = async (ref) => {
    const res = await fetch(`https://ghcr.io/v2/${repo}/manifests/${ref}`, {
      method: 'HEAD',
      headers: {
        Authorization: `Bearer ${token}`,
        Accept: 'application/vnd.oci.image.index.v1+json, application/vnd.docker.distribution.manifest.list.v2+json',
      },
    });
    return res.ok ? res.headers.get('docker-content-digest') : null;
  };
  const tagged = await digestOf(`v${version}`);
  const latest = prerelease ? null : await digestOf('latest');
  const ok = Boolean(tagged) && (prerelease || latest === tagged);
  row('F2 GHCR', ok, `ghcr.io/${repo}:v${version} = ${tagged ?? 'missing'}${prerelease ? '' : `; :latest = ${latest ?? 'missing'}`}`);
} catch (err) {
  row('F2 GHCR', false, `could not read the registry: ${err.message}`);
}

// F3 — the GitHub release (gh reads it; the SBOM signatures stay the workflow's row)
{
  const gh = run('gh', ['release', 'view', `v${version}`, '-R', repo, '--json', 'isDraft,isPrerelease,assets,body'], { encoding: 'utf-8' });
  if (gh.status !== 0) {
    row('F3 release', false, `gh release view failed: ${(gh.stderr || gh.stdout || '').trim().slice(0, 200)}`);
  } else {
    const rel = JSON.parse(gh.stdout);
    const names = new Set((rel.assets ?? []).map((a) => a.name));
    const wanted = ['iris-npm-sbom.spdx.json', 'iris-npm-sbom.spdx.json.sigstore.json', 'iris-docker-sbom.spdx.json', 'iris-docker-sbom.spdx.json.sigstore.json', 'iris-eval.mcpb', 'iris-eval.mcpb.sigstore.json', 'iris-eval.intoto.jsonl'];
    const missing = wanted.filter((n) => !names.has(n));
    const notes = prerelease || String(rel.body ?? '').includes(`[${version}]`);
    const ok = rel.isDraft === false && rel.isPrerelease === prerelease && missing.length === 0 && notes;
    row('F3 release', ok, `draft=${rel.isDraft} prerelease=${rel.isPrerelease} assets missing=[${missing.join(', ')}] changelog section=${notes}`);
  }
}

// F4 — the Official MCP Registry
try {
  const encoded = encodeURIComponent(serverJson.name);
  const body = await getJson(`https://registry.modelcontextprotocol.io/v0.1/servers/${encoded}/versions/latest`);
  const got = body?.server?.version;
  const isLatest = body?._meta?.['io.modelcontextprotocol.registry/official']?.isLatest;
  row('F4 registry', got === version && isLatest === true, `${serverJson.name} latest = ${got ?? '?'} isLatest=${isLatest ?? '?'}`);
  // The MCPB entry: this release's bundle, with the hash of the file the release page serves.
  const entry = (body?.server?.packages ?? []).find((p) => p.registryType === 'mcpb');
  const url = `https://github.com/${repo}/releases/download/v${version}/iris-eval.mcpb`;
  const res = await fetch(url);
  const served = res.ok ? createHash('sha256').update(Buffer.from(await res.arrayBuffer())).digest('hex') : null;
  row('F4 registry MCPB', entry?.identifier === url && Boolean(served) && entry?.fileSha256 === served, `identifier ${entry?.identifier ?? 'missing'}; fileSha256 ${entry?.fileSha256 ?? 'missing'}; served ${served ?? `HTTP ${res.status}`}`);
} catch (err) {
  row('F4 registry', false, `could not read the registry: ${err.message}`);
}

// F5 — the live site
let manifest = null;
try {
  manifest = await getJson(`${site}/.well-known/mcp.json?rel=${version}`);
  const pages = [];
  for (const path of ['llms.txt', 'proof', 'capabilities']) {
    const res = await fetch(`${site}/${path}?rel=${version}`);
    const text = res.ok ? await res.text() : '';
    pages.push([path, text.includes(version)]);
  }
  const ok = manifest.version === version && pages.every(([, hit]) => hit);
  row('F5 site', ok, `.well-known/mcp.json = ${manifest.version}; ${pages.map(([p, hit]) => `/${p} ${hit ? 'names' : 'does not name'} ${version}`).join(', ')}`);
} catch (err) {
  row('F5 site', false, `could not read the site: ${err.message}`);
}

// F5 counts — what the site counts is what this version installs. In November 2026 the
// home page and /pricing said 28 rules while the installed 0.21.0 had 26: the site had
// deployed main. The truth file at the version's tag is the released count; every count
// the pages print must equal it, and each of the two must be printed at least once, so a
// rewording that stops printing it fails here instead of passing unread.
try {
  const released = await getJson(`https://raw.githubusercontent.com/${repo}/v${version}/.claims.json`);
  const counts = [
    ['built-in rules', /(\d[\d,]*) built-in (?:eval )?rules/g, released.evalRules.builtInCount],
    ['MCP tools', /(\d[\d,]*) MCP tools/g, released.mcpTools.count],
  ];
  const text = [];
  for (const path of ['', 'llms.txt', 'pricing']) {
    const res = await fetch(`${site}/${path}?rel=${version}`);
    text.push(res.ok ? await res.text() : '');
  }
  const all = text.join('\n');
  const read = counts.map(([name, re, want]) => {
    const seen = [...all.matchAll(re)].map((m) => Number(m[1].replace(/,/g, '')));
    return { name, want, seen, ok: seen.length > 0 && seen.every((n) => n === want) };
  });
  const listed = (manifest?.tools ?? []).map((t) => t.name).sort();
  const shipped = [...released.mcpTools.names].sort();
  const toolsOk = listed.length > 0 && listed.join(',') === shipped.join(',');
  const ok = read.every((r) => r.ok) && toolsOk;
  const said = read.map((r) => `${r.name} printed [${[...new Set(r.seen)].join(', ') || 'nowhere'}] (v${version}: ${r.want})`);
  const extra = listed.filter((n) => !shipped.includes(n));
  const gone = shipped.filter((n) => !listed.includes(n));
  said.push(`manifest tools ${toolsOk ? `= v${version}'s ${shipped.length}` : `differ (not in v${version}: [${extra.join(', ')}]; missing: [${gone.join(', ')}])`}`);
  row('F5 site counts', ok, said.join('; '));
} catch (err) {
  row('F5 site counts', false, `could not read the counts: ${err.message}`);
}

// F6 — a fresh install passes its own self-test
if (skipInstall) {
  row('F6 install', true, 'skipped (--skip-install)');
} else {
  const dir = mkdtempSync(join(tmpdir(), 'iris-verify-release-'));
  const home = join(dir, 'home');
  try {
    const r = run('npx', ['-y', `${npmPackage}@${version}`, '--self-test'], {
      cwd: dir,
      encoding: 'utf-8',
      // Both set: an IRIS_DB_PATH inherited from the caller would point the self-test at their real database.
      env: { ...process.env, IRIS_HOME: home, IRIS_DB_PATH: join(home, 'iris.db'), IRIS_NO_AUTO_LAUNCH: '1' },
      timeout: 240_000,
    });
    const out = `${r.stdout ?? ''}${r.stderr ?? ''}`;
    const pass = r.status === 0 && /PASS — this install works/.test(out);
    const versionLine = out.match(/self-test v(\S+)/)?.[1];
    row('F6 install', pass && versionLine === version, `npx ${npmPackage}@${version} --self-test → exit ${r.status}, self-test v${versionLine ?? '?'}`);
  } finally {
    rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
  }
}

// F7 — the README's first command serves a failure
if (skipInstall) {
  row('F7 demo', true, 'skipped (--skip-install)');
} else {
  const [ok, detail] = await demoRow(version);
  row('F7 demo', ok, detail);
}

/*
 * `npx <package>@<version> --demo` is the first command the README gives, so
 * the release is read through it as a newcomer meets it: an empty directory,
 * a scratch Iris home (the demo keeps its database and its first-run
 * preferences there), a port nothing else holds. It passes when the dashboard
 * answers as the demo at this version and the Failures page's own query
 * returns failures. On Linux a stand-in xdg-open on PATH records what the
 * first run opens, with CI unset, since CI=true turns the opener off
 * (src/preferences.ts). Elsewhere the opener would open this machine's own
 * browser, so it is off and the row says so. The version comes in as an
 * argument, from below the check that only a version string goes on.
 */
async function demoRow(version) {
  const dir = mkdtempSync(join(tmpdir(), 'iris-verify-demo-'));
  const home = join(dir, 'home');
  const opened = join(dir, 'opened.txt');
  const linux = process.platform === 'linux';
  const env = { ...process.env, IRIS_HOME: home };
  // Inherited, these would point the demo at the caller's database or port.
  delete env.IRIS_DB_PATH;
  delete env.IRIS_DASHBOARD_PORT;
  delete env.CI;
  if (linux) {
    const bin = join(dir, 'bin');
    mkdirSync(bin);
    writeFileSync(join(bin, 'xdg-open'), `#!/bin/sh\nprintf '%s\\n' "$1" >> "${opened}"\n`, { mode: 0o755 });
    env.PATH = `${bin}:${env.PATH}`;
  } else {
    env.IRIS_NO_AUTO_LAUNCH = '1';
  }
  const port = await freePort();
  const base = `http://localhost:${port}`;
  const argv = ['-y', `${npmPackage}@${version}`, '--demo', '--dashboard-port', String(port)];
  const child =
    process.platform === 'win32'
      ? spawn(['npx', ...argv].join(' '), { cwd: dir, env, shell: true, stdio: ['ignore', 'pipe', 'pipe'] })
      : spawn('npx', argv, { cwd: dir, env, detached: true, stdio: ['ignore', 'pipe', 'pipe'] });
  let said = '';
  child.stdout.on('data', (d) => (said += d));
  child.stderr.on('data', (d) => (said += d));
  const exited = new Promise((done) => child.once('exit', (code) => done(code)));
  let ended = null;
  exited.then((code) => (ended = code));
  try {
    const health = await poll(async () => {
      const res = await fetch(`${base}/api/v1/health`);
      return res.ok ? res.json() : null;
    }, 240_000, () => ended !== null);
    if (!health) {
      const last = said.trim().split('\n').pop() ?? '';
      return [false, ended !== null ? `npx … --demo exited ${ended} before it answered: ${last}` : `nothing answered on ${base}/api/v1/health within 240 s`];
    }
    const listed = await getJson(`${base}/api/v1/failures`);
    const failures = Array.isArray(listed?.failures) ? listed.failures.length : 0;
    let opener = 'the opener is off here (it would open this machine\'s browser)';
    let openerOk = true;
    if (linux) {
      const first = await poll(async () => (existsSync(opened) ? readFileSync(opened, 'utf-8').split('\n')[0].trim() || null : null), 10_000);
      openerOk = first === base;
      opener = first ? `the first run opened ${first}` : 'the first run opened nothing';
    }
    const ok = health.mode === 'demo' && health.version === version && failures > 0 && openerOk;
    return [ok, `npx ${npmPackage}@${version} --demo → health mode ${health.mode}, v${health.version}; /api/v1/failures lists ${failures}; ${opener}`];
  } catch (err) {
    return [false, `could not read the demo on ${base}: ${err.message}`];
  } finally {
    stopTree(child);
    await Promise.race([exited, new Promise((done) => setTimeout(done, 10_000))]);
    rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 300 });
  }
}

/**
 * A free port from below the range that the system takes the ports of outgoing
 * connections from, so that none of those has it by the time that the server
 * binds it. (tests/helpers/free-port.ts says more.)
 */
async function freePort() {
  for (;;) {
    const port = 20_000 + Math.floor(Math.random() * 12_000);
    const s = createServer().listen(port, '127.0.0.1');
    const isFree = await once(s, 'listening').then(() => true, () => false);
    if (!isFree) continue;
    await new Promise((done) => s.close(done));
    return port;
  }
}

/** `read()` until it gives a value, the time runs out, or `gaveUp()` says stop. Errors while it starts count as not yet. */
async function poll(read, ms, gaveUp = () => false) {
  const until = Date.now() + ms;
  while (Date.now() < until && !gaveUp()) {
    try {
      const got = await read();
      if (got) return got;
    } catch {
      // not listening yet
    }
    await new Promise((done) => setTimeout(done, 1_000));
  }
  return null;
}

/** npx starts the server as a child of its own: end the whole tree. */
function stopTree(child) {
  if (child.exitCode !== null) return;
  if (process.platform === 'win32') {
    spawnSync('taskkill', ['/pid', String(child.pid), '/T', '/F'], { stdio: 'ignore' });
  } else {
    try {
      process.kill(-child.pid, 'SIGTERM');
    } catch {
      child.kill('SIGTERM');
    }
  }
}

const failed = rows.filter((r) => !r.ok);
console.log(failed.length === 0 ? `\nAll ${rows.length} rows agree with ${version}.` : `\n${failed.length} of ${rows.length} rows disagree with ${version}.`);
process.exit(failed.length === 0 ? 0 : 1);
