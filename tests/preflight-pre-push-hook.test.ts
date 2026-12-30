import { spawn, spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';

/*
 * scripts/git-hooks/pre-push: a branch goes only when `npm run preflight`
 * recorded its tree. One real push shows git runs it on a push; the cases
 * run it through git's own hook runner (`git hook run`), with the lines git
 * would hand it on stdin, which starts far fewer processes than a push.
 *
 * A push or a hook run starts several processes, and on Windows each start
 * costs up to about 0.8 s idle, and a push alone took 3.5 to 4 s. Inside
 * the full suite, with every worker starting processes too, a case that ran
 * three hooks and made a commit passed 60 s in two of four runs. So the
 * cases make no commits now (a changed tree is a stamp naming another tree,
 * which the hook reads the same way): the file takes 15.6 s idle, down from
 * 20 s. The limit is website-build-scope.test.ts's, for the same reason:
 * 180 s.
 */
vi.setConfig({ testTimeout: 180_000, hookTimeout: 180_000 });

const hooks = resolve(__dirname, '..', 'scripts', 'git-hooks');
const ZERO = '0'.repeat(40);
let dir: string;
/** The commit the repository holds, and its tree: read once. */
let sha: string;
let tree: string;

const work = (): string => join(dir, 'work');
const git = (...args: string[]) => spawnSync('git', ['-c', `core.hooksPath=${hooks}`, ...args], { cwd: work(), encoding: 'utf-8' });
const stamp = (verified: string): void => writeFileSync(join(work(), '.git', 'preflight-ok'), `${JSON.stringify({ tree: verified, commit: 'x' }, null, 2)}\n`);
/** The hook, run by git as a push would run it, with these lines on stdin. */
function hook(...lines: string[]) {
  const input = join(dir, 'stdin');
  writeFileSync(input, lines.map((l) => `${l}\n`).join(''));
  return git('hook', 'run', `--to-stdin=${input}`, 'pre-push', '--', 'origin', join(dir, 'remote.git'));
}

// One repository for the file, built once rather than once a case.
beforeAll(() => {
  dir = mkdtempSync(join(tmpdir(), 'iris-pre-push-'));
  spawnSync('git', ['init', '-q', '--bare', 'remote.git'], { cwd: dir });
  spawnSync('git', ['init', '-q', '-b', 'main', 'work'], { cwd: dir });
  git('config', 'user.email', 'test@example.com');
  git('config', 'user.name', 'test');
  git('remote', 'add', 'origin', join(dir, 'remote.git'));
  writeFileSync(join(work(), 'a.txt'), 'one\n');
  git('add', 'a.txt');
  git('commit', '-q', '-m', 'one');
  sha = git('rev-parse', 'HEAD').stdout.trim();
  tree = git('rev-parse', 'HEAD^{tree}').stdout.trim();
});

afterAll(() => {
  rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
});

describe('the pre-push hook', () => {
  it('git runs it on a push, and it refuses a branch the preflight has not verified, saying what to run', () => {
    const r = git('push', 'origin', 'main');
    expect(r.status).not.toBe(0);
    expect(r.stderr).toMatch(/has not passed npm run preflight/);
    expect(spawnSync('git', ['--git-dir', join(dir, 'remote.git'), 'rev-parse', '--verify', '-q', 'refs/heads/main']).status).not.toBe(0);
  });

  it('lets a branch go at the tree the preflight recorded, and at no other', () => {
    const line = `refs/heads/main ${sha} refs/heads/main ${ZERO}`;
    stamp(tree);
    expect(hook(line).status).toBe(0);
    // The preflight verified another tree: the branch's is not the one it passed.
    stamp('f'.repeat(40));
    expect(hook(line).status).not.toBe(0);
  });

  it('does not stand in the way of deleting a branch or pushing a tag', () => {
    expect(hook(`(delete) ${ZERO} refs/heads/old ${sha}`).status).toBe(0);
    expect(hook(`refs/tags/v1 ${sha} refs/tags/v1 ${ZERO}`).status).toBe(0);
  });
});

/*
 * A release tag cannot be moved or deleted once it is pushed, and the release
 * ships only a commit whose required checks passed on main. v0.26.0 was tagged
 * before main had answered: one check failed, and the number was used up.
 */
describe('the pre-push hook, on a release tag', () => {
  type Run = { name: string; status: string; conclusion: string | null };
  const contexts = (JSON.parse(readFileSync(resolve(__dirname, '..', '.github', 'required-checks.json'), 'utf-8')) as { contexts: string[] }).contexts;
  const passed = (): Run[] => contexts.map((name) => ({ name, status: 'completed', conclusion: 'success' }));
  const but = (name: string, change: Partial<Run>): Run[] => passed().map((r) => (r.name === name ? { ...r, ...change } : r));
  let api: Server;
  let runs: Run[] = [];
  /** The commits the hook asked GitHub about. */
  let asked: string[] = [];

  beforeAll(async () => {
    api = createServer((req, res) => {
      asked.push(/\/commits\/([0-9a-f]+)\/check-runs/.exec(req.url ?? '')?.[1] ?? String(req.url));
      res.setHeader('content-type', 'application/json');
      res.end(JSON.stringify({ check_runs: runs }));
    });
    await new Promise<void>((done) => api.listen(0, '127.0.0.1', done));
  });
  afterAll(() => {
    api.close();
  });

  /** As `hook`, pushing to this remote, with GitHub's API answered from `runs`. Not spawnSync: this process is the API. */
  function pushTo(remote: string, answers: Run[], ...lines: string[]): Promise<{ status: number | null; stderr: string }> {
    runs = answers;
    asked = [];
    const input = join(dir, 'stdin');
    writeFileSync(input, lines.map((l) => `${l}\n`).join(''));
    const env = { ...process.env, GITHUB_API_URL: `http://127.0.0.1:${(api.address() as AddressInfo).port}`, GITHUB_REPOSITORY: '', GITHUB_TOKEN: '' };
    const child = spawn('git', ['-c', `core.hooksPath=${hooks}`, 'hook', 'run', `--to-stdin=${input}`, 'pre-push', '--', 'origin', remote], { cwd: work(), env });
    let stderr = '';
    child.stderr.on('data', (chunk: Buffer) => { stderr += chunk.toString(); });
    return new Promise((done, fail) => {
      child.on('error', fail);
      child.on('close', (status) => done({ status, stderr }));
    });
  }
  const IRIS = 'git@github.com:iris-eval/mcp-server.git';
  const tag = (name: string, at = sha): string => `refs/tags/${name} ${at} refs/tags/${name} ${ZERO}`;

  it('goes once every required check that runs on main has passed on its commit', async () => {
    const r = await pushTo(IRIS, passed().filter((c) => c.name !== 'CodeQL'), tag('v1.2.3'));
    expect(r.stderr).toMatch(/every required check that runs on main passed/);
    expect(r.status).toBe(0);
    expect(asked).toEqual([sha]);
  });

  it('is refused while one has failed, and while one is still running, with the check and the reason named', async () => {
    const failed = await pushTo(IRIS, but('security-exposure', { conclusion: 'failure' }), tag('v1.2.3'));
    expect(failed.status).not.toBe(0);
    expect(failed.stderr).toContain('security-exposure (failure)');
    expect(failed.stderr).toContain(`v1.2.3 is not pushed. A release tag cannot be moved, so it waits until main's required checks have passed on ${sha}.`);
    const running = await pushTo(IRIS, but('e2e', { status: 'in_progress', conclusion: null }), tag('v1.2.3'));
    expect(running.status).not.toBe(0);
    expect(running.stderr).toMatch(/still not finished on .*: e2e/);
  });

  it('is asked about for the client\'s and the launcher\'s tags too, by the commit an annotated tag names, and beside other lines', async () => {
    git('tag', '-a', 'py-v0.9.0', '-m', 'annotated', sha);
    const annotated = git('rev-parse', 'refs/tags/py-v0.9.0').stdout.trim();
    expect(annotated).not.toBe(sha);
    const r = await pushTo(IRIS, but('build', { conclusion: 'failure' }), `(delete) ${ZERO} refs/heads/old ${sha}`, tag('py-v0.9.0', annotated), tag('init-v0.3.0'));
    expect(r.status).not.toBe(0);
    expect(asked).toEqual([sha, sha]);
    expect(r.stderr).toContain('py-v0.9.0 is not pushed.');
    expect(r.stderr).toContain('init-v0.3.0 is not pushed.');
  });

  it('is not asked about on another repository, nor is a tag that is not a release\'s, nor one being deleted', async () => {
    const red = but('build', { conclusion: 'failure' });
    expect((await pushTo('git@github.com:someone/fork.git', red, tag('v1.2.3'))).status).toBe(0);
    expect((await pushTo(IRIS, red, tag('viewer-draft'), `(delete) ${ZERO} refs/tags/v1.2.3 ${sha}`)).status).toBe(0);
    expect(asked).toEqual([]);
  });
});
