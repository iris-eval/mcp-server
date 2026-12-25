/*
 * The tools an operator can take off the list an agent's model sees.
 *
 * Three tools change what Iris judges by: deploy_rule adds a rule (and, with
 * replace: true, deletes the one it replaces), delete_rule removes or pauses
 * one, and delete_trace removes the evidence. An operator can turn any of
 * them off: `tools.disabled` in config.json, or IRIS_DISABLED_TOOLS in the
 * environment. A tool turned off is not registered. It is not in tools/list,
 * the texts an agent reads are built from the tools that are registered (the
 * descriptions, the recovery steps, the guide and the tool list in
 * iris://capabilities), and a call to it is answered with Iris's own error
 * envelope (src/server.ts).
 *
 * What it stops: a model steered by a sentence planted in a trace calling a
 * tool already on its list, the one-step path the fence in untrusted.ts
 * exists to discourage. What it does not stop: an agent that can run
 * commands or write files as the user who runs Iris can edit
 * custom-rules.json in the Iris home, which every server reads again within
 * 20 ms (src/eval/shared-state.ts), or call the dashboard API on loopback
 * when no key is set; and a client holding an API key over HTTP holds the
 * dashboard API too, because one key opens both.
 *
 * The list is closed: any other name refuses startup, so a misspelled name
 * cannot leave a tool on while the file says it is off. Every layer adds to
 * the set and none takes a tool back off it, so the env block of a
 * project's MCP config cannot turn on what the user's config.json turned
 * off. It is read once, at startup.
 */

/** The tools `tools.disabled` and IRIS_DISABLED_TOOLS accept, in the order every list of them is given. */
export const DISABLEABLE_TOOLS = ['deploy_rule', 'delete_rule', 'delete_trace'] as const;
export type DisableableTool = (typeof DISABLEABLE_TOOLS)[number];

/** The two settings, as the startup log and iris://capabilities name them. */
export const DISABLED_TOOLS_KEY = 'tools.disabled';
export const DISABLED_TOOLS_VAR = 'IRIS_DISABLED_TOOLS';
export type DisabledToolSetting = typeof DISABLED_TOOLS_KEY | typeof DISABLED_TOOLS_VAR;

/** "deploy_rule, delete_rule and delete_trace": what a refused name is told the settings accept. */
export const DISABLEABLE_LIST = `${DISABLEABLE_TOOLS.slice(0, -1).join(', ')} and ${DISABLEABLE_TOOLS[DISABLEABLE_TOOLS.length - 1]}`;

export function isDisableableTool(name: unknown): name is DisableableTool {
  return typeof name === 'string' && (DISABLEABLE_TOOLS as readonly string[]).includes(name);
}

/** The sentence a name outside the list refuses startup with. */
export function notDisableable(setting: string, name: string): string {
  return `${setting} names "${name}", which is not a tool Iris can turn off: it accepts ${DISABLEABLE_LIST}`;
}

/**
 * IRIS_DISABLED_TOOLS: names separated by commas, each trimmed, empty
 * entries ignored (so "delete_rule," and " delete_rule " both name one
 * tool). A name outside the list refuses startup.
 */
export function parseDisabledToolsEnv(value: string): DisableableTool[] {
  const names: DisableableTool[] = [];
  for (const entry of value.split(',')) {
    const name = entry.trim();
    if (name === '') continue;
    if (!isDisableableTool(name)) throw new Error(`${notDisableable(`${DISABLED_TOOLS_VAR}=${JSON.stringify(value)}`, name)}.`);
    if (!names.includes(name)) names.push(name);
  }
  return names;
}

/** Per tool turned off, the settings that named it. */
export type DisabledBy = Partial<Record<DisableableTool, DisabledToolSetting[]>>;

/**
 * The set every layer names, in list order, with which layer named each
 * tool. loadConfig builds `tools` with this after its merge, because the
 * merge replaces an array: the environment's list would otherwise take the
 * place of the file's.
 */
export function unionOfLayers(layers: ReadonlyArray<readonly [DisabledToolSetting, readonly string[] | undefined]>): {
  disabled: DisableableTool[];
  disabledBy: DisabledBy;
} {
  const disabledBy: DisabledBy = {};
  for (const [setting, names] of layers) {
    for (const name of names ?? []) {
      if (!isDisableableTool(name)) throw new Error(`${notDisableable(setting, name)}.`);
      const by = (disabledBy[name] ??= []);
      if (!by.includes(setting)) by.push(setting);
    }
  }
  return { disabled: DISABLEABLE_TOOLS.filter((name) => disabledBy[name] !== undefined), disabledBy };
}

/** Whether a tool is registered on this server. */
export type ToolIsOn = (name: string) => boolean;

/** Every tool is registered: a server with nothing turned off. */
export const ALL_TOOLS_ON: ToolIsOn = () => true;

export interface DisabledTool {
  name: DisableableTool;
  /** Every setting that named it: `tools.disabled`, IRIS_DISABLED_TOOLS, or both. */
  setBy: DisabledToolSetting[];
}

export interface ToolSwitch {
  /** False for each tool turned off, true for every other name. */
  on: ToolIsOn;
  /** The tools turned off, in list order, each with the settings that named it. */
  disabled: readonly DisabledTool[];
}

/**
 * The switch a config sets. loadConfig records which layer named each tool
 * (`tools.disabledBy`); a config built in code has no such record, and its
 * list is reported as `tools.disabled`. A name outside the list throws here
 * as well, so a config built in code is held to it as the file and the
 * environment are.
 */
export function toolSwitchOf(config: { tools?: { disabled?: readonly string[]; disabledBy?: DisabledBy } }): ToolSwitch {
  const named = config.tools?.disabled ?? [];
  for (const name of named) if (!isDisableableTool(name)) throw new Error(`${notDisableable(DISABLED_TOOLS_KEY, name)}.`);
  const disabled = DISABLEABLE_TOOLS.filter((name) => named.includes(name)).map((name) => ({
    name,
    setBy: [...(config.tools?.disabledBy?.[name] ?? [DISABLED_TOOLS_KEY])],
  }));
  const off = new Set<string>(disabled.map((d) => d.name));
  return { on: (name) => !off.has(name), disabled };
}

/** What the server says at startup, one line per tool turned off. */
export function disabledToolLines(toolSwitch: ToolSwitch): string[] {
  return toolSwitch.disabled.map(
    (d) => `${d.name} is turned off by ${d.setBy.join(' and ')}: it is not on the tool list, and a call to it is refused.`,
  );
}

/**
 * What a call to a tool turned off is told to do instead. The person who
 * runs the server can still make each change; the agent is not handed a
 * way around the setting: these name where a change is made (the
 * dashboard, its API), never the request that makes it. The requests are
 * in SECURITY.md, for the person who runs the server.
 */
export const TURNED_OFF_RECOVERY: Record<DisableableTool, string> = {
  deploy_rule: 'The operator turned this off on purpose: ask the person who runs this server. They can deploy a rule from the dashboard.',
  delete_rule: "The operator turned this off on purpose: ask the person who runs this server. They can remove or pause a rule on the dashboard's Custom Rules page, and delete an entry in quarantine through the dashboard API.",
  delete_trace: 'The operator turned this off on purpose: ask the person who runs this server. The dashboard has no trace deletion; they can expire traces with retention.days or remove them all with --purge.',
};
