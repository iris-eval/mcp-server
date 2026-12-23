/**
 * DIAGNOSTIC, removed by the next commit: the timeline of a fresh worker's
 * start and first match, written to the job's log as TIMELINE lines, in the
 * shape of pattern-held-mid-match's first-match test and four variants.
 */
import { afterEach, it } from 'vitest';
import { __setSandboxClockSpinForTests, __setSandboxCpuClockForTests, __setSandboxHeldMidMatchForTests, __setSandboxStartDelayForTests, __setSandboxTimelineForTests, REGEX_MATCH_BUDGET_MS, sandboxedRegexTest, shutdownRegexSandbox } from '../../src/eval/rules/regex-sandbox.js';
import { timelineLine } from '../helpers/sandbox-timeline.js';

afterEach(() => {
  __setSandboxHeldMidMatchForTests(0);
  __setSandboxStartDelayForTests(0);
  __setSandboxCpuClockForTests();
  __setSandboxClockSpinForTests(0);
  __setSandboxTimelineForTests(false);
  shutdownRegexSandbox();
});

function once(label: string, stillMs: number | null, holdMs: number, warmFirst = false): void {
  shutdownRegexSandbox();
  if (stillMs !== null) __setSandboxClockSpinForTests(stillMs);
  // On before the worker starts, so the worker writes its stamps; a first match's are overwritten by the second's.
  __setSandboxTimelineForTests(true);
  if (warmFirst) sandboxedRegexTest('^[a-z]+$', '', 'abc', 1_000);
  __setSandboxHeldMidMatchForTests(holdMs);
  const asked = performance.now();
  const result = sandboxedRegexTest('^[a-z]+$', '', 'abc', REGEX_MATCH_BUDGET_MS);
  const tookMs = performance.now() - asked;
  __setSandboxHeldMidMatchForTests(0);
  process.stdout.write(timelineLine(label, result, tookMs));
  __setSandboxTimelineForTests(false);
}

it('writes the timeline of a fresh worker\'s first match', () => {
  for (let i = 0; i < 5; i++) once(`A still-250 hold-25 #${i}`, 250, 25);
  for (let i = 0; i < 3; i++) once(`B natural-spin hold-25 #${i}`, 0, 25);
  for (let i = 0; i < 3; i++) once(`C still-250 hold-0 #${i}`, 250, 0);
  for (let i = 0; i < 3; i++) once(`D step-handed hold-25 #${i}`, null, 25);
  for (let i = 0; i < 3; i++) once(`E still-250 second-match hold-25 #${i}`, 250, 25, true);
}, 120_000);
