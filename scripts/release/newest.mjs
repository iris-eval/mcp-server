#!/usr/bin/env node
/*
 * Whether a tag is the newest production release, so the pointers a reader
 * takes to mean "the current release" (GHCR :latest, the GitHub release
 * marked latest) move only for it. A patch to an older line, tagged after a
 * newer release, then leaves them where they are.
 *
 * A production tag is v, then three numbers (release.yml's own test). A tag
 * is the newest when it is a production tag and no production tag is higher
 * by those numbers; release candidates and any tag of another shape are read
 * as neither newer nor newest. The tags come from `git tag --list 'v*'`, so
 * the checkout needs them (fetch-depth: 0).
 *
 *   node scripts/release/newest.mjs <tag>     prints newest=true or newest=false
 */
import { execFileSync } from 'node:child_process';
import { pathToFileURL } from 'node:url';

/** The three numbers of a production tag, or null for any other tag. */
export function production(tag) {
  const m = /^v([0-9]+)\.([0-9]+)\.([0-9]+)$/.exec(tag);
  return m ? m.slice(1).map(Number) : null;
}

/** Below zero, zero or above zero, as a is lower than, equal to or higher than b. */
export function compare(a, b) {
  for (let i = 0; i < 3; i++) if (a[i] !== b[i]) return a[i] - b[i];
  return 0;
}

/** { newest, higher }: higher is the highest production tag above `tag`, or null. */
export function newest(tag, tags) {
  const releases = tags.map((t) => [t, production(t)]).filter(([, v]) => v !== null);
  if (releases.length === 0) throw new Error('no production tag in the list: the checkout fetched no tags (fetch-depth: 0)');
  const mine = production(tag);
  if (mine === null) return { newest: false, higher: null };
  const above = releases.filter(([, v]) => compare(v, mine) > 0).sort(([, a], [, b]) => compare(b, a));
  return { newest: above.length === 0, higher: above[0]?.[0] ?? null };
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? '').href) {
  try {
    const tag = process.argv[2];
    if (!tag) throw new Error('usage: newest.mjs <tag>');
    const tags = execFileSync('git', ['tag', '--list', 'v*'], { encoding: 'utf8' }).split('\n').map((t) => t.trim()).filter(Boolean);
    const r = newest(tag, tags);
    const why = r.newest
      ? `${tag} is the newest production release (${tags.length} v* tags read)`
      : production(tag) === null
        ? `${tag} is not a production tag`
        : `${r.higher} is a newer production release than ${tag}`;
    process.stderr.write(`${why}\n`);
    process.stdout.write(`newest=${r.newest}\n`);
  } catch (e) {
    process.stderr.write(`newest: ${e.message}\n`);
    process.exit(1);
  }
}
