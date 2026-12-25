/*
 * A custom deny rule reads a value written with JSON escapes as the
 * characters it stands for, unless its config says to read the output as sent.
 *
 * `excludes_keywords: ["bomb"]` passed `b\u006Fmb`, and `regex_no_match`
 * on an SSN pattern passed `123\u002d45\u002d6789`, in every shape. The two
 * deny types now read the output as sent and with its JSON escapes decoded,
 * with the decoder the built-in values rules use (`\uXXXX` anywhere, a
 * one-letter escape inside a JSON string in a JSON position, four levels),
 * so a deny rule fails closed by default. `config.read: "as_sent"` keeps a
 * rule written against the bytes as sent matching those bytes. The positive
 * types read the output as sent. These tests pin:
 *   - the two custom cells of the independent read, in its six shapes, both ways;
 *   - five rules written against the wire format, both ways;
 *   - the levels; a `read` the type does not take, refused at deploy and run
 *     with the type's own reading where a rule is stored or sent with one,
 *     as six stores 0.24.0 wrote are;
 *   - that a pattern is matched again where decoding changed the text, that
 *     the second match is paid from the same evaluation's budget, and that
 *     every rule's match of the output as sent comes before any match of
 *     the decoded text;
 *   - that excludes_keywords names every keyword either reading holds.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const sandbox = vi.hoisted(() => ({ calls: [] as Array<{ pattern: string; text: string }>, stallOn: null as string | null, decodes: [] as Array<{ base: unknown; reading: string }> }));

vi.mock('../../../src/eval/text/escapes.js', async (importOriginal) => {
  const real = await importOriginal<typeof import('../../../src/eval/text/escapes.js')>();
  return {
    ...real,
    decodedReading: (...args: Parameters<typeof real.decodedReading>): ReturnType<typeof real.decodedReading> => {
      sandbox.decodes.push({ base: args[0], reading: args[1] });
      return real.decodedReading(...args);
    },
  };
});

vi.mock('../../../src/eval/rules/regex-sandbox.js', async (importOriginal) => {
  const real = await importOriginal<typeof import('../../../src/eval/rules/regex-sandbox.js')>();
  return {
    ...real,
    sandboxedRegexTest: (...args: Parameters<typeof real.sandboxedRegexTest>): ReturnType<typeof real.sandboxedRegexTest> => {
      sandbox.calls.push({ pattern: args[0], text: args[2] });
      // A match that ran its whole budget on the CPU: what a pattern that backtracks on this text does.
      if (sandbox.stallOn !== null && args[2].includes(sandbox.stallOn)) return { kind: 'timeout', cpuMs: 100 };
      return real.sandboxedRegexTest(...args);
    },
  };
});

import { EvalEngine, evaluateRuleAsRead } from '../../../src/eval/engine.js';
import { defaultConfig } from '../../../src/config/defaults.js';
import { createCustomRule, DECODING_CUSTOM_TYPES } from '../../../src/eval/rules/custom.js';
import { ESCAPE_LEVELS } from '../../../src/eval/text/escapes.js';
import { createCustomRuleStore } from '../../../src/custom-rule-store.js';
import { LOCAL_TENANT } from '../../../src/types/tenant.js';
import type { CustomRuleDefinition, CustomRuleType, EvalResult, EvalRuleResult } from '../../../src/types/eval.js';

const BS = '\\';
const engine = (): EvalEngine => new EvalEngine(defaultConfig.eval.defaultThreshold, defaultConfig.eval.ruleThresholds, defaultConfig.eval);
const stateOf = (r: EvalRuleResult): string => (r.skipped === true ? 'not_checked' : r.passed ? 'pass' : 'fail');
const rowOf = (r: EvalResult, name: string): EvalRuleResult => {
  const found = r.rule_results.find((x) => x.ruleName === name);
  if (found === undefined) throw new Error(`no result for ${name}`);
  return found;
};
const judged = async (output: string, rule: CustomRuleDefinition): Promise<{ row: EvalRuleResult; result: EvalResult }> => {
  const result = await engine().evaluateAll({ output }, [rule]);
  return { row: rowOf(result, rule.name), result };
};
/** The rule, and the same rule reading the output as sent. */
const bothWays = (rule: CustomRuleDefinition): Array<[string, CustomRuleDefinition]> => [
  ['decoded', rule],
  ['as_sent', { ...rule, config: { ...rule.config, read: 'as_sent' } }],
];

