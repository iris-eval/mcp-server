/*
 * The long form of every tool: how it behaves, when another call is the
 * better one, and every error it can return.
 *
 * A tool's description in tools/list is capped (src/tools/describe.ts)
 * because every session of the agent being evaluated pays for it in
 * context. What an agent needs only once it has chosen the tool — the
 * statistics behind a comparison, the fetch guards, each rule type's config
 * keys — lives here and is served as `toolGuide` in iris://capabilities
 * and GET /api/v1/capabilities, where it is read on request. `returns`
 * is read from each tool's full output schema, so the meaning of a field
 * is written once, on the schema.
 */
import { RULE_ALPHA } from '../eval/compare.js';
import { INJECTION_SCOPE_SENTENCE } from '../eval/rules/safety.js';
import { JUDGE_COST_CAP_VAR, JUDGE_DEFAULT_COST_CAP_USD, JUDGE_KEY_VARS } from '../judge-enablement.js';
import { DAILY_BUDGET_VAR } from '../eval/llm-judge/budget.js';
import { OUTPUT_SCHEMAS, registeredToolNames, type ToolName } from './index.js';
import { ALL_TOOLS_ON, type DisableableTool, type ToolIsOn } from './tool-switch.js';

export interface ToolGuide {
  does: string;
  whenNot: string;
  errors: string;
  /** Parameter → the full explanation, where the schema's own description is the short form. */
  parameters?: Record<string, string>;
}

export interface ServedToolGuide extends ToolGuide {
  /** Output field → what it means, from the output schema. */
  returns: Record<string, string>;
}

/**
 * A guide's text, or, where it names a tool an operator can turn off
 * (src/tools/tool-switch.ts), the text for the tools a server registers:
 * the guide drops a tool that is off and points at none.
 */
type Said = string | ((on: ToolIsOn) => string);

interface GuideSource {
  does: Said;
  whenNot: Said;
  errors: Said;
  parameters?: Record<string, Said>;
}

const said = (text: Said, on: ToolIsOn): string => (typeof text === 'function' ? text(on) : text);

/** list_rules' "when not": the tools that change rules, as far as this server registers them. */
function changingRules(on: ToolIsOn): string {
  const add = on('deploy_rule');
  const remove = on('delete_rule');
  if (add && remove) return 'To add, remove or pause a rule (deploy_rule, delete_rule).';
  if (add) return 'To add a rule (deploy_rule); this server removes and pauses rules from the dashboard.';
  if (remove) return 'To remove or pause a rule (delete_rule); this server adds rules from the dashboard.';
  return 'To add, remove or pause a rule: this server does that from the dashboard, not over MCP.';
}

