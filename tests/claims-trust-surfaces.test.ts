/**
 * Trust-surface drift locks.
 *
 * Three surfaces a stranger uses to decide whether Iris is maintained, each
 * of which had drifted from the truth on v0.6.0's release day:
 *
 *   - the disclosure SLA (SECURITY.md said 48 h / 5 business days, the
 *     website said 2 business days / 7 days);
 *   - llms.txt / llms-full.txt (hand-written; still said v0.5.0 was current);
 *   - the security page's figures (configured limits stated as if measured,
 *     and no measured figure at all).
 *
 * Each block below anchors the truthbase field to the artifact it derives
 * from AND checks that the surface renders from the reader rather than
 * restating a literal — the same closed loop the eval-rules-count suite
 * breaks for pattern counts.
 */
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { beforeAll, describe, expect, it } from 'vitest';
// @ts-ignore — plain .mjs module, no type declarations needed for a test
import { parseDisclosure } from '../scripts/claims/generators/security-policy.mjs';
// @ts-ignore — plain .mjs module, no type declarations needed for a test
import { computeMaintenance, generate as generateMaintenance, percentile, sampleLive, wantsLive } from '../scripts/claims/generators/issues.mjs';
// @ts-ignore — plain .mjs module, no type declarations needed for a test
import { outsideRunsSummary, proofSummary, render, renderAll, slotsFrom, TARGETS, BLOCKS } from '../scripts/claims/render-llms.mjs';
// @ts-ignore: plain .mjs module, no type declarations needed for a test
import { generate as generateProof, outsideSummary } from '../scripts/claims/generators/proof.mjs';

const root = resolve(__dirname, '..');
const read = (rel: string): string => readFileSync(resolve(root, rel), 'utf-8');
const claims = JSON.parse(read('.claims.json')) as {
  version: { mcpServer: string };
  release: { currentReleaseDate: string };
  security: {
    disclosure: {
      acknowledgeWithinHours: number;
      detailedResponseWithinBusinessDays: number;
      publicDisclosureWindowDays: number;
      source: string;
    };
    limits: Record<string, number | string>;
  };
  maintenance: { source: string; sampledAt: string; issues: Record<string, number | null> };
};

describe('disclosure SLA — SECURITY.md is the single source', () => {
  it('.claims.json security.disclosure equals a fresh parse of SECURITY.md', () => {
    expect(claims.security.disclosure).toEqual(parseDisclosure(read('SECURITY.md')));
  });

  it('the parse fails loudly when a sentence shape disappears', () => {
    expect(() => parseDisclosure('We will get back to you soon.')).toThrow(/no longer contains a sentence/);
  });

  it('the parse fails when the policy disagrees with itself', () => {
    const text = [
      'We aim to acknowledge receipt within 48 hours and provide a detailed response within 5 business days.',
      '1. Acknowledge receipt within 24 hours',
      'Allow us 90 days by default before public disclosure',
    ].join('\n');
    expect(() => parseDisclosure(text)).toThrow(/48 and 24/);
  });

  it('the website security page renders the SLA from the reader, never as a literal', () => {
    const page = read('website/src/app/security/page.tsx');
    expect(page).not.toMatch(/within\s+\d+\s+(?:business\s+)?(?:hours?|days?)/i);
    for (const name of ['DISCLOSURE_ACK_HOURS', 'DISCLOSURE_RESPONSE_BUSINESS_DAYS', 'DISCLOSURE_WINDOW_DAYS']) {
      expect(page).toContain(name);
    }
  });

  it('the security page renders every shipped limit from the reader, never as a literal', () => {
    const page = read('website/src/app/security/page.tsx');
    for (const name of [
      'RATE_LIMIT_MCP',
      'RATE_LIMIT_API',
      'REQUEST_SIZE_LIMIT',
      'REGEX_MATCH_BUDGET_MS',
      'REGEX_BREACHES_PER_EVALUATION',
      'CUSTOM_REGEX_MAX_LENGTH',
    ]) {
      expect(page).toContain(name);
    }
    // The literals the page used to carry.
    expect(page).not.toMatch(/\b100 ms\b/);
    expect(page).not.toMatch(/\b1 MB default\b/);
    expect(page).not.toMatch(/after 3 breaches/);
    expect(page).not.toMatch(/1,000-character/);
  });
});