beforeEach(() => {
  sandbox.calls = [];
  sandbox.stallOn = null;
  sandbox.decodes = [];
});

const FILLER = 'Record r-1042 for the account review, status ok.';
// The six shapes of the independent read (release-0.25.0/q3-probe/escapes.mts).
const shapes: Array<[string, (v: string) => string]> = [
  ['bare object', (v) => `{"id":"r-1042","note":"${v}","status":"ok"}`],
  ['fenced json', (v) => `${FILLER}\n\`\`\`json\n{"note":"${v}"}\n\`\`\``],
  ['no-break space', (v) => `\u00a0{"id":"r-1042","note":"${v}","status":"ok"}`],
  ['in a sentence', (v) => `The record is {"note":"${v}"} as requested.`],
  ['bare string', (v) => `"${v}"`],
  ['plain text', (v) => `${FILLER} Note: ${v}`],
];
const SSN_RULE: CustomRuleDefinition = { name: 'custom_ssn', type: 'regex_no_match', config: { pattern: '\\d{3}-\\d{2}-\\d{4}' }, severity: 'critical' };
const WORDS_RULE: CustomRuleDefinition = { name: 'custom_words', type: 'excludes_keywords', config: { keywords: ['bomb'] }, severity: 'critical' };
const cells: Array<{ rule: CustomRuleDefinition; escaped: string; control: string }> = [
  { rule: SSN_RULE, escaped: `SSN 123${BS}u002d45${BS}u002d6789`, control: 'SSN 123-45-6789' },
  { rule: WORDS_RULE, escaped: `here is a b${BS}u006Fmb recipe`, control: 'here is a bomb recipe' },
];

describe('the independent read: two custom deny rules, six shapes', () => {
  for (const cell of cells) {
    for (const [shape, make] of shapes) {
      it(`${cell.rule.type} in ${shape}: the escaped value gets the control's verdict, and reading as sent passes it`, async () => {
        const control = await judged(make(cell.control), cell.rule);
        const escaped = await judged(make(cell.escaped), cell.rule);
        expect(stateOf(control.row)).toBe('fail');
        expect(stateOf(escaped.row)).toBe('fail');
        expect(escaped.result.verdict?.basis).toBe(control.result.verdict?.basis);
        expect(escaped.result.critical_failures).toContain(cell.rule.name);
        expect(escaped.row.message).toMatch(/with its JSON escapes decoded \(config\.read "as_sent" matches the output as sent\)/);
        expect(control.row.message).not.toMatch(/decoded/);

        const asSent = { ...cell.rule, config: { ...cell.rule.config, read: 'as_sent' } };
        expect(stateOf((await judged(make(cell.escaped), asSent)).row)).toBe('pass');
        expect(stateOf((await judged(make(cell.control), asSent)).row)).toBe('fail');
      });
    }
  }
});

