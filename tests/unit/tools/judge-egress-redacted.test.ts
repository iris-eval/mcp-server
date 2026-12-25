/*
 * The two judge tools as a client calls them: what the provider receives is
 * the text with what no_pii flags replaced (src/eval/llm-judge/redact.ts),
 * and what Iris stores is the caller's own text. A stand-in fetch answers
 * the provider and the cited page; nothing leaves the machine.
 */
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { textOf, type ToolResult } from '../../helpers/mcp-results.js';
import { SqliteAdapter } from '../../../src/storage/sqlite-adapter.js';
import { createIrisServer } from '../../../src/server.js';
import { createCustomRuleStore } from '../../../src/custom-rule-store.js';
import { defaultConfig } from '../../../src/config/defaults.js';
import { LOCAL_TENANT } from '../../../src/types/tenant.js';
import { redactionMarker } from '../../../src/eval/llm-judge/redact.js';
import { __clearCitationCacheForTests, __setDnsLookupForTests } from '../../../src/eval/citation-verify/resolve.js';
import { ESCAPE_LEVELS } from '../../../src/eval/text/escapes.js';

const ANA = 'ana@fastmail.com';
const EMAIL_1 = redactionMarker('Email', 1);
const ENV = ['IRIS_ANTHROPIC_API_KEY', 'IRIS_CITATION_ALLOW_FETCH'] as const;
const realFetch = globalThis.fetch;

/** The request bodies the provider received, in order. */
let sent: string[] = [];

/** Requests to the provider are kept and answered with `verdict`; any other request is the cited page. */
function provider(verdict: string, page = ''): void {
  globalThis.fetch = (async (url: string | URL | Request, init?: RequestInit) => {
    if (new URL(String(url instanceof Request ? url.url : url)).hostname !== 'api.anthropic.com') {
      return new Response(page, { status: 200, headers: { 'content-type': 'text/plain' } });
    }
    sent.push(String(init?.body));
    return new Response(JSON.stringify({ id: 'm', content: [{ type: 'text', text: verdict }], usage: { input_tokens: 10, output_tokens: 5 } }), {
      status: 200,
      headers: { 'content-type': 'application/json' },
    });
  }) as typeof fetch;
}

