import { createHash } from 'node:crypto';
import { z } from 'zod';
import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import type { IStorageAdapter } from '../types/query.js';
import type { RunTraceEvaluationState, VerdictInRun } from '../storage/sqlite-adapter.js';
import type { EvalEngine } from '../eval/engine.js';
import { stoppedByItsPatterns, type EvalContext, type EvalResult, type Unfinished } from '../types/eval.js';
import { caseHistoryFor, costHistoryFor } from '../eval/ingest.js';
import { LOCAL_TENANT } from '../types/tenant.js';
import { newJudgeRequest } from '../eval/llm-judge/budget.js';
import { strictInput } from './strict-input.js';
import { describeTool, ERROR_ENVELOPE_SENTENCE } from './describe.js';
import { advertisedOutput } from './advertise.js';
import { guarded, respond } from './respond.js';
import { irisError } from './errors.js';
import { insertLinkedEvalResultAfter } from './trace-link.js';
import type { RuleChangesSinceStart } from '../custom-rule-store.js';
import { costContextOf } from '../eval/cost-basis.js';
import { recordOfTrace } from '../eval/evidence.js';
import { unfinishedOf } from '../eval/unfinished.js';
import { judgedAlike, minorOf } from '../eval/verdict.js';
import { InputTooDeepError } from '../utils/element-count.js';
import { StoredValueTooDeepError } from '../storage/stored-depth.js';
import { RUN_CHECKING_BUDGET_MS, schemaTimeForRequest } from '../eval/schema-validator.js';
import { START_WAIT_MS } from '../eval/start-waits.js';
import { REGEX_MATCH_BUDGET_MS } from '../eval/rules/regex-sandbox.js';
import { judgeRequestOfPost, schemaTimeOfPost } from './post-time.js';

/*
 * Score a run again under today's rules.
 *
 * The reason this is a tool rather than a loop the caller writes: a
 * comparison is only meaningful when both sides were judged by the same
 * ruleset, and the most common way to get that wrong is to change a rule and
 * compare yesterday's verdicts with today's. That comparison attributes a
 * change in the RULES to a change in the AGENT — the one confusion this arc
 * exists to prevent — and nothing about the numbers reveals it.
 *
 * So the re-evaluation writes into a NEW run, stamped `reevaluation_of`, and
 * leaves the original untouched. You then have two runs that differ in
 * exactly one way, and `compare_runs` can say which. Overwriting the old
 * verdicts in place would destroy the very baseline the comparison needs.
 *
 * One call may spend only so much time on schemas and patterns, and wait only
 * so long for a busy host, so a verdict can be stored with checks left
 * undone. That is not the ruleset's answer yet, and the next call over the
 * run finishes it (eval/unfinished.ts): it makes the checks that were left
 * and no other, and writes the verdict they complete after the unfinished
 * one, in the run that one was written into. So a comparison of that run, the
 * re-scored one or the source itself where the trace was scored as it was
 * stored, reads the finished verdict. No verdict is overwritten, none that was
 * finished is scored again or superseded, and no check that was made is made
 * again or changed.
 *
 * A trace is scored whole where its latest verdict is not CURRENT: reached by
 * other rules, by other settings or labels than those in force, or in another
 * minor version of Iris (eval/verdict.ts, judgedAlike). So after any of them
 * moved, one call scores the whole run again into another run, and a repeat
 * finds it current. Checks made under two of them are not put together: a
 * verdict left unfinished under another stands in its run, and the run the
 * trace is scored into holds verdicts reached one way only, unless the caller
 * named it, and even then none on that trace from the same rules read by
 * other settings.
 *
 * It re-runs the deterministic rules only. No provider is called and nothing
 * is spent, which is what makes re-scoring a thousand stored traces a thing
 * you can do without thinking about it.
 */