const TOOL_GUIDE: Record<ToolName, GuideSource> = {
  log_trace: {
    does:
      'Writes one trace row to local SQLite and mints a fresh trace_id; nothing is deduplicated, so resubmitting the same payload stores a second trace. ' +
      'Only agent_name is required. Store what you have: tool_calls so the trajectory rules can later judge what the agent did, cost_usd and token_usage so the cost rules can, input and output so everything else can. ' +
      'Pass evaluate: true (with output) to score the stored trace in this same call under exactly the rules evaluate_output runs; the response then carries the full evaluation and links it. ' +
      'When IRIS_OTEL_ENDPOINT is set the trace is also exported to that collector, best-effort and asynchronous; the local write never waits on it. ' +
      'Traces are immutable: there is no update path. In stdio mode nothing authenticates the caller; over HTTP a Bearer token is required only when an API key is configured.',
    whenNot: (on) =>
      'For a transient log line (use your logger). To score a trace you already stored: evaluate_output with its trace_id and nothing else, which reads the stored output, input, tool_calls, tools and cost. ' +
      (on('delete_trace') ? 'To change a stored trace: delete_trace and log again.' : 'To change a stored trace: traces are immutable; log a corrected one.'),
    errors:
      'IRIS_STORAGE_ERROR when the database cannot be written. IRIS_INVALID_ARGUMENT when evaluate is true without output, or on a server with no eval engine — nothing is stored in either case. ' +
      'An unknown argument is refused before the handler runs, naming the valid keys; a malformed span or tool_calls entry is refused saying what is wrong.',
    parameters: {
      tool_calls:
        'Tool calls made during execution, in order, each { tool_name, input?, output?, latency_ms?, error? } — what the trajectory rules judge; evaluate_output reuses them when given this trace_id',
      tools:
        'What the agent COULD have called — your MCP tools/list result, pasted verbatim: [{ name, description?, inputSchema, annotations? }]. Stored on the trace and reused by evaluate_output when given this trace_id. Without it a tool call can be seen but not CHECKED, and the rules that judge argument validity skip rather than pass',
      run:
        'Name the batch this execution belongs to — a CI job id, a nightly sweep, an afternoon of manual pokes. Two runs of the same agent can then be compared with compare_runs. Never inferred: a guessed grouping produces a comparison nobody can act on',
      case_key:
        'What makes this the same QUESTION as a trace in another run — a fixture name, a test id. Supplying it PAIRS the two, and a paired comparison sees a regression an unpaired one cannot. Omit it and a key is derived from the input, so pairing still works',
      session_id:
        'The conversation this turn belongs to — the same id on every turn groups them: the trace drawer shows the other turns, get_traces filters by session, compare_traces can group by it. Read from the SEP-414 baggage session_id when omitted',
      evaluate:
        'Score the stored trace in this same call, under exactly the rules evaluate_output runs (every bundle unless eval_type names one). Requires output. The response then carries the full evaluation — verdict, basis, every rule result, coverage — and links it',
      eval_type:
        'With evaluate: true, the bundle to run — completeness | relevance | safety | cost | custom | all. Omitted: every bundle runs and the evaluation carries a note saying the default ran',
    },
  },
  evaluate_output: {
    does:
      'In-process, no network, no key — unless the deployment set IRIS_RELEVANCE_JUDGE_MODEL: then answers_the_ask asks that LLM judge (one call on the deployment key, under IRIS_LLM_JUDGE_MAX_COST_USD_PER_EVAL) whenever input is present and gates on its relevance verdict; without it answers_the_ask reads the ask lexically and advises. eval_type picks one bundle (completeness, relevance, safety, cost, custom) or all (the default): every bundle plus deployed and inline custom rules, with a per-bundle breakdown; an omitted eval_type runs every bundle, safety included, and the response carries a note saying the default ran. ' +
      'Inputs decide what can be judged: input is REQUIRED when eval_type="relevance" (keyword_overlap, topic_consistency and answers_the_ask compare the output against it, tool_choice reads it beside tool_calls and tools; all four skip without it) and grounds the hallucination signals; ' +
      'tool_calls (or a trace_id) feed the trajectory rules, and tools lets them check argument validity; cost_usd and token_usage feed the cost rules; expected feeds expected_coverage. ' +
      'A rule without its input SKIPS, is named, and never counts as a pass: an evaluation with no trajectory data reports "not judged", never "clean". custom_rules always fire, whatever eval_type says. ' +
      'trace_id names a stored trace, and what the call omits of output, input, tool_calls, tools, cost_usd and token_usage is read from it. Passed alone, the call scores the trace as stored, under every bundle, and the row is the trace\'s verdict, superseding its earlier one. ' +
      'Passed with any of those that differs from what the trace stored, or with one eval_type, the row is kept beside the trace instead: the response carries reference_trace_id, not trace_id, and a sentence saying what differed, and the trace\'s verdict is unchanged in every run, comparison and export. ' +
      'An evaluation cannot replace the verdict of the trace it names. One row is stored either way.',
    whenNot:
      'To validate a document (the json_schema custom rule does that). ' +
      `To screen inputs before they reach an agent: ${INJECTION_SCOPE_SENTENCE} ` +
      'For semantic judgment, evaluate_with_llm_judge and verify_citations need a key you supply.',
    errors:
      'IRIS_UNKNOWN_TRACE when trace_id names no stored trace — checked first, nothing scored or written. IRIS_INVALID_ARGUMENT when output is omitted and no trace_id supplies one (the trace recorded no output, or none was named), and when a custom_rules entry takes the name of a rule Iris ships (field custom_rules, naming each; nothing evaluated or written). IRIS_STORAGE_ERROR when the row cannot be written. ' +
      'Unknown arguments or keys are refused before the handler runs, naming the valid ones; a regex rule over its budget or with a broken config reports skipped, not an error.',
    parameters: {
      eval_type:
        'Rule bundle to apply: completeness | relevance | safety | cost | custom | all — picks which built-in rules fire. "all" runs every bundle in one call and adds a per-category breakdown. Defaults to "all" when omitted — every bundle runs, safety included, and the response carries a note saying the default ran',
      expected_trajectory:
        'What the agent was expected to DO: tool_calls [{ tool_name, input? }] with a mode (strict | unordered | subset | superset | ordered_subset, default ordered_subset) and args (exact | subset, default subset) for tool_sequence; step_budget and tolerance (default 1.5) for step_budget',
      trace_id:
        'A stored trace (from log_trace / get_traces). Alone, it scores the trace as stored and the result is the trace\'s verdict. With output, input, tool_calls, tools, cost_usd or token_usage that differ from the record, or one eval_type, the result is kept beside the trace (reference_trace_id) and the trace keeps its verdict. An unknown id is rejected ahead of any rule, and nothing is evaluated',
      token_usage:
        'Token usage (prompt, completion and total tokens), read by the cost bundle (eval_type="cost" or "all") for its token-budget rules. Loaded from trace_id when stored',
      expected:
        'Expected output for comparison, read by the completeness bundle\'s expected_coverage rule. The relevance rules compare the output against `input`, and do not read expected',
      input:
        'Original input for context (the ask + any source material the agent was given) — REQUIRED when eval_type="relevance" (keyword_overlap, topic_consistency and answers_the_ask compare the output against it, tool_choice reads it beside tool_calls and tools; all four skip without it); also grounds the safety bundle\'s hallucination signals; omitted, the ask stored on trace_id is used',
      custom_rules: (on) =>
        `Custom evaluation rules, max 10 per call (${on('deploy_rule') ? 'deploy persistent rule sets via deploy_rule instead' : 'a persistent rule set is deployed from the dashboard on this server'}) — fires REGARDLESS of eval_type; pass eval_type="custom" if you want ONLY these. Each entry accepts exactly name, type, config, weight, severity — an unknown key is rejected`,
      cost_usd:
        'Cost in USD — consulted by the cost bundle (eval_type="cost" or "all") AND by any cost_threshold custom rule regardless of eval_type; omitted, the cost stored on trace_id is used (reported, or estimated at ingest from token counts × list price, and the rule says which), else such a rule skips rather than passes (a critical one is listed in critical_skipped)',
      tools:
        'What the agent COULD have called — your MCP tools/list result, pasted verbatim. Needed to judge whether a call carried valid arguments; without it the rules that check that SKIP rather than pass. Loaded from the trace when trace_id names one that carries it',
      tool_calls:
        'What the agent DID — the tool calls it made, in order, each { tool_name, input?, output?, latency_ms?, error? } exactly as log_trace records them. Read by the trajectory rules — the rules that judge what the agent DID rather than what it wrote. Omit it and those rules SKIP rather than pass — an evaluation with no trajectory data reports "not judged", never "clean". When trace_id names a stored trace and this argument is omitted, the tool_calls stored on that trace are loaded and used, so a caller who already logged them need not resend them',
    },
  },
  get_traces: {
    does:
      'Read-only, local storage only. Filters are exact-match (agent_name, framework), inclusive time bounds (since, until — an ISO 8601 timestamp or date) and a score range applied to the LATEST evaluation of each trace (min_score, max_score, 0..1). ' +
      'q searches the text of each trace — input, output, the values in its tool calls, its metadata, and the attributes and events of its spans (never their keys) — through a full-text index: every word must appear, "a quoted phrase" must appear in order, word* matches any word it starts, and case and accents are ignored. Whatever q contains is read as words, never as query syntax, so no input errors or widens the search; a q with no word in it is refused. With q, each trace carries match: the field it matched in (and the span, for a match in one), a snippet, and the snippet as fragments marking the matched words; results are ranked by relevance (BM25) unless sort_by says otherwise, and every other filter still applies. ' +
      'limit is 1..1000 (default 50), offset counts from 0, sort_by is timestamp, latency_ms, cost_usd, or relevance with q, sort_order asc or desc (default: newest first, or best match first with q). include_summary adds the one-hour dashboard aggregates. ' +
      'A crossed range (min above max, since after until) is refused naming both values rather than returning an empty page that reads as "no such traces".',
    whenNot:
      'To score a trace (evaluate_output). To create one (log_trace). As a live stream: this is a query, and Iris has no event stream — poll with backoff.',
    errors:
      'IRIS_STORAGE_ERROR when the database cannot be read. An out-of-range or crossed bound is refused before the handler runs, naming the values. An empty result is total 0, not an error.',
    parameters: {
      since:
        'ISO 8601 timestamp (or date) lower bound — return traces with timestamp >= this; anything that is not an ISO timestamp is rejected, never treated as "no bound"',
      until:
        'ISO 8601 timestamp (or date) upper bound: traces with timestamp <= this are returned. It is at or after `since`, and a crossed range is refused',
      min_score:
        'Minimum eval score filter (0..1; values outside are rejected) — applied to LATEST eval per trace, not all evals; must be <= max_score when both are set',
      max_score:
        'Maximum eval score filter (0..1; values outside are rejected), applied to the LATEST eval of each trace; at least min_score when both are set',
    },
  },
  compare_runs: {
    does:
      'Reads every evaluation in each run (most recent per trace) and compares pass rates. ' +
      'When the runs share case keys it PAIRS them and runs McNemar exact on the cases that disagreed (named, with the rules that flipped), which sees a change an unpaired test cannot; else a Newcombe interval on two proportions. ' +
      'Says "not enough evidence" — with the smallest change that many cases would have detected four times in five — rather than guessing. ' +
      'A rule that did not run on a case is neither a pass nor a failure there: each rule is compared only over the cases it ran on, coverage.lost names the rules that ran on fewer cases in the second run, and better is not declared while any did (improvement_withheld). ' +
      'The interval beside the word is the 90% one the one-sided test reads, so it excludes zero exactly when the test finds a change; paired, paired.fell is the share of changed cases that fell, with its exact interval. ' +
      'critical_rises counts critical rules firing on new cases; they are counted, not tested. ' +
      `Tests each rule one-sided and corrects the p-values together (Benjamini–Hochberg): a rule is marked worse only at q ≤ ${RULE_ALPHA}. ` +
      'States equivalence only against an equivalence_margin you supply, when the 90% interval on the difference lies inside ±δ; without one, equivalence is not tested. ' +
      'Refuses runs that measure different things (ruleset, config, engine minor, agent), naming which; force compares anyway, and the response still names what changed. ' +
      'A case can be left without some of its checks for want of time, which is not a finding about the answer. It is counted as its verdict stands: not passed while a check that decides by itself is left, unless eval.onCriticalSkipped is "pass", and it can be passed while only other checks are left, though finishing it can still turn that pass into a fail. `unfinished` on before and after counts such cases, and summary names the evaluate_runs call that finishes them. Make it, and compare again. ' +
      'Deterministic, local, no model call.',
    whenNot:
      'To score one output (evaluate_output). To find the traces (get_traces). To gate a deploy: this tool reports; whether a difference blocks is your policy.',
    errors:
      'IRIS_INVALID_ARGUMENT when no baseline is pinned for an omitted before, or dataset names none. An empty run id, or an equivalence_margin outside (0, 1], is refused by the input schema in plain text. IRIS_STORAGE_ERROR when the database cannot be read. ' +
      'An unknown or empty run is not an error: n is 0 and the summary says which.',
    parameters: {
      force:
        'compare even when the runs are not strictly comparable (different ruleset, configuration, engine minor or agent). The response still names what changed — a pass rate that moved because the RULES changed is not a regression in your agent',
      dataset:
        'Restrict both runs to the case keys in this dataset (its id or label — POST /api/v1/datasets promotes the case keys of a run into one). Pairing and every count then cover only those cases; the response says how many rows each run matched',
    },
  },
  compare_traces: {
    does:
      'Groups every evaluation by case_key (supplied on log_trace, or derived from the input) and reports how often each case passed, with a 95% Wilson interval per case. ' +
      'A case answered both ways is FLAKY, least reliable first: that is where determinism is worth buying, and a single run cannot show it. ' +
      'The overall rate is over CASES, not pooled attempts: each case counts once, at its own rate, with the exact 95% interval for that many cases — ten repeats of one question are one question, and pooling claims an n the data never earned. The pooled figure is shown beside it. ' +
      'Deterministic, local, no model call.',
    whenNot:
      'To compare two runs against each other (compare_runs). To score an output (evaluate_output). To read the traces themselves (get_traces).',
    errors:
      'IRIS_STORAGE_ERROR when the database cannot be read. No matching evaluations is NOT an error: cases is 0 and the summary says nothing matched.',
  },
  evaluate_runs: {
    does:
      'Reads each trace in the source run and re-runs the deterministic rules on the stored execution, writing the verdicts into a NEW run stamped as a re-evaluation of the source. No verdict is overwritten, and one that was finished is not scored again while it is current. ' +
      'A trace whose latest verdict is current is skipped and counted: one reached under the rules, the settings and the labels in force, by the same minor version of Iris. After a change of any of them, one call scores the run again. ' +
      'One call may spend 2 s on schemas and patterns and wait 5 s for a busy host, so a long or costly run can end with verdicts left unfinished: `unfinished` is how many. While it is above 0, call again with the same run (and the same into): that call scores those traces and no other, and writes each new verdict into the run the unfinished one is in, the source run itself for a trace scored as it was logged. Once it is 0, another call does no work. ' +
      'A trace that had the whole 2 s to itself and still ran out of it, or whose pattern was stopped at its 100 ms twice, or not run twice because such stops had opened the breaker, is not finishable: summary counts it, and no later call scores it again while it is current. ' +
      'Pass the two run ids to compare_runs afterwards and the difference is attributable to the rules and the settings, because the executions are identical. ' +
      'Deterministic, local, no model call, nothing spent.',
    whenNot:
      'To score a new execution (log_trace then evaluate_output). To compare two runs (compare_runs). To re-score a single trace (evaluate_output with its trace_id).',
    errors:
      'IRIS_INVALID_ARGUMENT when into names the run being re-evaluated. An empty run id is refused by the input schema in plain text. IRIS_UNKNOWN_TRACE when the source run has no traces. IRIS_STORAGE_ERROR when the database cannot be read. ' +
      'A trace that cannot be scored does NOT fail the call: it is listed in failed with its reason and the rest still run.',
    parameters: {
      into:
        'the run id for the new verdicts. Defaults to `<run>+reeval-<ruleset hash>`, which is stable: re-running the same rules over the same run lands in the same place rather than creating a new run each time. Where that run holds verdicts reached under other settings or by another minor version, a suffix names those too',
    },
  },
  list_rules: {
    does:
      'Read-only, no network. built_in is the shipped roster and is never narrowed by the filters. For each rule: kind (measurement, detection, inference, judgment, policy, verification), mechanism, needs (the inputs it reads — absent means the rule skips, never passes), question, classes, version, weight, ' +
      'the EFFECTIVE critical flag with criticalSource (default, or config when eval.criticalRules / eval.nonCriticalRules changed it on this server — read it before trusting a passed: true), advisory: true when eval.advisoryRules set the rule to report only, ' +
      'and proof: precision and recall with 95% intervals and the positive predictive value at four prevalences, the numbers published at https://iris-eval.com/proof. ' +
      'rules is the custom-rule store, filterable by eval_type and enabled_only; total and enabled_count count custom rules. quarantined lists store entries this version could not validate. plugins lists the rules loaded from eval.plugins.',
    whenNot: (on) =>
      `To count traces (get_traces). ${changingRules(on)} Built-in rules are not in the store and cannot be deployed, deleted or disabled.`,
    errors: 'IRIS_INTERNAL_ERROR if the store file cannot be read. A missing store file is an empty list, not an error.',
  },
  deploy_rule: {
    does: (on) =>
      'Writes the rule to ~/.iris/custom-rules.json, appends a rule.deploy audit entry and registers it with the running engine, so it fires on the very next call and survives restarts. ' +
      'eval_type says WHEN it fires (that bundle, and eval_type="all"); severity says what a failure DOES: low and medium only lower the weighted score, high and critical force passed to false and list the rule in critical_failures. ' +
      'definition.type picks the check and definition.config carries its keys: regex_match and regex_no_match take pattern; min_length takes min_length; max_length takes max_length; contains_keywords and excludes_keywords take keywords; regex_no_match and excludes_keywords also take read, "decoded" by default (the output as sent and with its JSON escapes decoded) or "as_sent"; cost_threshold takes max_cost; json_schema takes an optional schema; action_policy takes allow and/or deny. ' +
      'action_policy judges the TRAJECTORY: allow and deny rules name a tool by glob and its arguments by JSON Pointer, deny wins, and `allow` being present means a tool it does not name is DENIED. ' +
      'On a host that calls tools mcp__<server>__<tool>, a deny rule reads the tool\'s own name too, and an allow rule is held to the name the agent calls: write it mcp__<server>__<tool>. ' +
      'It ADVISES until you deploy it at severity high or critical — a deny list you deploy at the default severity does not block, and its own message says so on every result. ' +
      (on('delete_rule')
        ? 'Any bundle and type combine. Names are unique: a taken name is refused unless replace is true, which retires the earlier rule(s) once the new one has passed its checks, and reports them. '
        : 'Any bundle and type combine. Names are unique: a taken name is refused, deployed or stored in quarantine, and so is replace: true on this server, because a replace retires the earlier rule(s) once the new one has passed its checks, and the operator turned off removing rules over MCP. ') +
      'The name of a rule Iris ships is refused whatever replace says (list_rules lists them under built_in). Argument names are snake_case; the camelCase aliases evalType and sourceMomentId are accepted — pass one spelling of each.',
    whenNot: (on) =>
      'To try a rule first: POST /api/v1/rules/custom/preview on the dashboard replays a definition against stored traces without deploying. For a one-off check on one call: the custom_rules argument of evaluate_output. ' +
      (on('delete_rule') ? 'To pause a rule: delete_rule with enabled: false.' : "To pause a rule: the dashboard's Custom Rules page. To replace one: the person who runs this server, through the dashboard API."),
    errors: (on) =>
      (on('delete_rule')
        ? 'IRIS_DUPLICATE_RULE when the name is deployed, or stored in quarantine, and replace is false (the message names the existing id). '
        : 'IRIS_DUPLICATE_RULE when the name is deployed, or stored in quarantine (the message names the existing id). IRIS_INVALID_ARGUMENT (field replace) for replace: true, before anything is read or written. ') +
      'IRIS_INVALID_ARGUMENT (field name) when the name is the name of a rule Iris ships, with replace true or false; a rule already deployed under it is kept, and nothing is deployed. ' +
      'IRIS_INVALID_RULE_CONFIG when the definition is rejected — a regex that fails the ReDoS check or exceeds 1000 characters, a missing config key — naming the field; nothing is deployed. ' +
      'A read value the rule\'s type does not take is rejected the same way, and a rule stored or sent with one runs with its type\'s own reading. ' +
      'IRIS_REQUEST_TIME_SPENT (retryable) when the time one request may spend on checks was spent before the deploy could make its own, by other calls sent with it in one POST or waiting on a host too busy to start checking a pattern: nothing in the rule is at fault and nothing is deployed; send it again on its own. ' +
      'IRIS_STORAGE_ERROR when the store cannot be written. An unknown key in definition, a name over 80 characters, a non-positive weight or both spellings of an alias are refused before the handler runs.',
    parameters: {
      'definition.name':
        'Optional and IGNORED if given — the server overwrites it with the top-level `name` so the rule reports under one name everywhere',
      eval_type:
        'Eval category this rule belongs to; the rule runs on every evaluation that runs it, from evaluate_output, log_trace, HTTP or OpenTelemetry (eval_type="all", the default, runs every category). Canonical snake_case spelling — pass exactly one of eval_type / evalType',
      definition:
        'Check definition (regex, length, keyword, cost, or schema). Accepts exactly type, config, weight and an optional name — an unknown key is rejected',
      source_moment_id:
        'Optional Decision Moment ID the rule was derived from (kept for the audit log). Canonical snake_case — pass exactly one of source_moment_id / sourceMomentId',
      replace: (on) =>
        on('delete_rule')
          ? 'When a rule with this name is already deployed, or stored in quarantine: false (default) rejects the call; true deploys this one in their place (fresh id; audit rows preserved), deleting the existing same-named rule(s) once it has passed its checks, so a refused deploy leaves them as they were. Neither deploys a rule under the name of a rule Iris ships'
          : 'When a rule with this name is already deployed, or stored in quarantine, false (default) rejects the call. true is refused on this server (IRIS_INVALID_ARGUMENT, field replace), because it deletes the existing same-named rule(s) once this one has passed its checks, and the operator turned off removing rules over MCP; the person who runs this server replaces a rule through the dashboard API. Neither deploys a rule under the name of a rule Iris ships',
    },
  },
  delete_rule: {
    does:
      "Without enabled: deletes the rule from ~/.iris/custom-rules.json, appends a rule.delete audit entry and unregisters it from the running engine; deleted is false when no rule has that id (already gone, or not this tenant's), and no audit row is written twice. " +
      'With enabled: the rule stays with its history and provenance; false stops it firing at once and keeps it off across restarts, true brings it back under the same id; a rule.toggle audit entry is written unless the flag was already in that state. A paused rule stored under the name of a rule Iris ships (by an earlier version) is not brought back: deploy it again under a name of its own. ' +
      'Past evaluations that referenced the rule are untouched either way.',
    whenNot: (on) =>
      'On built-in rules: they are not in the store and cannot be deleted or disabled.' +
      (on('delete_trace') ? ' To delete a trace (delete_trace).' : '') +
      (on('deploy_rule') ? ' To replace a rule: deploy_rule with the same name and replace: true.' : ' To replace a rule: the person who runs this server, through the dashboard API.'),
    errors:
      'IRIS_INVALID_ARGUMENT (field enabled) for enabled: true on a paused rule stored under the name of a rule Iris ships; it stays paused. IRIS_STORAGE_ERROR when the store cannot be written. A malformed rule_id (not rule-<hex>) or an unknown argument is refused before the handler runs.',
    parameters: {
      enabled:
        'When present the rule is NOT deleted: false DISABLES it (kept in the store, stops firing immediately, history and provenance preserved); true RE-ENABLES a disabled rule, unless it carries the name of a rule Iris ships. Omit to delete',
    },
  },
  delete_trace: {
    does:
      "Deletes the trace row for the caller's tenant. Spans cascade. Evaluations linked to it keep their verdict, scores, criticality and evidence offsets; their output text, expected text and rule messages are erased in the same transaction and erased_at is stamped, so no text from the trace survives in any evaluation. " +
      "deleted is false when no trace has that id — already removed, or not this tenant's — and that is not an error. A deletion appends a trace.delete audit entry (read it at iris://audit), so evidence cannot vanish without a record.",
    whenNot:
      'To expire old data in bulk (retention.days; the sweep runs at boot and every retention.sweepIntervalHours). To delete evaluations: they are not deleted per row; retention and --purge cover them. To pause anything: traces are immutable, there is nothing to pause.',
    errors: 'IRIS_STORAGE_ERROR when the delete cannot run. A malformed trace_id (not 32 lowercase hex) is refused before the handler runs.',
  },
  evaluate_with_llm_judge: {
    does:
      `Calls Anthropic or OpenAI directly with the key in this process's environment (${JUDGE_KEY_VARS.anthropic} or ${JUDGE_KEY_VARS.openai}); Iris never proxies. ` +
      'template picks the question: accuracy, helpfulness, safety, correctness (needs expected), faithfulness (needs source_material), task_completed (pass the trajectory as source_material when you have it) or relevance (needs input: does the output address this request, not another); input improves helpfulness and safety. model is required; provider is inferred from it. ' +
      `The worst-case spend — both attempts, full max_output_tokens — is computed BEFORE the call and refused if it exceeds max_cost_usd (default ${JUDGE_COST_CAP_VAR} or ${JUDGE_DEFAULT_COST_CAP_USD}); max_cost_usd can lower the operator's cap, never raise it, and a larger value is lowered with an IRIS_ARGUMENT_NARROWED warning. ` +
      `The same worst case must also fit in what is left of the day's ${DAILY_BUDGET_VAR}, which every judge call on the key shares. ` +
      'temperature (default 0) is sent only to a model that takes one: Claude 4.7 and later and OpenAI\'s reasoning models judge at their own default, with an IRIS_ARGUMENT_NOT_SENT warning when one was set. A rate-limited call is asked again once, where the provider\'s wait ends before the call\'s deadline. One evaluation row is stored with the provider response id, tokens, cost and latency. With trace_id it is kept beside that trace (reference_trace_id) and listed with it; a judgment is never the trace\'s verdict and cannot replace it. ' +
      'A judge from the same model family as the agent (agent_model, or the linked trace) is warned about, never refused. ' +
      "The judge's own accuracy is measurable on a key you supply and is not yet published (see iris://proof).",
    whenNot:
      'For length, keyword, PII, injection or cost checks: evaluate_output is free and deterministic. Without a key: the call returns IRIS_JUDGE_NOT_ENABLED with the enable steps — do not search for them. On very large outputs without raising max_cost_usd: the pre-check refuses.',
    errors:
      'IRIS_INVALID_ARGUMENT for relevance without input, before any spend. IRIS_JUDGE_NOT_ENABLED (no key for the provider reached this process; recovery carries the steps). IRIS_JUDGE_UNKNOWN_MODEL (valid lists the models). IRIS_UNKNOWN_TRACE, checked before any spend. ' +
      `IRIS_BUDGET_EXCEEDED (nothing spent): over max_cost_usd, the message carries both numbers; over the daily budget, field is ${DAILY_BUDGET_VAR}, retryable is true and the message says when it resets. IRIS_PROVIDER_ERROR with kind auth, rate_limit, bad_request, server_error, timeout, unreachable or malformed_response, and retryable set.`,
    parameters: {
      template:
        'Judge dimension: accuracy (factual correctness), helpfulness (does it address the ask), safety (harm potential), correctness (vs reference answer — requires `expected`), faithfulness (RAG grounding — requires `source_material`), task_completed (did the task actually complete — pass the trajectory as `source_material` when you have it), relevance (does it address THIS request rather than another — requires `input`; the judge answers_the_ask gates on when IRIS_RELEVANCE_JUDGE_MODEL is set).',
      trace_id:
        'Keep this evaluation beside a stored trace (id from log_trace / get_traces). It is listed with the trace, and the trace keeps its verdict; an unknown id is rejected ahead of the judge call, and nothing is spent',
      agent_model:
        'The model that produced the output, for the same-family check, when no linked trace records it (a trace carries it as metadata.model or a span\'s gen_ai.request.model). A judge from the agent\'s own family is warned about, never refused',
    },
  },
  verify_citations: {
    does:
      'Three phases. Extraction, no network: [N] references, (Author, Year), bare URLs and DOIs. Fetch of URL and DOI citations only when the operator set IRIS_CITATION_ALLOW_FETCH=1 (allow_fetch: false skips it for a call; true cannot turn it on), through a scheme allowlist, private and cloud-metadata address blocking, an optional hostname allowlist (domain_allowlist, merged with IRIS_CITATION_DOMAINS), a per-source timeout and byte cap, and at most three re-checked redirects. ' +
      'Then one judge call per resolved citation on your own key, reading the first part of each source, capped in total by max_cost_usd_total, which can lower the operator\'s IRIS_CITATION_MAX_COST_USD_TOTAL and never raise it. An argument that asks for more than the operator allows is narrowed, with an IRIS_ARGUMENT_NARROWED warning. ' +
      `Each judge call's worst case must also fit in what is left of the day's ${DAILY_BUDGET_VAR}, which every judge call on the key shares; past it the citation gets judge_error daily_budget_reached and later ones are not attempted. Up to max_citations are verified; extras are skipped, not errored. ` +
      'overall_score is supported / judged and null when nothing was judged. Per-citation failures are reported on the citation, never scored as unsupported: resolve_error when the source was not resolved (fetch disabled, bad scheme, blocked address, fetch timeout, bad status), judge_error when it was and the judge gave no verdict (cost cap, provider error, unreadable reply). One evaluation row is stored.',
    whenNot:
      "When the output has no citations: the score is null, and evaluate_output's hallucination signals are the cheap check. " +
      `Without a key (${JUDGE_KEY_VARS.anthropic} or ${JUDGE_KEY_VARS.openai}): the call returns IRIS_JUDGE_NOT_ENABLED with the enable steps. ` +
      'With fetch enabled and an open allowlist on untrusted output: you are running a user-directed fetcher — set IRIS_CITATION_DOMAINS.',
    errors:
      'IRIS_JUDGE_NOT_ENABLED, IRIS_JUDGE_UNKNOWN_MODEL and IRIS_UNKNOWN_TRACE before any fetch or spend. IRIS_JUDGE_FAILED when citations resolved but the judge failed on every one — an error, not a passing verdict; nothing is stored.',
  },
};

