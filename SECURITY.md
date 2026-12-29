# Security Policy

## Reporting a Vulnerability

If you discover a security vulnerability in Iris, please report it responsibly.

**Do NOT open a public GitHub issue for security vulnerabilities.**

Instead, please email **security@iris-eval.com** or submit through GitHub's **Private Vulnerability Reporting** at https://github.com/iris-eval/mcp-server/security/advisories/new — this delivers the report privately to maintainers, supports attachments, and avoids email entirely. A PGP public key for the email channel is available on request to the same address.

We aim to acknowledge receipt within 48 hours and provide a detailed response within 5 business days. These are best-effort targets — Iris has one maintainer, so a brief delay during travel or focused-work periods is possible. Critical vulnerabilities (active exploitation, RCE, data exposure) get top priority regardless.

## Scope

This security policy applies to everything this repository builds and releases:
- The Iris MCP server (`@iris-eval/mcp-server` on npm)
- The Iris web dashboard, which the server serves
- The container image (`ghcr.io/iris-eval/mcp-server`)
- The MCPB bundle (`iris-eval.mcpb`, attached to each GitHub release)
- The `iris-eval` launcher package on npm
- The JavaScript SDK (`@iris-eval/sdk`) and the LangChain.js handler (`@iris-eval/langchain`)
- The Python client (`iris-eval` on PyPI)
- The GitHub Action in `.github/actions/gate`
- The Iris website (`iris-eval.com`)

## Open Advisory Posture

For every open Dependabot advisory on this repo, [`SECURITY-EXPOSURE.md`](./SECURITY-EXPOSURE.md) records the per-surface threat-model assessment: load-graph reachability, code-path reachability, untrusted-input reachability, downstream guards, and the resulting decision (override / dismiss-as-not-used / dismiss-as-tolerable-risk / track / patch). CI fails any PR that surfaces a new ≥medium advisory without a corresponding row in that file. This is the substance behind any "open alerts" count you see on the GitHub Security tab.

## Review Posture

Iris has one maintainer. Every change reaches `main` through a pull request that must pass the required CI checks listed in [CONTRIBUTING.md](./CONTRIBUTING.md) — lint and typecheck, unit and integration tests on two Node versions, end-to-end, build, the Docker image started as shipped, the security-exposure gate, the hardcoded-claim scanner and the truthbase regeneration — and CodeQL runs on every pull request. The maintainer works with an AI coding agent: it writes most of the maintainer's changes, and it opens and squash-merges pull requests from the maintainer's account, through the administrator's exception to the code-owner review rule ([GOVERNANCE.md](./GOVERNANCE.md#how-a-change-lands)). A merge does not wait for a person to read the change. It waits for every required check, which binds administrators too, and a contributor's pull request also waits for the code owner's approval on record. To set your own threat model, pin a version and verify the signed release assets (SBOMs, Sigstore bundles, the image signature) the way each release's notes describe; the release workflow runs that verification itself before it reports success.

## Supported Versions

The current minor receives every fix, security fixes included: releases are made from `main`, and upgrading is how you get one. What an upgrade can change for you is at the head of each release's notes, under "Check before upgrading". Each advisory names the versions it affects and, where a setting or a configuration protects them, says which. To get a fix, upgrade to the current `0.26.x` line.

| Version          | Supported                                   |
|------------------|---------------------------------------------|
| 0.26.x           | Yes                                         |
| 0.25.x and lower | No                                          |

<!--
  This table is release-gated (scripts/check-security-minor.mjs, run by
  scripts/check-version.sh): it must mark the CURRENT minor supported and
  every minor before it not supported. On v0.5.0's ship day
  it still read "upgrade to the current 0.4.x line", i.e. by the policy's
  own rule it advertised an unsupported line as the supported one. Update
  it in the release PR, alongside CHANGELOG.md and the version sync.
-->

Verify what you are running: `npx -y @iris-eval/mcp-server@latest install --list` prints the version each MCP client on this machine is set to run, and a server names its own in its first log line. `npx @iris-eval/mcp-server --version` prints the version `npx` picks, which can be newer than the one a client is pinned to.

## What We Consider a Vulnerability

- Remote code execution
- PII/data exposure in eval outputs
- Injection attacks through MCP tool inputs
- Authentication or authorization bypasses in the dashboard
- Denial of service affecting the MCP server
- Supply chain vulnerabilities in dependencies

## What We Do NOT Consider a Vulnerability

- Self-hosted deployment misconfigurations
- Rate limiting on self-hosted instances (user responsibility)
- Vulnerabilities in third-party MCP clients

## Disclosure Policy

We follow coordinated disclosure. We will:
1. Acknowledge receipt within 48 hours
2. Confirm the vulnerability and determine its impact
3. Develop and test a fix
4. Release the fix and publish an advisory
5. Credit the reporter (unless they prefer anonymity)

