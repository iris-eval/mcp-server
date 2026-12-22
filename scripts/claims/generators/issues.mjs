// Maintenance generator — MEASURED fix latency, from the public GitHub
// issues API and the repository's own release tags.
//
// Why this exists: the security page stated configured limits and no
// measured figure of any kind, so a stranger had no way to tell an
// abandoned repo from a maintained one. This block gives the page a dated,
// honest "how fast things get closed": issues closed in the last
// WINDOW_DAYS days (n), the median and 75th-percentile open-to-close time
// in hours, and how many issues are open right now. Pull requests are
// excluded (the /issues endpoint returns both).
//
// Time to a released fix (added 2026-12-21). Closing an issue stops its
// clock when the fix merges, which is before anyone can install it. The
// second set of figures stops the clock at the earliest release that holds
// the fix: for each issue labelled BUG_LABEL closed in the same window, the
// merge commit of each merged pull request GitHub lists as closing it
// (GraphQL `closedByPullRequestsReferences`), then the earliest tag named
// v* with no hyphen (pre-releases carry one) that contains that commit,
// read with git from this checkout, then that tag's date minus the issue's
// created_at, in days. Every bug in the window lands in exactly one count:
// fixed and released (the n behind the percentiles), fixed and in no
// release yet, no linked fix, or not looked up (when sampling without a
// token).
//   - GraphQL needs a token. With GITHUB_TOKEN set, every bug in the
//     window is read. Without one, the closing commit is read from each
//     issue's closed event over REST instead, for at most
//     MAX_UNAUTHENTICATED_LOOKUPS of the most recently closed bugs (the
//     unauthenticated limit is 60 calls an hour); `bugsSampled` and
//     `releasedFixMethod` say so.
//   - The tags come from the checkout, so fetch them beforehand
//     (`git fetch origin --tags`). A fix commit this checkout does not have
//     fails the live sample rather than counting as unreleased.
//
// Determinism contract — read this before changing the refresh rule:
//
//   The truthbase gate (`generate.mjs --check`) regenerates every field and
//   fails the build when the result differs from the committed file. A
//   generator that hit the network on every run would move these numbers
//   on any day an issue closed, and an unrelated PR would go red for a
//   reason nothing in it could fix. So:
//
//   - By default (and ALWAYS under --check) this generator returns the
//     block already committed in .claims.json, verbatim. No network, and
//     no git.
//   - `node scripts/claims/generate.mjs --live` (or IRIS_CLAIMS_LIVE=1)
//     fetches a fresh sample. `source: "live"` and `sampledAt` record that
//     the numbers came from the API at that moment.
//   - If a refresh was asked for and the API is unreachable, the committed
//     block is returned with `source: "cached"` so the surface can say the
//     sample is the last one that succeeded, and the error is printed.
//
//   The page renders `sampledAt`, so a stale sample reads as stale rather
//   than as current. This generator warns when the committed sample is
//   older than STALE_AFTER_DAYS.

import { readFile } from 'node:fs/promises';
import { execFileSync } from 'node:child_process';
import { resolve, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));
const root = resolve(here, '..', '..', '..');
const CLAIMS_PATH = resolve(root, '.claims.json');

export const REPO = 'iris-eval/mcp-server';
export const WINDOW_DAYS = 90;
export const STALE_AFTER_DAYS = 45;
export const BUG_LABEL = 'bug';
export const MAX_UNAUTHENTICATED_LOOKUPS = 40;
const API = `https://api.github.com/repos/${REPO}/issues`;
const GRAPHQL = 'https://api.github.com/graphql';
const MAX_PAGES = 20; // hard stop; three pages covers this repo today
const MAX_LINKED_PULL_REQUESTS = 20;
export const METHOD =
  `GitHub REST /repos/${REPO}/issues; pull requests excluded; ` +
  `hours = closed_at minus created_at; median and p75 by linear interpolation between ` +
  `order statistics; window = issues whose closed_at falls in the last ${WINDOW_DAYS} days.`;

