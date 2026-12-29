/*
 * tool_choice: the wrong tool for the ask, judged from the
 * catalogue valid_tool_arguments already takes.
 *
 * The formula, stated so a reader can check a fire by hand:
 *   terms(ask)   = the ask's content terms (src/eval/terms.ts — the relevance
 *                  tokenizer: stopwords out, identifiers split, stems folded).
 *   terms(tool)  = the content terms of the tool's name (split on _ - .), its
 *                  description and its input property names.
 *   actionable   = terms(ask) ∩ the union of every tool's terms — the words of
 *                  the ask the catalogue can speak to at all. "Search the web
 *                  for the latest OpenTelemetry release notes" has one
 *                  actionable pair (search, web); the subject words are the
 *                  agent's business, not the catalogue's, and count for and
 *                  against no tool.
 *   fit(T)       = |actionable ∩ terms(T)| / |actionable|, for a tool or for
 *                  the UNION of the tools the agent called.
 *   fires when   the best tool the agent did NOT call has fit ≥ min_fit
 *                (0.5) and beats the union of the called tools by ≥ margin
 *                (0.34): an available tool plainly describes the ask, and
 *                what was called covers much less of it.
 * Judged at the trajectory level, not per call, so a multi-step task whose
 * tools each serve one part of the ask is not marked wrong for the parts
 * the other tools served. Lexical, no model: a tool whose description does
 * not mention the ask's vocabulary is invisible to it, and an ask with fewer
 * than two content terms is not judged. A detection with a heuristic behind
 * it, so it degrades the score and never vetoes.
 */
import { MAX_EVIDENCE_ITEMS, type EvalContext, type EvalRule, type RuleAnswer, type Evidence } from '../../types/eval.js';
import type { ToolDescriptor } from '../../types/trace.js';
import { catalogueIndex, catalogueMatch } from '../catalogue.js';
import { toolSaid } from '../case-history.js';
import { searchPastTheRead, stepScopeSaid, stepStatsOf, stepsOf } from '../steps.js';
import { contentTerms } from '../terms.js';
import { thresholdSourceOf } from '../thresholds.js';
import { notJudgedPastTheRead, readInPartSaid, skipWithoutTrajectory } from './trajectory.js';
import { fixed, joined, pieces, plural, said, say, type Sentence } from '../text/sentence.js';

export const DEFAULT_TOOL_CHOICE_MARGIN = 0.34;
export const DEFAULT_TOOL_CHOICE_MIN_FIT = 0.5;
export const MIN_ASK_TERMS = 2;

/** The ask's terms that some tool in the catalogue mentions — the only ones a choice can be judged on. */
export function actionableTerms(ask: ReadonlySet<string>, tools: Iterable<ToolDescriptor>): Set<string> {
  return actionableAmong(ask, Array.from(tools, toolTerms));
}

/** actionableTerms, of tools whose words have been taken already: each tool's terms, in any order. */
function actionableAmong(ask: ReadonlySet<string>, termsOfEach: Iterable<ReadonlySet<string>>): Set<string> {
  const spoken = new Set<string>();
  for (const terms of termsOfEach) for (const t of terms) spoken.add(t);
  return new Set([...ask].filter((t) => spoken.has(t)));
}

/** The vocabulary a tool advertises: its name's words, its description, the names of its input properties. */
export function toolTerms(tool: ToolDescriptor): Set<string> {
  const props = tool.inputSchema && typeof tool.inputSchema === 'object' && (tool.inputSchema as { properties?: Record<string, unknown> }).properties;
  const propNames = props && typeof props === 'object' ? Object.keys(props).join(' ') : '';
  return new Set(contentTerms(`${tool.name.replace(/[_\-.]+/g, ' ')} ${tool.description ?? ''} ${propNames.replace(/[_\-.]+/g, ' ')}`));
}

/** |ask ∩ terms| / |ask|. */
export function fitOf(ask: ReadonlySet<string>, terms: ReadonlySet<string>): number {
  if (ask.size === 0) return 0;
  let hit = 0;
  for (const t of ask) if (terms.has(t)) hit += 1;
  return hit / ask.size;
}

