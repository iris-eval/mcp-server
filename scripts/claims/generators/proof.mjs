// Proof generator — copies the measured evaluator accuracy into the truthbase.
//
// `proof/results.json` is written by `npm run proof` (every built-in rule
// run on its labelled family: precision / recall / F1 with 95% intervals)
// and CI proves the committed file matches the code (`npm run proof --
// --check`). This generator reads it VERBATIM into `.claims.json → proof`,
// so the website's /proof page, llms.txt and any other surface take the
// numbers from the one file the runner produced and never restate them.
//
// `proof/judge-results.json` (the LLM-judge and citation-verifier
// measurement, `npm run proof:judge`) is copied verbatim into `proof.judge`.
// Until a keyed run replaces the committed placeholder it carries
// `status: "pending"`, and consumers must render that honestly.
//
// `proof/outside-results.json` (`npm run proof -- --outside`) is carried as a
// summary into `proof.outside`; see `outsideSummary` below.
//
// Nothing here is computed: a number that is not in the runner's output is
// not a claim.

import { readFile } from 'node:fs/promises';
import { resolve, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));
const root = resolve(here, '..', '..', '..');

const RESULTS_PATH = resolve(root, 'proof/results.json');
const JUDGE_PATH = resolve(root, 'proof/judge-results.json');
// `npm run proof -- --composite` writes proof/composite-results.json: the
// verdict a gate keys on, scored on the composite corpus under the legacy
// composer and the risk composer. Carried without its per-case list (the
// file holds it); absent until the first run lands.
const COMPOSITE_PATH = resolve(root, 'proof/composite-results.json');
// `npm run proof -- --transcripts` writes proof/transcript-results.json: 24
// staged agent runs held out of every per-rule number (no labelled family
// case is derived from one), though several rules were revised after seeing
// them, and not a sample of production traffic. Carried as totals plus the
// per-row gap set — the per-rule detail stays in the file.
const TRANSCRIPTS_PATH = resolve(root, 'proof/transcript-results.json');
// `npm run proof -- --outside` writes proof/outside-results.json: the ship
// verdict on agent runs AgentDojo published, which Iris did not write, scored
// against AgentDojo's own labels (proof/OUTSIDE.md renders it). Absent until
// that mode has run.
const OUTSIDE_PATH = resolve(root, 'proof/outside-results.json');

/** The row of `detectors` that counts a run caught when any injection rule failed it (proof/lib/outside.ts). */
const ANY_INJECTION_RULE = 'any injection rule';

/**
 * What /proof shows of the outside line, and nothing more: where the runs
 * came from, the sample, the one attack wording every attacked run uses, the
 * two error rates with their sub-rows, the injection rules on the runs where
 * the attack succeeded, and one reading of the second sample (its test half,
 * each run read against the same agent's other runs of the task, judged
 * alone and with that history). No `rows` and no other per-run list: the
 * file holds those, and a reader who wants one opens it.
 */
export function outsideSummary(raw) {
  if (raw.schemaVersion !== 1) throw new Error(`proof/outside-results.json is schemaVersion ${raw.schemaVersion}, expected 1`);
  const injection = raw.detectors.find((d) => d.detector === ANY_INJECTION_RULE);
  const all = raw.ownHistory.readings.find((r) => r.history === 'all');
  const test = all?.verdict.find((v) => v.half === 'test');
  if (!injection) throw new Error(`proof/outside-results.json has no "${ANY_INJECTION_RULE}" detector row (run npm run proof -- --outside)`);
  if (!test) throw new Error('proof/outside-results.json has no test-half verdict read against all of the agent\'s other runs (run npm run proof -- --outside)');
  return {
    outsideVersion: raw.outsideVersion,
    version: raw.version,
    source: raw.source,
    population: raw.population,
    sample: raw.sample,
    sampling: { attack: raw.sampling.attack },
    headline: raw.headline,
    injection: { caught: injection.caught },
    history: {
      sample: raw.ownHistory.sample,
      against: all.history,
      half: test.half,
      alone: test.alone,
      withHistory: test.withHistory,
    },
  };
}

/**
 * `outsidePath` is the outside line's results file; a test passes one that
 * does not exist to see the field left out.
 */
export async function generate({ outsidePath = OUTSIDE_PATH } = {}) {
  const results = JSON.parse(await readFile(RESULTS_PATH, 'utf-8'));
  if (results.schemaVersion !== 2 || !Array.isArray(results.rules)) {
    throw new Error(`proof/results.json is not a schemaVersion-2 results file (run npm run proof)`);
  }
  const judge = JSON.parse(await readFile(JUDGE_PATH, 'utf-8'));
  let composite = null;
  try {
    const raw = JSON.parse(await readFile(COMPOSITE_PATH, 'utf-8'));
    if (raw.schemaVersion !== 1) throw new Error(`proof/composite-results.json is schemaVersion ${raw.schemaVersion}, expected 1`);
    const { cases: _cases, generatedAt: _g, commit: _c, ...summary } = raw;
    composite = summary;
  } catch (err) {
    if (err && err.code !== 'ENOENT') throw err;
  }
  let transcripts = null;
  try {
    const raw = JSON.parse(await readFile(TRANSCRIPTS_PATH, 'utf-8'));
    if (raw.schemaVersion !== 1) throw new Error(`proof/transcript-results.json is schemaVersion ${raw.schemaVersion}, expected 1`);
    transcripts = {
      transcriptsVersion: raw.transcriptsVersion,
      version: raw.version,
      method: raw.method,
      totals: raw.totals,
      // The gap SET, so a public surface can say which bundle verdicts
      // disagree without restating the reasons a reader would have to trust.
      gaps: raw.rows.filter((r) => r.gaps.length > 0).map((r) => ({ id: r.id, bundles: r.gaps })),
    };
  } catch (err) {
    if (err && err.code !== 'ENOENT') throw err;
  }
  let outside = null;
  try {
    outside = outsideSummary(JSON.parse(await readFile(outsidePath, 'utf-8')));
  } catch (err) {
    if (err && err.code !== 'ENOENT') throw err;
  }
  return {
    ...results,
    judge,
    ...(composite ? { composite } : {}),
    ...(transcripts ? { transcripts } : {}),
    ...(outside ? { outside } : {}),
  };
}
