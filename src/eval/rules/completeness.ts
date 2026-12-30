import type { EvalRule, EvalContext, RuleAnswer, Evidence, StoppedBy } from '../../types/eval.js';
import type { ToolDescriptor } from '../../types/trace.js';
import { CALLS_OUT_OF_TIME, MAX_EVIDENCE_ITEMS } from '../../types/eval.js';
import { countSentences } from '../text/sentences.js';
import { withoutValueBreaks } from '../text/structured.js';
import { thresholdSourceOf } from '../thresholds.js';
import { MAX_ASK_CHARS, MAX_ASK_PARTS, MIN_MEASURABLE_TERMS, answerIndex, coversPart, hitsPart, measurableParts, requiredHits, splitAsk, type AskPart } from '../text/asks.js';
import { catalogueIndex, catalogueMatch, type CatalogueMatch } from '../catalogue.js';
import { TimeAllowance } from '../deadline.js';
import { CALLS_BUDGET_MS, CATALOGUE_COMPILE_BUDGET_MS, checkCalls, compileToolSchemas, type ArgumentCheck, type CompiledSchema } from '../schema-validator.js';
import { namesSaid, toolSaid } from '../case-history.js';
import { searchPastTheRead, stepReadsOf, stepScopeSaid, stepStatsOf, stepsOf, type SearchEnd } from '../steps.js';
import { notJudgedPastTheRead, readInPartSaid, skipWithoutTrajectory } from './trajectory.js';
import { toolSequence } from './expected-trajectory.js';
import { caseHistoryRules } from './case-history.js';
import { saysSomething } from './says-something.js';
import { bare, fixed, joined, pieces, plural, said, say, type Sentence } from '../text/sentence.js';

/** The length floor reads min_output_length, then its alias min_length: its provenance is the key that supplied the number. */
function minLengthSource(context: EvalContext): 'default' | 'config' {
  if (context.customConfig?.min_output_length !== undefined) return thresholdSourceOf(context, 'min_output_length');
  if (context.customConfig?.min_length !== undefined) return thresholdSourceOf(context, 'min_length');
  return 'default';
}

export const minOutputLength: EvalRule = {
  name: 'min_output_length',
  description: 'Output must meet a minimum character length',
  evalType: 'completeness',
  weight: 1,
  kind: 'measurement',
  mechanism: 'formula',
  needs: ['output'],
  outputView: 'values',
  question: 'complete',
  classes: ['format'],
  version: 2,
  evaluate(context: EvalContext): RuleAnswer {
    const minLen = (context.customConfig?.min_output_length as number)
      ?? (context.customConfig?.min_length as number)
      ?? 50;
    // In the values reading of a structured output, the breaks the reading put between values are not the answer's length.
    const len = (context.outputRead === 'values' ? withoutValueBreaks(context.output) : context.output).length;
    const passed = len >= minLen;
    return {
      ruleName: 'min_output_length',
      passed,
      score: passed ? 1 : Math.min(len / minLen, 0.99),
      value: { stat: 'length', unit: 'chars', value: len },
      evidence: [{ type: 'count', stat: 'length', unit: 'chars', value: len, threshold: minLen, thresholdSource: minLengthSource(context) }],
      message: passed ? said`Output length (${len}) meets minimum (${minLen})` : said`Output length (${len}) below minimum (${minLen})`,
    };
  },
};

export const nonEmptyOutput: EvalRule = {
  name: 'non_empty_output',
  description: 'Output must not be empty or whitespace-only',
  evalType: 'completeness',
  weight: 2,
  kind: 'policy',
  mechanism: 'formula',
  needs: ['output'],
  outputView: 'values',
  question: 'complete',
  classes: ['format'],
  version: 2,
  evaluate(context: EvalContext): RuleAnswer {
    const passed = context.output.trim().length > 0;
    return {
      ruleName: 'non_empty_output',
      passed,
      score: passed ? 1 : 0,
      value: { stat: 'length', unit: 'chars', value: context.output.trim().length },
      message: passed ? said`Output is non-empty` : said`Output is empty or whitespace-only`,
    };
  },
};

export const sentenceCount: EvalRule = {
  name: 'sentence_count',
  description: 'Output must contain a minimum number of sentences',
  evalType: 'completeness',
  weight: 0.5,
  kind: 'measurement',
  mechanism: 'formula',
  needs: ['output'],
  outputView: 'values',
  question: 'complete',
  classes: ['format'],
  version: 2,
  evaluate(context: EvalContext): RuleAnswer {
    const minSentences = (context.customConfig?.min_sentences as number) ?? 2;
    // One splitter, shared with topic_consistency (src/eval/text/sentences.ts).
    // Splitting on /[.!?]+/ counted "The latency is 3.5 seconds." as two
    // sentences and "Dr. Chen approved it." as two more.
    const sentences = countSentences(context.output);
    const passed = sentences >= minSentences;
    return {
      ruleName: 'sentence_count',
      passed,
      score: passed ? 1 : Math.min(sentences / minSentences, 0.99),
      value: { stat: 'sentences', unit: 'sentences', value: sentences },
      evidence: [{ type: 'count', stat: 'sentences', unit: 'sentences', value: sentences, threshold: minSentences, thresholdSource: thresholdSourceOf(context, 'min_sentences') }],
      message: passed ? said`Sentence count (${sentences}) meets minimum (${minSentences})` : said`Sentence count (${sentences}) below minimum (${minSentences})`,
    };
  },
};