const RELEASED_FIX_CLOCK =
  `Days run from the issue's created_at to the date of the earliest tag named v* with no hyphen (so no ` +
  `pre-release) that contains the fix, read with git from the repository's tags; median and p75 by the same ` +
  `interpolation. A fix in no such tag yet is counted as not released.`;

export const RELEASED_FIX_METHOD_GRAPHQL =
  `Issues labelled "${BUG_LABEL}" whose closed_at falls in the same ${WINDOW_DAYS} days, from GitHub GraphQL search. ` +
  `The fix is the merge commit of each merged pull request in ${REPO} that GitHub lists as closing the issue ` +
  `(closedByPullRequestsReferences); with more than one, the clock stops when the last of them is in a release. ` +
  `An issue with no merged closing pull request is counted as having no linked fix. ${RELEASED_FIX_CLOCK}`;

export function releasedFixMethodSampled(sampled, closed) {
  return (
    `Sampled: no API token was set, so the closing pull requests (GraphQL, which needs a token) were not read. ` +
    `For the ${sampled} most recently closed of the ${closed} issues labelled "${BUG_LABEL}" whose closed_at falls in ` +
    `the same ${WINDOW_DAYS} days, the fix is the commit on the issue's closed event (REST /issues/{number}/events), ` +
    `which can be a pushed commit as well as a pull request's merge commit; an issue closed with no commit is ` +
    `counted as having no linked fix. ${RELEASED_FIX_CLOCK}`
  );
}

/** Linear-interpolated percentile (R-7 / NumPy default) of a sorted array. */
export function percentile(sortedAsc, p) {
  if (sortedAsc.length === 0) return null;
  const idx = (sortedAsc.length - 1) * p;
  const lo = Math.floor(idx);
  const hi = Math.ceil(idx);
  return sortedAsc[lo] + (sortedAsc[hi] - sortedAsc[lo]) * (idx - lo);
}

const round1 = v => (v === null ? null : Math.round(v * 10) / 10);

const closedInWindow = (closedAt, nowMs, windowDays) =>
  Boolean(closedAt) && Date.parse(closedAt) >= nowMs - windowDays * 86_400_000 && Date.parse(closedAt) <= nowMs;

/**
 * Pure computation over raw API items. `closedItems` may contain pull
 * requests and issues closed outside the window (the API's `since` filter
 * is on updated_at, a superset); both are filtered here.
 */
export function computeMaintenance(closedItems, openItems, { now, windowDays = WINDOW_DAYS }) {
  const nowMs = now.getTime();
  const isIssue = i => !i.pull_request;
  const closed = closedItems.filter(isIssue).filter(i => closedInWindow(i.closed_at, nowMs, windowDays));
  const hours = closed
    .map(i => (Date.parse(i.closed_at) - Date.parse(i.created_at)) / 36e5)
    .sort((a, b) => a - b);
  const open = openItems.filter(isIssue);
  return {
    repo: REPO,
    windowDays,
    sampledAt: now.toISOString(),
    issues: {
      closedInWindow: closed.length,
      closedAsCompleted: closed.filter(i => i.state_reason !== 'not_planned').length,
      closedAsNotPlanned: closed.filter(i => i.state_reason === 'not_planned').length,
      medianHoursToClose: round1(percentile(hours, 0.5)),
      p75HoursToClose: round1(percentile(hours, 0.75)),
      openNow: open.length,
    },
    method: METHOD,
  };
}

/** A tag that marks a release a user can install: named v*, with no hyphen (a pre-release has one). */
export function isReleaseTag(name) {
  return name.startsWith('v') && !name.includes('-');
}

/**
 * Pure computation of the released-fix figures.
 *
 *   bugs            [{ number, createdAt, closedAt, fixCommits }] for bug-labelled
 *                   issues; fixCommits is the list of commits that fixed the issue
 *                   ([] when no fix is linked) or null when it was not looked up.
 *   tags            [{ name, date }] for the repository's tags.
 *   tagsContaining  { [commit]: [tag names] } with an entry for every fix commit.
 *
 * Issues closed outside the window are filtered here; every one inside it
 * lands in exactly one count, so the counts add up to bugsClosedInWindow.
 */
