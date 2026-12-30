/*
 * The names this server answers to, and the arguments of its tools that
 * take a value a read gave.
 *
 * This file imports nothing, so the fence (untrusted.ts) and the server can
 * both read it: the fence has to know which names a reader of an answer can
 * call, and the server which arguments take a value back.
 */

/**
 * Every tool Iris ships, by name. The docs contract checks prose against
 * it, and a test asserts it equals what tools/list returns at the default
 * configuration, so a tool added to the server without a name here (or the
 * reverse) fails before it ships. A server lists the ones it registers
 * (registeredToolNames, tools/index.ts): an operator can turn three off.
 */
export const TOOL_NAMES = [
  'log_trace',
  'evaluate_output',
  'get_traces',
  'list_rules',
  'deploy_rule',
  'delete_rule',
  'delete_trace',
  'evaluate_with_llm_judge',
  'verify_citations',
  'compare_runs',
  'compare_traces',
  'evaluate_runs',
] as const;
export type ToolName = (typeof TOOL_NAMES)[number];

/** The one prompt (prompts.ts). */
export const EVALUATE_MY_AGENT_PROMPT = 'evaluate-my-agent';
export const PROMPT_NAMES = [EVALUATE_MY_AGENT_PROMPT] as const;

/**
 * What a reader of an answer can call on this server: its tools and its
 * prompt. A run may give a step one of these names, and a sentence Iris
 * writes about the run then quotes it. Such a quote is fenced like a quote
 * with a space in it (untrusted.ts, fenceQuote), so the name reads as the
 * run's word and not as Iris naming its own tool. Each is written in small
 * letters.
 */
export const OWN_NAMES: ReadonlySet<string> = new Set<string>([...TOOL_NAMES, ...PROMPT_NAMES]);

/** Each of them with an underscore where it has a dash: a name is read with either as the other. */
const OWN_WORDS: readonly string[] = [...OWN_NAMES].map((name) => name.replaceAll('-', '_'));

const isLetterOrDigit = (c: string | undefined): boolean => c !== undefined && /[a-z0-9]/.test(c);

/**
 * Whether a text names one of them as a reader of an answer can hold it:
 * the name standing as a word of the text, with no letter and no digit
 * straight before it or straight after it, in any capitals, with a dash
 * where the name has an underscore or an underscore where it has a dash.
 * That is the name itself; the name as a client writes a server's tool,
 * with the server before it (`mcp__iris__delete_rule`, `iris.delete_rule`)
 * or after it; the name with marks round it (`delete_rule.`); and the name
 * with the ending Iris gives a run it scored again. A name that runs on
 * from one of them in letters or digits, as a plural of one does, is a
 * name of its own.
 */
export function isOwnName(text: string): boolean {
  const written = text.toLowerCase().replaceAll('-', '_');
  return OWN_WORDS.some((own) => {
    for (let at = written.indexOf(own); at !== -1; at = written.indexOf(own, at + 1)) {
      if (!isLetterOrDigit(written[at - 1]) && !isLetterOrDigit(written[at + own.length])) return true;
    }
    return false;
  });
}

/**
 * The arguments of each tool that take a value a read gives and a later
 * call passes back: the name of an agent, a framework, a session, a run, a
 * case or a dataset, the id of a trace or a rule, a model, a date, the
 * words of a search. A read gives such a value inside the fence when it is
 * not a plain name, and a later call takes the value, not the tags: one
 * that carries a fence tag is refused before the tool runs, with the way
 * out (server.ts, refuseTaggedValues). Passed on, the tags would be searched
 * for as part of the value and find nothing, or be stored as part of it.
 * The places below the top level of a call that take such a value are
 * listed in pass-back.ts.
 *
 * Every other argument that holds text is a text: an output, an input, what
 * was expected, a source. It is taken as it is given, because an agent that
 * logs its own run logs the answers Iris gave it, tags and all, and those
 * are the run's text. deploy_rule lists none because it refuses a tag
 * anywhere in the rule (deploy-rule.ts), and evaluate_output does the same
 * for custom_rules.
 *
 * tests/unit/tools/pass-back-arguments.test.ts holds this list to the
 * tools: an argument that takes a string is here, or on that test's list
 * with the reason it is not.
 */
export const PASS_BACK_ARGUMENTS: Readonly<Record<ToolName, readonly string[]>> = {
  log_trace: ['agent_name', 'framework', 'run', 'case_key', 'session_id', 'timestamp'],
  evaluate_output: ['trace_id'],
  get_traces: ['agent_name', 'framework', 'session', 'q', 'since', 'until'],
  list_rules: [],
  deploy_rule: [],
  delete_rule: ['rule_id'],
  delete_trace: ['trace_id'],
  evaluate_with_llm_judge: ['trace_id', 'model', 'agent_model'],
  verify_citations: ['trace_id', 'model'],
  compare_runs: ['before', 'after', 'dataset'],
  compare_traces: ['run', 'case_key', 'session'],
  evaluate_runs: ['run', 'into', 'label'],
};

/*
 * The endings evaluate_runs gives the run it writes when the call names
 * none: `+reeval-` and the first twelve hex digits of the ruleset's hash,
 * and after that, where the run so named holds verdicts reached another
 * way, a dash and eight hex digits for the settings and the release. They
 * are made here and read here, so the fence knows the name of a run Iris
 * itself named: a plain name with one such ending is still a plain name
 * (untrusted.ts).
 */

/** The ending for a run scored again under the ruleset with this hash (hex). */
export const reevalEnding = (rulesetHash: string): string => `+reeval-${rulesetHash.slice(0, 12)}`;

/** What follows it where the settings and the release are named too: `digest` is their hash, in hex. */
export const settingsEnding = (digest: string): string => `-${digest.slice(0, 8)}`;

const REEVAL_ENDING = /^\+reeval-[0-9a-f]{12}$/;
const REEVAL_AND_SETTINGS_ENDING = /^\+reeval-[0-9a-f]{12}-[0-9a-f]{8}$/;

/** How many characters at the end of a name are one such ending: 29 with the settings named, 20 without, 0 for a name that ends in neither. */
export function endingLength(name: string): number {
  if (REEVAL_AND_SETTINGS_ENDING.test(name.slice(-29))) return 29;
  if (REEVAL_ENDING.test(name.slice(-20))) return 20;
  return 0;
}