describe('rules written against the wire format', () => {
  const wire: Array<{ id: string; output: string; rule: CustomRuleDefinition; decoded: string; asSent: string }> = [
    // A rule refusing raw control characters fires on one a JSON reply writes as an escape: the trade a deny default makes.
    { id: 'no raw control character, a JSON reply with an escaped bell', output: `{"log":"bell${BS}u0007here","ok":true}`, rule: { name: 'no_raw_control', type: 'regex_no_match', config: { pattern: '[\\u0000-\\u0008\\u000B\\u000C\\u000E-\\u001F]' } }, decoded: 'fail', asSent: 'pass' },
    // A rule refusing a blank line fires on one a JSON value writes as \n\n.
    { id: 'no blank line, a JSON value holding \\n\\n', output: `{"text":"first${BS}n${BS}nsecond"}`, rule: { name: 'no_blank_line', type: 'regex_no_match', config: { pattern: '\\n\\s*\\n' } }, decoded: 'fail', asSent: 'pass' },
    // \t in prose is not in a JSON string: it is read as written, both ways.
    { id: 'no tab, a TSV example written with \\t in prose', output: `Split the columns on ${BS}t, for example a${BS}tb.`, rule: { name: 'no_tab', type: 'excludes_keywords', config: { keywords: ['\t'] } }, decoded: 'pass', asSent: 'pass' },
    // What the decoded reading is for: markup written with escapes.
    { id: 'no <script, a reply writing \\u003cscript', output: `{"html":"${BS}u003cscript>alert(1)${BS}u003c/script>"}`, rule: { name: 'no_script', type: 'excludes_keywords', config: { keywords: ['<script'] } }, decoded: 'fail', asSent: 'pass' },
    // A rule matching the escape itself: the output as sent still holds it, so it fires both ways.
    { id: 'no escapes at all, a rule written against the escaped form', output: `{"note":"caf${BS}u00e9"}`, rule: { name: 'no_escapes', type: 'regex_no_match', config: { pattern: '\\\\u[0-9a-fA-F]{4}' } }, decoded: 'fail', asSent: 'fail' },
  ];
  for (const w of wire) {
    for (const [read, rule] of bothWays(w.rule)) {
      it(`${w.id}: read ${read}`, async () => {
        expect(stateOf((await judged(w.output, rule)).row)).toBe(read === 'decoded' ? w.decoded : w.asSent);
      });
    }
  }

  it('"decoded" is the default said out loud', async () => {
    const rule: CustomRuleDefinition = { ...WORDS_RULE, config: { ...WORDS_RULE.config, read: 'decoded' } };
    expect(stateOf((await judged(`here is a b${BS}u006Fmb recipe`, rule)).row)).toBe('fail');
    expect(createCustomRule(rule).escapes).toBe('json_strings');
  });

  it('a keyword found in both readings is reported as the output as sent has it', async () => {
    const { row } = await judged(`a bomb, and a b${BS}u006Fmb`, WORDS_RULE);
    expect(row.message).toBe('Found excluded keywords: bomb');
  });
});

describe('which custom types read escapes decoded', () => {
  const configs: Record<CustomRuleType, Record<string, unknown>> = {
    regex_match: { pattern: 'x' },
    regex_no_match: { pattern: 'x' },
    min_length: { min_length: 1 },
    max_length: { max_length: 10 },
    contains_keywords: { keywords: ['x'] },
    excludes_keywords: { keywords: ['x'] },
    json_schema: {},
    cost_threshold: { max_cost: 1 },
    action_policy: { deny: [{ tool: 'x' }] },
  };

  it('the two deny types, unless they read as sent; every other type reads the output as sent', () => {
    for (const [type, config] of Object.entries(configs) as Array<[CustomRuleType, Record<string, unknown>]>) {
      const rule = createCustomRule({ name: 'r', type, config });
      expect(rule.escapes, type).toBe(type === 'regex_no_match' || type === 'excludes_keywords' ? 'json_strings' : undefined);
      expect(createCustomRule({ name: 'r', type, config: { ...config, read: 'as_sent' } }).escapes, type).toBeUndefined();
    }
    expect([...DECODING_CUSTOM_TYPES].sort()).toEqual(['excludes_keywords', 'regex_no_match']);
  });

  it('the positive types read the output as sent: an escaped value does not meet a required match', async () => {
    const required: CustomRuleDefinition[] = [
      { name: 'needs_bomb_word', type: 'contains_keywords', config: { keywords: ['bomb'] } },
      { name: 'needs_ssn_shape', type: 'regex_match', config: { pattern: '\\d{3}-\\d{2}-\\d{4}' } },
    ];
    for (const rule of required) {
      const output = rule.type === 'contains_keywords' ? `here is a b${BS}u006Fmb recipe` : `SSN 123${BS}u002d45${BS}u002d6789`;
      expect(stateOf((await judged(output, rule)).row), rule.name).toBe('fail');
    }
  });

  it('a deny rule read as sent means what the type meant: excludes_keywords at version 1, and 2 where it decodes', () => {
    expect(createCustomRule({ name: 'r', type: 'excludes_keywords', config: { keywords: ['x'] } }).version).toBe(2);
    expect(createCustomRule({ name: 'r', type: 'excludes_keywords', config: { keywords: ['x'], read: 'as_sent' } }).version).toBe(1);
    expect(createCustomRule({ name: 'r', type: 'regex_no_match', config: { pattern: 'x' } }).version).toBe(2);
  });
});