export function computeReleasedFix(bugs, { tags, tagsContaining, now, windowDays = WINDOW_DAYS }) {
  const nowMs = now.getTime();
  const tagDate = new Map(tags.map(t => [t.name, Date.parse(t.date)]));
  const releasedAt = commit => {
    const names = tagsContaining[commit];
    if (!Array.isArray(names)) throw new Error(`released-fix: no tag lookup for commit ${commit}`);
    const dates = names.filter(isReleaseTag).map(name => {
      const ms = tagDate.get(name);
      if (!Number.isFinite(ms)) throw new Error(`released-fix: tag ${name} contains ${commit} but has no date`);
      return ms;
    });
    return dates.length === 0 ? null : Math.min(...dates);
  };

  const inWindow = bugs.filter(b => closedInWindow(b.closedAt, nowMs, windowDays));
  const sampled = inWindow.filter(b => Array.isArray(b.fixCommits));
  let noLinkedFix = 0;
  let notReleased = 0;
  const days = [];
  for (const bug of sampled) {
    if (bug.fixCommits.length === 0) {
      noLinkedFix++;
      continue;
    }
    const releases = bug.fixCommits.map(releasedAt);
    if (releases.some(r => r === null)) {
      notReleased++;
      continue;
    }
    days.push((Math.max(...releases) - Date.parse(bug.createdAt)) / 86_400_000);
  }
  days.sort((a, b) => a - b);
  return {
    bugsClosedInWindow: inWindow.length,
    bugsSampled: sampled.length,
    bugsFixedAndReleased: days.length,
    bugsFixedNotReleased: notReleased,
    bugsWithNoLinkedFix: noLinkedFix,
    medianDaysToReleasedFix: round1(percentile(days, 0.5)),
    p75DaysToReleasedFix: round1(percentile(days, 0.75)),
  };
}

function nextLink(linkHeader) {
  if (!linkHeader) return null;
  const m = linkHeader.match(/<([^>]+)>;\s*rel="next"/);
  return m ? m[1] : null;
}

function apiHeaders(token) {
  const headers = {
    Accept: 'application/vnd.github+json',
    'User-Agent': 'iris-claims-generator (https://github.com/iris-eval/mcp-server)',
    'X-GitHub-Api-Version': '2022-11-28',
  };
  if (token) headers.Authorization = `Bearer ${token}`;
  return headers;
}

async function fetchAll(url, fetchImpl, token) {
  const headers = apiHeaders(token);
  const items = [];
  let next = url;
  for (let page = 0; next && page < MAX_PAGES; page++) {
    const res = await fetchImpl(next, { headers });
    if (!res.ok) throw new Error(`GitHub API ${res.status} for ${next}`);
    const body = await res.json();
    if (!Array.isArray(body)) throw new Error(`GitHub API returned a non-array for ${next}`);
    items.push(...body);
    next = nextLink(res.headers.get('link'));
  }
  if (next) throw new Error(`GitHub API pagination exceeded ${MAX_PAGES} pages for ${url}`);
  return items;
}

const BUGS_QUERY = `query($q: String!, $after: String) {
  search(query: $q, type: ISSUE, first: 100, after: $after) {
    issueCount
    pageInfo { hasNextPage endCursor }
    nodes {
      ... on Issue {
        number
        createdAt
        closedAt
        closedByPullRequestsReferences(first: ${MAX_LINKED_PULL_REQUESTS}) {
          totalCount
          nodes { merged mergeCommit { oid } repository { nameWithOwner } }
        }
      }
    }
  }
}`;

