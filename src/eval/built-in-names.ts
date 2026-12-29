/*
 * The names of the rules Iris ships.
 *
 * A custom rule may not take one: wherever a result, a sentence or a tally
 * names a rule, the two would be one name, and a reader (or the code that
 * counts a deployment's labels) could not tell them apart. A plugin's loader
 * refuses such a name (plugins.ts), and so does each door a custom rule comes
 * in by: deploy_rule, the rules API and its preview, and the inline rules of
 * evaluate_output. A rule stored under such a name before the doors refused
 * it keeps running, and the server says so when it starts; once paused, it is
 * not turned back on (delete_rule with enabled, and the rules API's toggle).
 */
import { builtInRules } from './criticality.js';
import { bare, joined, quoted, say, type Sentence } from './text/sentence.js';

let names: ReadonlySet<string> | undefined;

/** Whether a name is the name of a rule Iris ships. */
export function isBuiltInRuleName(name: string): boolean {
  names ??= new Set(builtInRules().map((r) => r.name));
  return names.has(name);
}

/** What a door answers when custom rules come in under the names of rules Iris ships. The names are the caller's: quotes. */
export function builtInNameRefusalSaid(taken: readonly string[]): Sentence {
  const names = joined(
    taken.map((n) => say`${quoted('rule_name', n)}`),
    ', ',
  );
  return taken.length === 1
    ? say`${names} is the name of a rule Iris ships, and a custom rule may not take it: the two would carry one name in every result. Choose another name.`
    : say`${names} are the names of rules Iris ships, and a custom rule may not take one: two rules would carry one name in every result. Choose other names.`;
}

/** The same, as a string. */
export const builtInNameRefusal = (taken: readonly string[]): string => String(builtInNameRefusalSaid(taken));

/**
 * What the server says at start of a stored rule that carries such a name.
 * `on` says which MCP tools the server registers (src/tools/tool-switch.ts):
 * where delete_rule is turned off, the way to delete the rule is the
 * dashboard's.
 */
export function builtInNameKept(rule: { id: string; name: string }, on: (tool: string) => boolean = () => true): string {
  const remove = on('delete_rule') ? `delete_rule with rule_id "${rule.id}"` : "on the dashboard's Custom Rules page";
  return (
    `The deployed custom rule "${rule.name}" (${rule.id}) carries the name of a rule Iris ships. It keeps running, and the two share one name in every result. ` +
    `Deploy it again under a name of its own and delete this one (${remove}); a label on its fires cannot be written, so that none weighs the rule Iris ships.`
  );
}

/** What a door answers when asked to turn back on a paused stored rule that carries such a name. The rule is a stored row: its name and id are quotes. */
export function builtInNameNotEnabledSaid(rule: { id: string; name: string }): Sentence {
  return say`The custom rule ${quoted('rule_name', rule.name)} (${bare('rule_id', rule.id)}) carries the name of a rule Iris ships, and a custom rule may not take it, so it stays paused: the two would carry one name in every result. Deploy it again under a name of its own, then delete this one.`;
}

/** The same, as a string. */
export const builtInNameNotEnabled = (rule: { id: string; name: string }): string => String(builtInNameNotEnabledSaid(rule));