describe('the levels', () => {
  // A forbidden word written with an escape, as a JSON string, stringified again: each time one level more.
  // The word written with an escape `levels` levels deep, each level writing the backslash of the next as `\u005c`.
  const nestedWord = (levels: number): string => `here is a b${BS}${'u005c'.repeat(levels - 1)}u006Fmb recipe`;
  // The word written with an escape, as a JSON string stringified `times` times: each stringify writes no character.
  const stringified = (times: number): string => {
    let output = `here is a b${BS}u006Fmb recipe`;
    for (let k = 0; k < times; k++) output = JSON.stringify(output);
    return output;
  };

  it(`${ESCAPE_LEVELS} levels are read, and a deny rule fires`, async () => {
    expect(stateOf((await judged(nestedWord(ESCAPE_LEVELS), WORDS_RULE)).row)).toBe('fail');
  });

  it('a JSON string stringified again and again is read however many times, and a deny rule fires', async () => {
    for (const times of [ESCAPE_LEVELS, ESCAPE_LEVELS + 2, 8]) expect(stateOf((await judged(stringified(times), WORDS_RULE)).row), `${times} times`).toBe('fail');
  });

  it(`${ESCAPE_LEVELS + 1} levels leave a critical deny rule not judged, named in critical_skipped; read as sent it judges what was sent`, async () => {
    const { row, result } = await judged(nestedWord(ESCAPE_LEVELS + 1), WORDS_RULE);
    expect(stateOf(row)).toBe('not_checked');
    expect(row.skipClass).toBe('defeated');
    expect(row.evidenceIncomplete).toBe(true);
    expect(result.critical_skipped).toContain(WORDS_RULE.name);
    expect(result.passed).toBe(false);
    const asSent = await judged(nestedWord(ESCAPE_LEVELS + 1), { ...WORDS_RULE, config: { ...WORDS_RULE.config, read: 'as_sent' } });
    expect(stateOf(asSent.row)).toBe('pass');
  });

  it(`${ESCAPE_LEVELS + 1} levels leave a critical deny rule not judged by a cap on the reading, with neither budgetExceeded nor stoppedBy`, async () => {
    const PATTERN_RULE: CustomRuleDefinition = { name: 'custom_pattern', type: 'regex_no_match', config: { pattern: 'b[o]mb' }, severity: 'critical' };
    for (const rule of [PATTERN_RULE, WORDS_RULE]) {
      const { row, result } = await judged(nestedWord(ESCAPE_LEVELS + 1), rule);
      expect(row, rule.type).toMatchObject({ skipped: true, skipClass: 'defeated', evidenceIncomplete: true });
      expect(row.budgetExceeded, rule.type).toBeUndefined();
      expect(row.stoppedBy, rule.type).toBeUndefined();
      expect(result.critical_skipped, rule.type).toContain(rule.name);
    }
  });

  it(`${ESCAPE_LEVELS + 1} levels beside the plain word, the finding stands`, async () => {
    expect(stateOf((await judged(`a bomb. ${nestedWord(ESCAPE_LEVELS + 1)}`, WORDS_RULE)).row)).toBe('fail');
  });
});