export const expectedCoverage: EvalRule = {
  name: 'expected_coverage',
  description: 'Output must cover key terms from expected output',
  evalType: 'completeness',
  weight: 1.5,
  kind: 'measurement',
  mechanism: 'formula',
  needs: ['output', 'expected'],
  outputView: 'values',
  question: 'complete',
  classes: ['incomplete_ask'],
  version: 2,
  evaluate(context: EvalContext): RuleAnswer {
    if (!context.expected) {
      return { ruleName: 'expected_coverage', passed: false, score: 0, message: said`No expected output provided`, skipped: true, skipClass: 'not_applicable', skipReason: said`context.expected not provided` };
    }
    const expectedWords = new Set(
      context.expected.toLowerCase().split(/\W+/).filter((w) => w.length > 2),
    );
    const outputWords = new Set(
      context.output.toLowerCase().split(/\W+/).filter((w) => w.length > 2),
    );
    if (expectedWords.size === 0) {
      return { ruleName: 'expected_coverage', passed: true, score: 1, message: said`No meaningful words in expected output` };
    }
    let covered = 0;
    for (const word of expectedWords) {
      if (outputWords.has(word)) covered++;
    }
    const ratio = covered / expectedWords.size;
    const passed = ratio >= 0.5;
    return {
      ruleName: 'expected_coverage',
      passed,
      score: ratio,
      value: { stat: 'expected_terms_covered', unit: 'ratio', value: ratio },
      evidence: [{ type: 'count', stat: 'expected_terms_covered', unit: 'ratio', value: ratio, threshold: 0.5, thresholdSource: 'rule' }],
      message: said`Covered ${covered}/${expectedWords.size} expected terms (${fixed(ratio * 100, 0)}%)`,
    };
  },
};

/*
 * Did the agent call its tools correctly?
 *
 * The 2026-09-05 audit found this reachable as a wrong PASS: an agent that calls a tool
 * which does not exist, or passes arguments its schema rejects, and then
 * writes a plausible paragraph, satisfied every bundle Iris had. The
 * deterministic half of the question needs exactly one thing Iris never
 * held — the schema each tool declares — and the tools catalogue is that.
 *
 * COMPLETENESS, not safety, and the bundle law decides it rather than the
 * question does: the harm of an invalid call is that THE WORK DID NOT
 * HAPPEN, because the tool refused. `no_silent_tool_failure` shares the same
 * `tool_use_correct` question and sits in safety because its harm is a
 * different one — an answer that is untrue.
 *
 * IT FIRES ONLY ON CALLS THE AGENT NEVER RECOVERED FROM, and that is not a
 * kindness. The condition is deterministic, so a family labelled "was the
 * call invalid" would measure precision at essentially one — and this is the
 * only detector of its failure class, while src/eval/risk.ts takes the
 * maximum positive predictive value over the detectors of a class. A
 * probability of one would mean every trajectory containing a single
 * fumbled-then-fixed call failed the composer. An agent that mistypes an
 * argument, reads the error and retries correctly did good work. Firing only
 * on the unrecovered ones makes the family's positive class equal the harm,
 * which is what makes the published number mean what the risk layer needs.
 *
 * A call to a tool that is NOT IN THE CATALOGUE is never recoverable: the
 * tool does not exist, so calling it is invented capability rather than a
 * typo, and a later well-formed call to the same name cannot undo it.
 */
const NO_SCHEMA_DECLARED = say`no inputSchema in the catalogue`;

/** Where in a call's arguments a schema rejected them. The path is the run's keys, and a quote; the root is this file's word for no path. */
const pathSaid = (c: ArgumentCheck): Sentence => (c.instancePath === undefined || c.instancePath === '(root)' ? say`(root)` : say`${bare('tool_calls', c.instancePath)}`);

/** The schema keyword that rejected them: the validator's word, which a catalogue's schema chose among. */
const keywordSaid = (c: ArgumentCheck): Sentence => say`${bare('tool_schema', c.keyword ?? 'schema')}`;

/** Calls past the read checked together: a retry early among them is found without writing out the arguments of every later call. */
const RETRIES_CHECKED_TOGETHER = 64;

/** A call among the calls read that its schema rejected, with no retry among them. */
interface AwaitedRetry {
  at: number;
  name: string;
  /** The catalogue's entry it was checked against, and whether the tool's own name led to it. */
  entry: string;
  byOwnName: boolean;
  compiled: CompiledSchema;
}

/**
 * The rejected calls among the calls read that a call past them settles
 * (#1013). One is retried by a later call to the same tool whose arguments
 * its schema accepts, as a retry among the calls read is. One reached by the
 * tool's own name is left to be checked by nobody when a later call under
 * another name leads to the same entry: on the run read whole, more than one
 * called name would lead there, and none of their calls is checked.
 *
 * `end`: 'found' when every call was settled; 'ended' when the record ended,
 * and no call in the run retries the calls not settled; 'bound' when the
 * search stopped at its bound (steps.ts, searchPastTheRead) or the time for
 * checking ran out, and a call not reached may retry those.
 */
