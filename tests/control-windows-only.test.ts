/**
 * A control, removed by the next commit: a test that assumes POSIX path
 * separators, the kind of test that passes on Linux and macOS and fails on
 * Windows. It asserts on a GitHub Actions runner alone, so the Windows half
 * that holds this file turns red there and every other job stays green.
 */
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';

describe('control: a test that fails on a Windows runner alone', () => {
  it('joins two path segments with a forward slash', () => {
    if (process.env.GITHUB_ACTIONS !== 'true') return;
    expect(join('a', 'b')).toBe('a/b');
  });
});
