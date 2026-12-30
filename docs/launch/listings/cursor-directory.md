# cursor.directory — listing refresh copy
> **Rendered from `.claims.json` by `npm run llms:render`; `llms:check` fails if this file and its template disagree.** Edit `docs/launch/listings/cursor-directory.template.md`, never this file. Every number is a slot. Never write "first", "best", "leading" or "standard"; never say Iris captures or scores anything "automatically" — under MCP a tool call is the model's decision, and the two capture paths that do not depend on it (`POST /api/v1/traces`, the `iris-eval-capture` plugin) are named as such. The paste is the listing owner's act.


**Listing:** https://cursor.directory/plugins/iris. **The slug is the one identity the freeze cannot reach:** the product's identifier is `iris-eval` on every surface we own (config key, plugin, skill, command), and the listing still carries the bare `iris`. Ask the listing to rename the slug to `iris-eval` when editing; until it does, the description and the config block below carry the right name.

## Description field

Stop shipping agents on vibes. Iris is an open-source MCP server: send it a run and ask for a verdict on quality, safety, and cost. 12 tools your MCP client lists on connect — no SDK, no code changes. 28 built-in rules (21 PII patterns, 38 prompt-injection patterns, 25 hallucination signals, cost thresholds, and 12 that read the agent's tool calls) score deterministically and free; a detected PII leak, injection or blocklist hit fails the verdict whatever the score says, and every verdict names the layer that decided it. Optional LLM judge (7 templates, your own key, a hard per-call cost cap) and citation verification for the semantic questions. Nothing leaves your machine unless you turn one of these on: an OpenTelemetry endpoint (IRIS_OTEL_ENDPOINT), which exports traces to the collector you name; the LLM judge with your own key, which sends the text it judges to that provider, by default with a marker in place of each value no_pii finds, and whose citation check fetches the pages an output cites; or a webhook, which posts ids, times, agent, rule and tool names, the verdict, its score and an alert's own numbers, not the text, to the address you set. MIT-licensed core.

## One-liner

Stop shipping agents on vibes. Send Iris a run and ask for a verdict on quality, safety, and cost. 28 built-in rules, local SQLite, MIT licensed.

## Config block (the form's MCP JSON field)

```json
{
  "mcpServers": {
    "iris-eval": {
      "command": "npx",
      "args": ["@iris-eval/mcp-server", "--dashboard"]
    }
  }
}
```

## The check before you save

The listing must say **v0.26.1**, **12 tools**, **28 rules**, and the identifier **`iris-eval`** (the config key, the plugin and the command are all `iris-eval`; `iris` and `iris-mcp` are retired names). If any field on the form still shows an older number or the word "first", replace it — a live listing is not historical content.

## Links

- Repository: https://github.com/iris-eval/mcp-server
- Site: https://iris-eval.com · capabilities: https://iris-eval.com/capabilities · proof: https://iris-eval.com/proof
- npm: https://www.npmjs.com/package/@iris-eval/mcp-server
- Release notes: https://github.com/iris-eval/mcp-server/blob/main/CHANGELOG.md (current: v0.26.1, 2026-12-29 — When a run fails because a step failed and the reply did not say so, the verdict says what went wrong and what to change; `iris-eval backup` and `iris-eval restore` keep a checked copy of your traces; and a rule of your own says what it does to a trace, where you deploy it and on the Iris GitHub Action's receipt)