export const evaluateRunsOutputSchema = z.looseObject({
  source_run: z.string().describe('the run whose traces were re-scored'),
  run: z.string().describe('the run to compare: the one traces were scored into; where each has its verdict in another, the one with the most of their latest'),
  ruleset_hash: z.string().describe('the ruleset every new verdict was produced under'),
  traces: z.number().describe('traces in the source run'),
  evaluated: z.number().describe('traces scored on this call'),
  already_current: z.number().describe('traces skipped: current rules and settings gave them a verdict, finished or not finishable'),
  unfinished: z.number().describe('traces whose verdict this call left without some checks for want of time: while above 0, call again with the same run to finish them. A verdict no repeat can finish is not counted; summary names it'),
  failed: z.array(z.looseObject({ trace_id: z.string(), reason: z.string() })).describe('traces that could not be scored, each with why'),
  passed: z.number().describe('how many of the new verdicts passed'),
  not_checked: z.number().describe('how many of the new verdicts were not checked: not passes, and not failures'),
  summary: z.string().describe('what happened, and what to do with it'),
  rules_changed: z
    .looseObject({ count: z.number().int().positive(), last_change_at: z.string(), since: z.string(), audit: z.literal('iris://audit') })
    .optional()
    .describe('present when deployed custom rules changed since the server started, as on evaluate_output; each change is in iris://audit'),
});

export interface EvaluateRunsOptions {
  /** Deployed-rule changes since the server started, for rules_changed. */
  rulesChanged?: () => RuleChangesSinceStart | null;
}

/** What one trace of the run needs of this call: the verdicts on it to finish, and whether it is to be scored whole, after `after` when the run it goes into holds one already. */
type Work = RunTraceEvaluationState & { whole: boolean; after: VerdictInRun | undefined };

/** The run ids, each quoted, in one phrase. */
const named = (runs: Iterable<string>): string => [...new Set(runs)].map((id) => `"${id}"`).join(' and ');

/** Every verdict left on the trace to finish was reached with all the time one trace may have. */
const hadItsTime = ({ unfinished }: RunTraceEvaluationState): boolean => unfinished.length > 0 && unfinished.every((u) => u.whole);

/**
 * The traces in the order they are tried.
 *
 * Those to be scored whole keep the order they are stored in, the order their
 * verdicts are then dated in: of the traces that ask one case, the last stands
 * for it. To finish a verdict moves nothing (Provenance.finishes), so what is
 * only finished can come in any order, and comes last where it would hold up
 * the others: a verdict that had all its time already is likely to take as
 * much again, and one that used up a request's waits by itself leaves none to
 * the traces behind it (Unfinished.heldUp). Which of those the host can finish
 * now nothing stored says, and only the first has the waits, so which is first
 * is left to chance: always the same one, it could keep the rest from theirs.
 */
function inTurn(todo: Work[]): Work[] {
  const usesUpTheWaits = (w: Work): boolean => !w.whole && w.unfinished.some((u) => u.heldUp);
  const others = todo.filter((w) => !usesUpTheWaits(w)).sort((a, b) => Number(!a.whole && hadItsTime(a)) - Number(!b.whole && hadItsTime(b)));
  const last = todo.filter(usesUpTheWaits);
  const first = Math.floor(Math.random() * last.length);
  return [...others, ...last.slice(first), ...last.slice(0, first)];
}

/** The run most of these are, the first of them on a tie. */
function mostOf(runs: string[]): string {
  const count = new Map<string, number>();
  for (const run of runs) count.set(run, (count.get(run) ?? 0) + 1);
  return [...count].sort((a, b) => b[1] - a[1])[0]![0];
}

