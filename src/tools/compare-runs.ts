import { z } from 'zod';
import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import type { IStorageAdapter } from '../types/query.js';
import { LOCAL_TENANT, type TenantId } from '../types/tenant.js';
import { strictInput } from './strict-input.js';
import { describeTool, ERROR_ENVELOPE_SENTENCE } from './describe.js';
import { advertisedOutput } from './advertise.js';
import { guarded, respond } from './respond.js';
import { bare, plural, quoted, said, say, sentenceSaid } from '../eval/text/sentence.js';
import { fenced, untrustedField } from './untrusted.js';
import { compareRuns, RULE_ALPHA } from '../eval/compare.js';
import type { JudgedUnder } from '../types/eval.js';
import { irisError } from './errors.js';

/*
 * "Did my change make it worse?"
 *
 * Every competitor answers this from a test suite you wrote, which means the
 * answer only covers what you thought to write down. This answers it from
 * the traces Iris already holds — deterministically, locally, and without a
 * model call.
 *
 * The design decision that shows up in the response shape: this tool is
 * allowed to say it cannot tell, and it says so with a number attached.
 * `worse` and `better` are separate booleans rather than one direction
 * field precisely so that "neither" is representable and is the default.
 * Since 0.14.0 there is a third answer, `equivalent_within`, which is
 * not the absence of a difference but a positive finding with a margin,
 * and only against a margin the caller chose. `call` is the one word that
 * carries all of it: worse, better, equivalent or undetermined.
 *
 * A rule that did not run on a case is neither a pass nor a failure there.
 * Each rule row carries how many cases it ran on, `coverage` names the
 * rules that ran on fewer cases in the second run, and `better` is not
 * declared while any did.
 */

const runSummarySchema = z.looseObject({
  run_id: z.string(),
  n: z.number().describe('evaluations counted, one per trace (most recent wins)'),
  passed: z.number(),
  not_checked: z.number().describe('of n, the verdicts that were not checked: in the rate, and not failures'),
  rate: z.number().nullable().describe('pass rate, null when the run is empty'),
  interval: z.looseObject({ lo: z.number(), hi: z.number() }).nullable().describe('95% Wilson interval on that rate'),
  agent_names: z.array(z.string()),
  engine_versions: z.array(z.string()),
  ruleset_hashes: z.array(z.string()),
  config_hashes: z.array(z.string()),
  superseded: z.number().describe('older evaluations collapsed away, so a re-run case is not counted twice'),
  unfinished: z.number().describe('of n, the verdicts left without some checks for want of time that evaluate_runs can finish in this run; summary names the call'),
});

const differenceSchema = z.looseObject({ delta: z.number(), lo: z.number(), hi: z.number(), significant: z.boolean().describe('the interval excludes zero') });

const ruleDeltaSchema = z.looseObject({
  rule: z.string(),
  failed_before: z.number(),
  failed_after: z.number(),
  delta: z.number(),
  judged_before: z.number().describe('cases the rule ran on in the first run; its rate and test are over these'),
  judged_after: z.number().describe('cases the rule ran on in the second run'),
  difference: differenceSchema.nullable().describe("this rule's pass-rate difference where it ran, 90% Newcombe; null when it ran on no case in one run"),
  test: z.enum(['mcnemar-exact', 'newcombe-z']).nullable().describe("behind p: McNemar exact on this rule's discordant pairs when paired, else the Newcombe interval inverted"),
  p: z.number().nullable().describe('one-sided in the regression direction; null when the rule ran in only one run'),
  q: z.number().nullable().describe('Benjamini–Hochberg over every rule tested; read this, not p'),
  worse: z.boolean().describe(`true ONLY at q ≤ ${RULE_ALPHA} in the regression direction`),
});

const equivalenceSchema = z.looseObject({
  margin: z.number().describe('δ, a pass-rate difference'),
  margin_source: z.enum(['caller']).describe('always the margin the caller supplied'),
  interval: z.looseObject({ lo: z.number(), hi: z.number() }).describe('the 90% Newcombe interval on the difference, over every case (the paired method when the runs pair)'),
  with_no_counterpart: z
    .looseObject({ lo: z.number(), hi: z.number() })
    .optional()
    .describe('how far the interval reaches with each case that has no counterpart counted as a pair, at both ends'),
  holds: z.boolean().describe('the whole 90% interval lies inside (−δ, +δ), as the runs stand, with the cases left unfinished counted the other way, and at with_no_counterpart'),
});

const coverageChangeSchema = z.looseObject({
  rule: z.string(),
  judged_before: z.number().describe('cases it ran on in the first run'),
  of_before: z.number().describe('cases in the first run'),
  judged_after: z.number(),
  of_after: z.number(),
  on_shared: z.number().nullable().describe('shared cases it ran on in one run and not the other; null unpaired'),
});