/** Every bug-labelled issue closed since `since`, with its closing pull requests' merge commits. */
async function bugsFromGraphql(since, fetchImpl, token) {
  const q = `repo:${REPO} is:issue label:${BUG_LABEL} closed:>=${since.toISOString().slice(0, 10)}`;
  const bugs = [];
  let after = null;
  for (let page = 0; page < MAX_PAGES; page++) {
    const res = await fetchImpl(GRAPHQL, {
      method: 'POST',
      headers: { ...apiHeaders(token), 'Content-Type': 'application/json' },
      body: JSON.stringify({ query: BUGS_QUERY, variables: { q, after } }),
    });
    if (!res.ok) throw new Error(`GitHub GraphQL ${res.status}`);
    const body = await res.json();
    if (body.errors?.length) throw new Error(`GitHub GraphQL: ${body.errors.map(e => e.message).join('; ')}`);
    const search = body.data?.search;
    if (!search) throw new Error('GitHub GraphQL returned no search result');
    if (search.issueCount > 1000) throw new Error(`GitHub GraphQL search found ${search.issueCount} issues, past its 1,000-result cap`);
    for (const node of search.nodes) {
      const refs = node.closedByPullRequestsReferences;
      if (refs.totalCount > refs.nodes.length) {
        throw new Error(`issue #${node.number} lists ${refs.totalCount} closing pull requests; ${refs.nodes.length} were read`);
      }
      const fixCommits = refs.nodes
        .filter(pr => pr.merged && pr.mergeCommit && pr.repository?.nameWithOwner === REPO)
        .map(pr => pr.mergeCommit.oid);
      bugs.push({ number: node.number, createdAt: node.createdAt, closedAt: node.closedAt, fixCommits: [...new Set(fixCommits)] });
    }
    if (!search.pageInfo.hasNextPage) return bugs;
    after = search.pageInfo.endCursor;
  }
  throw new Error(`GitHub GraphQL pagination exceeded ${MAX_PAGES} pages`);
}

/**
 * No token: the bug-labelled issues come from the REST sample already taken;
 * the closing commit of the most recently closed ones comes from each one's
 * closed event. The rest keep fixCommits: null and are counted as not sampled.
 */
async function bugsFromRestSample(closedItems, { now, fetchImpl }) {
  const nowMs = now.getTime();
  const isBug = i => !i.pull_request && (i.labels ?? []).some(l => (typeof l === 'string' ? l : l?.name) === BUG_LABEL);
  const inWindow = closedItems
    .filter(i => isBug(i) && closedInWindow(i.closed_at, nowMs, WINDOW_DAYS))
    .sort((a, b) => Date.parse(b.closed_at) - Date.parse(a.closed_at));
  const bugs = [];
  for (const [index, issue] of inWindow.entries()) {
    let fixCommits = null;
    if (index < MAX_UNAUTHENTICATED_LOOKUPS) {
      const events = await fetchAll(`${API}/${issue.number}/events?per_page=100`, fetchImpl, null);
      const closed = events.filter(e => e.event === 'closed').at(-1);
      const fromThisRepo = closed?.commit_id && (!closed.commit_url || closed.commit_url.includes(`/repos/${REPO}/`));
      fixCommits = fromThisRepo ? [closed.commit_id] : [];
    }
    bugs.push({ number: issue.number, createdAt: issue.created_at, closedAt: issue.closed_at, fixCommits });
  }
  const sampled = Math.min(inWindow.length, MAX_UNAUTHENTICATED_LOOKUPS);
  return { bugs, method: releasedFixMethodSampled(sampled, inWindow.length) };
}

function runGit(args) {
  return execFileSync('git', args, { cwd: root, encoding: 'utf-8', stdio: ['ignore', 'pipe', 'pipe'] });
}