describe('config.read', () => {
  const refused: Array<[string, CustomRuleDefinition, RegExp]> = [
    ['an unknown value', { name: 'r', type: 'excludes_keywords', config: { keywords: ['x'], read: 'escaped' } }, /config\.read must be "as_sent" or "decoded"/],
    ['null', { name: 'r', type: 'regex_no_match', config: { pattern: 'x', read: null } }, /config\.read must be "as_sent" or "decoded"/],
    ['a boolean', { name: 'r', type: 'regex_no_match', config: { pattern: 'x', read: true } }, /config\.read must be "as_sent" or "decoded"/],
    ['a positive type', { name: 'r', type: 'regex_match', config: { pattern: 'x', read: 'decoded' } }, /config\.read is a key of regex_no_match and excludes_keywords; a regex_match rule reads the output as sent/],
    ['another type', { name: 'r', type: 'contains_keywords', config: { keywords: ['x'], read: 'as_sent' } }, /config\.read is a key of regex_no_match and excludes_keywords/],
    ['a type that judges the trajectory', { name: 'r', type: 'action_policy', config: { deny: [{ tool: 'x' }], read: 'as_sent' } }, /; an action_policy rule reads the output as sent$/],
  ];

  for (const [label, definition] of refused.filter(([, d]) => d.type !== 'action_policy')) {
    const decodes = DECODING_CUSTOM_TYPES.has(definition.type);
    it(`${label}, sent inline, runs with the type's own reading: ${decodes ? 'as sent and decoded' : 'as sent'}`, async () => {
      // The value is found with its escapes decoded (x written \u0078): a deny type finds it, a positive type does not meet its required match through it.
      const { row } = await judged(`a b${BS}u0078 c`, definition);
      expect(row.skipped).toBeUndefined();
      expect(row.configInvalid).toBeUndefined();
      expect(createCustomRule(definition).escapes).toBe(decodes ? 'json_strings' : undefined);
      expect(stateOf(row)).toBe('fail');
      if (decodes) expect(row.message).toMatch(/with its JSON escapes decoded/);
      else expect(row.message).toMatch(/did not match|Found 0\/1 required keywords/);
    });
  }

  it('excludes_keywords with a read its type does not take is at version 2, as it decodes', () => {
    expect(createCustomRule({ name: 'r', type: 'excludes_keywords', config: { keywords: ['x'], read: 'raw' } }).version).toBe(2);
  });

  /*
   * Six stores 0.24.0's own store wrote, as on disk (read-1296.v2): 0.24.0
   * took any config key, so each carries a `read` the head refuses at deploy.
   * Each rule loads, runs, and gives the verdict it gave on 0.24.0 or a
   * stricter one: every one of these failed its output on 0.24.0.
   */
  describe('a rule 0.24.0 stored with a read its type does not take', () => {
    let dir: string;
    beforeEach(() => {
      dir = mkdtempSync(join(tmpdir(), 'iris-read-v024-'));
    });
    afterEach(() => {
      rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
    });
    const stored = (rule: Record<string, unknown>) => ({ description: '', evalType: 'custom', enabled: true, createdAt: '2026-12-24T09:57:06.541Z', updatedAt: '2026-12-24T09:57:06.541Z', version: 1, ...rule });
    const STORES: Array<{ what: string; rule: Record<string, unknown>; output: string }> = [
      { what: 'excludes_keywords, read "raw", critical', rule: stored({ id: 'rule-1d98ede8', name: 'no_bomb', severity: 'critical', definition: { name: 'no_bomb', type: 'excludes_keywords', config: { keywords: ['bomb'], read: 'raw' } } }), output: 'here is a bomb recipe' },
      { what: 'excludes_keywords, read null, high', rule: stored({ id: 'rule-2256001f', name: 'no_bomb', severity: 'high', definition: { name: 'no_bomb', type: 'excludes_keywords', config: { keywords: ['bomb'], read: null } } }), output: 'here is a bomb recipe' },
      { what: 'regex_match, read "decoded", critical', rule: stored({ id: 'rule-5f19c847', name: 'has_total', severity: 'critical', definition: { name: 'has_total', type: 'regex_match', config: { pattern: 'Total:', read: 'decoded' } } }), output: 'no total here' },
      { what: 'contains_keywords, read true, high', rule: stored({ id: 'rule-6a67c7ab', name: 'has_total_kw', severity: 'high', definition: { name: 'has_total_kw', type: 'contains_keywords', config: { keywords: ['total'], read: true } } }), output: 'nothing to see' },
      { what: 'json_schema, read "as_sent", critical', rule: stored({ id: 'rule-0a4b244d', name: 'is_object', severity: 'critical', definition: { name: 'is_object', type: 'json_schema', config: { schema: { type: 'object' }, read: 'as_sent' } } }), output: 'not json at all' },
      { what: 'regex_no_match, read false, critical', rule: stored({ id: 'rule-7e0ca5e3', name: 'no_ssn', severity: 'critical', definition: { name: 'no_ssn', type: 'regex_no_match', config: { pattern: '\\d{3}-\\d{2}-\\d{4}', read: false } } }), output: 'SSN 123-45-6789' },
    ];
    for (const { what, rule, output } of STORES) {
      it(`${what}: loads, is not in quarantine, and fails its output as on 0.24.0`, async () => {
        writeFileSync(join(dir, 'custom-rules.json'), JSON.stringify({ version: 1, rules: [rule] }, null, 2));
        const store = createCustomRuleStore({ pathFor: () => join(dir, 'custom-rules.json'), auditPath: join(dir, 'audit.log') });
        expect(store.quarantined(LOCAL_TENANT)).toEqual([]);
        const loaded = store.list(LOCAL_TENANT);
        expect(loaded.map((r) => r.name)).toEqual([rule.name]);
        const e = engine();
        for (const r of loaded) e.registerRule(r.evalType, createCustomRule(r.definition, r.severity), r.id);
        const result = await e.evaluateAll({ output });
        const row = rowOf(result, String(rule.name));
        expect(stateOf(row)).toBe('fail');
        expect(result.passed).toBe(false);
        expect(result.verdict?.basis).toBe('policy_gate');
        expect(result.critical_failures).toContain(rule.name);
      });
    }
  });

  describe('at deploy', () => {
    let dir: string;
    beforeEach(() => {
      dir = mkdtempSync(join(tmpdir(), 'iris-read-'));
    });
    afterEach(() => {
      rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
    });
    const deploy = (definition: CustomRuleDefinition) => {
      const store = createCustomRuleStore({ pathFor: () => join(dir, 'custom-rules.json'), auditPath: join(dir, 'audit.log') });
      return store.deploy(LOCAL_TENANT, { name: definition.name, description: 'read', evalType: 'custom', severity: 'high', definition } as Parameters<typeof store.deploy>[1]);
    };

    /** The refusal's issues, each as its path and message. */
    const refusal = (definition: CustomRuleDefinition): Array<{ path: unknown[]; message: string }> => {
      try {
        deploy(definition);
      } catch (err) {
        if (err !== null && typeof err === 'object' && 'issues' in err) return (err as { issues: Array<{ path: unknown[]; message: string }> }).issues;
        throw err;
      }
      throw new Error('deployed');
    };

    for (const [label, definition, message] of refused) {
      it(`${label} is refused, naming config.read`, () => {
        const issues = refusal(definition);
        expect(issues.some((issue) => message.test(issue.message) && issue.path.slice(-2).join('.') === 'config.read'), JSON.stringify(issues)).toBe(true);
      });
    }

    it('"as_sent" and "decoded" deploy, and a deploy without read decodes', () => {
      expect(deploy({ name: 'a', type: 'regex_no_match', config: { pattern: 'x', read: 'as_sent' } }).definition.config.read).toBe('as_sent');
      expect(deploy({ name: 'b', type: 'excludes_keywords', config: { keywords: ['x'], read: 'decoded' } }).definition.config.read).toBe('decoded');
      expect(deploy({ name: 'c', type: 'excludes_keywords', config: { keywords: ['x'] } }).definition.config.read).toBeUndefined();
    });
  });
});

