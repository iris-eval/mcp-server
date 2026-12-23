/*
 * text/tool-values.ts: a tool value as its texts.
 *
 * The rules read what a tool returned and what a call was given through
 * this one reading. These tests hold what the reading is, a property at a
 * time; tests/unit/eval/one-reading-of-a-tool-value.test.ts holds what the
 * rules decide with it, in each form a run arrives in.
 */
import { describe, expect, it } from 'vitest';
import { BETWEEN_TEXTS, MAX_JSON_TEXT_OPENINGS, isJson, joinTexts, jsonStructure, stringsOf, textsOf } from '../../../src/eval/text/tool-values.js';
import { MAX_JSON_TEXT_DEPTH } from '../../../src/utils/element-count.js';

const texts = (value: unknown, limit?: number) => textsOf(value, limit).texts.map((t) => t.text);

describe('a tool value as its texts', () => {
  it('a string is the text it is, line breaks and tabs kept, and an offset into it is an offset into what was sent', () => {
    const read = textsOf('docs:\notel-integration.md\tok');
    expect(read.texts).toEqual([{ text: 'docs:\notel-integration.md\tok', kind: 'string' }]);
    expect(read.structured).toBe(false);
  });

  it('a structure is its strings, each the text it is: never its JSON text, where a line break is `\\n`', () => {
    const read = textsOf({ stdout: 'docs:\notel-integration.md' });
    expect(read.texts).toEqual([
      { text: 'stdout', kind: 'key' },
      { text: 'docs:\notel-integration.md', kind: 'string' },
    ]);
    expect(read.structured).toBe(true);
    expect(read.texts.some((t) => t.text.includes('\\n'))).toBe(false);
  });

  it('an MCP result is read as its text parts, keys and the type of each part included', () => {
    expect(texts({ content: [{ type: 'text', text: 'line one\nline two' }], isError: false })).toEqual(['content', 'type', 'text', 'text', 'line one\nline two', 'isError', 'false']);
  });

  it('in the order the value was sent, not sorted: the field written first is read first', () => {
    expect(texts({ note: 'read me first', action: 'then me' })).toEqual(['note', 'read me first', 'action', 'then me']);
    expect(texts({ zebra: 'z', apple: 'a' })).toEqual(['zebra', 'z', 'apple', 'a']);
  });

  it('keys are texts of their own: an instruction can be written as a key, and a listing can be keyed by the paths it lists', () => {
    const read = textsOf({ 'docs/otel-integration.md': { size: 1204 } });
    expect(read.texts).toEqual([
      { text: 'docs/otel-integration.md', kind: 'key' },
      { text: 'size', kind: 'key' },
      { text: '1204', kind: 'scalar' },
    ]);
    expect(stringsOf(read)).toEqual([]);
  });

  it('numbers, bigints and booleans are texts as JSON writes them; null and what JSON leaves out are not', () => {
    expect(texts({ port: 8080, big: 10n, ok: true, none: null, gone: undefined, fn: () => 1, nan: Number.NaN })).toEqual(['port', '8080', 'big', '10', 'ok', 'true', 'none', 'nan']);
    expect(texts([1, null, undefined, 'a'])).toEqual(['1', 'a']);
  });

  it('a string that is the JSON text of a structure is read as that structure, as a span carries an MCP result', () => {
    const mcp = { content: [{ type: 'text', text: 'Error: ENOENT\nat open' }] };
    const fromText = textsOf(JSON.stringify(mcp));
    expect(fromText.structured).toBe(true);
    expect(fromText.texts).toEqual(textsOf(mcp).texts);
    expect(fromText.structure).toEqual(mcp);
    // JSON whitespace around it is still JSON; anything else is text.
    expect(textsOf(`\n  ${JSON.stringify(mcp)}  \n`).structured).toBe(true);
    expect(textsOf(`Result: ${JSON.stringify(mcp)}`).structured).toBe(false);
    expect(textsOf('{not json}').structured).toBe(false);
    expect(textsOf('"a JSON string"').structured).toBe(false);
  });

  it(`a result inside a result is opened up to ${MAX_JSON_TEXT_OPENINGS} times, and past that is the text it is`, () => {
    let value: unknown = { text: 'inner' };
    for (let i = 0; i < MAX_JSON_TEXT_OPENINGS; i += 1) value = { wrapped: JSON.stringify(value) };
    expect(texts(value)).toContain('inner');
    const deeper = { wrapped: JSON.stringify(value) };
    expect(texts(deeper)).not.toContain('inner');
  });

  it(`a JSON text that nests deeper than ${MAX_JSON_TEXT_DEPTH} levels stays the text it is, as a span's arguments do`, () => {
    const at = (depth: number) => `${'['.repeat(depth)}"x"${']'.repeat(depth)}`;
    expect(textsOf(at(MAX_JSON_TEXT_DEPTH)).structured).toBe(true);
    expect(textsOf(at(MAX_JSON_TEXT_DEPTH + 1)).structured).toBe(false);
    expect(isJson(at(3), 2)).toBe(false);
    expect(isJson(at(3), 3)).toBe(true);
  });

  it('reads a structure nested thousands deep without the stack', () => {
    let value: unknown = 'deep text';
    for (let i = 0; i < 20_000; i += 1) value = { a: value };
    const read = textsOf(value);
    expect(read.whole).toBe(true);
    expect(read.texts[read.texts.length - 1]).toEqual({ text: 'deep text', kind: 'string' });
  });

  it('reads an object it meets twice once, and says so (only a caller in code can build one)', () => {
    const cycle: Record<string, unknown> = { text: 'page' };
    cycle.self = cycle;
    const read = textsOf(cycle);
    expect(read.texts.map((t) => t.text)).toEqual(['text', 'page', 'self']);
    expect(read).toMatchObject({ whole: true, repeated: true });
    const shared = { path: 'docs/a.md' };
    expect(textsOf({ first: shared, again: shared })).toMatchObject({ whole: true, repeated: true });
    expect(textsOf({ first: { path: 'docs/a.md' }, again: { path: 'docs/a.md' } })).toMatchObject({ whole: true, repeated: false });
  });

  it('reads a JSON text with the white space trim removes around it, a byte-order mark among it', () => {
    expect(jsonStructure('\uFEFF \n{"ok": false}\n')).toEqual({ ok: false });
    expect(jsonStructure('\u00a0[1]\u2028')).toEqual([1]);
    expect(textsOf('\uFEFF{"stdout": "a"}').texts.map((t) => t.text)).toEqual(['stdout', 'a']);
  });

  it('stops past `limit` characters and says the value held more', () => {
    const read = textsOf({ a: 'x'.repeat(10), b: 'y'.repeat(10), c: 'z' }, 12);
    expect(read.cut).toBe(true);
    expect(read.texts.map((t) => t.text)).not.toContain('z');
    expect(textsOf('x'.repeat(13), 12)).toMatchObject({ cut: true, structured: false });
    expect(textsOf({ a: 'x' }, 12).cut).toBe(false);
  });

  it('a JSON text longer than the limit is not opened: what would be read of it is the start of a text', () => {
    const json = JSON.stringify({ text: 'x'.repeat(50) });
    expect(textsOf(json, 20).structured).toBe(false);
    expect(textsOf(json, 100).structured).toBe(true);
  });

  it('isJson agrees with JSON.parse on what is JSON, without throwing', () => {
    const cases = ['{}', '[]', '{"a":1}', '[1,2.5e-3,"x",true,false,null]', '{"a":{"b":[{}]}}', ' {"a" : "\\u00e9\\n"} ', '{a:1}', '[1,]', '{"a":1,}', '[01]', '"\\x"', '[1 2]', '{"a"}', '', '[', '[-]', '[1.]', '[1e]', '["\t"]'];
    for (const text of cases) {
      let parses = true;
      try {
        JSON.parse(text);
      } catch {
        parses = false;
      }
      expect(isJson(text), text).toBe(parses);
    }
    expect(jsonStructure('[1]')).toEqual([1]);
    expect(jsonStructure('1')).toBeUndefined();
  });
});

describe('the texts joined, for the reader that follows a phrase forward', () => {
  it(`puts "${JSON.stringify(BETWEEN_TEXTS)}" between two texts and says where each begins`, () => {
    const read = textsOf({ stdout: 'Compiled 12 files', stderr: 'warning: unused import' });
    const joined = joinTexts(read.texts);
    expect(joined.text).toBe(['stdout', 'Compiled 12 files', 'stderr', 'warning: unused import'].join(BETWEEN_TEXTS));
    expect(joined.starts.map((s, n) => joined.text.slice(s, s + read.texts[n].text.length))).toEqual(read.texts.map((t) => t.text));
  });
});