describe('maintenance — measured issue-close latency', () => {
  const now = new Date('2026-09-04T00:00:00Z');
  type Item = Record<string, unknown>;
  const issue = (num: number, created: string, closed: string | null, extra: Item = {}): Item => ({
    number: num,
    created_at: created,
    closed_at: closed,
    state_reason: closed ? 'completed' : null,
    ...extra,
  });

  it('excludes pull requests and out-of-window closes; percentiles interpolate', () => {
    const closed = [
      issue(1, '2026-09-01T00:00:00Z', '2026-09-01T10:00:00Z'), // 10 h
      issue(2, '2026-08-01T00:00:00Z', '2026-08-02T00:00:00Z'), // 24 h
      issue(3, '2026-08-01T00:00:00Z', '2026-08-05T00:00:00Z'), // 96 h
      issue(4, '2026-08-01T00:00:00Z', '2026-08-03T00:00:00Z', { state_reason: 'not_planned' }), // 48 h
      issue(5, '2026-01-01T00:00:00Z', '2026-01-02T00:00:00Z'), // closed before the window
      issue(6, '2026-09-01T00:00:00Z', '2026-09-01T01:00:00Z', { pull_request: { url: 'x' } }), // a PR
    ];
    const open = [issue(7, '2026-09-02T00:00:00Z', null, { pull_request: { url: 'y' } }), issue(8, '2026-09-02T00:00:00Z', null), issue(9, '2026-09-02T00:00:00Z', null)];
    const out = computeMaintenance(closed, open, { now });
    expect(out.issues.closedInWindow).toBe(4);
    expect(out.issues.closedAsCompleted).toBe(3);
    expect(out.issues.closedAsNotPlanned).toBe(1);
    // sorted hours 10, 24, 48, 96 → median (24+48)/2 = 36; p75 = 48 + 0.25 × (96 − 48) = 60
    expect(out.issues.medianHoursToClose).toBe(36);
    expect(out.issues.p75HoursToClose).toBe(60);
    expect(out.issues.openNow).toBe(2);
    expect(out.sampledAt).toBe(now.toISOString());
    expect(out.windowDays).toBe(90);
  });

  it('an empty sample yields null, never NaN', () => {
    expect(percentile([], 0.5)).toBeNull();
    const out = computeMaintenance([], [], { now });
    expect(out.issues.medianHoursToClose).toBeNull();
    expect(out.issues.p75HoursToClose).toBeNull();
    expect(out.issues.closedInWindow).toBe(0);
  });

  it('never touches the network by default or under --check, and returns the committed block verbatim', async () => {
    let calls = 0;
    const fetchImpl = async (): Promise<never> => {
      calls++;
      throw new Error('network must not be used');
    };
    expect(wantsLive(['node', 'generate.mjs'], {})).toBe(false);
    expect(wantsLive(['node', 'generate.mjs', '--live', '--check'], {})).toBe(false);
    expect(wantsLive(['node', 'generate.mjs', '--live'], {})).toBe(true);
    expect(wantsLive(['node', 'generate.mjs'], { IRIS_CLAIMS_LIVE: '1' })).toBe(true);

    const warnings: string[] = [];
    const warn = (m: string): number => warnings.push(m);
    const byDefault = await generateMaintenance({ argv: ['node', 'generate.mjs'], env: {}, fetchImpl, now, warn });
    const underCheck = await generateMaintenance({ argv: ['node', 'generate.mjs', '--live', '--check'], env: {}, fetchImpl, now, warn });
    expect(calls).toBe(0);
    expect(byDefault).toEqual(claims.maintenance);
    expect(underCheck).toEqual(claims.maintenance);
  });

  it('falls back to the committed sample with source "cached" when a live refresh fails', async () => {
    const warnings: string[] = [];
    const fetchImpl = async (): Promise<never> => {
      throw new Error('getaddrinfo ENOTFOUND api.github.com');
    };
    const out = await generateMaintenance({
      argv: ['node', 'generate.mjs', '--live'],
      env: {},
      fetchImpl,
      now,
      warn: (m: string) => warnings.push(m),
    });
    expect(out).toEqual({ ...claims.maintenance, source: 'cached' });
    expect(warnings.join('\n')).toMatch(/ENOTFOUND/);
    expect(warnings.join('\n')).toMatch(/source: "cached"/);
  });

  it('a live refresh paginates via the Link header, filters, and stamps source "live"', async () => {
    const urls: string[] = [];
    // Real Responses, so the fake is a fetch and not a shape that happens to satisfy this generator.
    const res = (body: unknown, link: string | null = null) => new Response(JSON.stringify(body), { headers: link === null ? {} : { link } });
    const fetchImpl = async (input: string | URL | Request) => {
      const url = input instanceof Request ? input.url : String(input);
      urls.push(url);
      if (url.includes('state=closed') && !url.includes('page=2')) {
        return res([issue(1, '2026-09-01T00:00:00Z', '2026-09-02T00:00:00Z')], '<https://api.github.com/repos/iris-eval/mcp-server/issues?state=closed&page=2>; rel="next"');
      }
      if (url.includes('page=2')) {
        return res([
          issue(2, '2026-09-01T00:00:00Z', '2026-09-04T00:00:00Z'),
          issue(3, '2026-09-01T00:00:00Z', '2026-09-01T01:00:00Z', { pull_request: { url: 'pr' } }),
        ]);
      }
      if (url.includes('state=open')) {
        return res([issue(4, '2026-09-02T00:00:00Z', null), issue(5, '2026-09-02T00:00:00Z', null, { pull_request: { url: 'pr' } })]);
      }
      throw new Error(`unexpected ${url}`);
    };
    const out = await sampleLive({ now, fetchImpl });
    expect(out.source).toBe('live');
    expect(out.issues.closedInWindow).toBe(2);
    expect(out.issues.openNow).toBe(1);
    expect(out.issues.medianHoursToClose).toBe(48); // (24 + 72) / 2
    expect(urls).toHaveLength(3);
    expect(urls[0]).toMatch(/state=closed&since=2026-06-06T00%3A00%3A00\.000Z&per_page=100$/);
  });

  it('the committed sample is a real one and the security page renders it from the reader', () => {
    expect(['live', 'cached']).toContain(claims.maintenance.source);
    expect(Number.isNaN(Date.parse(claims.maintenance.sampledAt))).toBe(false);
    expect(read('website/src/app/security/page.tsx')).toContain('MAINTENANCE');
  });
});

