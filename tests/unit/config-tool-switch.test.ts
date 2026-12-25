/*
 * The tool switch: tools.disabled in config.json and IRIS_DISABLED_TOOLS take
 * deploy_rule, delete_rule and delete_trace off the tool list. The list is
 * closed (any other name refuses startup, naming the three), every layer
 * adds to the set (the merge would otherwise let the environment's list
 * replace the file's), and the server knows which setting turned each tool
 * off. What a server does with the set is held in
 * tests/integration/tool-switch.test.ts.
 */
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { loadConfig } from '../../src/config/index.js';
import { defaultConfig } from '../../src/config/defaults.js';
import {
  DISABLEABLE_LIST,
  DISABLEABLE_TOOLS,
  disabledToolLines,
  parseDisabledToolsEnv,
  toolSwitchOf,
  unionOfLayers,
} from '../../src/tools/tool-switch.js';

const VARS = ['IRIS_HOME', 'IRIS_DB_PATH', 'IRIS_DISABLED_TOOLS'] as const;
let scratch: string;
let home: string;
const saved: Record<string, string | undefined> = {};

beforeEach(() => {
  for (const v of VARS) saved[v] = process.env[v];
  scratch = mkdtempSync(join(tmpdir(), 'iris-config-tool-switch-'));
  home = join(scratch, 'home');
  mkdirSync(home, { recursive: true });
  process.env.IRIS_HOME = home;
  delete process.env.IRIS_DB_PATH;
  delete process.env.IRIS_DISABLED_TOOLS;
});

