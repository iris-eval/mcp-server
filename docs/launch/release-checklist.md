# Release Checklist

Run through this before every version release. No exceptions.

The release workflow (`.github/workflows/release.yml`) does the publishing and, since 0.5.1, verifies its own external effects: it reads npm, GHCR, the GitHub release and the Official MCP Registry back from outside and fails unless all four say the tag. The human items below are the ones no workflow can reach — sign-ins, third-party dashboards, judgement calls. Two releases in a row (0.4.6, 0.5.0) shipped to npm and never reached the registry because "run `mcp-publisher publish`" was a checkbox here and nothing checked the checkbox; that step is now a job, and this list says what the jobs prove so nobody re-verifies by hand what the run already asserted.

## Pre-release (on a branch, through the PR cycle)

- [ ] Bump version in `package.json`
- [ ] `npm run version:sync` — writes the version into `server.json` (top level + every `packages[]` entry), `website/public/.well-known/mcp.json`, **both** Claude Code plugin manifests (`.claude-plugin/plugin.json` and the one the marketplace actually serves, `claude-plugin/.claude-plugin/plugin.json`), and `package-lock.json`. It prints a `REVIEW` line if `packages/langchain/package.json`'s dependency range on `@iris-eval/mcp-server` no longer admits the new version — that edit is by hand (it is dependency policy, not a mirror).
- [ ] `npm run version:check` — must pass. Same files as the syncer, plus the langchain range and `SECURITY.md`'s supported-versions table. If it fails, fix the file; never widen the check.
- [ ] `CHANGELOG.md`: add the `## [X.Y.Z] - YYYY-MM-DD` section. **The GitHub release body is built from this section** (the workflow refuses a production tag that has none). If behaviour changes, the section needs a **"Check before upgrading"** paragraph up top and each breaking entry marked **BREAKING** in its bullet — there is no second place to write it, and 0.5.0's release page went out without its two breaking changes because there used to be.
- [ ] `SECURITY.md`: the supported-versions table names the new minor (the version check enforces this).
- [ ] `npm run proof -- --outside` first, since it writes `proof/corpus/no_unusual_action.json`, a family the main proof reads; then `npm run proof`, `npm run proof -- --composite`, `-- --transcripts` and `-- --invariants` — regenerate `proof/results.json`, `proof/RESULTS.md`, `src/eval/published-accuracy.ts`, `proof/composite-results.json`, `proof/COMPOSITE.md`, `proof/outside-results.json` and `proof/OUTSIDE.md` so every number carries the release version (`--check` and `--check --composite` are what CI runs). Then `npm run claims:capture-tests` (assert zero failures in `.claims-cache/tests.json`), `npm run claims:generate`, `npm run llms:render` — the truthbase, `docs/capabilities.md`, `docs/evaluators.md`, `llms.txt` and both skill files regenerate from the same files.
- [ ] `bash scripts/check-product-claims.sh` and `npm run claims:check` — the website stats and `.claims.json` match source.
- [ ] `npm test` · `npm run lint` · `npm run typecheck` — green.
- [ ] Start the built server on a copy of a store an earlier version has used for a while (`npm run build`, then `IRIS_HOME=<the copy> node dist/index.js`, over stdio). It opens, upgrades the file where the release adds a migration, answers `tools/list`, `get_traces`, `list_rules` and `evaluate_output`, opens a second time, and has lost no row. A fresh store shows nothing about an upgrade.
- [ ] Merge the release PR (squash). Tag `main`, never the branch.

## Release (tag main)

- [ ] **Main's required checks have passed on the squash commit.** `node scripts/ci/require-checks-passed.mjs <squash commit>` reads them, and waits for the ones still running; give it a `GITHUB_TOKEN`, since without one GitHub answers sixty reads an hour. Main is checked for every open advisory, and so is a pull request that sets a new version; one published between the two is told on main alone. A release tag cannot be moved or deleted: on a commit that fails a check it uses up its version number, as v0.26.0 did. With the repository's hooks on (`git config core.hooksPath scripts/git-hooks`), git refuses to push the tag until they have passed.
- [ ] `git tag vX.Y.Z` on that commit · `git push origin vX.Y.Z`
- [ ] Watch the run (`gh run watch`, or the Actions tab). What each job proves:

| Job | Green means |
|---|---|
| `validate` | typecheck, tests, build; tag = `package.json`; every version-carrying file agrees; `CHANGELOG.md` has this version's section; whether the tag is the newest production release, by version across every `v*` tag (`scripts/release/newest.mjs`) |
| `publish-npm` | published under `latest` as the newest production release (`backport` for a patch to an older line, `next` for `-rc` tags) with provenance via Trusted Publishing; anything but an already-published conflict fails loudly |
| `build-mcpb` | `iris-eval.mcpb` built from the npm tarball (twice, byte-identical), holding its files byte for byte; unpacked and validated by the pinned `@anthropic-ai/mcpb` CLI; started from the host's launch config with every tool listed (`tests/mcpb`) |
| `publish-docker` | multi-arch image pushed as `:vX.Y.Z` (+ `:latest` for the newest production release), cosign-signed, SBOM attested |
| `github-release` | release created with the CHANGELOG section as the body (whole when it fits 90,000 characters, otherwise everything before its first `###` heading whole and each later entry by its lead sentence, with a link to the notes in full; `validate` refuses a tag whose notes do not fit even so), the supply-chain block, the PR list, and the SBOMs, `iris-eval.mcpb` and a cosign bundle for each attached; the MCPB bundle also attested; marked latest only as the newest production release |
| `build-packages` | production only: every library and the launcher can be published (not private, `publishConfig` requires provenance, the handler's SDK range admits the SDK beside it: `scripts/check-npm-packages.mjs`), built and typechecked; the ones `RELEASED_WITH_SERVER` (`scripts/claims/packages.mjs`) lists are packed, with no identity. The list may be empty, and then the release publishes the server alone |
| `publish-packages` | production only, after `publish-npm`: each packed tarball whose version is not on npm yet published with provenance, in dependency order; a version already there is skipped |
| `publish-registry` | production only, after `github-release`: the attached bundle's SHA-256 stamped into `server.json`'s MCPB entry, `server.json` validated, published to the Official MCP Registry with the workflow's GitHub OIDC identity, and the registry's `latest` read back and compared with the tag |
| `verify-release` | npm's dist-tag, each published library's and launcher's version on npm with SLSA provenance, GHCR's tag digests, the release page (carrying its supply-chain block and GitHub's list of merged pull requests, so it was not cut short) and the registry all say this tag; the MCPB bundle's signature and attestation verify, it holds the package npm serves, and the registry carries its hash; the image's signature and build provenance, the server's npm provenance and the npm SBOM's attestation each verify as made by `release.yml` from this tag (`scripts/release/readback.mjs`) — read from outside, after everything else |

- [ ] **A library or the launcher joins the release.** A release publishes only the packages `RELEASED_WITH_SERVER` (`scripts/claims/packages.mjs`) marks true, and that is true only once `release.yml` can publish the package: its trusted publisher (this repository, `release.yml`) is set on npmjs.com, or, for a package's first version (npm accepts a trusted publisher only for a package that already exists), the one-time `NPM_FIRST_PUBLISH_TOKEN` secret described above the `publish-packages` job is stored. Both are steps an npm account owner takes. Flip the entry in the PR before the tag. After a first publish, add the trusted publisher, delete the secret, and flip `NPM_PUBLISHED` in the next PR.
- [ ] **`verify-release` green.** A red job anywhere means the release did not happen, whatever the earlier jobs said. Fix the cause and re-run the same tag: `gh workflow run release.yml --ref vX.Y.Z` (every job is idempotent — already-published versions are recognised, not re-pushed). A cause in the tagged commit itself takes a fix on main and the next version.

## Post-release — the workflow asserted these; eyeball them once

- [ ] npm: `npm view @iris-eval/mcp-server dist-tags` → `latest` is the new version.
- [ ] Registry: `curl -s https://registry.modelcontextprotocol.io/v0.1/servers/io.github.iris-eval%2Fmcp-server/versions/latest` → `"version":"X.Y.Z"` and `"isLatest":true`.
- [ ] The release workflow's `verify-release` job is green: it now pulls the pushed image by digest and runs its `--self-test` (0.5.0's image exited on its default command), and the Python release reads PyPI back.
- [ ] GitHub release page: the CHANGELOG section is at the top, "Check before upgrading" included if there is one.

## Post-release — human (no workflow can do these)

- [ ] **Glama** — sign in at glama.ai/mcp/servers/iris-eval/mcp-server and trigger **Sync Server** first when Glama's head commit is behind `main` (Build & Release builds that commit), then **Build & Release**. Glama's AI summary and its `<meta name="description">` are regenerated only on Glama's side: after 0.5.0 they carried a stale rule count for three weeks while the README rendered further down the same page was current.
- [ ] **Smithery** — publish the release's `iris-eval.mcpb` with the steps in `docs/launch/listings/smithery.md` (sign in, `smithery mcp publish`, then the copy and the check). Smithery takes an upload, not a URL, so nothing moves the listing but this.
- [ ] **npm `next` dist-tag** — `npm view @iris-eval/mcp-server dist-tags`. If `next` points at anything older than `latest`, remove it: `npm dist-tag rm @iris-eval/mcp-server next`. A stale `next` installs exactly the version band the security advisories name.
- [x] **iris-eval.com** — CHECKED FOR YOU since 2026-09-06: the release workflow's `verify-release` job waits up to fifteen minutes for `/.well-known/mcp.json` to serve the tag's version and then confirms `/llms.txt`, `/proof` and `/capabilities` name it too. **If that step is red the release is not done**, and the step prints the causal fact to check (is there a Production deployment for this commit?) and the clearing action (redeploy from the Vercel dashboard — never the vercel CLI). It was added because on 2026-09-06 the deploy silently did not fire for v0.11.0: twelve merges that day each produced a Production deployment and the release commit produced none, so every other surface verified green while the site served the previous build. Every morning after a release, `release-surfaces.yml` reads the same surfaces again for the version npm's `latest` names, including a fresh install's `--self-test` and every count of rules and tools the site prints, read against the truth file at that version's tag: the site deploys from main, so between releases it can describe work nobody can install yet.
- [ ] Shields.io badges on the README show the new version (cached — allow an hour).
- [ ] **48 hours later — the directories that ingest from the Official MCP Registry.** Re-check PulseMCP and mcp.so (mcp.so/servers/mcp-server-iris-eval): version and description should now match the registry. A listing that has never synced is a manual re-submission — an external send, maintainer-approved, using `docs/launch/directory-listing-template.md`.
- [ ] **Visual assets** — if the release touched the brand, tagline or dashboard chrome, walk `docs/assets/ASSET-VERSIONS.md`: the in-repo table *and* the externally hosted list (GitHub social preview, org avatar, X, dev.to). The site share image needs `OG_CACHE_BUST` bumped in `website/src/lib/og.ts` or scrapers keep the old card.
- [ ] **Milestone** — close `vX.Y.Z` the same day, move what did not ship to the next milestone, and create the next one with a one-paragraph description in the roadmap's language (rules: `.github/LABELS.md`).
- [ ] Release announcement on X (@iris_eval) — content-reviewed, maintainer-approved per post.

## Quarterly reviews (add to calendar)

- [ ] Every comparison page under `website/src/app/compare/` — competitors ship; `lastVerified` must be a date someone actually verified
- [ ] Porkbun domain auto-renew is enabled for iris-eval.com
- [ ] npm Trusted Publisher config on npmjs.com still names this repo + `release.yml`. There is no npm token anywhere — publishing is OIDC — so if a token has appeared in Secrets, that is the drift, not the fix
- [ ] The `mcp-publisher` pin in `release.yml` (`MCP_PUBLISHER_VERSION` + sha256) is still accepted by the registry. A login failure with "invalid audience" means the pin fell behind the registry deployment; bump version and checksum together
- [ ] Dependabot queue: nothing older than a month. One required check red on every Dependabot PR at once is a self-deadlocking gate (see CONTRIBUTING → Dependabot PRs): fix `main`, then `@dependabot rebase`
- [ ] Verify Upstash Redis credentials still work (`curl -H "Authorization: Bearer $WAITLIST_ADMIN_KEY" https://iris-eval.com/api/waitlist-count` answers a count, not 503) — the waitlist form is removed, and the addresses collected while it was open are still held there until their owners ask for deletion
- [ ] Verify no surface has acquired a price, a usage cap, or a compliance claim. There is no pricing, the open-source server is unlimited, and no certification is held — if any file says otherwise, that is the bug
- [ ] Search for new MCP directories and awesome lists to submit to