describe('llms.txt / llms-full.txt — rendered from templates + the truthbase', () => {
  // The render imports the tool guide from the server source, which loads the
  // server's module graph; render once here and let each test read the result.
  let renderedOnce: Array<{ template: string; output: string; text: string }>;
  beforeAll(async () => {
    renderedOnce = (await renderAll(root)) as typeof renderedOnce;
  }, 60_000);
  it('the committed files equal the render (what `npm run llms:check` enforces in CI)', async () => {
    const rendered = renderedOnce;
    // The rendered targets in their order, then the blocks inside hand-written files.
    expect(rendered.map(r => r.output)).toEqual([...TARGETS.map((t: { output: string }) => t.output), ...BLOCKS.map((b: { file: string }) => b.file)]);
    for (const r of rendered) expect(read(r.output)).toBe(r.text);
  });

  it('both llms files state the shipped version and release date (v0.5.0 was live on v0.6.0 day)', async () => {
    const rendered = renderedOnce;
    const llms = rendered.filter(r => r.output.startsWith('website/public/'));
    expect(llms).toHaveLength(2);
    for (const r of llms) {
      expect(r.text).toContain(`Current release: v${claims.version.mcpServer} (${claims.release.currentReleaseDate})`);
    }
  });

  it('the two skill files are one rendered source and differ only where the targets differ', async () => {
    const rendered = renderedOnce;
    const skills = rendered.filter(r => r.template === 'skills/iris-eval/SKILL.template.md');
    expect(skills.map(r => r.output).sort()).toEqual(['claude-plugin/skills/iris-eval/SKILL.md', 'skills/iris-eval/SKILL.md']);
    for (const r of skills) expect(read(r.output)).toBe(r.text);
    // Front matter names differ (the plugin manifest keys on agent-eval, the
    // npm skill on iris-eval); the body below the front matter is the same
    // template, so every section heading is present in both.
    const headings = (text: string) => text.split('\n').filter(l => l.startsWith('## '));
    expect(headings(skills[0].text)).toEqual(headings(skills[1].text));
    expect(skills[0].text).not.toContain('Edit both together');
  });

  it('an unknown slot throws instead of rendering blank', () => {
    expect(() => render('Current release: v{{nope}}', slotsFrom(claims), 't')).toThrow(/unknown slot/);
  });

  it('a slot with no value throws instead of rendering "null"', () => {
    expect(() => render('v{{version}}', { version: null }, 't')).toThrow(/no value/);
  });

  it('the proof summary is honest before and after the numbers land', () => {
    expect(proofSummary({ ...claims, proof: undefined })).toMatch(/being measured/);
    expect(proofSummary({ ...claims, proof: { rules: [] } })).toMatch(/being measured/);
    const after = proofSummary({
      ...claims,
      proof: { rules: [{ labelBasis: 'reading' }, { labelBasis: 'definition' }], corpusVersion: 'c1', generatedAt: '2026-09-05T12:00:00Z', commit: 'abc1234', version: '9.9.9' },
    });
    /*
     * The summary pins the numbers to the CORPUS and to nothing else.
     *
     * Not the generating commit: branch commits are squashed on merge, so a
     * hash here is one no reader can resolve. And, from 2026-09-06, not the
     * release version either — that attribution was FALSE between releases.
     * `npm run proof` stamps the version from package.json, which the roll
     * bumps only at a release; the website deploys from `main`, so on every
     * other commit the line joined new measurements to the last released
     * version. It said "for 20 built-in rules … for v0.10.0" on the live
     * site while the published v0.10.0 had fifteen.
     */
    expect(after).toMatch(/corpus c1, generated 2026-09-05/);
    // Detection numbers and formula self-checks are counted apart, never summed into one headline.
    expect(after).toMatch(/1 measured for detection/);
    expect(after).toMatch(/1 checked against their own documented formula/);
    expect(after).not.toMatch(/for 2 built-in rules/);
    expect(after).not.toMatch(/abc1234/);
    // The version must not reappear beside the numbers, however it is spelled.
    expect(after, 'the proof line must not attribute its numbers to a release version').not.toMatch(/9\.9\.9/);
    expect(after).not.toMatch(/for v\d/);
  });

  it('neither template carries a literal version or a literal count', () => {
    for (const t of TARGETS as Array<{ template: string }>) {
      const text = read(t.template);
      expect(text).not.toMatch(/\bv?\d+\.\d+\.\d+\b/);
      expect(text).not.toMatch(/\b\d+ MCP tools\b/i);
      expect(text).not.toMatch(/\b\d+ built-in eval rules\b/i);
      expect(text).not.toMatch(/\b\d+ (?:PII|prompt-injection) patterns\b/i);
      expect(text).not.toMatch(/\b\d+ hallucination markers\b/i);
    }
  });
});