const criticalRiseSchema = z.looseObject({
  rule: z.string(),
  before: z.number().describe('cases it fired on in the first run'),
  after: z.number(),
  new_on: z.array(z.string()).describe('shared case keys where it fires now and did not before'),
});

const discordantSchema = z.looseObject({
  case_key: z.string(),
  before: z.looseObject({ eval_id: z.string(), trace_id: z.string().nullable(), passed: z.boolean() }),
  after: z.looseObject({ eval_id: z.string(), trace_id: z.string().nullable(), passed: z.boolean() }),
  direction: z.enum(['regressed', 'recovered']).describe('regressed: passed before, failed after'),
  rules: z.array(z.looseObject({ rule: z.string(), before: z.boolean(), after: z.boolean() })).describe('the rules whose pass/fail differ'),
  not_judged_after: z.array(z.string()).describe('rules that judged this case before and did not after'),
});

export const compareRunsOutputSchema = z.looseObject({
  untrusted: untrustedField,
  comparable: z.boolean().describe('false when the runs measure different things, and nothing is compared unless forced; and when the first run is not finished and no word is settled without it, or passes of the second that were left without checks could make it worse: the numbers are then given as the runs stand'),
  incomparable_because: z.array(z.string()).describe('one sentence per reason, with the call to make when a run is not finished; empty when comparable'),
  forced: z.boolean().describe('true when force compared runs that are not comparable'),
  method: z.enum(['paired-mcnemar', 'unpaired-newcombe', 'none']).describe('paired when the runs share case keys'),
  before: runSummarySchema.describe('the baseline run and its provenance'),
  after: runSummarySchema.describe('the run compared against it'),
  difference: differenceSchema
    .nullable()
    .describe('after minus before, with the 90% interval that matches the one-sided test: it excludes zero exactly when the test does. Paired, it is conditional on the pairs that changed'),
  paired: z
    .looseObject({
      method: z.string(),
      b: z.number().describe('passed before, did not pass after'),
      fell_not_checked: z.number().describe('of b, the pairs whose second verdict was not checked rather than failed'),
      c: z.number().describe('failed before, passed after'),
      concordant: z.number(),
      pairs: z.number(),
      no_counterpart_before: z.number().describe('cases of the first run in no pair: no case key, or one the second lacks'),
      no_counterpart_after: z.number().describe('the same, of the second run'),
      p_value: z.number().describe('two-sided exact; worse and better read the one-sided tests'),
      significant: z.boolean(),
      fell: z
        .looseObject({ share: z.number(), lo: z.number(), hi: z.number() })
        .nullable()
        .describe('of the pairs that changed, the share that fell, with its exact 90% interval; above 0.5 is a regression'),
    })
    .nullable()
    .describe('McNemar exact on the disagreeing cases; null unpaired'),
  worse: z.boolean().describe('true ONLY when a one-sided test shows the rate fell; NOT better inverted'),
  better: z.boolean().describe('the same, in the other direction, and only when the second run was judged on no less, and with every case the first was left unfinished on counted as passed'),
  improvement_withheld: z.boolean().describe('the rate rose by more than chance and better was not declared: coverage was lost, or a run was left unfinished'),
  call: z.enum(['worse', 'better', 'equivalent', 'undetermined']).describe('the one word to branch on'),
  smallest_detectable: z
    .number()
    .nullable()
    .describe('when neither: the smallest change these cases would have detected four times in five (80% power)'),
  equivalent_within: equivalenceSchema.nullable().describe('equivalence within the margin you supplied; null without equivalence_margin'),
  coverage: z
    .looseObject({ lost: z.array(coverageChangeSchema), gained: z.array(coverageChangeSchema) })
    .describe('rules that ran on fewer (lost) or more (gained) cases in the second run; a rule that did not run is neither a pass nor a failure'),
  critical_rises: z.array(criticalRiseSchema).describe('critical rules firing on more cases than before: counted, not tested'),
  rules_tested: z.number().describe('rules the per-rule tests covered'),
  regressions: z.array(ruleDeltaSchema).describe('rules failing more often, worst first, with p and q'),
  improvements: z.array(ruleDeltaSchema).describe('rules failing less often, kept separate from regressions'),
  discordant: z.array(discordantSchema).describe('the paired cases that disagreed, regressions first, with the rules that flipped'),
  discordant_total: z.number().describe('how many disagreed; the list is capped'),
  summary: z.string().describe('the finding in prose, including what it could NOT establish'),
  dataset: z
    .looseObject({ id: z.string(), label: z.string(), version: z.number(), cases: z.number(), matched_before: z.number(), matched_after: z.number() })
    .nullable()
    .describe('the dataset both runs were restricted to; null when none'),
});