export function registerEvaluateRunsTool(
  server: McpServer,
  storage: IStorageAdapter,
  evalEngine: EvalEngine,
  options?: EvaluateRunsOptions,
): void {
  server.registerTool(
    'evaluate_runs',
    {
      title: 'Evaluate Runs',
      description: describeTool({
        summary:
          'Re-score every trace in a run under the current rules into a new run, so a rules change is compared, not overwritten.',
        does:
          'Writes the verdicts into a NEW run; finished ones never change. Traces scored under current rules and settings are skipped; while `unfinished` > 0, repeat the call to finish the rest. Local, no model call.',
        whenNot:
          'To score a new execution (log_trace, then evaluate_output).',
        returns: evaluateRunsOutputSchema,
        errors:
          'IRIS_INVALID_ARGUMENT (into names the run being re-evaluated); IRIS_UNKNOWN_TRACE (source run empty); IRIS_STORAGE_ERROR. Unscorable traces are listed in failed. ' + ERROR_ENVELOPE_SENTENCE,
        siblings: {
          compare_runs: 'compare the two runs after',
          evaluate_output: 're-score one trace',
          get_traces: 'read a run',
        },
      }),
      inputSchema: strictInput({
        run: z.string().min(1).describe('the run to re-score — whatever you passed as `run` on log_trace'),
        into: z
          .string()
          .min(1)
          .optional()
          .describe('Run id for the new verdicts; defaults to <run>+reeval-<ruleset hash>, stable across repeats'),
        label: z.string().optional().describe('a name for the new run, shown in listings'),
      }),
      outputSchema: advertisedOutput(evaluateRunsOutputSchema),
      annotations: {
        readOnlyHint: false,
        destructiveHint: false, // Adds verdicts and overwrites none; the source run gains one only where its own was left unfinished.
        idempotentHint: true,   // A trace with a finished verdict that is current is skipped, so a second call does only what the first had no time for, and one after that nothing.
        // Read at registration, after the server installs the relevance judge: with one, each re-scored trace that carries an input may call its provider.
        openWorldHint: evalEngine.relevanceJudgeInForce() !== null,
      },
    },
    guarded(async (args, extra) => {
      const under = await evalEngine.judgesUnder();
      const { rulesetHash } = under;
      let target = args.into ?? `${args.run}+reeval-${rulesetHash.slice(0, 12)}`;

      if (target === args.run) {
        throw irisError('IRIS_INVALID_ARGUMENT', 'A re-evaluation cannot write into the run it is re-evaluating — that would destroy the baseline the comparison needs.', {
          field: 'into',
          recovery: ['Leave `into` unset to use the default target, or name a run id that differs from `run`.'],
          retryable: false,
        });
      }

      const state = await storage.getRunTraceEvaluationState(LOCAL_TENANT, args.run, under);
      if (state.length === 0) {
        throw irisError('IRIS_UNKNOWN_TRACE', `No traces are tagged with run "${args.run}".`, {
          field: 'run',
          recovery: [
            'Check the run id with the runs listing, or pass `run` on log_trace when recording executions so they form a run.',
          ],
          retryable: false,
        });
      }

      /*
       * What the run the new verdicts go into holds already. The default is
       * named for the rules, and gives way to one named for the settings and
       * the release too where it holds a verdict read by others: a run judged
       * two ways is not one measurement, and nothing compares it. In a run
       * whose name is the caller's to choose, a verdict from these rules read
       * by other settings is not written over, since a check of it that
       * answered would give way to what the settings in force make of it: the
       * run then takes none on that trace.
       */
      let held = await storage.getVerdictsWrittenInto(LOCAL_TENANT, target);
      if (args.into === undefined && [...held.values()].some((v) => !judgedAlike(v.under, under))) {
        target += `-${createHash('sha256').update(JSON.stringify([under.configHash, minorOf(under.engineVersion)])).digest('hex').slice(0, 8)}`;
        held = await storage.getVerdictsWrittenInto(LOCAL_TENANT, target);
      }
      const refused = new Set(
        state.filter((s) => s.toScore && held.get(s.traceId)?.under.rulesetHash === rulesetHash && !judgedAlike(held.get(s.traceId)!.under, under)).map((s) => s.traceId),
      );

      const todo = inTurn(
        state
          .map((s): Work => {
            const after = held.get(s.traceId);
            return { ...s, after, whole: s.toScore && !refused.has(s.traceId) && !(after !== undefined && judgedAlike(after.under, under)) };
          })
          .filter((s) => s.whole || s.unfinished.length > 0),
      );
      const alreadyCurrent = state.filter((s) => !refused.has(s.traceId) && !todo.some((w) => w.traceId === s.traceId)).length;

      // Opened with the first verdict written into it, so never a run with nothing in it: every verdict to come can belong to another run, and a trace to score can have no output.
      let targetHolds = false;
      const openTarget = async (): Promise<void> => {
        if (targetHolds) return;
        targetHolds = true;
        await storage.upsertRun(LOCAL_TENANT, { runId: target, label: args.label ?? null, reevaluationOf: args.run });
      };
      if (state.some((s) => held.has(s.traceId) && judgedAlike(held.get(s.traceId)!.under, under))) await openTarget();

      const failed: Array<{ trace_id: string; reason: string }> = [...refused].map((traceId) => ({
        trace_id: traceId,
        reason: `"${target}" already holds a verdict on it from these rules under other settings or another version of Iris, which is not written over: name another run with \`into\`, or leave \`into\` out`,
      }));
      let passed = 0;
      let notChecked = 0;
      let evaluated = 0;
      /** Traces scored whole, and the verdicts that were to be finished. */
      let fresh = 0;
      let toFinish = 0;
      /** Of those verdicts, the ones with all their checks now, and the ones a rule of which read what this call has not. */
      let finished = 0;
      const needTheCall: string[] = [];
      /** The traces left for another call, and those with a verdict that no call finishes. */
      let left = 0;
      let final = state.filter((s) => !s.toScore && s.unfinishable).length;
      /** Verdicts another call wrote while this one ran, each before this one's own on that trace, which was then not written. */
      let overtaken = 0;
      /** The runs that held the verdicts to finish. */
      const heldBy = new Set<string>();
      // One call, one relevance judge allowance: a run of any size makes at most IRIS_RELEVANCE_JUDGE_MAX_CALLS_PER_REQUEST judge calls, and the calls of one POST at most that many together (post-time.ts).
      const judgeRequest = newJudgeRequest(judgeRequestOfPost(extra));
      // And one allowance for schemas: the run's traces share the time one evaluation may spend on them (schema-validator.ts, schemaTimeForRequest), and the calls of one POST share that (post-time.ts).
      const schemaTime = schemaTimeForRequest(schemaTimeOfPost(extra));
      /** New verdicts reached with checks left undone for want of the time this call's traces share. Each names the checks it did not make. */
      let leftUnchecked = 0;
      /** New verdicts with a pattern stopped at the time one match may take, which the next call runs once more. */
      let stoppedOnce = 0;
      /** The date of the last verdict this call wrote. */
      let writtenAt = 0;

      /** A read of one of the run's traces; a trace that holds a value nested too deep to read back (storage/stored-depth.ts) is named among those that could not be scored, and the rest of the run goes on. */
      const readBack = async <T>(traceId: string, read: () => Promise<T>): Promise<{ value: T } | null> => {
        try {
          return { value: await read() };
        } catch (err) {
          if (!(err instanceof StoredValueTooDeepError)) throw err;
          failed.push({ trace_id: traceId, reason: `the trace holds a value nested more than ${err.limit} levels deep, too deep to read back, so no rule read it` });
          return null;
        }
      };

      for (const { traceId, whole, after, unfinished } of todo) {
        const read = await readBack(traceId, () => storage.getTrace(LOCAL_TENANT, traceId));
        if (read === null) continue;
        const trace = read.value;
        if (trace === null) {
          failed.push({ trace_id: traceId, reason: 'the trace was deleted between listing and reading' });
          continue;
        }
        if (trace.output === undefined || trace.output === null || trace.output === '') {
          // Not an error and not silent: a trace with nothing to score is a
          // real thing to know about a run, so it is reported by name.
          failed.push({ trace_id: traceId, reason: 'the trace recorded no output, so there is nothing to score' });
          continue;
        }

        /*
         * Spans are read only when the trace carried no tool_calls, matching
         * evaluate_output: the step layer's precedence is whole-source, so a
         * stored tool_calls wins outright and the query would be wasted.
         */
        const readSpans = trace.tool_calls === undefined || trace.tool_calls.length === 0 ? await readBack(traceId, () => storage.getSpansByTraceId(LOCAL_TENANT, traceId)) : { value: undefined };
        if (readSpans === null) continue;
        const spans = readSpans.value;

        const context: EvalContext = {
          output: trace.output,
          input: trace.input,
          ...costContextOf(trace),
          tokenUsage: trace.token_usage,
          toolCalls: trace.tool_calls,
          spans,
          tools: trace.tools,
          // The same record the trace was stored as: who recorded it, and what its capture source records in full.
          ...recordOfTrace(trace),
          ...(trace.metadata ? { metadata: trace.metadata } : {}),
          tenantId: LOCAL_TENANT,
          requestSchemaTime: schemaTime,
        };
        const written: EvalResult[] = [];
        /** What each verdict that this call was to give the trace, or to finish, leaves undone now; undefined for one that leaves nothing. */
        const marks: Array<Unfinished | undefined> = [];
        /**
         * A verdict dated after the one it comes after, and after every other
         * this call wrote, whatever the host's clock did in between: the
         * latest on a trace is the one read, and of the traces of a case the
         * one scored last. Not written where another call wrote one first, and
         * that one is then what the trace has.
         */
        const write = async (verdict: EvalResult, runId: string | null, was: Pick<VerdictInRun, 'evalId' | 'createdAt'> | undefined): Promise<void> => {
          writtenAt = Math.max(Date.now(), writtenAt + 1, was === undefined ? 0 : Date.parse(was.createdAt) + 1);
          const result = {
            ...verdict,
            trace_id: traceId,
            ...(runId === null ? {} : { run_id: runId }),
            created_at: new Date(writtenAt).toISOString(),
          };
          const outcome = await insertLinkedEvalResultAfter(storage, LOCAL_TENANT, result, was?.evalId ?? null);
          if (outcome.written) written.push(result);
          else overtaken += 1;
          const now = outcome.written ? result : outcome.latest === null ? null : await storage.getEvalById(LOCAL_TENANT, outcome.latest);
          marks.push(now === null ? undefined : unfinishedOf(now.rule_results));
        };
        try {
          for (const was of unfinished) {
            const stored = await storage.getEvalById(LOCAL_TENANT, was.evalId);
            if (stored === null) continue; // Deleted since it was listed.
            const outcome = await evalEngine.finish(stored, context);
            if ('stands' in outcome) {
              // The rules or the settings changed while this call ran: the next one reads them first.
              marks.push({ undone: was.undone, whole: was.whole, final: false });
              continue;
            }
            if (outcome.needsTheCall) needTheCall.push(traceId);
            toFinish += 1;
            heldBy.add(was.runId ?? args.run);
            /*
             * A repeat on a host still busy can find no more time than the call
             * before it. What it would write says nothing new, so the verdict
             * there stands, and a run does not grow with each try.
             */
            if (outcome.further) await write(outcome.verdict, was.runId, was);
            else marks.push(unfinishedOf(stored.rule_results));
            if (marks.at(-1) === undefined) finished += 1;
          }
          if (whole) {
            const scored = await evalEngine.evaluateAll({
              ...context,
              costHistory: await costHistoryFor(storage, LOCAL_TENANT, trace),
              caseHistory: await caseHistoryFor(storage, LOCAL_TENANT, trace),
              judgeRequest,
            });
            fresh += 1;
            await openTarget();
            await write(scored, target, after);
          }
        } catch (err: unknown) {
          if (!(err instanceof InputTooDeepError)) throw err;
          // A trace stored before the nesting limit existed (the doors refuse one now): named like any other that could not be scored, and the rest of the run goes on.
          failed.push({ trace_id: traceId, reason: `the trace nests more than ${err.limit} levels deep, so no rule read it` });
          continue;
        }
        if (marks.some((mark) => mark?.final === false)) {
          left += 1;
        } else if (marks.some((mark) => mark !== undefined)) final += 1;
        if (written.length === 0) continue;
        evaluated += 1;
        if (written.every((v) => v.passed)) passed += 1;
        else if (written.every((v) => v.passed || v.verdict?.state === 'unknown')) notChecked += 1;
        const marked = written.flatMap((v) => v.rule_results.filter((r) => r.unfinished !== undefined));
        // Each limit on time, the host or the sandbox carries budgetExceeded; a row stopped by its patterns' own time (a stop at the 100 ms, or the breaker such stops open) is counted as stopped, and one any other limit left as unchecked (types/eval.ts, StoppedBy).
        if (marked.some((r) => !stoppedByItsPatterns(r))) leftUnchecked += 1;
        if (marked.some((r) => r.unfinished!.final === false && stoppedByItsPatterns(r))) stoppedOnce += 1;
      }
      // The target, unless it holds none of these traces' verdicts, each having its own where it was scored as it was stored or where another call put it. A repeat names the same, wherever this one finished some.
      const settled = state.filter((s) => !s.toScore);
      const run = targetHolds ? target : mostOf((settled.length > 0 ? settled : state).map((s) => s.latestIn ?? args.run));
      // The traces of the source with a verdict in that run: the rest have none in it, so a comparison of the two pairs none of them (compare.ts, Pairing.noCounterpart). Said in the summary, and not as a field: tools/list is sent to every session, and a field there costs each one (tests/unit/tools/descriptions.test.ts).
      const inRun = run === args.run ? undefined : await storage.getVerdictsWrittenInto(LOCAL_TENANT, run).then((held) => state.filter((s) => held.has(s.traceId)).length);
      const outside = inRun === undefined ? 0 : state.length - inRun;

      /** The verdicts nothing is added to, and the run where the trace of each is scored whole, by this call or since; not those of a trace it could not score. */
      const unscored = new Set(failed.map((f) => f.trace_id));
      const standing = state.filter((s) => !unscored.has(s.traceId)).flatMap((s) => s.standing.map((v) => ({ ...v, scoredIn: s.toScore ? target : (s.latestIn ?? args.run) })));

      // Judge calls the other calls of this one's POST made: the cap counts them too (post-time.ts).
      const sentWith = judgeRequest.of === undefined ? 0 : judgeRequest.of.calls - judgeRequest.calls;
      const are = (n: number): string => (n === 1 ? 'is' : 'are');
      const them = (n: number): string => (n === 1 ? 'it' : 'them');
      const summary = [
        fresh > 0 || toFinish === 0
          ? `Re-scored ${fresh} of ${state.length} trace${state.length === 1 ? '' : 's'} from "${args.run}"${targetHolds ? ` into "${target}"` : ''} under ruleset ${rulesetHash.slice(0, 12)}.`
          : '',
        toFinish > 0
          ? `${toFinish} verdict${toFinish === 1 ? '' : 's'} from ruleset ${rulesetHash.slice(0, 12)} had been left unfinished for want of time in ${named(heldBy)}, and this call finished ${finished === 0 ? 'none' : finished} of them there. It made only checks that were left: none that was made is made again, or changed.`
          : '',
        alreadyCurrent > 0
          ? `${alreadyCurrent} already had a verdict under today's rules and settings and ${alreadyCurrent === 1 ? 'was' : 'were'} left alone.`
          : '',
        failed.length > 0 ? `${failed.length} could not be scored; each is listed with its reason.` : '',
        refused.size > 0
          ? `"${target}" holds a verdict on ${refused.size === 1 ? 'one' : refused.size} of them from these rules under other settings or another version of Iris, which is not written over: name another run with \`into\`, or leave \`into\` out.`
          : '',
        standing.length > 0
          ? `${standing.length} verdict${standing.length === 1 ? ' was' : 's were'} left without some checks in ${named(standing.map((v) => v.runId ?? args.run))} under other settings or another version of Iris, and ${standing.length === 1 ? 'stands' : 'stand'} so: checks made under two are not put together. ${standing.length === 1 ? 'Its trace is' : 'Their traces are'} scored whole under today's in ${named(standing.map((v) => v.scoredIn))}.`
          : '',
        needTheCall.length > 0
          ? `${needTheCall.length} ${needTheCall.length === 1 ? 'verdict stands' : 'verdicts stand'} without some checks, because the rule that left them read what only the call that scored the trace passed, or answers under another name now: evaluate_output with the trace_id, and the values that call passed, scores it again (${needTheCall.slice(0, 5).join(', ')}).`
          : '',
        overtaken > 0
          ? `${overtaken} ${overtaken === 1 ? 'was' : 'were'} written by another call while this one ran, and ${overtaken === 1 ? 'its verdict stands' : 'those verdicts stand'}.`
          : '',
        judgeRequest.withheld > 0
          ? sentWith > 0
            ? `The relevance judge was asked for ${judgeRequest.calls} of them, and the calls sent with this one in the same request asked it ${sentWith} time${sentWith === 1 ? '' : 's'}: together the most one request may make (IRIS_RELEVANCE_JUDGE_MAX_CALLS_PER_REQUEST); answers_the_ask read the other ${judgeRequest.withheld} lexically, and each says so.`
            : `The relevance judge was asked for ${judgeRequest.calls} of them, the most one call may make (IRIS_RELEVANCE_JUDGE_MAX_CALLS_PER_REQUEST); answers_the_ask read the other ${judgeRequest.withheld} lexically, and each says so.`
          : '',
        leftUnchecked > 0
          ? `${leftUnchecked} of the new verdicts ${leftUnchecked === 1 ? 'was' : 'were'} reached with schema or pattern checks left undone for want of time: one call's traces share the ${RUN_CHECKING_BUDGET_MS / 1000} s one evaluation may spend on schemas and patterns${schemaTime.startWaits.spent ? `, and the ${START_WAIT_MS / 1000} s one request may wait for a busy host to start its patterns' matches` : ''}, and each such verdict names the checks it did not make.`
          : '',
        stoppedOnce > 0
          ? `${stoppedOnce} of the new verdicts had a pattern stopped at its ${REGEX_MATCH_BUDGET_MS} ms, or not run because such stops had opened the breaker, which a pattern that backtracks causes and so can a busy host: a repeat call runs ${stoppedOnce === 1 ? 'it' : 'them'} once more.`
          : '',
        left > 0
          ? `${left} ${are(left)} left to finish: call evaluate_runs again with run "${args.run}"${args.into === undefined ? '' : ` and into "${args.into}"`} to finish ${them(left)}${schemaTime.startWaits.spent ? ', once the host is less busy' : ''}.`
          : '',
        final > 0
          ? `${final} ${are(final)} not finishable: each left checks undone with the whole ${RUN_CHECKING_BUDGET_MS / 1000} s one request may spend on schemas and patterns to itself, had a pattern stopped at its ${REGEX_MATCH_BUDGET_MS} ms twice, or not run twice because such stops had opened the breaker, failed on what it did check, which no repeat takes back, or left them by a rule that read what only the call that scored the trace passed; so a repeat call leaves ${them(final)} as ${final === 1 ? 'it is' : 'they are'}.`
          : '',
        evaluated > 0
          ? `${passed} of the ${evaluated} new verdict${evaluated === 1 ? '' : 's'} passed${notChecked > 0 ? `, and ${notChecked} ${notChecked === 1 ? 'was' : 'were'} not checked (not a pass, and not a failure)` : ''}.`
          : '',
        evaluated > 0 && run !== args.run
          ? `${left > 0 ? 'Once none is left, compare' : 'Compare'} "${args.run}" against "${run}" to see what the change did — the executions are identical, so any difference is the rules, their settings or the version of Iris${final > 0 || standing.length > 0 ? ', or a check that was not made' : ''}.`
          : '',
        outside > 0
          ? `"${run}" holds a verdict on ${inRun} of the ${state.length} traces of "${args.run}", which is part of that run: the other ${outside} ${outside === 1 ? 'has' : 'have'} no verdict in "${run}", so a comparison of the two pairs none of ${them(outside)}.`
          : '',
        evaluated === 0 && toFinish === 0 ? 'Nothing was re-scored, so there is nothing new to compare.' : '',
      ]
        .filter(Boolean)
        .join(' ');

      // The re-score ran under the rules as they are now; if they moved
      // while the server ran, the answer says so, as a verdict does.
      const rulesChanged = options?.rulesChanged?.();
      return respond(evaluateRunsOutputSchema, {
        source_run: args.run,
        run,
        ruleset_hash: rulesetHash,
        traces: state.length,
        evaluated,
        already_current: alreadyCurrent,
        unfinished: left,
        failed,
        passed,
        not_checked: notChecked,
        summary,
        ...(rulesChanged ? { rules_changed: rulesChanged } : {}),
      });
    }),
  );
}