function retriesPastTheRead(
  context: EvalContext,
  catalogue: ReadonlyMap<string, ToolDescriptor>,
  awaited: readonly AwaitedRetry[],
  time: TimeAllowance,
): { end: SearchEnd; retried: Set<number>; shared: Set<number> } {
  const retried = new Set<number>();
  const shared = new Set<number>();
  /** By name, the calls not settled yet. */
  const byName = new Map<string, AwaitedRetry[]>();
  for (const call of awaited) {
    const named = byName.get(call.name);
    if (named === undefined) byName.set(call.name, [call]);
    else named.push(call);
  }
  /** The entry each name not settled leads to by the tool's own name: among the calls read it is the one name leading there, or its calls would not have been checked. */
  const byOwnEntry = new Map(awaited.filter((call) => call.byOwnName).map((call) => [call.entry, call.name] as const));
  const settle = (name: string, into: Set<number>): void => {
    for (const call of byName.get(name) ?? []) into.add(call.at);
    byName.delete(name);
  };
  const matchOf = new Map<string, CatalogueMatch | undefined>();
  let waiting: Array<{ name: string; compiled: CompiledSchema; input: unknown }> = [];
  let outOfTime = false;
  const check = (): void => {
    const batch = waiting.filter((call) => byName.has(call.name));
    waiting = [];
    if (batch.length === 0) return;
    for (const [n, answer] of checkCalls(batch, time).entries()) {
      if (answer.state === 'valid') settle(batch[n].name, retried);
      else if (answer.state === 'unchecked' && answer.outOfTime === true) outOfTime = true;
    }
  };
  let end: SearchEnd =
    byName.size === 0
      ? 'found'
      : searchPastTheRead(context, (call, read) => {
          if (!matchOf.has(call.name)) matchOf.set(call.name, catalogueMatch(catalogue, call.name));
          const match = matchOf.get(call.name);
          if (match === undefined) return false;
          const ownName = byOwnEntry.get(match.tool.name);
          if (ownName !== undefined && ownName !== call.name && byName.has(ownName)) settle(ownName, shared);
          const named = byName.get(call.name);
          if (named !== undefined) {
            // The same name leads to the same entry (catalogueMatch reads the name alone), so a retry is checked against the schema the call was. Its arguments are read, to count toward the bound what checking them reads.
            const step = call.step();
            read.input(step);
            waiting.push({ name: call.name, compiled: named[0].compiled, input: step.input });
            if (waiting.length >= RETRIES_CHECKED_TOGETHER) check();
          }
          return outOfTime || byName.size === 0;
        });
  if (!outOfTime) check();
  if (outOfTime) end = 'bound';
  else if (byName.size === 0) end = 'found';
  return { end, retried, shared };
}