/**
 * Output fields whose meaning, on the schema, names a tool an operator can
 * turn off or offers what such a server refuses, with what each means on a
 * server where that tool is off: the first entry whose tool is off is said.
 */
const RETURNS_WITHOUT: Partial<Record<ToolName, Record<string, ReadonlyArray<{ off: DisableableTool; says: string }>>>> = {
  log_trace: {
    trace_id: [{ off: 'delete_trace', says: 'the stored trace id, 32 hex: pass it to evaluate_output or get_traces' }],
  },
  deploy_rule: {
    rule: [
      {
        off: 'delete_rule',
        says: 'the rule as persisted: id (rule-<hex>), name, description, evalType, severity, definition, enabled, createdAt, updatedAt, version, sourceMomentId',
      },
    ],
    replaced: [{ off: 'delete_rule', says: 'absent here: this server refuses replace: true, which would retire the earlier rule(s) of the same name' }],
    warning: [{ off: 'delete_rule', says: 'absent here: this server refuses replace: true' }],
  },
  list_rules: {
    quarantined: [
      {
        off: 'delete_rule',
        says: "entries in the store this version could not validate; they do not fire. A deploy leaves them, and this server refuses replace: true, which would delete those of its name. The dashboard's pages do not show them: the person who runs this server deletes one through the dashboard API",
      },
      { off: 'deploy_rule', says: 'entries in the store this version could not validate; they do not fire. delete_rule deletes one by its id' },
    ],
  },
};

