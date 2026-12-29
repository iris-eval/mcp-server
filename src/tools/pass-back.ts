/*
 * What goes back without its tags, at any depth of a call.
 *
 * A read gives a value that is not a plain name inside the fence, and a
 * later call takes the value, not the tags. names.ts lists the arguments of
 * each tool that take such a value (PASS_BACK_ARGUMENTS). A call carries
 * such values inside its lists and objects too: the name of the tool a step
 * called, the name a catalogue gives a tool, the id of a call or a span, a
 * time, the model a trace's metadata or a span's attributes name. A tag left
 * on one is not part of the value: a step named with its tags is not the
 * tool the catalogue lists, and a model named with them is in no pricing
 * table. So those places are listed here, and a call with a tag in one is
 * refused before the tool runs (server.ts, refuseTaggedValues).
 *
 * Every other place in a call holds the run's own text or data and is taken
 * as it is given: what a tool call took and gave back, an error, a
 * description, the values of a trace's metadata and of a span's attributes
 * under any other key. An agent that logs its own run logs the answers Iris
 * gave it, tags and all.
 *
 * tests/unit/tools/pass-back-arguments.test.ts holds both lists to the
 * tools' schemas and to the keys Iris reads: each place a string can stand
 * in a call is on one of them, or on that test's list with the reason it is
 * not.
 */
import { SPAN_MODEL_KEYS } from '../cost/trace-cost.js';
import { AGENT_MODEL_KEYS } from '../eval/llm-judge/family.js';
import { SPAN_ATTRIBUTE_PRECEDENCE } from '../eval/steps.js';
import { PASS_BACK_ARGUMENTS, type ToolName } from './names.js';
import { FENCE_TAG } from './untrusted.js';

/** In a place: every entry of the list that stands there. */
export const EACH = '[]';

/** A place below the top level of a call: the keys that lead to it, with EACH for the entries of a list. */
export type Place = readonly string[];

/**
 * The attributes of a span that Iris reads a name, an id or a model from:
 * the tool a step called and the id of that call (eval/steps.ts), the model
 * a call is priced by (cost/trace-cost.ts), and the model the judge's
 * same-family check reads (eval/llm-judge/family.ts).
 */
export const SPAN_ATTRIBUTES_READ: readonly string[] = [...new Set<string>([...SPAN_ATTRIBUTE_PRECEDENCE.name, ...SPAN_ATTRIBUTE_PRECEDENCE.callId, ...SPAN_MODEL_KEYS, ...AGENT_MODEL_KEYS])];

/** A step a run took: the tool it called, and the id the call had. */
const TOOL_CALL_PLACES: Place[] = [
  ['tool_calls', EACH, 'tool_name'],
  ['tool_calls', EACH, 'call_id'],
];

/** A catalogue's name for a tool. */
const CATALOGUE_PLACES: Place[] = [['tools', EACH, 'name']];

/**
 * The places below the top level of each tool's arguments that take a name,
 * an id, a time or a model. deploy_rule lists none because it refuses a tag
 * anywhere in the rule, and evaluate_output does the same for custom_rules.
 */
export const PASS_BACK_PLACES: Readonly<Record<ToolName, readonly Place[]>> = {
  log_trace: [
    ...TOOL_CALL_PLACES,
    ...CATALOGUE_PLACES,
    ...AGENT_MODEL_KEYS.map((key): Place => ['metadata', key]),
    ['spans', EACH, 'span_id'],
    ['spans', EACH, 'parent_span_id'],
    ['spans', EACH, 'name'],
    ['spans', EACH, 'start_time'],
    ['spans', EACH, 'end_time'],
    ...SPAN_ATTRIBUTES_READ.map((key): Place => ['spans', EACH, 'attributes', key]),
    ['spans', EACH, 'events', EACH, 'name'],
    ['spans', EACH, 'events', EACH, 'timestamp'],
  ],
  evaluate_output: [['expected_trajectory', 'tool_calls', EACH, 'tool_name'], ...TOOL_CALL_PLACES, ...CATALOGUE_PLACES],
  get_traces: [],
  list_rules: [],
  deploy_rule: [],
  delete_rule: [],
  delete_trace: [],
  evaluate_with_llm_judge: [],
  verify_citations: [['domain_allowlist', EACH]],
  compare_runs: [],
  compare_traces: [],
  evaluate_runs: [],
};

/** A key that is written after a dot; any other is written in brackets, as JSON writes it. */
const WORD_KEY = /^[A-Za-z_][A-Za-z0-9_]*$/;

/** A path with one more key on it: `metadata.model`, `attributes["gen_ai.request.model"]`. */
const under = (at: string, key: string): string => (at === '' ? key : WORD_KEY.test(key) ? `${at}.${key}` : `${at}[${JSON.stringify(key)}]`);

/** A place as a sentence names it, without the position of any entry: `tool_calls[].tool_name`, `metadata["gen_ai.request.model"]`. */
export function placeName(place: Place): string {
  return place.reduce((at, key) => (key === EACH ? `${at}[]` : under(at, key)), '');
}

/** The most places a refusal names: the first ones, in the order the lists give them. */
export const TAGGED_NAMED_MOST = 10;

/**
 * Where a call to `tool` carries a fence tag in a value that goes back
 * without one: each such place by its path in the call (`agent_name`,
 * `tool_calls[2].tool_name`), the top-level arguments first, then the places
 * below, each list in the order of its entries. `places` holds the first
 * `most`; `count` is how many there are; `argument` is the argument of the
 * tool the first of them stands in. What is named is a key from the two
 * lists and the position of an entry: nothing of the call's text.
 */
export function taggedArguments(tool: string, given: unknown, most: number = TAGGED_NAMED_MOST): { places: string[]; count: number; argument?: string } {
  const places: string[] = [];
  let count = 0;
  if (!Object.hasOwn(PASS_BACK_ARGUMENTS, tool)) return { places, count };
  const read = (value: unknown, rest: Place, at: string): void => {
    if (rest.length === 0) {
      if (typeof value !== 'string' || !FENCE_TAG.test(value)) return;
      count += 1;
      if (places.length < most) places.push(at);
      return;
    }
    const [key, ...after] = rest;
    if (key === EACH) {
      if (Array.isArray(value)) value.forEach((entry, i) => read(entry, after, `${at}[${i}]`));
      return;
    }
    // A list has no key a place names, so it stops here as any value without the key does.
    if (value === null || typeof value !== 'object' || !Object.hasOwn(value, key)) return;
    read((value as Record<string, unknown>)[key], after, under(at, key));
  };
  let argument: string | undefined;
  const name = tool as ToolName;
  for (const place of [...PASS_BACK_ARGUMENTS[name].map((key): Place => [key]), ...PASS_BACK_PLACES[name]]) {
    read(given, place, '');
    if (argument === undefined && count > 0) argument = place[0];
  }
  return argument === undefined ? { places, count } : { places, count, argument };
}