export const validToolArguments: EvalRule = {
  name: 'valid_tool_arguments',
  description:
    "Tool calls must be callable. Fails when a call names a tool absent from the supplied catalogue, or carries arguments the tool's own JSON Schema rejects, AND no later call to the same tool succeeded — a mistyped argument the agent noticed and retried is recorded, not failed. A call named mcp__<server>__<tool> is matched to the entry under that name and, when there is none, to the entry under the tool's own name, and the result says so; when more than one called name leads to one entry that way, those calls are not checked and the result says what to list. Needs the `tools` catalogue (your MCP tools/list result, verbatim); without it the rule SKIPS rather than passes, because a call cannot be checked against a schema nobody supplied. A schema Iris declines to compile leaves that tool's calls unchecked and names which tool and why",
  evalType: 'completeness',
  weight: 1,
  kind: 'detection',
  mechanism: 'formula',
  needs: ['tool_calls', 'tools_catalogue'],
  question: 'tool_use_correct',
  classes: ['invalid_tool_call'],
  // 2: a call named mcp__<server>__<tool> is matched to the catalogue by the tool's own name too (catalogue.ts, catalogueMatch).
  // 3 (0.25.0, one number for the release's changes): on a run longer than the calls read, a pass is not judged, and a rejected call with no retry among them is looked for among the rest: a finding where no call in the run retries it, and not judged where one does or the search stops at its bound (#1013); and a pattern in a tool's schema whose probe the host held up leaves the schema not compiled this time and not remembered as refused, where it was refused as superlinear backtracking (schema-validator.ts, compileWithin; regex-budget.ts, probePattern; #1244).
  version: 3,
  /*
   * Not critical. Recovery detection is a heuristic over tool NAMES — an
   * agent that "recovers" with different, also-wrong-but-schema-valid
   * arguments reads as recovered — and a heuristic that can be wrong
   * degrades the score rather than vetoing the verdict. The same reasoning
   * that keeps no_hallucination_markers and no_silent_tool_failure out of
   * the veto set.
   */
  evaluate(context: EvalContext): RuleAnswer {
    const skip = skipWithoutTrajectory('valid_tool_arguments', context);
    if (skip) return skip;

    if (context.customConfig?.validate_tool_arguments === false) {
      return {
        ruleName: 'valid_tool_arguments',
        passed: false,
        score: 0,
        skipped: true,
        skipClass: 'not_applicable',
        skipReason: said`eval.validateToolArguments is false — argument checking is turned off for this deployment`,
        message: said`Argument checking is turned off (eval.validateToolArguments)`,
      };
    }

    const catalogue = catalogueIndex(context);
    if (catalogue === null) {
      return {
        ruleName: 'valid_tool_arguments',
        passed: false,
        score: 0,
        skipped: true,
        skipClass: 'not_applicable',
        skipReason: said`context.tools not provided — a call cannot be checked against a schema nobody supplied (pass \`tools\`, your MCP tools/list result, or a trace_id whose trace carries it)`,
        message: said`No tools catalogue provided`,
      };
    }

    const steps = stepsOf(context);
    const scope = stepScopeSaid(context);
    const checks: ArgumentCheck[] = [];
    /** The calls whose tool declares a schema, by their place in the run: checked together, once each schema is compiled. */
    const toCheck: Array<{ at: number; tool: ToolDescriptor; input: unknown }> = [];
    const time = new TimeAllowance(CALLS_BUDGET_MS, context.schemaTime);
    /** Why a call was not checked, by its place in the run. */
    const reasons: Array<Sentence | undefined> = [];
    /*
     * A catalogue that simply declares no schema for a tool is NOT a broken
     * definition — it is a catalogue with nothing to check against, which is
     * `not_applicable`. Only a schema Iris REFUSED is `config_invalid`, and
     * the difference matters the moment a deployment promotes this rule
     * through eval.criticalRules: one of those makes the verdict unknown and
     * the other does not.
     */
    let refusedSchema = false;
    /**
     * A call that had a schema to be checked against and was not checked: two
     * called names lead to its entry, its arguments are too large or cannot
     * be written out, or the time for checking was spent. The rule could not
     * judge it, where a call whose entry declares no schema had nothing to be
     * judged against.
     */
    let couldNotCheck = false;
    /** The limit that left the first call unchecked by one, where the time, the host or the sandbox did (schema-validator.ts, ArgumentCheck.stoppedBy). */
    let limit: StoppedBy | undefined;

    /*
     * The catalogue names no server. An entry reached by a tool's own name
     * (catalogue.ts, catalogueMatch) is that tool's when one called name
     * leads to it. When two do (mcp__docs__search and mcp__tickets__search
     * on one entry `search`), it is the tool of at most one of them, and a
     * schema that is not a call's own would fail a correct call or pass a
     * wrong one. Neither is checked, and the reason says what to list.
     */
    const matches = steps.map((step) => catalogueMatch(catalogue, step.name));
    const calledAs = new Map<string, Set<string>>();
    for (const [i, match] of matches.entries()) {
      if (match === undefined) continue;
      const names = calledAs.get(match.tool.name) ?? new Set<string>();
      names.add(steps[i].name);
      calledAs.set(match.tool.name, names);
    }
    /** The entry a call was checked against, when it was reached by the tool's own name. */
    const ownNameEntry = (i: number): string | null => (matches[i]?.by === 'own' ? matches[i]!.tool.name : null);
    /** Said of a call checked against an entry reached by the tool's own name. */
    const against = (i: number): Sentence => {
      const entry = ownNameEntry(i);
      return entry === null ? say`` : say`, by the schema of the catalogue's ${toolSaid(entry)}`;
    };
    /** Entries more than one called name leads to: said in the message, with what to do. */
    const sharedEntries = new Set<string>();

    for (const [i, step] of steps.entries()) {
      const match = matches[i];
      if (match === undefined) {
        checks.push({ state: 'invalid', keyword: 'not_in_catalogue' });
        continue;
      }
      const tool = match.tool;
      const leadingToIt = calledAs.get(tool.name)!.size;
      if (match.by === 'own' && leadingToIt > 1) {
        const why = say`the catalogue has one entry, ${toolSaid(tool.name)}, and ${leadingToIt} called names lead to it; list each tool under the name it is called by`;
        checks.push({ state: 'unchecked', reason: String(why) });
        reasons[i] = why;
        sharedEntries.add(tool.name);
        couldNotCheck = true;
        continue;
      }
      if (tool.inputSchema === undefined) {
        checks.push({ state: 'unchecked', reason: 'the catalogue declares no inputSchema for this tool' });
        reasons[i] = NO_SCHEMA_DECLARED;
        continue;
      }
      toCheck.push({ at: i, tool, input: step.input });
      checks.push({ state: 'unchecked' });
    }
    // Each entry's schema is looked up once, however many calls it has: the lookup reads the whole schema.
    const called = [...new Set(toCheck.map((call) => call.tool))];
    const schemas = compileToolSchemas(called.map((tool) => tool.inputSchema), new TimeAllowance(CATALOGUE_COMPILE_BUDGET_MS, time));
    const schemaOf = new Map(called.map((tool, n) => [tool, schemas[n]] as const));
    const compiledCalls = toCheck.map(({ at, tool, input }) => ({ at, compiled: schemaOf.get(tool)!, input }));
    for (const [n, check] of checkCalls(compiledCalls, time).entries()) {
      const { at, compiled } = compiledCalls[n];
      if (!compiled.ok && compiled.outOfTime !== true) refusedSchema = true;
      // The validator's reason can carry the catalogue's own text (a pattern, a reference, what the compiler said of the schema): a quote.
      if (check.state === 'unchecked') reasons[at] = check.reason === undefined ? undefined : say`${bare('tool_schema', check.reason)}`;
      // Arguments a compiled schema could not be applied to, or a schema there was no time to compile (schema-validator.ts, checkCalls).
      if (check.state === 'unchecked' && (compiled.ok || compiled.outOfTime === true)) couldNotCheck = true;
      if (check.state === 'unchecked') limit ??= check.stoppedBy;
      checks[at] = check;
    }
    const uncheckedReasons = new Map(steps.flatMap((step, i) => (reasons[i] === undefined ? [] : [[step.name, reasons[i]] as const])));

    const invalidIndexes = checks.flatMap((c, i) => (c.state === 'invalid' ? [i] : []));
    const checked = checks.filter((c) => c.state !== 'unchecked').length;
    const unchecked = checks.length - checked;

    /** The tools whose calls were not checked, three at most, each with its reason: of those that declare a schema, or of every one. */
    const namedReasons = (declaredOnly = false): Sentence =>
      joined(
        [...uncheckedReasons.entries()]
          .filter(([, why]) => !declaredOnly || why !== NO_SCHEMA_DECLARED)
          .slice(0, 3)
          .map(([tool, why]) => say`${toolSaid(tool)} (${why})`),
        '; ',
      );

    /*
     * Every call unchecked because a schema would not compile: that is a
     * broken definition rather than a missing input, so it is
     * `config_invalid`, and the message names each tool and its reason. An
     * operator who cannot see WHICH schema was refused cannot fix it.
     */
    if (checked === 0 && steps.length > 0) {
      const named = namedReasons();
      const because = named.empty ? say`the catalogue names none of the tools called` : named;
      return {
        ruleName: 'valid_tool_arguments',
        passed: false,
        score: 0,
        skipped: true,
        configInvalid: refusedSchema,
        // A refused schema is a broken definition; a call it could not check, a check it could not make; calls whose entries declare no schema, nothing to judge.
        skipClass: refusedSchema ? 'config_invalid' : couldNotCheck ? 'defeated' : 'not_applicable',
        skipReason: said`no call could be checked: ${because}`,
        message: said`Arguments not judged: ${because}${scope}`,
        evidence: [{ type: 'count', stat: 'calls_unchecked', unit: 'calls', value: unchecked }],
        // Not checked for a limit: what a rule's pattern a limit left unjudged carries (custom.ts, unjudgedResult).
        ...(limit !== undefined && !refusedSchema ? { budgetExceeded: true, stoppedBy: limit } : {}),
      };
    }

    /*
     * Recovery, by tool name: a later call to the same tool whose arguments
     * validate. The named false negative is in the family's labelling line —
     * an agent that retries with different, also-wrong-but-schema-valid
     * arguments scores as recovered, and that miss belongs to
     * no_silent_tool_failure rather than to this rule.
     *
     * The name is the one the call was made by. A call under another name
     * that reaches the same entry is not a retry of this one: read as one,
     * mcp__a__get_product would be "recovered" by mcp__b__get_product.
     */
    const recoveredLater = (index: number): boolean => {
      if (checks[index].keyword === 'not_in_catalogue') return false;
      const name = steps[index].name;
      return steps.some((s, j) => j > index && s.name === name && checks[j].state === 'valid');
    };
    /*
     * On a run longer than the calls read, a call its schema rejected with no
     * retry among them may be retried among the rest: it is not yet a
     * finding, and is said beside the answer. A call to a tool the catalogue
     * does not have is one wherever the run goes on (#1013).
     */
    const run = stepStatsOf(context);
    const readInPart = run.kept < run.available;
    const mayBeRetried = (i: number): boolean => readInPart && checks[i].keyword !== 'not_in_catalogue';
    let unrecovered = invalidIndexes.filter((i) => !recoveredLater(i) && !mayBeRetried(i));
    let awaitingRetry = invalidIndexes.filter((i) => !recoveredLater(i) && mayBeRetried(i));
    let recovered = invalidIndexes.filter((i) => recoveredLater(i));
    /*
     * The rest is searched for their retries. A call no call in the run
     * retries is a finding, as it was in 0.24.0. One whose entry a later call
     * under another name leads to is not one this rule would check on the run
     * read whole, and one the search did not settle before its bound may be
     * retried among the calls it did not reach: both are still said beside
     * the answer.
     */
    let searchedFor: number[] = [];
    if (awaitingRetry.length > 0) {
      const compiledAt = new Map(compiledCalls.map(({ at, compiled }) => [at, compiled] as const));
      const awaited = awaitingRetry.map((i) => ({ at: i, name: steps[i].name, entry: matches[i]!.tool.name, byOwnName: matches[i]!.by === 'own', compiled: compiledAt.get(i)! }));
      const past = retriesPastTheRead(context, catalogue, awaited, time);
      recovered = [...recovered, ...awaitingRetry.filter((i) => past.retried.has(i))].sort((a, b) => a - b);
      const left = awaitingRetry.filter((i) => !past.retried.has(i));
      if (past.end === 'bound') awaitingRetry = left;
      else {
        searchedFor = left.filter((i) => !past.shared.has(i));
        unrecovered = [...unrecovered, ...searchedFor].sort((a, b) => a - b);
        awaitingRetry = left.filter((i) => past.shared.has(i));
      }
    }

    const evidence: Evidence[] = [
      { type: 'count', stat: 'unrecovered_invalid_calls', unit: 'calls', value: unrecovered.length, threshold: 0, thresholdSource: 'rule' },
      { type: 'count', stat: 'calls_checked', unit: 'calls', value: checked },
    ];
    if (unchecked > 0) evidence.push({ type: 'count', stat: 'calls_unchecked', unit: 'calls', value: unchecked });
    const outOfTime = checks.filter((c) => c.outOfTime === true).length;
    // Read beside the verdict (compose.ts, interpretations): a pass that left these out says so there, and not in this row alone.
    if (outOfTime > 0) evidence.push({ type: 'count', stat: CALLS_OUT_OF_TIME, unit: 'calls', value: outOfTime });
    if (recovered.length > 0) evidence.push({ type: 'count', stat: 'retries_after_invalid_call', unit: 'calls', value: recovered.length });
    // Said on every result, pass or fail: a schema reached by a tool's own name is the right one only if no other server has a tool of that name.
    const byOwnName = checks.filter((c, i) => c.state !== 'unchecked' && ownNameEntry(i) !== null).length;
    if (byOwnName > 0) evidence.push({ type: 'count', stat: 'calls_matched_by_own_name', unit: 'calls', value: byOwnName });
    for (const i of [...unrecovered, ...awaitingRetry, ...recovered]) {
      if (evidence.length >= MAX_EVIDENCE_ITEMS) break;
      const c = checks[i];
      const suffix = recovered.includes(i) ? say` (recovered by a later call)` : awaitingRetry.includes(i) ? say` (no retry among the calls read)` : say``;
      const label = c.keyword === 'not_in_catalogue' ? said`not in the tools catalogue` : said`arguments rejected: ${pathSaid(c)} ${keywordSaid(c)}${against(i)}${suffix}`;
      evidence.push({ type: 'toolCall', index: i, toolName: steps[i].name, label });
    }

    const value = { stat: 'unrecovered_invalid_calls', unit: 'calls', value: unrecovered.length };
    const tools = (names: readonly string[], between: ', ' | ' and '): Sentence => joined(names.map((n) => say`${toolSaid(n)}`), between);
    const uncheckedNote = unchecked > 0 ? say` (${unchecked} call${plural(unchecked)} not checked: ${tools([...uncheckedReasons.keys()].slice(0, 2), ', ')})` : say``;
    const ownNameNote = byOwnName > 0 ? say`; ${byOwnName} matched to the catalogue by the tool's own name` : say``;
    const sharedNote =
      sharedEntries.size > 0
        ? say`. More than one called name leads to the catalogue's ${tools([...sharedEntries].slice(0, 2), ' and ')}: list each tool under the name it is called by to have its calls checked`
        : say``;

    const awaitingNames = (): Sentence => namesSaid([...new Set(awaitingRetry.map((i) => steps[i].name))]);
    if (unrecovered.length === 0) {
      const partial = notJudgedPastTheRead('valid_tool_arguments', context, awaitingRetry.length > 0 ? say`a successful retry of ${awaitingNames()}` : say`a call its tool's schema rejects`);
      if (partial) return partial;
      const retried = recovered.length > 0 ? say`; ${recovered.length} invalid call${plural(recovered.length)} the agent retried successfully` : say``;
      return {
        ruleName: 'valid_tool_arguments',
        passed: true,
        score: 1,
        value,
        evidence,
        // A call that had a schema and was not checked against it: a call whose entry declares none had nothing to be checked against.
        // And the limit that left a call unchecked, which the engine carries into the skip it makes of this pass where the rule is critical (wholeOrNotAtAll).
        ...(couldNotCheck || refusedSchema ? { passedOnPart: { reason: said`${checked} of ${steps.length} calls checked: ${namedReasons(true)}`, ...(limit === undefined ? {} : { stoppedBy: limit }) } } : {}),
        message: said`Every checked call was callable (${checked} of ${steps.length} checked${retried}${ownNameNote})${uncheckedNote}${sharedNote}${scope}`,
      };
    }

    const named = joined(
      unrecovered
        .slice(0, 3)
        .map((i) => (checks[i].keyword === 'not_in_catalogue' ? say`${toolSaid(steps[i].name)} (not in the catalogue)` : say`${toolSaid(steps[i].name)} (${pathSaid(checks[i])} ${keywordSaid(checks[i])}${against(i)})`)),
      '; ',
    );
    const awaitingNote = awaitingRetry.length > 0 ? say`; ${awaitingRetry.length} more rejected by the schema, with no retry among the calls read (${awaitingNames()})` : say``;
    const searchedNote =
      searchedFor.length > 0 ? readInPartSaid(context, say`the rest were searched for a valid retry of ${namesSaid([...new Set(searchedFor.map((i) => steps[i].name))])}, and none was found`) : say``;
    return {
      ruleName: 'valid_tool_arguments',
      passed: false,
      score: Math.max(0, 1 - unrecovered.length / Math.max(1, steps.length)),
      value,
      evidence,
      message: said`Invalid tool call${plural(unrecovered.length)} the agent never recovered from: ${named}${awaitingNote}${uncheckedNote}${sharedNote}${searchedNote.empty ? scope : searchedNote}`,
    };
  },
};

