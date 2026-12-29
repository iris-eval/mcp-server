/*
 * What a cost rule says about where its number came from.
 *
 * A cost Iris estimated from token counts × list price is acted on like a
 * reported one — a budget or an anomaly is the same question either way —
 * but a reader must never mistake one for the other: an estimate does not
 * know a cache discount, a batch price or a negotiated rate. So every cost
 * rule's message ends with this note when the cost was estimated, and its
 * cost evidence carries `costSource: "estimated"`.
 */
import type { EvalContext } from '../types/eval.js';
import type { CostEstimate, CostSource, Trace } from '../types/trace.js';
import { bare, grouped, joined, say, type Sentence } from './text/sentence.js';

/** The cost fields of an eval context, read from a stored or just-settled trace. */
export function costContextOf(trace: Pick<Trace, 'cost_usd' | 'cost_source' | 'cost_estimate'>): { costUsd?: number; costSource?: CostSource; costEstimate?: CostEstimate } {
  if (typeof trace.cost_usd !== 'number') return {};
  return {
    costUsd: trace.cost_usd,
    ...(trace.cost_source !== undefined ? { costSource: trace.cost_source } : {}),
    ...(trace.cost_source === 'estimated' && trace.cost_estimate !== undefined ? { costEstimate: trace.cost_estimate } : {}),
  };
}

/** The date of a price is the price table's, or an operator's in config.json: text Iris did not write, and a quote. */
function priceDates(estimate: Extract<CostEstimate, { status: 'estimated' }>): Sentence {
  const dates = [...new Set(estimate.calls.map((c) => (c.price_as_of !== null ? c.price_as_of : 'undated')))];
  const fromConfig = estimate.calls.some((c) => c.price_source === 'config');
  const when = dates.filter((d) => d !== 'undated');
  const as = when.length > 0 ? say` as of ${joined(when.map((d) => say`${bare('price_date', d)}`), ' and ')}` : say``;
  return say`${fromConfig ? say`the list price in config.json pricing.models` : say`list price`}${as}`;
}

/**
 * The sentence a cost rule appends to its message when the cost was
 * estimated, starting with a space; empty for a reported cost.
 */
export function costBasisSaid(context: Pick<EvalContext, 'costSource' | 'costEstimate'>): Sentence {
  if (context.costSource !== 'estimated') return say``;
  const estimate = context.costEstimate;
  if (estimate === undefined || estimate.status !== 'estimated') return say` (estimated by Iris from token counts × list price; the trace reported no cost)`;
  const tokens = estimate.calls.reduce(
    (n, c) => ({ in: n.in + c.prompt_tokens, out: n.out + c.completion_tokens, cached: n.cached + (c.cache_read_tokens ?? 0) + (c.cache_creation_tokens ?? 0) }),
    { in: 0, out: 0, cached: 0 },
  );
  // The model a call was priced as is the name the run gave, or the one a price was found under: a quote.
  const models = joined([...new Set(estimate.calls.map((c) => c.priced_as))].map((m) => say`${bare('model', m)}`), ', ');
  const cached = tokens.cached > 0 ? say` (${grouped(tokens.cached)} of them cached)` : say``;
  return say` (estimated by Iris: ${grouped(tokens.in)} input${cached} and ${grouped(tokens.out)} output tokens at ${models} ${priceDates(estimate)}; the trace reported no cost)`;
}

/** The same note as a string. */
export const costBasisNote = (context: Pick<EvalContext, 'costSource' | 'costEstimate'>): string => String(costBasisSaid(context));

/** The evidence field that says so, on a cost stat: present when the cost was estimated (absent means the cost was reported). */
export function costSourceEvidence(context: Pick<EvalContext, 'costSource'>): { costSource?: 'estimated' } {
  return context.costSource === 'estimated' ? { costSource: 'estimated' } : {};
}