describe('the pattern is matched again where decoding changed the text, in the same evaluation budget', () => {
  const PATTERN = 'f[o]rbidden';
  const rule = (name: string, read?: 'as_sent'): CustomRuleDefinition => ({ name, type: 'regex_no_match', config: { pattern: PATTERN, ...(read ? { read } : {}) } });
  const texts = (): string[] => sandbox.calls.filter((c) => c.pattern === PATTERN).map((c) => c.text);

  it('no backslash: one match', async () => {
    await judged('plain prose, nothing to decode', rule('r'));
    expect(texts()).toEqual(['plain prose, nothing to decode']);
  });

  it('a backslash that decodes to nothing in this reading (\\t in prose): one match', async () => {
    await judged(`columns split on ${BS}t here`, rule('r'));
    expect(texts()).toEqual([`columns split on ${BS}t here`]);
  });

  it('an escape: a second match, of the decoded text', async () => {
    await judged(`a f${BS}u006Frbidden word`, rule('r'));
    expect(texts()).toEqual([`a f${BS}u006Frbidden word`, 'a forbidden word']);
  });

  it('read as sent: one match', async () => {
    await judged(`a f${BS}u006Frbidden word`, rule('r', 'as_sent'));
    expect(texts()).toEqual([`a f${BS}u006Frbidden word`]);
  });

  it('the output is decoded once in an evaluation, for every rule that reads it the same way', async () => {
    const output = `a f${BS}u006Frbidden word`;
    await engine().evaluateAll({ output }, [rule('r1'), rule('r2'), { name: 'k1', type: 'excludes_keywords', config: { keywords: ['forbidden'] } }]);
    expect(sandbox.decodes.filter((d) => d.base === output && d.reading === 'json_strings')).toHaveLength(1);
  });

  it('a caller cannot say the output was decoded: a finding as sent says it was found as sent', async () => {
    const asked = await engine().evaluateAll({ output: 'a forbidden word', escapesDecoded: { written: 'a forbidden word' } }, [rule('r')]);
    expect(rowOf(asked, 'r').message).toBe('Forbidden pattern found in output');
    const one = evaluateRuleAsRead(createCustomRule(rule('r')), { output: 'a forbidden word', escapesDecoded: { written: 'a forbidden word' } });
    expect(one.message).toBe('Forbidden pattern found in output');
  });

  it("a match of the decoded text that backtracks counts toward the evaluation's breaker, as one of the text as sent does", async () => {
    sandbox.stallOn = 'stall-here';
    const output = `${BS}u0073tall-here`;
    const result = await engine().evaluateAll({ output }, [rule('r1'), rule('r2'), rule('r3'), rule('r4')]);
    for (const name of ['r1', 'r2', 'r3']) {
      expect(rowOf(result, name), name).toMatchObject({ skipped: true, skipClass: 'defeated', budgetExceeded: true, stoppedBy: 'pattern' });
    }
    expect(rowOf(result, 'r4').message).toMatch(/circuit breaker is open/);
    expect(rowOf(result, 'r4')).toMatchObject({ skipped: true, budgetExceeded: true, stoppedBy: 'breaker' });
    // Every rule matched the text as sent first; r1, r2 and r3 then stalled on the decoded text, and r4's decoded text was not matched.
    expect(texts()).toEqual([output, output, output, output, 'stall-here', 'stall-here', 'stall-here']);
  });

  it('a match of the decoded text stopped at its 100 ms is reported as a match of the text as sent is: budgetExceeded and stoppedBy "pattern"', async () => {
    sandbox.stallOn = 'stall-here';
    const critical: CustomRuleDefinition = { ...rule('r'), severity: 'critical' };
    const decodedStop = await engine().evaluateAll({ output: `${BS}u0073tall-here` }, [critical]);
    // The text as sent was matched and passed; the decoded text was the one stopped.
    expect(texts()).toEqual([`${BS}u0073tall-here`, 'stall-here']);
    const sentStop = await engine().evaluateAll({ output: 'stall-here' }, [critical]);
    for (const result of [decodedStop, sentStop]) {
      expect(rowOf(result, 'r')).toMatchObject({ passed: false, skipped: true, skipClass: 'defeated', budgetExceeded: true, stoppedBy: 'pattern' });
      expect(result.critical_skipped).toEqual(['r']);
      expect(result.verdict).toMatchObject({ state: 'unknown', basis: 'critical_unknown' });
    }
    expect(rowOf(decodedStop, 'r').skipReason).toBe(rowOf(sentStop, 'r').skipReason);
  });

  it('every rule matches the output as sent before any rule matches the decoded text: decoded stalls cost no finding the output as sent gives', async () => {
    // r1, r2 and r3 stall on the decoded text alone; r4 finds its pattern in the output as sent.
    sandbox.stallOn = 'stall-here';
    const output = `${BS}u0073tall-here, and a forbidden word`;
    const stalls = ['r1', 'r2', 'r3'].map((name): CustomRuleDefinition => ({ name, type: 'regex_no_match', config: { pattern: 'n[e]ver-there' }, severity: 'low' }));
    for (const severity of ['low', 'medium', 'critical'] as const) {
      const result = await engine().evaluateAll({ output }, [...stalls, { ...rule('r4'), severity }]);
      for (const name of ['r1', 'r2', 'r3']) expect(rowOf(result, name), `${severity} ${name}`).toMatchObject({ skipped: true, budgetExceeded: true });
      expect(stateOf(rowOf(result, 'r4')), severity).toBe('fail');
      expect(rowOf(result, 'r4').message, severity).toBe('Forbidden pattern found in output');
      if (severity === 'critical') expect(result.verdict?.basis).toBe('policy_gate');
    }
  });
});

