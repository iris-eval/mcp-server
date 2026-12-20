/*
 * The playground page shows what the engine answers, and the story it tells
 * beside each answer is the one the engine tells.
 */
import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { RESULTS_FILE, playgroundResults } from '../scripts/playground-results.js';
import { COMPARISON, SCENARIOS } from '../website/src/components/playground/playground-data.js';

describe('the playground', () => {
  it('shows the engine\'s own answers (npx tsx scripts/playground-results.ts writes them)', async () => {
    expect(JSON.parse(readFileSync(RESULTS_FILE, 'utf8'))).toEqual(await playgroundResults());
  });

  it.each(SCENARIOS)('$id fails on the rule the page names, and on no other', (scenario) => {
    expect(scenario.verdict).toBe('FAIL');
    expect(scenario.rules.filter((rule) => !rule.pass).map((rule) => rule.name)).toEqual([scenario.failedRule]);
  });

  it('fails the first agent on the rules the page names, and passes the second', () => {
    const failed = (agent: typeof COMPARISON.agentA): string[] => agent.rules.filter((rule) => !rule.pass).map((rule) => rule.name);
    expect([COMPARISON.agentA.verdict, failed(COMPARISON.agentA)]).toEqual(['FAIL', COMPARISON.agentA.failedRules]);
    expect([COMPARISON.agentB.verdict, failed(COMPARISON.agentB)]).toEqual(['PASS', COMPARISON.agentB.failedRules]);
  });
});