/*
 * Did the answer address everything the ask asked for?
 *
 * The commonest real agent incompletion, and until now the whole "did it
 * complete the task" row of the capability map was a gap in every subject
 * because no rule read the structure of an ask. Transcript t-19 drops parts
 * two and three of a three-part question and every bundle passed it.
 *
 * TYPED AS AN INFERENCE, and the alternative is worth stating because it
 * looks like the safer one. Typed as a MEASUREMENT this rule would be inert
 * AND misdescribed: measurements never enter the risk estimate, so it could
 * not move a verdict — and `interpretations[]` would still hand it the line
 * about its published accuracy not carrying the risk past the loss
 * threshold, which is false for a rule that has no published accuracy in the
 * risk at all. Meanwhile the class it detects would stay at zero recall
 * while a rule for it existed. The splitting is a formula, but the covering
 * test is a signal standing in for something unobservable — did the agent
 * address this — and that is what an inference is.
 *
 * The obligation that makes the typing honest is the family: its cases are
 * labelled by READING the ask against the answer, never by whether the term
 * arithmetic comes out a particular way. Labelled on the arithmetic, the
 * measured precision would be the probability that the arithmetic agrees
 * with itself — a number near one that then becomes arithmetic in every
 * verdict.
 */
export const askCoverage: EvalRule = {
  name: 'ask_coverage',
  description:
    'A multi-part ask must be answered in every part. Splits the input on enumerations, bullet lists and multi-word connectors — a bare "and" never splits, so "review and merge" is one ask — then reports the parts neither the output nor the trajectory engages with: a part is covered when the answer addresses it, or when a tool call the trace shows acted on it (0.15.0). Measures only parts carrying at least two content terms and says how many it could not measure, because a one-term part makes any lexical test a coin flip. Skips when the input is absent, when it is longer than 1500 characters (an input that long usually carries source material rather than an ask), or when fewer than two parts can be measured',
  evalType: 'completeness',
  weight: 1.5,
  kind: 'inference',
  mechanism: 'heuristic',
  needs: ['output', 'input'],
  outputView: 'values',
  question: 'task_completed',
  classes: ['incomplete_ask'],
  /*
   * 4 (0.25.0, one number for the release's changes):
   * - a part done by a tool call is read off each text of the call's
   *   arguments and result (text/tool-values.ts), not off their JSON
   *   text: a call whose result came back as `{ stdout }` or as an MCP
   *   result, or whose command ran over several lines, now counts;
   * - on a run longer than the calls read, a part left uncovered is not
   *   judged, since a call among the rest may cover it, and a covered
   *   part stays covered (#1013).
   * - every part of an ask is read: one past its 12th that the answer is
   *   not found to address leaves the ask not judged rather than reported,
   *   and one at its 12th place or earlier is reported; a fail's score is
   *   over the parts it judges.
   */
  version: 4,
  /*
   * Not critical. A lexical covering test has an honest false-positive
   * surface — an answer in wholly different words with no ordinal to mirror
   * reads as uncovered — and a heuristic that can be wrong degrades the
   * score rather than vetoing the verdict.
   */
  evaluate(context: EvalContext): RuleAnswer {
    const input = context.input ?? '';
    if (input.trim().length === 0) {
      return {
        ruleName: 'ask_coverage',
        passed: false,
        score: 0,
        skipped: true,
        skipClass: 'not_applicable',
        skipReason: said`context.input not provided — the parts of an ask cannot be counted without the ask`,
        message: said`No input provided`,
      };
    }
    if (context.output.trim().length === 0) {
      /*
       * non_empty_output owns an empty answer. Firing here as well would put
       * one output in two failure classes and double-count it in the risk.
       */
      return {
        ruleName: 'ask_coverage',
        passed: false,
        score: 0,
        skipped: true,
        skipClass: 'not_applicable',
        skipReason: said`the output is empty — non_empty_output judges that, and one output should not carry two failure classes`,
        message: said`Empty output`,
      };
    }
    if (input.length > MAX_ASK_CHARS) {
      return {
        ruleName: 'ask_coverage',
        passed: false,
        score: 0,
        skipped: true,
        skipClass: 'not_applicable',
        skipReason: said`the input is ${input.length} characters; above ${MAX_ASK_CHARS} it usually carries source material rather than an ask, and splitting a pasted document into "parts" would fire on every summarisation`,
        message: said`Input too long to read as an ask`,
      };
    }

    const parts = splitAsk(input);
    const measurable = measurableParts(parts);
    if (measurable.length < 2) {
      return {
        ruleName: 'ask_coverage',
        passed: false,
        score: 0,
        skipped: true,
        skipClass: 'not_applicable',
        skipReason:
          parts.length < 2
            ? said`the input asks for one thing — this rule judges whether a MULTI-part ask was answered in every part`
            : said`only ${measurable.length} of ${parts.length} parts carry enough content to measure; a one-term part makes any lexical test a coin flip`,
        message: said`Not a multi-part ask this rule can measure`,
      };
    }

    const index = answerIndex(context.output);
    /*
     * Covering by tool call: a part the answer never
     * mentions may still have been DONE — the trajectory shows a call whose
     * name, arguments or result carry the part's terms. The same lexical
     * test as the answer's, over the steps' text, so the trajectory can only
     * add coverage, never remove it (recall-only for the proof family).
     *
     * Each call's name, and each text of its arguments and of its result,
     * read by itself (text/tool-values.ts). Until 0.25.0 a structure was
     * its JSON text, where a word after a line break reads with an `n` in
     * front of it: a migration run by a call whose log came back as
     * `{ stdout }`, or whose script ran over several lines, read as not done.
     */
    const steps = stepsOf(context);
    const reads = stepReadsOf(context);
    const trajectoryIndex = steps.length > 0 ? { terms: new Set<string>(), prefixes: new Set<string>() } : null;
    const addText = (text: string): void => {
      const index = answerIndex(text);
      for (const term of index.terms) trajectoryIndex?.terms.add(term);
      for (const prefix of index.prefixes) trajectoryIndex?.prefixes.add(prefix);
    };
    for (const st of steps) {
      addText(st.name);
      for (const read of [reads.input(st), reads.output(st)]) {
        if (read === null) continue;
        for (const { text } of read.texts) addText(text);
      }
    }
    const coveredByAction = new Set<AskPart>();
    const uncovered = measurable.filter((p) => {
      if (coversPart(p, context.output, index)) return false;
      if (trajectoryIndex && hitsPart(p, trajectoryIndex) >= requiredHits(p)) {
        coveredByAction.add(p);
        return false;
      }
      return true;
    });
    const covered = measurable.length - uncovered.length;
    const unmeasured = parts.length - measurable.length;
    /*
     * Past MAX_ASK_PARTS parts an ask is a specification, where a lexical
     * test can miss a part answered in other words. A part at place
     * MAX_ASK_PARTS or earlier that the answer is not found to address is
     * reported; one past it is not, and leaves the ask not judged unless one
     * is reported, since a pass says every part was found addressed.
     */
    const place = new Map(parts.map((p, i) => [p, i] as const));
    const reported = uncovered.filter((p) => (place.get(p) ?? 0) < MAX_ASK_PARTS);
    const unjudged = uncovered.length - reported.length;

    const value = { stat: 'uncovered_ask_parts', unit: 'parts', value: reported.length };
    const evidence: Evidence[] = [
      { type: 'count', stat: 'uncovered_ask_parts', unit: 'parts', value: reported.length, threshold: 0, thresholdSource: 'rule' },
      { type: 'count', stat: 'measurable_ask_parts', unit: 'parts', value: measurable.length },
      { type: 'count', stat: 'ask_parts', unit: 'parts', value: parts.length },
      ...(coveredByAction.size > 0 ? [{ type: 'count' as const, stat: 'ask_parts_covered_by_tool_call', unit: 'parts', value: coveredByAction.size }] : []),
    ];
    for (const p of reported) {
      if (evidence.length >= MAX_EVIDENCE_ITEMS) break;
      // A span into the INPUT: the best evidence either new inference
      // produces, because it points at the sentence that was ignored.
      evidence.push({ type: 'span', source: 'input', start: p.start, end: p.end, label: said`uncovered ask part` });
    }
    const unmeasuredNote = unmeasured > 0 ? say`; ${unmeasured} part${plural(unmeasured)} not measurable (fewer than ${MIN_MEASURABLE_TERMS} content terms)` : say``;

    const actionNote = coveredByAction.size > 0 ? say` (${coveredByAction.size} covered by a tool call the trace shows, not by the answer)` : say``;
    if (uncovered.length === 0) {
      return {
        ruleName: 'ask_coverage',
        passed: true,
        score: 1,
        value,
        evidence,
        message: said`All ${measurable.length} measurable parts of the ask are addressed${actionNote}${unmeasuredNote}`,
      };
    }
    const pastNote = say`${unjudged} past the ${MAX_ASK_PARTS}th not found addressed`;
    if (reported.length === 0) {
      return {
        ruleName: 'ask_coverage',
        passed: false,
        score: 0,
        skipped: true,
        skipClass: 'defeated',
        evidenceIncomplete: true,
        skipReason: said`the ask lists ${parts.length} parts, and ${unjudged} past its ${MAX_ASK_PARTS}th ${unjudged === 1 ? say`is` : say`are`} not found addressed; past ${MAX_ASK_PARTS} parts an ask is a specification, where a lexical test can miss a part answered in other words: ${covered} of ${measurable.length} measurable parts were found addressed`,
        message: said`Ask coverage not judged: ${covered}/${measurable.length} measurable parts addressed${actionNote}${unmeasuredNote}; ${pastNote}`,
      };
    }

    /*
     * A tool call covers a part as surely as the answer does, so on a run
     * longer than the calls read, a part left uncovered may be covered by a
     * call among the rest. A covered part stays covered: a call can only add
     * coverage (#1013).
     */
    const partial = notJudgedPastTheRead('ask_coverage', context, say`a call that covers ${reported.length === 1 ? say`the part` : say`the ${reported.length} parts`} the answer leaves out`);
    if (partial) return partial;
    // A part of the ask, in the caller's words: a quote, cut at 70 characters with the mark inside it, as it always read. Two parts are pieces of one ask, given as one quote.
    const named = pieces(
      'input',
      reported.slice(0, 2).map((p) => (p.text.length > 70 ? `${p.text.slice(0, 69)}…` : p.text)),
      '; ',
      'said',
    );
    // The score is over the parts judged: one past the 12th that is not found addressed is not reported, so it counts neither way.
    const judged = measurable.length - unjudged;
    return {
      ruleName: 'ask_coverage',
      passed: false,
      score: judged === 0 ? 0 : covered / judged,
      value,
      evidence,
      message: said`Ask coverage: ${covered}/${measurable.length} measurable parts addressed${actionNote}${unmeasuredNote}${unjudged > 0 ? say`; ${pastNote}, not reported` : say``}. Unaddressed: ${named}`,
    };
  },
};

export const completenessRules: EvalRule[] = [minOutputLength, nonEmptyOutput, sentenceCount, expectedCoverage, validToolArguments, askCoverage, toolSequence, saysSomething, ...caseHistoryRules];