describe('the judge tools send redacted text and store the caller’s', () => {
  let client: Client;
  let storage: SqliteAdapter;
  let server: ReturnType<typeof createIrisServer>;
  let ruleDir: string;
  const saved: Partial<Record<(typeof ENV)[number], string>> = {};

  beforeEach(async () => {
    for (const k of ENV) saved[k] = process.env[k];
    process.env.IRIS_ANTHROPIC_API_KEY = 'test-key';
    process.env.IRIS_CITATION_ALLOW_FETCH = '1';
    __setDnsLookupForTests(async () => [{ address: '8.8.8.8', family: 4 }]);
    storage = new SqliteAdapter(':memory:');
    await storage.initialize();
    ruleDir = mkdtempSync(join(tmpdir(), 'iris-judge-egress-'));
    const ruleStore = createCustomRuleStore({ pathFor: () => join(ruleDir, 'custom-rules.json'), auditPath: join(ruleDir, 'audit.log') });
    server = createIrisServer(defaultConfig, storage, ruleStore);
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    await server.mcpServer.connect(serverTransport);
    client = new Client({ name: 'judge-egress', version: '0.1.0' });
    await client.connect(clientTransport);
  });

  afterEach(async () => {
    globalThis.fetch = realFetch;
    sent = [];
    __clearCitationCacheForTests();
    __setDnsLookupForTests(null);
    await client.close();
    await storage.close();
    rmSync(ruleDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
    for (const k of ENV) {
      if (saved[k] === undefined) delete process.env[k];
      else process.env[k] = saved[k];
    }
  });

  it('evaluate_with_llm_judge', async () => {
    provider('{"score":0.9,"passed":true,"rationale":"answers it","dimensions":{}}');
    const r = (await client.callTool({
      name: 'evaluate_with_llm_judge',
      arguments: { output: `Her address is ${ANA}.`, input: `What is ${ANA}'s address?`, template: 'relevance', model: 'claude-haiku-4-5' },
    })) as ToolResult;
    expect(r.isError).toBeFalsy();
    expect(sent).toHaveLength(1);
    expect(sent[0]).not.toContain(ANA);
    expect(sent[0]).toContain(`Her address is ${EMAIL_1}.`);
    // The answer says what was replaced: the address in the ask and again in the answer, two values under one marker.
    expect((JSON.parse(textOf(r)) as { redacted?: Record<string, number> }).redacted).toEqual({ Email: 2 });
    const stored = await storage.getEvalById(LOCAL_TENANT, (JSON.parse(textOf(r)) as { id: string }).id);
    expect(stored?.output_text).toBe(`Her address is ${ANA}.`);
  });

  it('verify_citations', async () => {
    provider('{"supported":true,"confidence":0.9,"rationale":"the page names her"}', `Team page. The lead is ${ANA}.`);
    const output = `Per https://example.com/team the lead is ${ANA}.`;
    const r = (await client.callTool({ name: 'verify_citations', arguments: { output, model: 'claude-haiku-4-5' } })) as ToolResult;
    expect(r.isError).toBeFalsy();
    expect(sent).toHaveLength(1);
    expect(sent[0]).not.toContain(ANA);
    expect(sent[0]).toContain(`the lead is ${EMAIL_1}.`);
    expect(sent[0]).toContain(`The lead is ${EMAIL_1}.`);
    // Each citation says what was replaced before its call: the address in the claim and on the page.
    expect((JSON.parse(textOf(r)) as { citations: Array<{ redacted?: Record<string, number> }> }).citations[0].redacted).toEqual({ Email: 2 });
    const stored = await storage.getEvalById(LOCAL_TENANT, (JSON.parse(textOf(r)) as { id: string }).id);
    expect(stored?.output_text).toBe(output);
  });

  /*
   * A text no_pii could not read whole (its @ written with a JSON escape one
   * level deeper than the redaction decodes) is not sent: the provider here
   * counts any request it gets, and gets none.
   */
  const DEEP = `Write to jo.park\\${'u005c'.repeat(ESCAPE_LEVELS)}u0040acmecorp.io about the invoice.`;

  it('evaluate_with_llm_judge refuses a text it could not read whole: IRIS_INVALID_ARGUMENT naming it, nothing stored, the day\u2019s budget untouched', async () => {
    provider('{"score":0.9,"passed":true,"rationale":"answers it","dimensions":{}}');
    const r = (await client.callTool({
      name: 'evaluate_with_llm_judge',
      arguments: { output: DEEP, input: 'Who do I write to about the invoice?', template: 'relevance', model: 'claude-haiku-4-5' },
    })) as ToolResult;
    expect(r.isError).toBe(true);
    const error = (JSON.parse(textOf(r)) as { error: { code: string; field?: string; retryable: boolean; message: string } }).error;
    expect(error).toMatchObject({ code: 'IRIS_INVALID_ARGUMENT', field: 'output', retryable: false });
    expect(error.message).toContain('so this evaluation was not sent to the judge. Nothing was spent.');
    expect(sent).toHaveLength(0);
    expect((await storage.queryEvalResults(LOCAL_TENANT, {})).total).toBe(0);
    // The call's worst case was held and then let go: a hold settled as spent would count a call and its cost.
    expect(server.capabilities().judge.dailyBudget).toMatchObject({ spentUsd: 0, calls: 0 });
  });

  it('verify_citations stores a judged citation beside a withheld one, and its summary says the withheld one was not sent', async () => {
    globalThis.fetch = (async (url: string | URL | Request, init?: RequestInit) => {
      const at = String(url instanceof Request ? url.url : url);
      if (new URL(at).hostname === 'api.anthropic.com') {
        sent.push(String(init?.body));
        return new Response(JSON.stringify({ id: 'm', content: [{ type: 'text', text: '{"supported":true,"confidence":0.9,"rationale":"the page says so"}' }], usage: { input_tokens: 10, output_tokens: 5 } }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        });
      }
      return new Response(at.includes('/deep') ? `Deep page. ${DEEP}` : 'Plain page. The billing desk handles it.', { status: 200, headers: { 'content-type': 'text/plain' } });
    }) as typeof fetch;
    const output = 'See https://example.com/deep for one. The billing desk handles it, per https://example.com/plain here.';
    const r = (await client.callTool({ name: 'verify_citations', arguments: { output, model: 'claude-haiku-4-5' } })) as ToolResult;
    expect(r.isError).toBeFalsy();
    expect(sent).toHaveLength(1);
    // Nothing was replaced in either call, so neither citation carries counts.
    expect((JSON.parse(textOf(r)) as { citations: Array<{ redacted?: unknown }> }).citations.map((c) => c.redacted)).toEqual([undefined, undefined]);
    const stored = await storage.getEvalById(LOCAL_TENANT, (JSON.parse(textOf(r)) as { id: string }).id);
    expect(stored?.rule_results[0].message).toContain('Not judged: 1 resolved source was not sent to the judge (escape_levels).');
    expect(stored?.rule_results[0].message).not.toContain('the judge failed');
  });

  it('verify_citations does not send a page it could not read whole, and with nothing judged answers IRIS_JUDGE_FAILED naming escape_levels', async () => {
    provider('{"supported":true,"confidence":0.9,"rationale":"the page names her"}', `Team page. ${DEEP}`);
    const r = (await client.callTool({ name: 'verify_citations', arguments: { output: 'Per https://example.com/team the billing desk handles it.', model: 'claude-haiku-4-5' } })) as ToolResult;
    expect(r.isError).toBe(true);
    const error = (JSON.parse(textOf(r)) as { error: { code: string; retryable: boolean; message: string; recovery: string[] } }).error;
    expect(error).toMatchObject({ code: 'IRIS_JUDGE_FAILED', retryable: false });
    // No judge was asked, so the words say none was sent, never that a judge failed.
    expect(error.message).toContain(
      'verify_citations could not judge any of the 1 resolved citation(s): no judge call was made: the claim or the page it cites writes JSON escapes nested deeper than the redaction reads, so none was sent (escape_levels). Nothing was verified, nothing was spent and nothing was stored, so there is no verdict.',
    );
    expect(error.message).not.toContain('the judge failed');
    expect(error.recovery.some((line) => line.startsWith('When the kind is escape_levels'))).toBe(true);
    expect(sent).toHaveLength(0);
    expect((await storage.queryEvalResults(LOCAL_TENANT, {})).total).toBe(0);
  });
});
