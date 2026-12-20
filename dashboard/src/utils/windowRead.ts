import type { MomentQueryResult } from '../api/types';

/** The most moments one request returns (GET /api/v1/moments, limit). */
export const MOMENTS_PER_READ = 200;

/**
 * What a figure counted from a list of moments covers, or null when the
 * list is the whole window. The server returns at most 200 and says how
 * many there were; a count from the list alone would pass for all of them.
 */
export function newestOf(read: Pick<MomentQueryResult, 'moments' | 'total'> | null | undefined): string | null {
  if (!read || read.total <= read.moments.length) return null;
  return `newest ${read.moments.length.toLocaleString()} of ${read.total.toLocaleString()} traces`;
}