afterEach(() => {
  for (const v of VARS) {
    if (saved[v] === undefined) delete process.env[v];
    else process.env[v] = saved[v];
  }
  rmSync(scratch, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
});

const writeConfig = (value: unknown) => writeFileSync(join(home, 'config.json'), JSON.stringify(value));

describe('the tools an operator can turn off', () => {
  it('are deploy_rule, delete_rule and delete_trace, and a refusal names the three', () => {
    expect(DISABLEABLE_TOOLS).toEqual(['deploy_rule', 'delete_rule', 'delete_trace']);
    expect(DISABLEABLE_LIST).toBe('deploy_rule, delete_rule and delete_trace');
  });

  it('are none unless set', () => {
    expect(defaultConfig.tools).toEqual({ disabled: [] });
    const config = loadConfig();
    expect(config.tools?.disabled).toEqual([]);
    const sw = toolSwitchOf(config);
    expect(sw.disabled).toEqual([]);
    for (const name of DISABLEABLE_TOOLS) expect(sw.on(name)).toBe(true);
    expect(disabledToolLines(sw)).toEqual([]);
  });
});

describe('IRIS_DISABLED_TOOLS', () => {
  it('reads names separated by commas, trimmed, ignoring empty entries and repeats', () => {
    expect(parseDisabledToolsEnv('delete_rule')).toEqual(['delete_rule']);
    expect(parseDisabledToolsEnv(' delete_rule , delete_trace ')).toEqual(['delete_rule', 'delete_trace']);
    expect(parseDisabledToolsEnv('delete_rule,,delete_rule,')).toEqual(['delete_rule']);
    expect(parseDisabledToolsEnv('')).toEqual([]);
    expect(parseDisabledToolsEnv(' , ')).toEqual([]);
  });

  it('refuses startup on any other name, naming the setting and the three it accepts', () => {
    for (const bad of ['delete_rules', 'Delete_Rule', 'log_trace', 'evaluate_output', 'all', '*']) {
      process.env.IRIS_DISABLED_TOOLS = `delete_trace,${bad}`;
      expect(() => loadConfig(), bad).toThrow(`names "${bad}", which is not a tool Iris can turn off: it accepts deploy_rule, delete_rule and delete_trace`);
      expect(() => loadConfig(), bad).toThrow('IRIS_DISABLED_TOOLS=');
    }
  });

  it('an empty value turns nothing off', () => {
    process.env.IRIS_DISABLED_TOOLS = '';
    expect(loadConfig().tools?.disabled).toEqual([]);
  });
});

describe('tools.disabled in config.json', () => {
  it('turns off the tools it names', () => {
    writeConfig({ tools: { disabled: ['delete_rule', 'delete_trace'] } });
    const sw = toolSwitchOf(loadConfig());
    expect(sw.disabled.map((d) => d.name)).toEqual(['delete_rule', 'delete_trace']);
    expect(sw.on('delete_rule')).toBe(false);
    expect(sw.on('delete_trace')).toBe(false);
    expect(sw.on('deploy_rule')).toBe(true);
    expect(sw.on('log_trace')).toBe(true);
  });

  it('refuses startup on any other name, naming the three it accepts', () => {
    for (const bad of ['delete_rules', 'log_trace', '']) {
      writeConfig({ tools: { disabled: ['delete_rule', bad] } });
      expect(() => loadConfig(), bad).toThrow(/tools\.disabled/);
      expect(() => loadConfig(), bad).toThrow(`is not a tool Iris can turn off: it accepts ${DISABLEABLE_LIST}`);
    }
  });

  it('is its own block: under security it is an unknown key, and tools takes no other key', () => {
    writeConfig({ security: { disabled: ['delete_rule'] } });
    expect(() => loadConfig()).toThrow(/security\.disabled/);
    writeConfig({ tools: { disable: ['delete_rule'] } });
    expect(() => loadConfig()).toThrow(/did you mean "tools\.disabled"/);
  });

  it('refuses the key Iris records the layers under', () => {
    writeConfig({ tools: { disabled: [], disabledBy: { delete_rule: ['IRIS_DISABLED_TOOLS'] } } });
    expect(() => loadConfig()).toThrow('"tools.disabledBy" is reserved');
  });
});

describe('the layers', () => {
  it('add to one set: the environment cannot take back a tool the file turned off', () => {
    writeConfig({ tools: { disabled: ['delete_trace'] } });
    process.env.IRIS_DISABLED_TOOLS = 'delete_rule';
    const config = loadConfig();
    expect(config.tools?.disabled).toEqual(['delete_rule', 'delete_trace']);
    process.env.IRIS_DISABLED_TOOLS = '';
    expect(loadConfig().tools?.disabled).toEqual(['delete_trace']);
  });

  it('name the setting that turned each tool off, both when both did', () => {
    writeConfig({ tools: { disabled: ['delete_trace', 'delete_rule'] } });
    process.env.IRIS_DISABLED_TOOLS = 'delete_rule,deploy_rule';
    const sw = toolSwitchOf(loadConfig());
    expect(sw.disabled).toEqual([
      { name: 'deploy_rule', setBy: ['IRIS_DISABLED_TOOLS'] },
      { name: 'delete_rule', setBy: ['tools.disabled', 'IRIS_DISABLED_TOOLS'] },
      { name: 'delete_trace', setBy: ['tools.disabled'] },
    ]);
    // The startup log: one line per tool, each naming its setting.
    expect(disabledToolLines(sw)).toEqual([
      'deploy_rule is turned off by IRIS_DISABLED_TOOLS: it is not on the tool list, and a call to it is refused.',
      'delete_rule is turned off by tools.disabled and IRIS_DISABLED_TOOLS: it is not on the tool list, and a call to it is refused.',
      'delete_trace is turned off by tools.disabled: it is not on the tool list, and a call to it is refused.',
    ]);
  });

  it('union in list order and refuse a name outside the list', () => {
    expect(unionOfLayers([['tools.disabled', ['delete_trace']], ['IRIS_DISABLED_TOOLS', ['deploy_rule', 'delete_trace']]])).toEqual({
      disabled: ['deploy_rule', 'delete_trace'],
      disabledBy: { delete_trace: ['tools.disabled', 'IRIS_DISABLED_TOOLS'], deploy_rule: ['IRIS_DISABLED_TOOLS'] },
    });
    expect(unionOfLayers([['tools.disabled', undefined], ['IRIS_DISABLED_TOOLS', undefined]])).toEqual({ disabled: [], disabledBy: {} });
    expect(() => unionOfLayers([['tools.disabled', ['get_traces']]])).toThrow('tools.disabled names "get_traces"');
  });
});

describe('a config built in code', () => {
  it('is held to the same list, and its tools are reported under tools.disabled', () => {
    expect(() => toolSwitchOf({ tools: { disabled: ['evaluate_output'] } })).toThrow(`tools.disabled names "evaluate_output", which is not a tool Iris can turn off: it accepts ${DISABLEABLE_LIST}`);
    expect(toolSwitchOf({ tools: { disabled: ['delete_trace'] } }).disabled).toEqual([{ name: 'delete_trace', setBy: ['tools.disabled'] }]);
    expect(toolSwitchOf({}).disabled).toEqual([]);
  });
});
