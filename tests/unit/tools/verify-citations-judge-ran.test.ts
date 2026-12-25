/**
 * verify_citations fails CLOSED when citations resolved and the judge then
 * failed on every one (v0.6.0 acceptance pass, observation 3). Before this
 * guard a wrong API key produced `passed: true, overall_score: null` with
 * the auth error filed per citation — a verdict a caller would ship on.
 */
import { describe, it, expect } from 'vitest';
import { assertJudgeRan } from '../../../src/tools/verify-citations.js';

const authFailed = { resolveStatus: 'ok', judgeError: { kind: 'auth', message: 'Anthropic API returned 401: invalid x-api-key' } };
const judged = { resolveStatus: 'ok' };
const unresolved = { resolveStatus: 'error', resolveError: { kind: 'timeout', message: 'Fetch timed out after 10000ms' } };

describe('assertJudgeRan', () => {
  it('throws, naming the cause, when every resolved citation failed at the judge', () => {
    expect(() => assertJudgeRan({ totalResolved: 2, totalJudged: 0, citations: [authFailed, authFailed] })).toThrow(
      /could not judge any of the 2 resolved citation\(s\).*\(auth\).*Nothing was verified and nothing was stored.*invalid x-api-key/,
    );
  });

  /*
   * A citation withheld for escape_levels was never sent, so no judge failed
   * on it: the words say none was sent and why, and with a real failure beside
   * it, which did which.
   */
  const withheld = { resolveStatus: 'ok', judgeError: { kind: 'escape_levels', message: 'the page it cites writes JSON escapes inside escapes more than 4 levels deep' } };
  const timedOut = { resolveStatus: 'ok', judgeError: { kind: 'timeout', message: 'the judge timed out' } };
  const thrown = (citations: Parameters<typeof assertJudgeRan>[0]['citations']) => {
    try {
      assertJudgeRan({ totalResolved: citations.length, totalJudged: 0, citations });
    } catch (e) {
      return (e as { envelope: { message: string; code: string; retryable: boolean } }).envelope;
    }
    throw new Error('assertJudgeRan did not throw');
  };

  it('with every citation withheld, says no judge call was made, never that a judge failed', () => {
    const e = thrown([withheld, withheld]);
    expect(e.code).toBe('IRIS_JUDGE_FAILED');
    expect(e.retryable).toBe(false);
    expect(e.message).toContain(
      'could not judge any of the 2 resolved citation(s): no judge call was made: for each, the claim or the page it cites writes JSON escapes nested deeper than the redaction reads, so none was sent (escape_levels). Nothing was verified, nothing was spent and nothing was stored',
    );
    expect(e.message).not.toContain('the judge failed');
  });

  it('with some withheld and the judge failing on the rest, says which', () => {
    const e = thrown([withheld, timedOut]);
    expect(e.message).toContain('could not judge any of the 2 resolved citation(s): 1 was not sent to the judge (escape_levels), and the judge failed on the rest (timeout). Nothing was verified and nothing was stored');
    expect(e.retryable).toBe(true);
  });

  it('is silent when the judge ruled on at least one citation', () => {
    expect(() => assertJudgeRan({ totalResolved: 2, totalJudged: 1, citations: [judged, authFailed] })).not.toThrow();
  });

  it('is silent when nothing resolved — "nothing to judge" is the honest null verdict', () => {
    expect(() => assertJudgeRan({ totalResolved: 0, totalJudged: 0, citations: [unresolved] })).not.toThrow();
    expect(() => assertJudgeRan({ totalResolved: 0, totalJudged: 0, citations: [] })).not.toThrow();
  });
});