We ask that you:
- Allow us 90 days by default before public disclosure — negotiable for high-severity or actively exploited issues, where a shorter window is in everyone's interest
- Make a good-faith effort to avoid privacy violations and data destruction
- Do not exploit the vulnerability beyond what is necessary to demonstrate it

## Security Best Practices for Self-Hosting

- Run Iris behind a reverse proxy with TLS
- Behind that proxy, set `security.trustProxy` (`IRIS_TRUST_PROXY`) to the number of proxies in front of Iris (1 to 8) or their addresses (`1`, `"loopback"`, `["10.0.0.0/8"]`): the session cookie is then marked `Secure` when the client spoke https, and each rate limit counts the client's own address. Unset, no forwarded header is believed, so every client the proxy forwards is one address to every limit, and one client's refused keys make the others wait; `true`, a count above 8, a subnet wider than an IPv4 /8 or an IPv6 /7, and one that holds every IPv4 address written as IPv6 (`::/80`) are refused
- `security.trustProxy` assumes clients reach Iris only through the proxy: if the port is also reachable directly, a client can name its own address, so bind Iris where only the proxy reaches it
- Restrict dashboard access to trusted networks
- Make each key 32 random characters or more: `openssl rand -hex 32`. A shorter key is accepted, and the startup log names it
- Keep the API key out of the environment block: `IRIS_API_KEY_FILE` reads it from a mounted secret file, and `security.apiKeys[].keyHash` lets `config.json` hold only the sha256 of a key
- Rotate keys without a gap: add the new key to `security.apiKeys`, move the clients, remove the old key; give a temporary key an `expiresAt`. No restart is needed: the server re-reads `config.json` and its key files when they change.
- Revoke a leaked key at once by removing it from `security.apiKeys` or deleting its key file: the next request with it is refused, and its browser sessions end. A key given in `IRIS_API_KEY` or `--api-key` needs a restart to change
- Adding the first key to a server that started without one also takes effect on the next request: from then on every request needs a key, on the MCP transport, the dashboard API, OTLP ingest and the dashboard's pages, where a browser signs in, and removing every key later refuses every request rather than opening the server
- Encrypt the disk or volume that holds the Iris home (`~/.iris`, `IRIS_HOME`, or the image's `/data`). Iris does not encrypt data at rest: `iris.db` and its write-ahead-log files are created owner-only (mode 600), and the Iris home directory is created mode 700; on Windows, file ACLs govern instead. The database stores no LLM provider keys: `IRIS_ANTHROPIC_API_KEY` and `IRIS_OPENAI_API_KEY` are read from the environment and never written to disk. It does store trace inputs and outputs verbatim. Full-disk encryption covers what file permissions do not: a lost or stolen disk, or a backup.
- Turn off the MCP tools that change what Iris judges by, if the agents you evaluate should not change it. `tools.disabled` in `config.json` (or `IRIS_DISABLED_TOOLS`, comma-separated) takes `deploy_rule`, `delete_rule` and `delete_trace` off the tool list; any other name refuses startup. The recommended setting is `"tools": { "disabled": ["delete_rule", "delete_trace"] }`: with `delete_rule` off, `deploy_rule` also refuses `replace: true`, which deletes a rule. The file's list and the variable's add up, so a client's env block cannot turn back on a tool the file turned off. The setting is read at startup: start a new session, or restart the server, after changing it. `iris://capabilities` lists the tools turned off under `disabledTools`. Desktop bundle users set it in `config.json` in the Iris home.
  - What it is for: it takes these tools off the list your agent's model sees, so a sentence planted in a trace cannot get the model to call them. A call to one is refused, naming the setting.
  - Where the person who runs Iris still changes rules: the dashboard (start it with `--dashboard`) deploys a rule, and its Custom Rules page pauses and removes deployed rules. Its API on the dashboard port does what the page does not: `POST /api/v1/rules/custom` with `"replace": true` replaces a rule, and `DELETE /api/v1/rules/custom/<id>` deletes an entry in quarantine, which the page does not show. These requests are written here and in `docs/api-reference.md`, not in what the model reads (the tool list, `iris://capabilities`, the answer to a refused call), so a model refused at a turned-off tool is not handed the request that would do it.
  - What it does not stop: it is not a boundary against an agent that can run commands or write files as the user who runs Iris. That agent can edit the rules file in the Iris home, or call the dashboard API on loopback when no key is set. Nor is it a boundary against a client that holds an API key over HTTP, since one key opens both the MCP endpoint and the dashboard API. To hold that line, run Iris under an account or in a container the agent cannot write to, and keep the key away from the agent's host.
- Keep Iris updated to the latest version
- Review eval rule configurations for your specific compliance requirements
