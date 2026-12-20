// Brand generator — emits canonical brand constants.
//
// For PR-1 these are hardcoded here as the single source of truth, with the
// tagline + description verified against package.json.description for
// consistency. Future PRs can extract a website/src/lib/brand-constants.ts
// module that this generator reads from instead.

import { readFile } from 'node:fs/promises';
import { resolve, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));
const root = resolve(here, '..', '..', '..');

const TAGLINE = 'Stop shipping agents on vibes';

/*
 * Two sentences every public surface must say the same way, because on
 * 2026-09-07 they were said ten and five different ways and two of them were
 * false. "Discovers it automatically" was true only of the client listing
 * the tools at session start — nothing auto-installs Iris and nothing makes
 * the model call it — and "never leaves your machine" omitted the OTel
 * exporter that ships traces off-box when configured. A fact stated in
 * many places is a fact that drifts; these are stated once.
 *
 * The residency sentence names EVERY way out, and
 * tests/data-residency-names-every-exit.test.ts holds it to the code: the
 * source files that open an outbound connection are enumerated there, each
 * with the words this sentence must carry for it. Until 2026-10-02 it named
 * two of four (the exporter and the judge), while the server also fetched
 * cited pages and posted webhooks, and the security page said "No data ever
 * leaves your environment".
 */
const DISCOVERY_SENTENCE = "Add the config block, restart your client, and every session lists Iris's tools on connect. Iris never intercepts: it runs when your agent calls one of its tools, when a host hook or `iris-eval ingest` hands it a trace, or when you POST one to its HTTP API.";
const DATA_RESIDENCY = "Nothing leaves your machine unless you turn one of these on: an OpenTelemetry endpoint (IRIS_OTEL_ENDPOINT), which exports traces to the collector you name; the LLM judge with your own key, which sends the text it judges to that provider, and whose citation check fetches the pages an output cites; or a webhook, which posts ids, the verdict and rule names, never the text, to the address you set.";

/*
 * The one line a listing prints under the name. npm, the MCP Registry, the
 * bundle and the image label carry it to readers through a release; the
 * site's manifest goes out from main. The root plugin manifest carries it
 * too, but the marketplace serves claude-plugin/, which has its own sentence.
 * It says what happens: a run is sent, a verdict is asked for. A run that is
 * only logged is stored and not judged (`log_trace`'s `evaluate` defaults to
 * false), so the line does not say every run is scored.
 *
 * The Registry's schema allows a description 100 characters
 * (schemas/mcp-server.schema.2025-12-11.json, ServerDetail.description).
 */
const DESCRIPTION_SENTENCE = 'Send Iris a run and ask for a verdict on quality, safety, and cost.';
const DESCRIPTION = `${TAGLINE}. ${DESCRIPTION_SENTENCE}`;
const REGISTRY_DESCRIPTION_MAX = 100;

/** Every file that carries the line word for word, and how to read it out of the file. */
const DESCRIPTION_CARRIERS = [
  { path: 'package.json', read: (text) => JSON.parse(text).description },
  { path: 'server.json', read: (text) => JSON.parse(text).description },
  { path: 'mcpb/manifest.json', read: (text) => JSON.parse(text).description },
  { path: '.claude-plugin/plugin.json', read: (text) => JSON.parse(text).description },
  {
    path: 'Dockerfile',
    // The label goes on to say what the image holds; it must open with the line.
    read: (text) => {
      const m = /org\.opencontainers\.image\.description="([^"]*)"/.exec(text);
      return m && m[1].startsWith(`${DESCRIPTION} `) ? DESCRIPTION : m?.[1];
    },
  },
];

export async function generate() {
  if (DESCRIPTION.length > REGISTRY_DESCRIPTION_MAX) {
    throw new Error(
      `Brand generator: the description is ${DESCRIPTION.length} characters; the MCP Registry allows ${REGISTRY_DESCRIPTION_MAX}`,
    );
  }
  for (const carrier of DESCRIPTION_CARRIERS) {
    const found = carrier.read(await readFile(resolve(root, carrier.path), 'utf-8'));
    if (found !== DESCRIPTION) {
      throw new Error(
        `Brand generator: ${carrier.path} should carry the description "${DESCRIPTION}", got "${found ?? '(none)'}"`,
      );
    }
  }

  // Cross-check: package.json.description should start with the tagline.
  const pkgRaw = await readFile(resolve(root, 'package.json'), 'utf-8');
  const pkg = JSON.parse(pkgRaw);
  if (!pkg.description?.startsWith(TAGLINE)) {
    throw new Error(
      `Brand generator: package.json description should start with tagline "${TAGLINE}", got "${pkg.description?.slice(0, 60) ?? '(empty)'}"`,
    );
  }

  return {
    tagline: TAGLINE,
    description: DESCRIPTION,
    categoryName: 'Agent Eval',
    coinedTerms: [
      'Eval Tax',
      'Eval Drift',
      'Eval Gap',
      'Eval Coverage',
      'Eval-Driven Development',
      'Eval Loop',
    ],
    websiteUrl: 'https://iris-eval.com',
    publicRepoUrl: 'https://github.com/iris-eval/mcp-server',
    npmPackage: '@iris-eval/mcp-server',
    supportEmail: 'hello@iris-eval.com',
    securityEmail: 'security@iris-eval.com',
    discoverySentence: DISCOVERY_SENTENCE,
    dataResidency: DATA_RESIDENCY,
  };
}