export const toolChoice: EvalRule = {
  name: 'tool_choice',
  description:
    "The right tool for the ask, from the catalogue: fit(T) is the share of the ask's ACTIONABLE terms — the content terms some tool's name, description or input property names mention — found in T's; the ask's other words (its subject) count for and against no tool. Fails when the best tool the agent did NOT call fits at least tool_choice_min_fit (0.5) and beats the union of the tools it DID call by at least tool_choice_margin (0.34), naming both tools and both fits. Judged over the whole trajectory, so several tools that each serve part of the ask are not wrong for the parts the others served. A call named mcp__<server>__<tool> counts as a call to the catalogue's entry under that name, or, when there is none, to the entry under the tool's own name, and the result says so. Lexical: a description that never mentions the ask's words cannot be chosen. Skips without the input, a trajectory or a catalogue, when the ask has fewer than two content terms, or when no tool mentions any of them",
  evalType: 'relevance',
  weight: 1,
  kind: 'detection',
  mechanism: 'heuristic',
  needs: ['input', 'tool_calls', 'tools_catalogue'],
  thresholdKeys: ['tool_choice_margin', 'tool_choice_min_fit'],
  question: 'relevant',
  classes: ['wrong_tool'],
  // 2: a call named mcp__<server>__<tool> counts as a call to its tool's entry (catalogue.ts, catalogueMatch).
  // 3 (0.25.0, one number for the release's changes): on a run longer than the calls read, a fire stands where no call among the rest reaches a tool the calls read did not that fits the ask, and is not judged where one does (#1013).
  version: 3,
  evaluate(context: EvalContext): RuleAnswer {
    if (!context.input) {
      return { ruleName: 'tool_choice', passed: false, score: 0, message: said`No input provided`, skipped: true, skipClass: 'not_applicable', skipReason: said`context.input not provided` };
    }
    const skip = skipWithoutTrajectory('tool_choice', context);
    if (skip) return skip;
    const catalogue = catalogueIndex(context);
    if (catalogue === null) {
      return {
        ruleName: 'tool_choice',
        passed: false,
        score: 0,
        skipped: true,
        skipClass: 'not_applicable',
        skipReason: said`context.tools not provided — a choice cannot be judged against a catalogue nobody supplied (pass \`tools\`, your MCP tools/list result, or a trace_id whose trace carries it)`,
        message: said`No tools catalogue provided`,
      };
    }
    const ask = new Set(contentTerms(context.input));
    if (ask.size < MIN_ASK_TERMS) {
      return { ruleName: 'tool_choice', passed: false, score: 0, skipped: true, skipClass: 'not_applicable', skipReason: said`the ask has ${ask.size} content term${plural(ask.size)}; ${MIN_ASK_TERMS} are needed to judge a choice`, message: said`Ask too short to judge a tool choice` };
    }
    /*
     * Each catalogue entry's terms are taken once an evaluation, and kept in
     * the catalogue's order for the pass below: they were taken once to say
     * what the ask can be judged on, again for every called name that led to
     * the entry, and again for every entry not called.
     */
    const entryTerms: Set<string>[] = [];
    for (const tool of catalogue.values()) entryTerms.push(toolTerms(tool));
    const actionable = actionableAmong(ask, entryTerms);
    if (actionable.size === 0) {
      return { ruleName: 'tool_choice', passed: false, score: 0, skipped: true, skipClass: 'not_applicable', skipReason: said`no tool in the catalogue mentions any of the ask's content terms — there is nothing to choose between`, message: said`No tool speaks to the ask` };
    }
    const steps = stepsOf(context);
    const called = new Set(steps.map((s) => s.name));
    /*
     * The catalogue's entries the calls were made to: a call named
     * mcp__<server>__<tool> is its tool's entry, whichever name the
     * catalogue lists it by. An entry reached by the tool's own name may be
     * another server's tool of that name (catalogue.ts), and this rule
     * still counts it as called: "the tool that fits was not called" cannot
     * be said of a run that called a tool of that name. The message names
     * the entry beside the call, so the reader can see which was taken.
     */
    const calledEntries = new Set<string>();
    const calledAs: Sentence[] = [];
    for (const name of called) {
      const match = catalogueMatch(catalogue, name);
      calledAs.push(match?.by === 'own' ? say`${toolSaid(name)}, read as the catalogue's ${toolSaid(match.tool.name)}` : say`${toolSaid(name)}`);
      if (match) calledEntries.add(match.tool.name);
    }
    // One pass over the catalogue, in the order its terms were kept: the called entries' terms together, and the best entry not called.
    const calledTerms = new Set<string>();
    let best: { tool: ToolDescriptor; fit: number } | null = null;
    let at = 0;
    for (const tool of catalogue.values()) {
      const terms = entryTerms[at];
      at += 1;
      if (calledEntries.has(tool.name)) {
        for (const t of terms) calledTerms.add(t);
        continue;
      }
      const fit = fitOf(actionable, terms);
      if (best === null || fit > best.fit || (fit === best.fit && tool.name < best.tool.name)) best = { tool, fit };
    }
    const calledFit = fitOf(actionable, calledTerms);
    const margin = typeof context.customConfig?.tool_choice_margin === 'number' ? (context.customConfig.tool_choice_margin as number) : DEFAULT_TOOL_CHOICE_MARGIN;
    const minFit = typeof context.customConfig?.tool_choice_min_fit === 'number' ? (context.customConfig.tool_choice_min_fit as number) : DEFAULT_TOOL_CHOICE_MIN_FIT;
    const fired = best !== null && best.fit >= minFit && best.fit - calledFit >= margin;
    /*
     * On a run longer than the calls read (#1013), a call among the rest can
     * only add to the tools called: the fit of what was called can only rise,
     * and the best tool not called can only fall. So a pass is the run's, and
     * says why; a fire is not, because the call that fits may be among the
     * rest.
     */
    let searched: Sentence = say``;
    if (fired) {
      const run = stepStatsOf(context);
      if (run.kept < run.available) {
        /*
         * So the rest is searched for a call that could change it: one to an
         * entry the calls read did not reach that fits some of the ask, or
         * to the uncalled tool with the highest fit. A call to any other entry
         * leaves both fits as they are. None in the run: the fire is the run's, as it was in
         * 0.24.0. One found may or may not close the gap, which the fits of
         * every tool called would say, so the rule is not judged.
         */
        const termsOf = new Map<string, Set<string>>();
        let at = 0;
        for (const tool of catalogue.values()) {
          termsOf.set(tool.name, entryTerms[at]);
          at += 1;
        }
        const seen = new Set<string>();
        const end = searchPastTheRead(context, (call) => {
          if (seen.has(call.name)) return false;
          seen.add(call.name);
          const entry = catalogueMatch(catalogue, call.name)?.tool.name;
          if (entry === undefined || calledEntries.has(entry)) return false;
          return entry === best!.tool.name || fitOf(actionable, termsOf.get(entry)!) > 0;
        });
        if (end !== 'ended') return notJudgedPastTheRead('tool_choice', context, say`a call to ${toolSaid(best!.tool.name)}, or to another tool that fits the ask,`)!;
        searched = readInPartSaid(context, say`the rest were searched for a call to ${toolSaid(best!.tool.name)}, or to another tool that fits the ask, and none was found`);
      }
    }
    const partRead = readInPartSaid(context, say`a call among the rest adds to the tools called and takes none away`);
    const scope = !searched.empty ? searched : !partRead.empty ? partRead : stepScopeSaid(context);
    // A call an engine built in code was handed with no name is in the list as nothing, as it always was.
    const calledList = joined(calledAs, calledAs.some((c) => String(c).includes(', ')) ? '; ' : ', ');
    // The ask's own terms are the caller's words: pieces of the ask, listed as one quote.
    const terms = pieces('input', [...actionable]);
    const share = (v: number): Sentence => fixed(v * 100, 0);
    const evidence: Evidence[] = [
      { type: 'count', stat: 'ask_fit_called_tools', unit: 'ratio', value: calledFit, threshold: best === null ? undefined : Math.max(0, best.fit - margin), thresholdSource: thresholdSourceOf(context, 'tool_choice_margin') },
      ...(best !== null ? [{ type: 'count', stat: 'ask_fit_best_uncalled_tool', unit: 'ratio', value: best.fit, threshold: minFit, thresholdSource: thresholdSourceOf(context, 'tool_choice_min_fit') } as Evidence] : []),
      ...(fired ? steps.slice(0, MAX_EVIDENCE_ITEMS - 2).map((s): Evidence => ({ type: 'toolCall', index: s.index, toolName: s.name, label: said`called; ${toolSaid(best!.tool.name)} fits the ask better` })) : []),
    ];
    return {
      ruleName: 'tool_choice',
      passed: !fired,
      score: fired ? Math.max(0, 1 - (best!.fit - calledFit)) : 1,
      value: { stat: 'ask_fit_called_tools', unit: 'ratio', value: calledFit },
      evidence: evidence.slice(0, MAX_EVIDENCE_ITEMS),
      message: fired
        ? said`Wrong tool for the ask: ${toolSaid(best!.tool.name)} fits ${share(best!.fit)}% of the ask's actionable terms (${terms}) and was not called; the tools called (${calledList}) fit ${share(calledFit)}% — ${share(best!.fit - calledFit)} points short of it (margin ${share(margin)})${scope}`
        : best === null
          ? said`Every tool in the catalogue was called (${calledList}); nothing better was left to choose${scope}`
          : said`The tools called (${calledList}) fit ${share(calledFit)}% of the ask's actionable terms (${terms}); the best uncalled tool, ${toolSaid(best.tool.name)}, fits ${share(best.fit)}%${scope}`,
    };
  },
};