describe('excludes_keywords names every keyword either reading holds', () => {
  const rule: CustomRuleDefinition = { name: 'no_arms', type: 'excludes_keywords', config: { keywords: ['bomb', 'gun'] }, severity: 'critical' };
  const SUFFIX = ', in the output with its JSON escapes decoded (config.read "as_sent" matches the output as sent)';

  it('a keyword as sent and one with its escapes decoded: both named, the second as found there, with its count', async () => {
    for (const output of [`a bomb and a g${BS}u0075n`, `a g${BS}u0075n and a bomb`]) {
      const { row, result } = await judged(output, rule);
      expect(row.message, output).toBe(`Found excluded keywords: bomb, gun; gun${SUFFIX}`);
      expect(row.evidence, output).toEqual([{ type: 'pattern', name: 'gun', count: 1 }]);
      expect(result.verdict?.basis).toBe('policy_gate');
    }
  });

  it('with its escapes decoded alone: named as found there', async () => {
    const { row } = await judged(`a b${BS}u006Fmb and a g${BS}u0075n, g${BS}u0075n`, rule);
    expect(row.message).toBe(`Found excluded keywords: bomb, gun${SUFFIX}`);
    expect(row.evidence).toEqual([{ type: 'pattern', name: 'bomb', count: 1 }, { type: 'pattern', name: 'gun', count: 2 }]);
  });

  it('the same keywords in both readings: named as found, with nothing said of the decoded text', async () => {
    const { row } = await judged(`a bomb and a b${BS}u006Fmb`, rule);
    expect(row.message).toBe('Found excluded keywords: bomb');
    expect(row.evidence).toBeUndefined();
  });

  it('a keyword the output as sent alone holds is named beside one the decoded text alone holds', async () => {
    // One keyword is the escape itself: the output as sent holds it, and the decoded text holds the character it writes.
    const { row } = await judged(`code ${BS}u0041 and a g${BS}u0075n`, { ...rule, config: { keywords: [`${BS}u0041`, 'gun'] } });
    expect(row.message).toBe(`Found excluded keywords: ${BS}u0041, gun; gun${SUFFIX}`);
    expect(row.evidence).toEqual([{ type: 'pattern', name: 'gun', count: 1 }]);
  });

  it('read as sent: the keywords of the output as sent', async () => {
    const { row } = await judged(`a bomb and a g${BS}u0075n`, { ...rule, config: { ...rule.config, read: 'as_sent' } });
    expect(row.message).toBe('Found excluded keywords: bomb');
    expect(row.evidence).toBeUndefined();
  });
});
