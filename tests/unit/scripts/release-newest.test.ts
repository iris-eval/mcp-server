/*
 * scripts/release/newest.mjs: whether a tag is the newest production
 * release, the answer GHCR's :latest and the GitHub release's latest flag
 * follow (release.yml's validate job computes it; publish-docker and
 * github-release read it).
 *
 * The cases that matter are the ones a wrong answer would move a pointer
 * for: a patch to an older line tagged after a newer release, a release
 * candidate above the newest release, a tag of another shape, and versions
 * whose digits a string comparison puts out of order.
 */
import { describe, expect, it } from 'vitest';
import { compare, newest, production } from '../../../scripts/release/newest.mjs';

/** Tags of the shapes this repository has carried, newest production release v0.24.0. */
const TAGS = ['v0.4.0-rc.1', 'v0.4.3-rc.0', 'v0.4.3', 'v0.9.0', 'v0.10.0', 'v0.22.0', 'v0.23.0', 'v0.24.0'];

describe('a production tag is v and three numbers', () => {
  it('reads v0.24.0 and v1.2.3, and nothing else', () => {
    expect(production('v0.24.0')).toEqual([0, 24, 0]);
    expect(production('v1.2.3')).toEqual([1, 2, 3]);
    for (const t of ['v0.25.0-rc.1', 'v0.24', 'v1', '0.24.0', 'v0.24.0.1', 'vnext', 'py-v0.3.0', 'v0.24.0 ', 'v0.24.x']) expect(production(t), t).toBeNull();
  });

  it('orders by number, not by text', () => {
    expect(compare([0, 10, 0], [0, 9, 0])).toBeGreaterThan(0);
    expect(compare([1, 0, 0], [0, 99, 99])).toBeGreaterThan(0);
    expect(compare([0, 24, 1], [0, 24, 0])).toBeGreaterThan(0);
    expect(compare([0, 24, 0], [0, 24, 0])).toBe(0);
  });
});

describe('the newest production release', () => {
  it('the newest tag is newest, whether it is in the list yet (a release) or not (a rehearsal of the next one)', () => {
    expect(newest('v0.24.0', TAGS)).toEqual({ newest: true, higher: null });
    expect(newest('v0.25.0', TAGS)).toEqual({ newest: true, higher: null });
    expect(newest('v1.0.0', TAGS)).toEqual({ newest: true, higher: null });
  });

  it('an older tag is not: a patch to an older line, tagged after a newer release, moves nothing', () => {
    expect(newest('v0.23.1', [...TAGS, 'v0.23.1'])).toEqual({ newest: false, higher: 'v0.24.0' });
    expect(newest('v0.23.0', TAGS)).toEqual({ newest: false, higher: 'v0.24.0' });
    expect(newest('v0.4.3', TAGS)).toEqual({ newest: false, higher: 'v0.24.0' });
  });

  it('a prerelease is not, and a prerelease above the newest release does not displace it', () => {
    expect(newest('v0.25.0-rc.1', [...TAGS, 'v0.25.0-rc.1'])).toEqual({ newest: false, higher: null });
    expect(newest('v0.24.0', [...TAGS, 'v0.25.0-rc.1', 'v1.0.0-rc.0'])).toEqual({ newest: true, higher: null });
  });

  it('a tag of another shape is not, and one in the list counts for nothing', () => {
    expect(newest('v1', [...TAGS, 'v1'])).toEqual({ newest: false, higher: null });
    expect(newest('v0.24.0', [...TAGS, 'v1', 'v9.9', 'vnext', 'v0.30.0.1', 'v2.0.0-beta'])).toEqual({ newest: true, higher: null });
  });

  it('compares by number: v0.10.0 is above v0.9.0, so v0.9.1 is not the newest', () => {
    expect(newest('v0.9.1', ['v0.9.0', 'v0.10.0'])).toEqual({ newest: false, higher: 'v0.10.0' });
    expect(newest('v0.10.1', ['v0.9.0', 'v0.10.0'])).toEqual({ newest: true, higher: null });
  });

  it('names the highest tag above it', () => {
    expect(newest('v0.22.0', TAGS).higher).toBe('v0.24.0');
  });

  it('refuses a list with no production tag in it: the checkout fetched no tags', () => {
    expect(() => newest('v0.24.0', [])).toThrow(/no production tag in the list/);
    expect(() => newest('v0.24.0', ['v0.4.0-rc.1'])).toThrow(/no production tag in the list/);
  });
});