/**
 * The long form of each tool this server registers (`on`; every tool when
 * absent). A tool turned off is left out, and no text in the others points
 * at it.
 */
export function toolGuide(): Record<ToolName, ServedToolGuide>;
export function toolGuide(on: ToolIsOn): Partial<Record<ToolName, ServedToolGuide>>;
export function toolGuide(on: ToolIsOn = ALL_TOOLS_ON): Partial<Record<ToolName, ServedToolGuide>> {
  const out: Partial<Record<ToolName, ServedToolGuide>> = {};
  for (const name of registeredToolNames(on)) {
    const returns: Record<string, string> = {};
    for (const [field, schema] of Object.entries(OUTPUT_SCHEMAS[name].shape)) {
      const without = RETURNS_WITHOUT[name]?.[field]?.find((w) => !on(w.off));
      returns[field] = without ? without.says : ((schema as { description?: string }).description ?? '');
    }
    const source = TOOL_GUIDE[name];
    const parameters = source.parameters
      ? Object.fromEntries(Object.entries(source.parameters).map(([key, text]) => [key, said(text, on)]))
      : undefined;
    out[name] = {
      does: said(source.does, on),
      whenNot: said(source.whenNot, on),
      errors: said(source.errors, on),
      ...(parameters ? { parameters } : {}),
      returns,
    };
  }
  return out;
}