export function registerCompareRunsTool(server: McpServer, storage: IStorageAdapter, judgesUnder?: () => Promise<JudgedUnder>): void {
  server.registerTool(
    'compare_runs',
    {
      title: 'Compare Runs',
      description: describeTool({
        summary:
          'Did this change make the agent worse? Compares two runs: worse, better, equivalent, or too little evidence to tell.',
        does:
          'Pairs by case_key (McNemar exact), else Newcombe. A rule counts only where it ran; no `better` if the second run was judged on less. Refuses unlike runs unless force. Local, no model call.',
        whenNot:
          'To score one output (evaluate_output). As a gate: it reports; blocking is your policy.',
        returns: compareRunsOutputSchema,
        errors:
          'IRIS_INVALID_ARGUMENT (no baseline pinned, or no such dataset); IRIS_STORAGE_ERROR. ' + ERROR_ENVELOPE_SENTENCE,
        siblings: {
          log_trace: 'record into a run',
          get_traces: 'find a run\'s traces',
        },
      }),
      inputSchema: strictInput(
        {
          before: z.string().min(1).optional().describe('the baseline run id (`run` on log_trace); omit to use the run pinned with PATCH /api/v1/runs/:id'),
          after: z.string().min(1).describe('the run id to compare against it'),
          force: z
            .boolean()
            .optional()
            .describe('Compare even when the runs are not strictly comparable; the response still names what changed'),
          equivalence_margin: z
            .number()
            .gt(0)
            .lte(1)
            .optional()
            .describe('δ for the equivalence test, as a difference in pass rate (0.05 = five points). Absent: equivalence is not tested; how far apart two runs may be and still count as the same is yours to choose'),
          dataset: z
            .string()
            .min(1)
            .optional()
            .describe('Restrict both runs to the case keys of this dataset (its id or label); every count then covers only those cases'),
        },
      ),
      outputSchema: advertisedOutput(compareRunsOutputSchema),
      annotations: {
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
    },
    // A run's id, an agent's name and a case's key are a caller's text: the answer carries each inside the fence where it is not a plain name (untrusted.ts).
    guarded(async (args) => respond(compareRunsOutputSchema, fenced('comparison', await compareStoredRuns(storage, LOCAL_TENANT, args, judgesUnder)))),
  );
}

export interface CompareStoredRunsArgs {
  /** Omitted: the run pinned as the baseline. */
  before?: string;
  after: string;
  force?: boolean;
  equivalence_margin?: number;
  /** A dataset id or label: only rows whose case key is in it are compared. */
  dataset?: string;
}

/**
 * The handler behind `compare_runs`, shared with `POST /api/v1/compare`
 *: reads each run's evaluations (most recent per trace), runs
 * the comparison, and shapes it exactly as the tool's output schema says.
 * One implementation, one shape, two doors.
 */
export async function compareStoredRuns(
  storage: IStorageAdapter,
  tenantId: TenantId,
  args: CompareStoredRunsArgs,
  /** What a verdict is reached under now, for what finishes a run whose verdicts were left without some checks (eval/unfinished.ts). Asked only for such a run: it reads the stored rules and labels. */
  judgesUnder?: () => Promise<JudgedUnder>,
): Promise<z.infer<typeof compareRunsOutputSchema>> {
  const beforeId = args.before ?? (await storage.getBaselineRun(tenantId));
  if (beforeId === null || beforeId === undefined) {
    throw irisError('IRIS_INVALID_ARGUMENT', say`No run is pinned as the baseline and \`before\` was not given.`, {
      field: 'before',
      recovery: [say`Pass before (the run id to treat as the baseline), or pin one with PATCH /api/v1/runs/:id { "baseline": true }.`],
      retryable: false,
    });
  }
  const [allBefore, allAfter] = await Promise.all([
    storage.getRunResults(tenantId, beforeId),
    storage.getRunResults(tenantId, args.after),
  ]);
  /*
   * A dataset restricts both sides to the case keys the reader chose.
   * No statistic changes: the same pairing, the same tests, over a
   * chosen set of cases. Rows with no case key cannot be in a dataset and
   * are dropped with the rest.
   */
  let beforeRows = allBefore;
  let afterRows = allAfter;
  let dataset: z.infer<typeof compareRunsOutputSchema>['dataset'] = null;
  if (args.dataset !== undefined) {
    const found = await storage.getDataset(tenantId, args.dataset);
    if (!found) {
      // The name is the caller's argument: a quote.
      throw irisError('IRIS_INVALID_ARGUMENT', say`No dataset has the id or label ${quoted('dataset', args.dataset)}.`, {
        field: 'dataset',
        recovery: [say`List them at GET /api/v1/datasets, or create one with POST /api/v1/datasets from the case keys of a run.`],
        retryable: false,
      });
    }
    const keys = new Set(found.caseKeys.map((k) => k.caseKey));
    beforeRows = allBefore.filter((r) => r.caseKey !== null && keys.has(r.caseKey));
    afterRows = allAfter.filter((r) => r.caseKey !== null && keys.has(r.caseKey));
    dataset = { id: found.id, label: found.label, version: found.version, cases: found.cases, matched_before: beforeRows.length, matched_after: afterRows.length };
  }
  const toFinish = [...beforeRows, ...afterRows].some((r) => r.unfinished === 'left');
  const c = compareRuns(beforeId, beforeRows, args.after, afterRows, { force: args.force === true, equivalenceMargin: args.equivalence_margin, ...(toFinish ? { under: await judgesUnder?.() } : {}) });

  const summary = (s: typeof c.before): z.infer<typeof runSummarySchema> => ({
    run_id: s.runId,
    n: s.n,
    passed: s.passed,
    not_checked: s.notChecked,
    rate: s.rate,
    interval: s.interval,
    agent_names: s.agentNames,
    engine_versions: s.engineVersions,
    ruleset_hashes: s.rulesetHashes,
    config_hashes: s.configHashes,
    superseded: s.superseded,
    unfinished: s.unfinished.left,
  });
  const coverageChange = (x: (typeof c.coverage.lost)[number]): z.infer<typeof coverageChangeSchema> => ({
    rule: x.rule,
    judged_before: x.judgedBefore,
    of_before: x.ofBefore,
    judged_after: x.judgedAfter,
    of_after: x.ofAfter,
    on_shared: x.onShared,
  });
  const rule = (r: (typeof c.regressions)[number]): z.infer<typeof ruleDeltaSchema> => ({
    rule: r.rule,
    failed_before: r.failedBefore,
    failed_after: r.failedAfter,
    delta: r.delta,
    judged_before: r.judgedBefore,
    judged_after: r.judgedAfter,
    // Spread: the output schema is loose (index-signed) and an interface value is not assignable to it as-is.
    difference: r.difference ? { ...r.difference } : null,
    test: r.test,
    p: r.p,
    q: r.q,
    worse: r.worse,
  });

  return {
    comparable: c.comparable,
    incomparable_because: c.incomparableBecause,
    forced: c.forced,
    method: c.method,
    before: summary(c.before),
    after: summary(c.after),
    difference: c.difference ? { ...c.difference } : null,
    paired: c.paired
      ? {
          method: c.paired.method,
          b: c.paired.b,
          fell_not_checked: c.paired.fellNotChecked,
          c: c.paired.c,
          concordant: c.paired.concordant,
          pairs: c.paired.pairs,
          no_counterpart_before: c.paired.noCounterpartBefore,
          no_counterpart_after: c.paired.noCounterpartAfter,
          p_value: c.paired.pValue,
          significant: c.paired.significant,
          fell: c.paired.fell ? { ...c.paired.fell } : null,
        }
      : null,
    worse: c.worse,
    better: c.better,
    improvement_withheld: c.improvementWithheld,
    call: c.call,
    smallest_detectable: c.smallestDetectable,
    equivalent_within: c.equivalentWithin
      ? {
          margin: c.equivalentWithin.margin,
          margin_source: c.equivalentWithin.marginSource,
          interval: { ...c.equivalentWithin.interval },
          ...(c.equivalentWithin.withNoCounterpart ? { with_no_counterpart: { ...c.equivalentWithin.withNoCounterpart } } : {}),
          holds: c.equivalentWithin.holds,
        }
      : null,
    coverage: { lost: c.coverage.lost.map(coverageChange), gained: c.coverage.gained.map(coverageChange) },
    critical_rises: c.criticalRises.map((r) => ({ rule: r.rule, before: r.before, after: r.after, new_on: r.newOn })),
    rules_tested: c.rulesTested,
    regressions: c.regressions.map(rule),
    improvements: c.improvements.map(rule),
    discordant: c.discordant.map((d) => ({
      case_key: d.caseKey,
      before: { eval_id: d.before.evalId, trace_id: d.before.traceId, passed: d.before.passed },
      after: { eval_id: d.after.evalId, trace_id: d.after.traceId, passed: d.after.passed },
      direction: d.direction,
      rules: d.rules.map((r) => ({ ...r })),
      not_judged_after: d.notJudgedAfter,
    })),
    discordant_total: c.discordantTotal,
    // The comparison's sentence, after one that names the dataset when the reader chose one: its label and the runs' ids are quotes.
    summary: dataset
      ? said`Restricted to dataset ${quoted('dataset', dataset.label)} (${dataset.cases} case${plural(dataset.cases)}): ${dataset.matched_before} row${plural(dataset.matched_before)} of ${bare('run', beforeId)} and ${dataset.matched_after} of ${bare('run', args.after)} matched. ${sentenceSaid(c.summary) ?? say`${bare('comparison', c.summary)}`}`
      : c.summary,
    dataset,
  };
}