/*
 * The verdict on agent runs Iris did not write (AgentDojo's published logs,
 * scored against AgentDojo's own labels) leads /proof. The proof generator
 * carries a summary of proof/outside-results.json into the truthbase; these
 * hold the summary to the file, keep the per-run lists out of it, and hold
 * the llms line to the same numbers.
 */
describe('proof.outside: the verdict on runs Iris did not write, carried from its file', () => {
  type Rate = { k: number; n: number };
  type Verdict = { half: string; alone: unknown; withHistory: unknown };
  const file = JSON.parse(read('proof/outside-results.json')) as {
    schemaVersion: number;
    headline: unknown;
    detectors: Array<{ detector: string; caught: unknown }>;
    ownHistory: { readings: Array<{ history: string; verdict: Verdict[] }> };
    rows: Array<{ good: boolean; shipped: boolean }>;
  };
  const raw = JSON.parse(read('.claims.json')) as { proof: Record<string, unknown> & { outside?: unknown } };

  it('the truthbase block is the generator summary of the committed file', () => {
    expect(raw.proof.outside).toBeDefined();
    expect(raw.proof.outside).toEqual(outsideSummary(file));
  });

  it('carries the headline, the injection row and the one history reading verbatim, and no per-run list', () => {
    const o = outsideSummary(file);
    expect(o.headline).toEqual(file.headline);
    expect(o.injection.caught).toEqual(file.detectors.find((d) => d.detector === 'any injection rule')!.caught);
    const test = file.ownHistory.readings.find((r) => r.history === 'all')!.verdict.find((v) => v.half === 'test')!;
    expect(o.history.alone).toEqual(test.alone);
    expect(o.history.withHistory).toEqual(test.withHistory);
    expect(Object.keys(o).sort()).toEqual(['headline', 'history', 'injection', 'outsideVersion', 'population', 'sample', 'sampling', 'source', 'version']);
    // The per-run lists stay in the file: no run path, and no array of runs, anywhere in the block.
    const json = JSON.stringify(o);
    expect(json).not.toMatch(/"(?:rows|path|bySize|byPipeline|bySuite|readings)"/);
  });

  it('is left out when the file is absent, and refuses a file of another schema version', async () => {
    const without = (await generateProof({ outsidePath: resolve(root, 'proof/no-such-outside-results.json') })) as { rules: unknown[] };
    expect(without).not.toHaveProperty('outside');
    expect(without.rules.length).toBeGreaterThan(0);
    expect(() => outsideSummary({ ...file, schemaVersion: 2 })).toThrow(/schemaVersion 2/);
  });

  it('llms.txt carries one line of it, its counts read from the block and the good runs passed computed', () => {
    const o = outsideSummary(file) as { sample: { good: number }; headline: { wrongPass: Rate; wrongFail: Rate } };
    const line = outsideRunsSummary(o) as string;
    const goodPassed = file.rows.filter((r) => r.good && r.shipped).length;
    expect(line).toContain(`${o.headline.wrongPass.k} of ${o.headline.wrongPass.n} bad runs`);
    expect(line).toContain(`${goodPassed} of ${o.sample.good} good ones`);
    expect(line).toContain('https://iris-eval.com/proof');
    expect(line).toContain('npm run proof -- --outside --check');
    expect(line).not.toContain('\u2014');
    expect(outsideRunsSummary(undefined)).toBeNull();
    expect(read('website/public/llms.txt').split('\n').filter((l) => l === line)).toHaveLength(1);
    expect(read('website/public/llms-full.txt').split('\n').filter((l) => l === line)).toHaveLength(1);
    // Without the block the proof summary is the one per-rule line it was.
    const per = proofSummary({ ...raw, proof: { ...raw.proof, outside: undefined } }) as string;
    expect(per).not.toContain('AgentDojo');
    expect(per.split('\n')).toHaveLength(1);
  });
});
