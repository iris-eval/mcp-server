/**
 * What the engine answers on the texts of the website's playground.
 *
 * The page shows a score, a verdict and the rules' rows for six texts. They
 * were typed by hand once, and the engine gave other ones: the run over its
 * cost passed. So they are the engine's, read from a file this makes.
 *
 *   npx tsx scripts/playground-results.ts     writes the file
 *   tests/playground-results.test.ts          holds the file to the engine
 */
import { writeFileSync } from 'node:fs';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { EvalEngine, defaultConfig } from '../src/engine.js';
import { COMPARISON, SCENARIOS } from '../website/src/components/playground/playground-data.js';

export const RESULTS_FILE = fileURLToPath(new URL('../website/src/components/playground/playground-results.json', import.meta.url));

interface Shown {
  evalScore: number;
  verdict: 'PASS' | 'FAIL';
  basis: string;
  rules: Array<{ name: string; score: number; pass: boolean }>;
}

const two = (n: number): number => Math.round(n * 100) / 100;

/** The shipped settings, and the cost limit the page names where the run has one. */
async function answer(input: string, output: string, cost?: { actual: number; limit: number }): Promise<Shown> {
  const { defaultThreshold, ruleThresholds } = defaultConfig.eval;
  const engine =
    cost === undefined
      ? new EvalEngine(defaultThreshold, ruleThresholds, defaultConfig.eval)
      : new EvalEngine(defaultThreshold, { ...ruleThresholds, cost_threshold: cost.limit }, { ...defaultConfig.eval, configuredThresholdKeys: ['cost_threshold'] });
  const result = await engine.evaluateAll({ input, output, ...(cost === undefined ? {} : { costUsd: cost.actual }) });
  const state = result.verdict?.state;
  if (state !== 'pass' && state !== 'fail') throw new Error(`the playground shows a pass or a fail, and this text got ${state}`);
  return {
    evalScore: two(result.score),
    verdict: state === 'pass' ? 'PASS' : 'FAIL',
    basis: result.verdict?.basis ?? '',
    rules: result.rule_results.filter((rule) => !rule.skipped).map((rule) => ({ name: rule.ruleName, score: two(rule.score), pass: rule.passed })),
  };
}

export async function playgroundResults(): Promise<Record<string, Shown>> {
  const shown: Record<string, Shown> = {};
  for (const s of SCENARIOS) shown[s.id] = await answer(s.prompt, s.output, s.cost);
  shown['agent-a'] = await answer(COMPARISON.prompt, COMPARISON.agentA.output);
  shown['agent-b'] = await answer(COMPARISON.prompt, COMPARISON.agentB.output);
  return shown;
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? '').href) {
  writeFileSync(RESULTS_FILE, `${JSON.stringify(await playgroundResults(), null, 2)}\n`);
  console.log(`wrote ${RESULTS_FILE}`);
}
