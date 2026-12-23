/*
 * What this build reads back for a row an earlier version stored: the
 * verdict as that version gave it, with the risk estimate this build draws.
 *
 * A read composes the verdict again from the stored rule results, and the
 * risk layer's estimate is the one this build computes (risk.ts). Its
 * interval is 2,000 draws from a stream seeded by the published accuracy's
 * corpus version, and an estimate stored with a row is used only under the
 * key it was stored with. So a release that adds a labelled case to any
 * family draws every stored row's interval again, and one whose labels
 * measure a rule again moves the probabilities of each row that weighed
 * that rule. What the row was given stays: its state, basis, layers, label,
 * every sentence and the critical rules that skipped, each compared whole.
 *
 * Under the corpus the fixture was made with (e777f6add399, unchanged
 * through 0.24.0) the estimate drawn here is the one the fixture holds.
 */
import { DEFAULT_PRIOR, DEFAULT_PRIOR_MODE, riskEstimate } from '../../../src/eval/risk.js';
import type { EvalResult } from '../../../src/types/eval.js';

export function readNow<R extends { verdict?: unknown }>(stored: EvalResult, read: R): R {
  const verdict = read.verdict as { risk?: unknown } | null | undefined;
  if (verdict === null || verdict === undefined || verdict.risk === null || verdict.risk === undefined) return read;
  const composer = stored.provenance?.composer;
  const risk = riskEstimate(stored, composer?.prior ?? DEFAULT_PRIOR, composer?.priorMode ?? DEFAULT_PRIOR_MODE);
  return { ...read, verdict: { ...verdict, risk } };
}