/** The repository's v* tags with their dates, and which of them contain each fix commit. */
export function readTags(commits, git = runGit) {
  const tags = git(['for-each-ref', '--format=%(refname:strip=2)\t%(creatordate:iso-strict)', 'refs/tags/v*'])
    .split('\n')
    .filter(Boolean)
    .map(line => {
      const [name, date] = line.split('\t');
      return { name, date };
    });
  const tagsContaining = {};
  for (const commit of commits) {
    try {
      git(['cat-file', '-e', `${commit}^{commit}`]);
    } catch {
      throw new Error(`fix commit ${commit} is not in this checkout; run \`git fetch origin --tags\` and sample again`);
    }
    tagsContaining[commit] = git(['tag', '--list', 'v*', '--contains', commit]).split('\n').map(s => s.trim()).filter(Boolean);
  }
  return { tags, tagsContaining };
}

/** Live sample. Exported so the test can drive it with a fake fetch and a fake git. */
export async function sampleLive({ now = new Date(), fetchImpl = globalThis.fetch, env = process.env, git = runGit } = {}) {
  const token = env.GITHUB_TOKEN || null;
  const since = new Date(now.getTime() - WINDOW_DAYS * 86_400_000);
  const closedItems = await fetchAll(
    `${API}?state=closed&since=${encodeURIComponent(since.toISOString())}&per_page=100`,
    fetchImpl,
    token,
  );
  const openItems = await fetchAll(`${API}?state=open&per_page=100`, fetchImpl, token);
  const base = computeMaintenance(closedItems, openItems, { now });

  const { bugs, method } = token
    ? { bugs: await bugsFromGraphql(since, fetchImpl, token), method: RELEASED_FIX_METHOD_GRAPHQL }
    : await bugsFromRestSample(closedItems, { now, fetchImpl });
  const commits = [...new Set(bugs.flatMap(b => b.fixCommits ?? []))];
  const { tags, tagsContaining } = commits.length > 0 ? readTags(commits, git) : { tags: [], tagsContaining: {} };
  const releasedFix = computeReleasedFix(bugs, { tags, tagsContaining, now });

  return {
    ...base,
    issues: { ...base.issues, ...releasedFix },
    releasedFixMethod: method,
    source: 'live',
  };
}

async function readCached(claimsPath) {
  try {
    const claims = JSON.parse(await readFile(claimsPath, 'utf-8'));
    return claims.maintenance ?? null;
  } catch {
    return null;
  }
}

export function wantsLive(argv = process.argv, env = process.env) {
  const args = new Set(argv.slice(2));
  if (args.has('--check')) return false;
  return args.has('--live') || env.IRIS_CLAIMS_LIVE === '1';
}

export async function generate({
  argv = process.argv,
  env = process.env,
  fetchImpl = globalThis.fetch,
  now = new Date(),
  claimsPath = CLAIMS_PATH,
  warn = msg => console.warn(msg),
  git = runGit,
} = {}) {
  const cached = await readCached(claimsPath);
  if (!wantsLive(argv, env)) {
    if (!cached) {
      throw new Error(
        'Maintenance generator: no `maintenance` block in .claims.json and no refresh requested. ' +
          'Run `node scripts/claims/generate.mjs --live` once while online.',
      );
    }
    warnIfStale(cached, now, warn);
    return cached;
  }
  try {
    return await sampleLive({ now, fetchImpl, env, git });
  } catch (err) {
    if (!cached) {
      throw new Error(`Maintenance generator: live sample failed and nothing is cached — ${err.message}`);
    }
    warn(
      `[claims:generate] maintenance: live sample failed (${err.message}); ` +
        `keeping the committed sample from ${cached.sampledAt} with source: "cached"`,
    );
    return { ...cached, source: 'cached' };
  }
}

function warnIfStale(block, now, warn) {
  const ageDays = (now.getTime() - Date.parse(block.sampledAt)) / 86_400_000;
  if (Number.isFinite(ageDays) && ageDays > STALE_AFTER_DAYS) {
    warn(
      `[claims:generate] maintenance sample is ${Math.floor(ageDays)} days old (sampled ${block.sampledAt}); ` +
        'refresh with `node scripts/claims/generate.mjs --live`',
    );
  }
}
