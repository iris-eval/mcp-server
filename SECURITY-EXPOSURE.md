# Security Exposure — Per-Alert Threat-Model Record

This document records iris's per-surface threat-model assessment for every open Dependabot security advisory on `iris-eval/mcp-server`. The dashboard alert count is a count of *advisories that name a package iris depends on*; this file records, for each, **whether the vulnerable code is reachable in iris's actual runtime** and **what we decided to do about it**.

The substance/signal gap matters: a HIGH-severity advisory in a transitive package whose code never loads into iris's process is, materially, no risk to iris's users — but the GitHub Security tab will display it identically to a HIGH that *is* reachable. This file closes the gap by recording the analysis that justifies each decision.

## How each alert is assessed

1. **Load-graph reachability.** Does Node load the vulnerable package's code into iris's process at runtime? (Verified via `grep -rln "from ['\"]<package>" node_modules/<dep-chain>/dist/`.) If not, the advisory is on dead code.
2. **Code-path reachability.** If loaded, does any code iris calls reach the vulnerable function or method? (Verified via the package's source.)
3. **Untrusted-input reachability.** If reached, can attacker-controlled input flow into the vulnerable parameter? (Verified via iris's input-handling boundaries: MCP tool args, HTTP request bodies, citation URLs, etc.)
4. **Downstream guards.** If reachable, what additional controls limit exploitation? (Listed explicitly so they can be re-verified.)

## How decisions map to actions

- **Override** — pin a fixed version via `package.json` `overrides`. Defense in depth even when reachability analysis says safe. Used for HIGH severity by default.
- **Dismiss as `not_used`** — code path is not loaded into iris's process. Closes the alert with rationale linking to this file.
- **Dismiss as `tolerable_risk`** — code path is loaded but the vulnerable function is not called by iris's usage. Closes with rationale.
- **Track** — waiting on upstream fix; document the wait.
- **Patch** — requires an iris-side code change; ship in a release.

CI runs `scripts/security/check-exposure-coverage.mjs` on every PR. If a new ≥medium Dependabot alert appears without a row in this file, the PR fails — preventing silent drift.

---

## Currently open advisories

### [GHSA-fc5q-39xc-vjpf](https://github.com/advisories/GHSA-fc5q-39xc-vjpf) — picomatch: denial of service through single-branch repeated extglobs (CVE-2026-112366)

- **Severity:** high
- **Package:** `picomatch`
- **Vulnerable:** `≤ 4.0.7`, which is every release — **first patched:** none published at assessment (4.0.7, of 2026-08-24, is the newest). In the root, the one fix `npm audit` offers is to take `vitest` back to 3.1.4, two major releases down: a change of test runner, for a copy nothing that ships loads.
- **Load path:** read three ways, because no one of them shows all of it.
  - **The lockfiles**, by their whole graph (`npm ls` prints a shared package under the first package that needs it and hides the second). Three of the repository's seven lockfiles hold the library. Every copy is marked `dev: true`, and so is every package that reaches a copy by any path (dependencies, optional dependencies and peer dependencies, followed back from each copy to the root). `npm ls picomatch --omit=dev` is empty in all three. The other four lockfiles (`packages/sdk`, `packages/langchain`, `examples/otel-recipes/js`, `tests/real-clients/clients`) hold none.
    - Root: `picomatch@4.0.7` ← `vitest@5.0.5`, `vite@8.3.5`, `tinyglobby@0.2.17` and `fdir@6.5.0`. Two tools a person runs load it: the test runner, and the lint, whose TypeScript parser (`@typescript-eslint/typescript-estree@8.72.1`) needs `tinyglobby`.
    - `dashboard/`: `picomatch@4.0.7` ← `vite@8.3.5`, `vitest@5.0.5`, `tinyglobby@0.2.17`, `fdir@6.5.0`, `unplugin@2.3.11`, `@rollup/pluginutils@5.3.0`, `jest-util@30.3.0` and `jest-message-util@30.3.0`. The build, the tests, Storybook's build, and the lint through the same parser. The two Jest packages are there for type definitions (`@types/jest`).
    - `website/`: `picomatch@2.3.2` ← `micromatch@4.0.8` ← `fast-glob@3.3.1` ← `@next/eslint-plugin-next@16.4.3`; and `picomatch@4.0.4` ← `tinyglobby@0.2.15` and `fdir@6.5.0`, which `eslint-import-resolver-typescript@3.10.1` and the TypeScript parser (`typescript-estree@8.57.1`) need. All of it under `eslint-config-next@16.4.3`: the lint.
  - **Other packages' own files**, where no lockfile lists a copy and a scanner that reads lockfiles does not see one. Every installed package of those three trees, development ones included, was searched for the text of an error the library throws, which a bundler that renames what it inlines leaves as it is. Six packages carry a copy of their own. One is a production dependency: `next` (`next/dist/compiled/picomatch`, read in `next@16.4.6`, the release `website/package-lock.json` names). Five are development tools: `playwright`, `prettier` and `tsx` in the root, and `storybook` (which carries two) and `@storybook/addon-docs` in `dashboard/`. No other production package holds one. The root's 146 and the dashboard's 26 were searched at the versions their lockfiles name. Of the website's 188, 31 are prebuilt `sharp` and SWC binaries for other platforms and are not installed on the machine that searched: the three a Linux x64 host uses were fetched and read, and the other 28 were not. The packages of the other four lockfiles were not opened: two are the SDK packages, which declare peer dependencies only; one is an example; one installs the client programs a CI job tests against.
  - **What ships.** The npm packages hold none: the server's (`@iris-eval/mcp-server`), by the search above; `iris-eval`, which depends on it alone; and `@iris-eval/sdk` and `@iris-eval/langchain`, which declare peer dependencies only. Neither does the MCPB bundle: the one released as v0.21.0 was opened, and none of its 4,750 files, the dashboard's built bundle among them, names the library or carries its error text. The Docker image holds one that the server never loads. The base image's own npm carries it (`npm` → `node-gyp` → `tinyglobby` → `picomatch@4.0.4`, under `/usr/local/lib/node_modules/npm/`, as the SBOM of the image released as v0.21.0 lists it; the base image pinned since carries the same npm, 11.19.1), and nothing in the image runs npm: its command is `node dist/index.js` and its health check is a `node` one-liner. The website's server holds the copy inside Next.js.
- **Load-graph reachable:** In Iris's own process, never: not from an npm package, the bundle, the server in the Docker image, or the dashboard. In the website's server, inside Next.js. Everywhere else, in development tooling.
- **Code-path reachable:** The advisory is in how a glob *pattern* is compiled: a pattern in which one branch that holds a wildcard repeats, such as `+(*)` or `+(*a)`, becomes a regular expression that backtracks exponentially on a short string. So for each copy the question is where its patterns come from.
  - The test runner compiles its own defaults and the include and exclude lists of the six Vitest configurations (`vitest.config.ts`, `dashboard/vitest.config.ts` and the four under `tests/`). Its defaults hold extglobs of the zero-or-one kind (`?(c|m)`), with nothing that repeats; the repository's lists hold none.
  - The lint's TypeScript parser expands a pattern only when `parserOptions.project` holds a glob, and none of the three ESLint configurations sets one (the root uses `projectService`).
  - In the website's lint, the import resolver expands the `include` and `exclude` of `website/tsconfig.json`, its own `**/node_modules/**`, and the path of the folder the lint runs in when that path itself holds a glob character. The `2.3.2` copy is handed nothing: the plugin that brings it expands a pattern only for `settings.next.rootDir`, which is not set. ESLint's own `files` and `ignores` are matched by another library.
  - Vite, in the dashboard's build and under Storybook's, compiles its own defaults and its plugins': `dashboard/vite.config.ts` sets no pattern, and no tracked source file uses `import.meta.glob`.
  - Storybook reads its story list, `../src/**/*.stories.@(ts|tsx|mdx)`, with a copy of its own: an extglob of the other kind, one of three literal endings, matched once. Its development server also turns text typed into its file search into a pattern. That text comes from the person who ran `npm run storybook`, over a server that listens on 127.0.0.1 and checks a token. CI builds the stories and starts no such server.
  - `playwright`, `prettier`, `tsx` and Storybook's docs addon are given their patterns by this repository's configuration and tests, and by the command line of whoever runs them.
  - Next.js compiles patterns while it builds: its own tracing rules and defaults, and four settings the website does not use (`outputFileTracingIncludes`, `outputFileTracingExcludes`, a middleware's `unstable_allowDynamic`, and the image patterns). The website sets no `images.remotePatterns`, `images.localPatterns` or `assetPrefix`, so the one image pattern is the default Next.js itself supplies, `**`, compiled once at build into the image manifest. The deployed site's image route is Vercel's own service (asked with no parameters it answers `x-vercel-error: INVALID_IMAGE_OPTIMIZE_REQUEST`), so the bundled copy compiles nothing while the site serves. Under Next.js's own server (`next start`, or `next dev` on a developer's machine), the image route compiles that same `**` and matches a requested address against it.
- **Untrusted input reachable:** **Not as a pattern, which is what the fault needs.** Nothing a visitor's request, a trace, an agent's output or a tool argument carries becomes a pattern that any copy compiles. Each pattern is a tool's own default, is committed to this repository, or comes from the person running a development tool on their own machine: a command-line argument, text typed into Storybook's file search, the path of the folder the website's lint runs in. The repository's own code calls no glob library: outside the lockfiles and the files that record assessments like this one (this file, the changelog and the three `osv-scanner.toml`), no tracked file names `picomatch`, `micromatch`, `tinyglobby` or `fast-glob`. Iris does read globs of its own, with its own code. A caller's: the globs of an `action_policy` rule (through `deploy_rule`, sent inline with an evaluation, or through the dashboard's rules API), which `matchGlob` in `src/eval/action-policy.ts` matches: `*`, `?` and `**` only, no extglob, walked with one point to fall back to at each of its two levels, and no regular expression is built from one. And the operator's: `security.allowedOrigins` (`IRIS_ALLOWED_ORIGINS`), which `src/middleware/cors.ts` turns into a regular expression in which `*` is a run of characters that stops at `.`, `:` and `/`. It is set in the operator's environment or configuration file, never by a request.
- **Downstream guards:** A committed pattern reaches `main` through the CODEOWNERS-protected pull-request gate. A pull request's own CI run compiles that pull request's patterns before anyone has reviewed it, which gives its author nothing that a test file with a loop in it does not: a pattern that backtracked would show as a job that did not finish. Each of the 32 jobs of `ci.yml` sets its own timeout, and the jobs elsewhere that set none end at GitHub's default of six hours.
- **Decision:** **Track**, with the code path assessed as `tolerable_risk` until a fix exists: development tooling, and a bundled copy that compiles no pattern from outside. Two things end this row, and it stays until both have happened: the lockfiles take a fixed `picomatch`, by a Linux-regenerated bump when one is published; and Next.js ships a release that bundles one. (The copies inside development tools move with those tools' own releases.) The copy inside `next@16.4.6` is older than the library's releases of 2026-03-23 (it lacks the option those added), so the two advisories those releases closed, CVE-2026-33671 (a denial of service through extglob quantifiers) and CVE-2026-33672 (wrong matches through POSIX character classes), still describe that copy, as they do the copy inside `tsx` and one of Storybook's two. Each of them needs the pattern too, and the same reasoning covers it. They are named by CVE number on purpose: a pull request's dependency review lets through every GHSA id this file names, and no lockfile may take a copy that old. If the website ever sets `images.remotePatterns` or `images.localPatterns`, each pattern must be a literal in `next.config.ts` that repeats no branch. `osv-scanner.toml` in the root, `dashboard/` and `website/` records this advisory as assessed, with its reason, until 2027-02-17, so that OSV-Scanner and OpenSSF Scorecard read the same assessment and it is reviewed again by then.
- **Assessed:** 2026-11-17 against iris commit `70377aac` (the merge of #1056), the day the advisory began failing this gate on `main`.
- **Withdrawn 2026-11-18:** GitHub withdrew the advisory, and no patched release was ever named. OSV lists it as withdrawn and lists nothing against the three versions the lockfiles hold (4.0.7, 4.0.4 and 2.3.2); both were read on 2026-12-20. So the first of the two conditions above has nothing left to wait for, and the advisory's entries are gone from `osv-scanner.toml` in the root, `dashboard/` and `website/`. The second condition stands: the copy inside `next@16.5.1`, the release `website/package-lock.json` names now, still has both of the older faults (each tried against that copy on 2026-12-20), and the reasoning above covers it.

### [GHSA-3g3m-2fjr-6pw4](https://github.com/advisories/GHSA-3g3m-2fjr-6pw4) — glob: AbortSignal cancellation bypass allows post-timeout filesystem traversal (CVE-2026-118773)

- **Severity:** medium
- **Package:** `glob` (9.0.0 through 14.0.1; fixed in 14.0.2, a major release above the range the tooling declares)
- **Load path:** `dashboard/` only: `glob@13.0.6` ← `@joshwooding/vite-plugin-react-docgen-typescript@0.7.0` ← `@storybook/react-vite@10.6.3`, Storybook's Vite builder, a devDependency used to build component stories. `npm ls glob --omit=dev` is empty in the root, `dashboard/` and `website/`: nothing in the published npm package, the Docker image (`npm ci --omit=dev`), the dashboard's production bundle or the site loads it.
- **Load-graph reachable:** In a Storybook build only (`npm run storybook` / the story build). Never at runtime.
- **Code-path reachable:** The advisory is in glob's handling of an aborted `AbortSignal` during a timed-out walk. The docgen plugin walks this repository's own source tree with no timeout or signal; the vulnerable branch is never entered.
- **Untrusted input reachable:** No. The walk is over committed source files on the machine that runs Storybook; no user, trace or agent output reaches a glob call.
- **Downstream guards:** At worst a Storybook build continues a directory walk past a cancellation it was never given.
- **Decision:** **Track**, dev tooling behind commit access. Take glob 14 when the Storybook builder or the docgen plugin moves its range (14.0.2 is a major release), by a Linux-regenerated lockfile bump, and retire this row.
- **Assessed:** 2026-10-31 against iris commit `4acd9a53` (the merge of #938).
- **Closed 2026-11-03:** `dashboard/` takes glob 14.0.3 by an `overrides` entry, together with minimatch 11, after the docgen plugin's one call was checked against glob 14 and the Storybook build was compared before and after (the 2026-11-03 section below). This row is history.

### [GHSA-g3hv-75wg-m249](https://github.com/advisories/GHSA-g3hv-75wg-m249) — minimatch: potential denial of service via globparts amplification (CVE-2026-118764) — the website's ESLint 9 copy

- **Severity:** medium
- **Package:** `minimatch` (every release before 11.0.1; fixed in 11.0.1, a major release). Every 10.x copy, in the root, `dashboard/` and `website/`, was moved to 11.0.4 on 2026-11-03 (the dated section below). One copy remains.
- **Load path:** `website/` only: `minimatch@3.1.5` ← `eslint@9.39.4`, `@eslint/eslintrc@3.3.5` and `@eslint/config-array@0.21.2`, and the plugins `eslint-config-next@16.4.3` bundles: `eslint-plugin-import@2.32.0`, `eslint-plugin-jsx-a11y@6.10.2` and `eslint-plugin-react@7.37.5`. `npm ls minimatch --omit=dev` is empty in `website/`: nothing in the site's runtime loads it.
- **Load-graph reachable:** In the website's lint only (`npm run lint` in `website/`, locally and in CI). Never at runtime.
- **Code-path reachable:** The advisory is in the expansion of glob patterns. ESLint and the plugins hand minimatch the file, ignore and rule-option patterns of the website's own lint configuration, which are committed here.
- **Untrusted input reachable:** No. The patterns come from files behind commit access; no visitor, trace or agent output reaches a minimatch call.
- **Downstream guards:** A pathological pattern could at most slow a lint run over patterns this repository defines.
- **Decision:** **Track**, dev tooling behind commit access, for the same upstream reason as [#54](https://github.com/iris-eval/mcp-server/issues/54): the website stays on ESLint 9 because the plugins `eslint-config-next` bundles declare ESLint up to `^9`. Those plugins call minimatch 3's CommonJS export as a function (`require('minimatch')(path, pattern)`, or its `default` through Babel's interop). minimatch 11's CommonJS build exports named functions and no default, so an override would make those calls throw, not patch them. The website's `overrides` entry therefore reaches minimatch only under `@typescript-eslint/typescript-estree`, the one package there that asks for 10.x. `website/osv-scanner.toml` records this advisory as not applying, with this reason, until 2027-02-03, so OSV-Scanner and OpenSSF Scorecard read the same assessment and it is reviewed again by then. Retire this row, and that entry, when the website's lint plugins take a minimatch with the fix, which follows #54.
- **Assessed:** 2026-11-03 against iris commit `409f1134` (the merge of #955).

### [GHSA-vfj7-8cjw-p6xm](https://github.com/advisories/GHSA-vfj7-8cjw-p6xm) — braces stack-exhaustion denial of service through deeply nested patterns

- **Severity:** high
- **Package:** `braces`
- **Vulnerable:** `≤ 3.0.3` — **first patched:** none published at assessment. The installed version is 3.0.3.
- **Load path:** the website's lint tooling only: `eslint-config-next@16.3.6` → `@next/eslint-plugin-next` → `fast-glob` → `micromatch` → `braces`, marked `dev: true` in `website/package-lock.json`. Neither the server's lockfile nor the dashboard's contains `braces`. `npm audit`'s only offered fix is a semver-major move of `eslint-config-next` to 14.2.35, a downgrade of the website's lint configuration.
- **Load-graph reachable:** Not from iris's server process or the dashboard. In the website, only when ESLint resolves its file globs (`npm run lint`, and the lint step `next build` runs).
- **Code-path reachable:** `braces` expands the glob patterns ESLint and `fast-glob` are given: the checked-in `eslint.config.*` file patterns. No website route, page or API handler calls it; the playground's evaluation library does not import it.
- **Untrusted input reachable:** **No.** A deeply nested pattern would have to be written into a checked-in lint configuration or a CI workflow, which takes commit access through the CODEOWNERS-protected pull-request gate. Visitors to iris-eval.com send text to the playground's evaluation, which never reaches a glob.
- **Downstream guards:** the PR review gate on `main`; CI job timeouts, so a pathological expansion would show as a failed lint job rather than as anything a user sees.
- **Decision:** **Track**, with the code path assessed as `tolerable_risk` until then: dev tooling behind commit access. Take the patched `braces` (or an `eslint-config-next` that no longer reaches it) by a Linux-regenerated lockfile bump when one is published, and retire this row.
- **Assessed:** 2026-10-02 against iris commit `8488a9fe` (PR #792), the day the advisory appeared and began failing this gate on every branch.
- **Withdrawn 2026-10-23:** GitHub withdrew the advisory, and no patched release was ever named. The row stays as the record of what was assessed.

### [GHSA-86w9-cpqp-85rv](https://github.com/advisories/GHSA-86w9-cpqp-85rv) — node-forge RSA PKCS#1 v1.5 signature verification accepts extra nested DigestAlgorithm elements

- **Severity:** high
- **Package:** `node-forge` (every release through 1.4.0; no fixed version is published)
- **Load path:** `node-forge@1.4.0` ← `@anthropic-ai/mcpb@2.1.2`, an exact devDependency: the reference MCPB tooling CI and the release use to unpack, validate and launch `iris-eval.mcpb`. It is not in the published npm package (`files` lists `dist`, `LICENSE`, `README.md` and `server.json`), not in the Docker image (`npm ci --omit=dev`), and not in the bundle, which is built from the published tarball.
- **Load-graph reachable:** In CI only. `mcpb unpack` (`.github/workflows/ci.yml`) imports the tooling's `dist/node/sign.js`, which imports `node-forge`. Nothing iris ships loads it.
- **Code-path reachable:** No. The advisory is in signature VERIFICATION. In the tooling that is `verifyMcpbFile`, reached by `mcpb verify`, which iris does not run, and by `mcpb info`, which CI and the release run on the bundle the same workflow built. `verifyMcpbFile` looks for a signature block first and returns before it calls `node-forge` when there is none; the bundle carries none, and the step prints `WARNING: Not signed`. `mcpb unpack` takes one function from that module, `extractSignatureBlock`, which searches the file's bytes for a signature block and calls nothing in `node-forge`. The two test hosts import the library for `getMcpConfigForManifest` only.
- **Untrusted input reachable:** No. The only bundle handed to the tooling is the one the same job built from this repository, and it carries no MCPB signature: a release is verified by its GitHub artifact attestation and by `scripts/mcpb/verify.mjs`, which compares the bundle with the npm tarball byte for byte.
- **Downstream guards:** A forged MCPB signature could at most make `mcpb verify` or `mcpb info` report a bundle as signed. No step in CI or the release reads that answer.
- **Decision:** **Track** — waiting on an upstream fix — and dismiss as `tolerable_risk` meanwhile. When `node-forge` publishes a fixed version, pin it with an `overrides` entry, as was done for `tmp` when this tooling was locked.
- **Assessed:** 2026-10-01 against iris commit `78a0781`.
- **Closed 2026-10-31:** `node-forge` 1.4.1 and 1.4.2 were published on 2026-10-30 alongside eleven advisories for versions through 1.4.0; the lockfile was regenerated on Linux to 1.4.2 (`@anthropic-ai/mcpb`'s own range `^1.3.2` reaches it, so no `overrides` entry was needed). GitHub's advisory database lists no advisory covering 1.4.2 (read 2026-10-31, every page of the `securityVulnerabilities` query). This row is history.
- **Withdrawn 2026-12-01:** GitHub withdrew this advisory as a duplicate of the one for CVE-2026-85393, published the same day for the same releases and fixed in 1.4.1. The lockfile holds 1.4.4.

### [GHSA-mrhx-c7xc-m3w5](https://github.com/advisories/GHSA-mrhx-c7xc-m3w5) — Zod can exhaust memory while validating oversized constrained collections (the copy inside the MCPB tooling)

- **Severity:** high
- **Package:** `zod` 3.25.76, the copy nested under `@anthropic-ai/mcpb@2.1.2`. Every release before 4.6.6 is affected and the 3.x line has no fixed release. The `zod` iris itself loads is 4.6.7 from 2026-10-25 (the dated section below).
- **Load path:** `node_modules/@anthropic-ai/mcpb/node_modules/zod` ← `@anthropic-ai/mcpb@2.1.2`, the exact devDependency recorded under GHSA-86w9-cpqp-85rv above, which declares `zod` `^3.25.67`. Not in the published npm package, the Docker image or the bundle.
- **Load-graph reachable:** In CI and the release only, where the tooling checks `iris-eval.mcpb`'s `manifest.json` against the MCPB schema (`dist/schemas/*.js`).
- **Code-path reachable:** Yes, in that check: the advisory is in how an array schema with no length limit collects one issue per failing element.
- **Untrusted input reachable:** No. The only manifest the tooling reads is the one the same job built from this repository, and its arrays hold a few dozen entries at most.
- **Downstream guards:** CI job timeouts: a pathological manifest would show as a failed job, never as anything a user runs.
- **Decision:** **Track**, and dismiss as `tolerable_risk` meanwhile: dev tooling reading our own file. An `overrides` entry cannot move the tooling to zod 4, because its own range is `^3.25.67`; this row retires with an `@anthropic-ai/mcpb` release on zod 4 or a patched 3.x.
- **Assessed:** 2026-10-25 against iris commit `e42e7548`.
- **Closed 2026-11-03:** the root's `overrides` now sets `zod` to `$zod`, the root's own declared range (`^4.6.7`), for every package that asks for it, so the tooling shares iris's zod 4.6.7 and the nested 3.25.76 is gone. The decision above assumed the tooling would not run on zod 4; run, it does. Its schemas use only calls zod 4 keeps (two-argument `z.record`, `.passthrough()`, `.url()`, `.email()`, `safeParse` and `error.issues`), and CI's MCPB sequence gave the same results on both: `mcpb unpack`, `validate` and `info` of the bundle, `scripts/mcpb/verify.mjs`, the bundle suite (8 tests) and `tests/mcpb-manifest.test.ts` (12). A manifest with three wrong types is still refused on all three, with zod 4's wording ("Invalid input: expected string, received number"). The bundle's files are identical apart from the `package.json` line that adds the override. This row is history.

### [GHSA-v39h-62p7-jpjc](https://github.com/advisories/GHSA-v39h-62p7-jpjc) — fast-uri host confusion via percent-encoded authority delimiters

- **Severity:** HIGH
- **Package:** `fast-uri`
- **Vulnerable:** ≤ 3.1.1 — **first patched:** 3.1.2
- **Load path:** `fast-uri` ← `ajv@8.18.0`, which is now BOTH a direct dependency of iris (declared at the SDK’s own `^8.17.1` so npm dedupes to one copy) and a transitive of `@modelcontextprotocol/sdk`.
- **Load-graph reachable:** Yes — ajv is imported by the SDK for protocol-message validation.
- **Code-path reachable:** ajv invokes fast-uri only for `format: "uri"` JSON-Schema validation. The MCP protocol uses URI fields; iris's tool argument schemas may include URI-formatted fields.
- **Untrusted input reachable:** Indirect — MCP tool args reach ajv, which reaches fast-uri.
- **Downstream guards:** iris’s own ajv instance (`src/eval/schema-validator.ts`, v0.11.0+) sets `validateFormats: false` and does not depend on `ajv-formats`, so `format: "uri"` in a caller-supplied tool schema is an annotation and never reaches fast-uri from the tool-argument path. Separately, iris's only outbound URL handling is the citation-verify resolver (`src/eval/citation-verify/resolve.ts`, v0.4.0+), which does its own scheme allowlist (http/https only), private-IP block, cloud-metadata host block, and DNS pre-resolve check before fetching. fast-uri's correctness is **not** on iris's security-critical URL acceptance path — a successfully-bypassed fast-uri parse cannot smuggle a request past the resolver's independent checks.
- **Decision:** **Override** — `package.json` `overrides.fast-uri = "^3.1.2"` forces the patched version. Defense in depth even though reachability analysis indicates the vulnerability is not iris-exploitable.
- **Assessed:** 2026-05-08 against iris commit `47a3de2`.

### [GHSA-q3j6-qgpj-74h6](https://github.com/advisories/GHSA-q3j6-qgpj-74h6) — fast-uri path traversal via percent-encoded dot segments

- **Severity:** HIGH
- **Package:** `fast-uri`
- **Vulnerable:** ≤ 3.1.0 — **first patched:** 3.1.1 (covered by the same override at ≥ 3.1.2)
- **Load path / reachability / guards:** Identical to GHSA-v39h-62p7-jpjc above.
- **Decision:** **Override** — same fast-uri pin covers both alerts.
- **Assessed:** 2026-05-08 against iris commit `47a3de2`.

### [GHSA-9vqf-7f2p-gf9v](https://github.com/advisories/GHSA-9vqf-7f2p-gf9v) — Hono bodyLimit() bypass for chunked / unknown-length requests

- **Severity:** medium
- **Package:** `hono`
- **Load path:** `hono` ← `@modelcontextprotocol/sdk@1.29.0` (declared as a runtime dep)
- **Load-graph reachable:** **No.** `grep -rln "from ['\"]hono" node_modules/@modelcontextprotocol/sdk/dist/esm/` returns exactly one match: `dist/esm/examples/server/honoWebStandardStreamableHttp.js`. That is an EXAMPLE file shipped with the SDK to demonstrate using Hono as an alternative server framework. iris imports `@modelcontextprotocol/sdk/server/mcp.js` and `@modelcontextprotocol/sdk/server/streamableHttp.js`; neither imports anything from `examples/`. Hono is in `node_modules/` because npm installs the declared dep tree, but Node's ESM resolver never loads any `hono` module into iris's process.
- **Code-path reachable:** N/A — package not loaded.
- **iris's actual HTTP transport:** Express (see `src/transport/http.ts`), with helmet for security headers, the SDK's `StreamableHTTPServerTransport.handleRequest()` invoked from Express handlers.
- **Decision:** **Dismiss as `not_used`** with rationale linking to this file.
- **Assessed:** 2026-05-08 against iris commit `47a3de2`.

### [GHSA-69xw-7hcm-h432](https://github.com/advisories/GHSA-69xw-7hcm-h432) — hono/jsx unvalidated JSX tag names allow HTML injection

- **Severity:** medium
- **Package:** `hono`
- **Load-graph reachable:** No (same evidence as GHSA-9vqf-7f2p-gf9v).
- **Decision:** **Dismiss as `not_used`** — hono is not loaded; hono/jsx specifically is for SSR via Hono, which iris doesn't use.
- **Assessed:** 2026-05-08 against iris commit `47a3de2`.

### [GHSA-p77w-8qqv-26rm](https://github.com/advisories/GHSA-p77w-8qqv-26rm) — Hono Cache Middleware ignores Vary: Authorization / Vary: Cookie

- **Severity:** medium
- **Package:** `hono`
- **Load-graph reachable:** No (same evidence).
- **Decision:** **Dismiss as `not_used`** — iris's caching is in `runtime-cache` / SQLite, not Hono middleware. The Hono Cache Middleware code is in dead-code paths.
- **Assessed:** 2026-05-08 against iris commit `47a3de2`.

### [GHSA-qp7p-654g-cw7p](https://github.com/advisories/GHSA-qp7p-654g-cw7p) — Hono CSS Declaration Injection via Style Object Values in JSX SSR

- **Severity:** medium
- **Package:** `hono`
- **Load-graph reachable:** No (same evidence). iris's website + dashboard use React/Next.js, not Hono JSX.
- **Decision:** **Dismiss as `not_used`**.
- **Assessed:** 2026-05-08 against iris commit `47a3de2`.

### [GHSA-hm8q-7f3q-5f36](https://github.com/advisories/GHSA-hm8q-7f3q-5f36) — Hono improper validation of NumericDate claims (exp / nbf / iat) in JWT verify()

- **Severity:** low
- **Package:** `hono`
- **Load-graph reachable:** No (same evidence). iris's auth middleware is in `src/middleware/auth.ts`, independent of Hono's JWT helper.
- **Decision:** **Dismiss as `not_used`**.
- **Assessed:** 2026-05-08 against iris commit `47a3de2`.

### [GHSA-v2v4-37r5-5v8g](https://github.com/advisories/GHSA-v2v4-37r5-5v8g) — ip-address XSS in Address6 HTML-emitting methods

- **Severity:** medium
- **Package:** `ip-address`
- **Load path:** `ip-address` ← `express-rate-limit@8.5.0`
- **Load-graph reachable:** Yes — express-rate-limit imports ip-address for its IPv6 parsing.
- **Code-path reachable:** express-rate-limit's call surface into ip-address is parse + `isInSubnet` / `isCorrect`. The vulnerability is in `Address6`'s HTML-emitting methods (`toRFC5952String`, `toV4InV6`'s HTML form, etc.) — these are not on express-rate-limit's call graph.
- **Untrusted input reachable:** N/A — vulnerable methods not invoked.
- **Downstream guards:** The rate-limiter only stores the parsed address as a key; it never renders it as HTML.
- **Decision:** **Dismiss as `tolerable_risk`** with rationale linking here.
- **Assessed:** 2026-05-08 against iris commit `47a3de2`.

### [GHSA-jxxr-4gwj-5jf2](https://github.com/advisories/GHSA-jxxr-4gwj-5jf2) — brace-expansion DoS via large numeric range defeats documented `max` protection

- **Severity:** moderate (CVSS 6.5, CWE-400)
- **Package:** `brace-expansion`
- **Vulnerable:** `5.0.0 ≤ x < 5.0.6` — **first patched:** 5.0.6
- **Load path:** Transitive through `minimatch` / `glob`, pulled in by dev tooling (vitest file resolution, eslint glob handling, npm internal patterns). No runtime production code-path includes `brace-expansion`.
- **Load-graph reachable:** Yes — installed in `node_modules/` to support dev tooling.
- **Code-path reachable:** Vulnerable function (`expand`'s numeric-range branch with attacker-controlled patterns like `{1..1000000}`) is **not** invoked by iris's runtime. iris does not accept user-supplied glob or brace patterns through any MCP tool, HTTP handler, or rule input. The only callers are: vitest's test-file resolution (patterns are checked-in test paths from `vitest.config.ts`), eslint's `lintFilePatterns` (checked-in source globs), and npm's own internal package matching (config-controlled).
- **Untrusted input reachable:** **No.** The attacker model that could trigger the resource-exhaustion path requires write access to either `package.json`, `vitest.config.ts`, or a CI workflow file — all of which require commit access through the PR review gate. An attacker at that privilege level has more direct attack vectors than triggering a DoS via brace expansion.
- **Downstream guards:** PR review gate on CODEOWNERS-protected `main`. CI workflows time out at 10–20 minutes per job; a pathological brace expansion would manifest as a hung-job timeout, not a service degradation visible to iris users.
- **Decision:** **Dismiss as `tolerable_risk`** — the vulnerable code path is dev-tooling-only and gated behind commit-level access. GitHub Dependabot already auto-dismissed the surfaced alerts (Dependabot alerts #58, #59, #60 on 2026-05-18) on the same reasoning. This row makes the analysis explicit so the CI gate can re-verify the documented decision.
- **Assessed:** 2026-05-21 against iris commit `77f30cd` (PR #173).

### [GHSA-xrhx-7g5j-rcj5](https://github.com/advisories/GHSA-xrhx-7g5j-rcj5) — Hono IP Restriction bypasses static deny rules for non-canonical IPv6

- **Severity:** medium
- **Package:** `hono`
- **Vulnerable:** 4.12.18 installed — fixed in the 4.12.x line picked up by Dependabot #188 (→ 4.12.23)
- **Load path:** `hono` ← `@modelcontextprotocol/sdk@1.29.0` (declared runtime dep)
- **Load-graph reachable:** **No.** Same evidence as GHSA-9vqf-7f2p-gf9v above, re-verified 2026-06-09: `grep -rln "from ['\"]hono" node_modules/@modelcontextprotocol/sdk/dist/esm/` matches only `examples/server/honoWebStandardStreamableHttp.js` — an SDK example never imported by iris's entry points. iris's HTTP transport is Express.
- **Code-path reachable:** N/A — package not loaded. Additionally, iris's source contains zero uses of Hono's `ipRestriction` middleware (grep of `src/`); iris's network restriction is host binding (`127.0.0.1` default) + bearer-token auth, not Hono IP rules.
- **Decision:** **Patch** — Dependabot #188 (hono 4.12.23) queued in the 2026-06-09 drain. Reachability analysis shows not-loaded regardless; the alert would qualify for `not_used` dismissal if the patch lagged.
- **Assessed:** 2026-06-09 against iris commit `1d14cfc`.

### [GHSA-3hrh-pfw6-9m5x](https://github.com/advisories/GHSA-3hrh-pfw6-9m5x) — Hono cookie helper does not sanitize sameSite / priority, allowing Set-Cookie injection

- **Severity:** medium
- **Package:** `hono`
- **Vulnerable:** 4.12.18 installed — fixed via Dependabot #188 (→ 4.12.23)
- **Load-graph reachable:** **No** (same evidence as GHSA-xrhx-7g5j-rcj5). iris's source has zero uses of Hono's cookie helpers (`setCookie`/`getCookie`/`deleteCookie`); dashboard API auth is a bearer token in the `Authorization` header, and the one cookie iris sets — the `iris_session` HttpOnly, SameSite=Lax browser session cookie in `src/dashboard/session-auth.ts` — is written as a raw `Set-Cookie` header by Express, never through Hono. *(Corrected 2026-09-07: this line said no cookies are set anywhere; that stopped being true when the dashboard sign-in shipped in v0.6.0.)*
- **Decision:** **Patch** — Dependabot #188; `not_used` analysis on record as above.
- **Assessed:** 2026-06-09 against iris commit `1d14cfc`.

### [GHSA-f577-qrjj-4474](https://github.com/advisories/GHSA-f577-qrjj-4474) — Hono JWT middleware accepts any Authorization scheme, not only Bearer

- **Severity:** medium
- **Package:** `hono`
- **Vulnerable:** 4.12.18 installed — fixed via Dependabot #188 (→ 4.12.23)
- **Load-graph reachable:** **No** (same evidence). iris does not use Hono's JWT middleware anywhere; authentication is iris's own `src/middleware/auth.ts` (padded `timingSafeEqual` compare), which validates the scheme explicitly.
- **Decision:** **Patch** — Dependabot #188; `not_used` analysis on record as above.
- **Assessed:** 2026-06-09 against iris commit `1d14cfc`.

### [GHSA-2gcr-mfcq-wcc3](https://github.com/advisories/GHSA-2gcr-mfcq-wcc3) — Hono app.mount() strips mount prefix using undecoded path

- **Severity:** medium
- **Package:** `hono`
- **Vulnerable:** 4.12.18 installed — fixed via Dependabot #188 (→ 4.12.23)
- **Load-graph reachable:** **No** (same evidence). iris's source contains zero `.mount(` call sites; routing is Express routers.
- **Decision:** **Patch** — Dependabot #188; `not_used` analysis on record as above.
- **Assessed:** 2026-06-09 against iris commit `1d14cfc`.

### [GHSA-q8mj-m7cp-5q26](https://github.com/advisories/GHSA-q8mj-m7cp-5q26) — qs.stringify remotely triggerable DoS (TypeError on null/undefined entries in comma-format arrays with encodeValuesOnly)

- **Severity:** moderate
- **Package:** `qs`
- **Vulnerable:** `qs@6.15.0` installed — **first patched:** 6.15.2 (Dependabot #177)
- **Load path:** `qs` ← `body-parser@2.2.2` ← `express@5.2.1` (iris's actual HTTP transport)
- **Load-graph reachable:** **Yes** — `express/lib/utils.js` and `body-parser/lib/types/urlencoded.js` both require `qs`.
- **Code-path reachable:** **No.** The vulnerable function is `qs.stringify` with the non-default option combination `arrayFormat: 'comma'` + `encodeValuesOnly: true`. Express and body-parser call only `qs.parse` (query-string and urlencoded-body parsing); verified 2026-06-09 — zero `.stringify(` call sites in either package's lib. iris's own code never imports qs directly.
- **Untrusted input reachable:** N/A — vulnerable function not invoked. Attacker-controlled query strings and bodies flow into `qs.parse`, which this advisory does not cover.
- **Downstream guards:** Express body-size limits + iris rate limiting bound parse-side resource use independently.
- **Decision:** **Patch** — Dependabot #177 (qs 6.15.2) queued in the 2026-06-09 drain; `tolerable_risk` analysis on record had the patch lagged.
- **Assessed:** 2026-06-09 against iris commit `1d14cfc`.

### 2026-08-06 — four HIGH advisories remediated by override; remaining hono-family advisories triaged

**Why this batch exists.** `npm audit --audit-level=high` is a step in the `lint-and-typecheck` CI job. Four HIGH advisories had accumulated at root (`brace-expansion`, `fast-uri`, `ip-address`, `postcss`), so that step exited non-zero on **every** pull request — including every Dependabot PR proposing the individual fixes. No single-package PR could turn the job green, because three other HIGHs would still be present. CI was deadlocked by the very advisories it was blocking the fixes for. This batch resolves all four at once via `overrides`, restoring a green gate.

**Remediated (no longer reported by `npm audit`):**

| Advisory(ies) | Package | Was → Now | Decision |
|---|---|---|---|
| [GHSA-3jxr-9vmj-r5cp](https://github.com/advisories/GHSA-3jxr-9vmj-r5cp), [GHSA-mh99-v99m-4gvg](https://github.com/advisories/GHSA-mh99-v99m-4gvg), [GHSA-rgw5-rvv9-x895](https://github.com/advisories/GHSA-rgw5-rvv9-x895), [GHSA-jxxr-4gwj-5jf2](https://github.com/advisories/GHSA-jxxr-4gwj-5jf2) | `brace-expansion` | 5.0.5 → 5.0.9 | **Override** `^5.0.7` |
| [GHSA-4c8g-83qw-93j6](https://github.com/advisories/GHSA-4c8g-83qw-93j6), [GHSA-7p8r-x3mc-p8w7](https://github.com/advisories/GHSA-7p8r-x3mc-p8w7), [GHSA-v2hh-gcrm-f6hx](https://github.com/advisories/GHSA-v2hh-gcrm-f6hx) | `fast-uri` | 3.1.2 → 3.1.5 | **Override** `^3.1.5` (raised from `^3.1.2`) |
| [GHSA-mwp4-54f8-5fhr](https://github.com/advisories/GHSA-mwp4-54f8-5fhr), [GHSA-4xrf-jv44-h6hh](https://github.com/advisories/GHSA-4xrf-jv44-h6hh), [GHSA-22jq-vg5j-6vgg](https://github.com/advisories/GHSA-22jq-vg5j-6vgg) | `ip-address` | 10.2.0 → 10.4.0 | **Override** `^10.4.0` |
| [GHSA-r28c-9q8g-f849](https://github.com/advisories/GHSA-r28c-9q8g-f849), [GHSA-fxqj-rqcc-2cmp](https://github.com/advisories/GHSA-fxqj-rqcc-2cmp) | `postcss` | 8.5.15 → 8.5.26 | **Override** `^8.5.25` |

All four are transitive-only (`brace-expansion` via dev-tooling globs, `fast-uri` ← ajv ← MCP SDK, `ip-address` ← express-rate-limit, `postcss` ← vite ← vitest), so `overrides` is the correct lever — there is no direct dependency to bump. The prior per-advisory reachability analyses above remain accurate; these are now moot in practice because the fixed versions are installed.

**Lockfile provenance:** `package-lock.json` was regenerated under **Linux (WSL)** with `npm install --package-lock-only`, not on Windows. A Windows regeneration prunes the Linux-only `@emnapi/core` / `@emnapi/runtime` top-level entries that rolldown needs, producing a lockfile that fails `npm ci` on CI — the Session-28 incident recorded in `reference_rolldown_lockfile_trap`. Verified after regen: all three `@emnapi` entries present, zero package entries removed, integrity hashes balanced.

**Load-graph correction (supersedes the "hono is never loaded" claim in the rows above).** `@modelcontextprotocol/sdk@1.29.0` rearchitected `StreamableHTTPServerTransport` into a thin wrapper over a Web-Standard transport. `dist/esm/server/streamableHttp.js:9` now **statically imports** `getRequestListener` from `@hono/node-server`, and iris's HTTP transport (`src/transport/http.ts:4`) imports that module — so on the **HTTP transport**, `@hono/node-server` IS loaded into iris's process. (On the default **stdio** transport it is not.) What iris uses from it is exactly one function, `getRequestListener`, a Node↔Web request/response bridge. Verified 2026-08-06: that code path pulls no `hono` core module, and `serveStatic` has zero call sites in `src/`.

#### [GHSA-frvp-7c67-39w9](https://github.com/advisories/GHSA-frvp-7c67-39w9) — @hono/node-server serveStatic path traversal on Windows via encoded backslash (`%5C`)

- **Severity:** moderate — **Package:** `@hono/node-server` (2.1.8 installed — the MCP SDK's 1.30.0 bump carried it to 2.1.0, past the advisory's 2.0.5 fix; the root `overrides` entry raised it to 2.1.5 on 2026-10-30 for GHSA-rmxm-3fg6-px4f below, and to 2.1.8 on 2026-11-12 for the two advisories in that date's batch; `npm audit` no longer reports this advisory for this tree. The row stays as the record of the assessment made while it was open; the installed version above is checked against `package-lock.json` by `scripts/security/check-exposure-coverage.mjs`)
- **Load-graph reachable:** **Yes on HTTP transport** (see correction above); no on stdio.
- **Code-path reachable:** **No.** The vulnerability is in `serveStatic`; iris calls only `getRequestListener`. iris serves no static files through this package — dashboard assets go through Express `express.static`.
- **Decision:** **Resolved 2026-09-05 by the SDK upgrade** (while open: dismiss as `tolerable_risk`) — loaded, but the vulnerable static-file handler is off iris's call graph. Cannot be overridden locally without forcing a major version on the SDK's bridge; tracks the SDK upgrade.
- **Assessed:** 2026-08-06; re-verified against the lockfile 2026-09-05 (the record had said 1.19.13 for a month after the upgrade).

#### [GHSA-rmxm-3fg6-px4f](https://github.com/advisories/GHSA-rmxm-3fg6-px4f) — @hono/node-server `serveStatic` decodes the request path a second time (middleware bypass on static paths)

- **Severity:** moderate — **Package:** `@hono/node-server` (2.1.8 installed — vulnerable range >= 1.19.10, < 2.1.3; fixed in 2.1.3; published 2026-10-28). The tree had 2.1.0 through `@modelcontextprotocol/sdk@1.32.1` (`^1.19.9 || ^2.0.5`); on 2026-10-30 the root `overrides` entry became `^2.1.5` and the lockfile resolved 2.1.5 (regenerated on Linux, node 24; the one lockfile change), and on 2026-11-12 they moved to `^2.1.8` and 2.1.8 (that date's batch below).
- **Load-graph reachable:** **Yes on HTTP transport**, no on stdio — the same path as GHSA-frvp-7c67-39w9 above (`getRequestListener` only).
- **Code-path reachable:** **No.** The defect is in `serveStatic`, which has zero call sites in `src/` (re-verified 2026-10-30). iris serves no static files through this package.
- **Decision:** **Patched 2026-10-30** (override to 2.1.5; while open it was `tolerable_risk` for the reason above). The Advisory inventory failed on main on 2026-10-29 and 2026-10-30 because this row did not yet exist; this row and the bump are the fix.
- **Assessed:** 2026-10-30.

#### [GHSA-8j4g-w8fx-2239](https://github.com/advisories/GHSA-8j4g-w8fx-2239), [GHSA-hvrm-45r6-mjfj](https://github.com/advisories/GHSA-hvrm-45r6-mjfj), [GHSA-w62v-xxxg-mg59](https://github.com/advisories/GHSA-w62v-xxxg-mg59), [GHSA-xgm2-5f3f-mvvc](https://github.com/advisories/GHSA-xgm2-5f3f-mvvc) — hono core (CORS-middleware ReDoS, hono/jsx cross-request context leak, `cx()` JSX XSS, API-Gateway v1 adapter header de-dup)

- **Severity:** moderate (all four) — **Package:** `hono` (transitive, under `@hono/node-server`)
- **Load-graph reachable:** hono **core** is imported only by `@hono/node-server`'s `serve-static` and `vercel` adapters, neither of which iris loads; `getRequestListener` does not pull hono core. That was the load graph when these four were assessed. At 2.1.8 the package loads one `hono` file, described in the batch of 2026-11-12 below, and none of these four is in it.
- **Code-path reachable:** **No.** Every affected surface is a submodule iris never invokes: CORS middleware (iris uses its own `src/middleware/cors.ts` on Express), `hono/jsx` SSR, the `cx()` utility, and the AWS API-Gateway adapter.
- **Decision:** **Dismiss as `not_used`** — vulnerable submodules unreachable.
- **Assessed:** 2026-08-06.

### [GHSA-qwww-vcr4-c8h2](https://github.com/advisories/GHSA-qwww-vcr4-c8h2) — React Router RSC-mode CSRF bypass (action executes before the 400)

- **Severity:** high (GitHub label) — **CVSS: 0** — **Package:** `react-router` — **Manifest:** `dashboard/package-lock.json`
- **Installed:** 7.18.2 (via `react-router-dom@^7.18.2`) — **first patched:** `react-router` **8.3.0**
- **Load-graph reachable:** Yes — the dashboard UI is built on React Router.
- **Code-path reachable:** **No.** The advisory states its scope explicitly: *"This only affects your application if you are using the unstable RSC APIs."* It is a follow-up to CVE-2026-22030 covering React Server Component request flows. The dashboard is a purely client-side SPA: `dashboard/src/App.tsx` mounts `BrowserRouter` and the app uses only `Routes`, `Route`, `Link`, `NavLink`, `useNavigate`, `useParams`, `useSearchParams`, `useLocation`. Verified 2026-08-07 — grep across `dashboard/src`, `dashboard/package.json` and the Vite config for `unstable_`, `RSC`, `routeRSCServerRequest`, `createCallServer`, `matchRSCServerRequest`, `@vitejs/plugin-rsc` and `react-server` returns **zero** matches. There is no server-rendered route, and therefore no RSC action to execute early.
- **Untrusted-input reachable:** N/A — the vulnerable code path does not exist in this build.
- **Why not simply patched:** **`react-router-dom` has no 8.x release** (latest is 7.18.2). React Router merged its packages in v7+, so reaching `react-router@8.3.0` means dropping `react-router-dom` and rewriting every import across ~20 dashboard files onto `react-router` v8 — a breaking framework migration. Taking that risk to close a CVSS-0 advisory whose own text says it does not apply would be a bad trade: the migration could break dashboard routing, while the advisory cannot affect it.
- **Decision:** **Dismiss as `not_used`.** Re-open if the dashboard ever adopts RSC routing, or fold the upgrade into a deliberate React Router v8 migration on its own schedule (with its own testing), not into a security drain.
- **Assessed:** 2026-08-07 against iris commit `514297b`.

---

### 2026-09-03 — ten advisories patched by lockfile bump (Linux-regenerated)

**Why this batch exists.** Main had not moved since 2026-08-13. In the three weeks between, the advisory database gained ten entries at ≥moderate against packages already in our lockfiles, and `check-exposure-coverage.mjs` fired on the first pull request to run CI afterwards (#391, a website fix that touched no dependency). That is the gate working as designed: it is deadlock-free, both exits live inside a pull request, and every one of the ten had an upstream fix, so the dependency PR took the bump exit for all of them rather than documenting them as open.

**Remediated (no longer reported by `npm audit`):**

| Advisory(ies) | Package | Was → Now | Load path | Decision |
|---|---|---|---|---|
| [GHSA-5jgf-p345-68v8](https://github.com/advisories/GHSA-5jgf-p345-68v8), [GHSA-f65p-4m7j-42xc](https://github.com/advisories/GHSA-f65p-4m7j-42xc), [GHSA-fph4-wmhf-6fwf](https://github.com/advisories/GHSA-fph4-wmhf-6fwf), [GHSA-jqff-g426-hqxp](https://github.com/advisories/GHSA-jqff-g426-hqxp) (HIGH — host confusion via skipped IDN canonicalization / percent-encoded scheme normalization; SSRF via malformed IPv6 normalization / repeated hostname percent-decoding) | `fast-uri` | 3.1.5 → 3.1.7 | root ← `ajv@8.18.0` ← `@modelcontextprotocol/sdk@1.30.0` — runtime; same reachability as the 2026-05-08 fast-uri rows above (ajv `format: "uri"` validation only; iris's own outbound URL handling has its own scheme allowlist and SSRF guard) | **Patch** — lockfile bump; the existing `overrides.fast-uri = "^3.1.2"` pin admits 3.1.7 |
| [GHSA-2v37-7h3g-55p8](https://github.com/advisories/GHSA-2v37-7h3g-55p8) (HIGH — custom generators can loop indefinitely when size is zero) | `nanoid` | 3.3.17 → 3.3.18 | root ← `postcss` ← `vite` ← `vitest`; website / dashboard / the since-retired installer package ← `postcss` — dev tooling only, never in the shipped package's runtime graph | **Patch** — lockfile bump |
| [GHSA-c83g-rgw3-j3cx](https://github.com/advisories/GHSA-c83g-rgw3-j3cx), [GHSA-73wf-gq98-2v4g](https://github.com/advisories/GHSA-73wf-gq98-2v4g) (HIGH — unbounded cache growth via distinct query results; crash / prototype write via untrusted `browserslist-stats.json`) | `browserslist` | 4.28.4 → 4.28.8 | website, dashboard ← `@babel/helper-compilation-targets` — build-time only; no untrusted stats file exists in either tree | **Patch** — lockfile bump |
| [GHSA-x5fp-wj9c-mxmx](https://github.com/advisories/GHSA-x5fp-wj9c-mxmx), [GHSA-4mjr-xmp4-gh2g](https://github.com/advisories/GHSA-4mjr-xmp4-gh2g) (moderate — array-limit bypass via bracket-key comma parsing; DoS via attacker-controlled `isBuffer`) | `qs` | 6.15.2 → 6.16.0 | root ← `express@5.2.1` (+ `body-parser`) — runtime on the dashboard HTTP server; query strings are untrusted input | **Patch** — lockfile bump |
| [GHSA-p498-v437-472g](https://github.com/advisories/GHSA-p498-v437-472g) (moderate — recursive copy follows symlinked files outside the source tree) | `@humanfs/node` | 0.16.7 → 0.16.8 (pulls in new dep `@humanfs/types@0.15.0`) | root, website ← `eslint` — dev tooling only | **Patch** — lockfile bump |

**Lockfile provenance, again the platform trap.** The first attempt ran `npm update` on Windows: the root and website lockfiles came out clean, but the dashboard and since-retired installer lockfiles lost their `@emnapi/core` and `@emnapi/runtime` top-level entries — the rolldown trap this file's 2026-08-06 provenance note records. Reverted and regenerated under **WSL Linux** with `npm update <pkg> --package-lock-only --no-audit --no-fund --ignore-scripts` in each workspace. Verified per lockfile after the Linux run: zero package entries removed (`git diff main -- <lockfile> | grep -cE '^-\s+"node_modules/'` = 0 ×4), `@emnapi` line counts unchanged (root 0, website 24, dashboard 20, init 11), integrity-hash counts intact (+1 at root and website for the one genuinely new dep), and only the packages named above plus their own subdependencies moved.

**Gate after:** `npm audit reports 0 advisory(ies) at >=moderate severity`. The Dependabot PR for the fast-uri bump (#390) is superseded by this batch.

### 2026-09-26 — `tmp` overridden when the MCPB tooling became a locked devDependency

**Why.** `@anthropic-ai/mcpb` (the reference MCPB CLI and library that CI and the release use to unpack, validate and launch `iris-eval.mcpb`) became an exact devDependency, so its whole tree is locked. Its interactive prompts pull in `tmp@0.0.33` through `@inquirer/prompts` → `@inquirer/editor` → `external-editor@3.1.0`, and `npm audit` reported it.

| Advisory(ies) | Package | Was → Now | Load path | Decision |
|---|---|---|---|---|
| [GHSA-ph9p-34f9-6g65](https://github.com/advisories/GHSA-ph9p-34f9-6g65) (HIGH — path traversal via unsanitized prefix/postfix), [GHSA-52f5-9888-hmc6](https://github.com/advisories/GHSA-52f5-9888-hmc6) (low — symlinked `dir` parameter) | `tmp` | 0.0.33 → 0.2.7 | root ← `external-editor` ← `@inquirer/editor` ← `@inquirer/prompts` ← `@anthropic-ai/mcpb` — dev tooling only, loaded by `mcpb init`'s editor prompt, which nothing here runs; never in the shipped package or the bundle | **Override** — `overrides.tmp = "^0.2.6"`; `external-editor` calls only `tmp.tmpNameSync`, which 0.2.x keeps |

**Lockfile provenance.** Regenerated on Linux (`node:22-bookworm`, npm 11.20.0) with `npm install --package-lock-only --ignore-scripts --save-dev --save-exact @anthropic-ai/mcpb@2.1.2`: 49 packages added, none removed (`git diff main -- package-lock.json | grep -cE '^-\s+"node_modules/'` = 0), `libc` fields intact. Electron, the host runtime the MCPB CI job starts the bundle in, is deliberately not locked: see the `mcpb-electron` job in `.github/workflows/ci.yml`.

**Gate after:** `npm audit` reports 0 vulnerabilities.


### 2026-09-28 — `ip-address` and `undici` patched by lockfile bump (Linux-regenerated); NAT64 added to iris's own SSRF guard

| Advisory(ies) | Package | Was → Now | Load path | Decision |
|---|---|---|---|---|
| [GHSA-rpw4-54j3-4h4q](https://github.com/advisories/GHSA-rpw4-54j3-4h4q) (moderate — `Address6.isLinkLocal()` recognizes `fe80::/64`, not `fe80::/10`), [GHSA-2vr4-cq9g-pvrc](https://github.com/advisories/GHSA-2vr4-cq9g-pvrc) (moderate — no classifier recognizes the NAT64 local-use range `64:ff9b:1::/48`) | `ip-address` | 10.4.0 → 10.7.2 | root ← `express-rate-limit@8.7.0` — runtime: shipped in the npm package, the image and the MCPB bundle. **Not reachable:** `express-rate-limit` imports `Address6` only in `ipKeyGenerator` and calls `isMapped4()`, `is4()`, `isInSubnet(::/96)`, `to4()`, `correctForm()` and `networkForm()` to build a rate-limit key; it never calls `isLinkLocal()`, `isPrivate()` or any other classifier (`grep -n "isLinkLocal\|isPrivate\|getType" node_modules/express-rate-limit/dist/index.mjs`: no hits). iris's source does not import `ip-address` at all. The keys for `::ffff:127.0.0.1`, `2001:db8:1234:5678::1`, `2001:db8:1234:56ff:ffff::9`, `::1`, `10.0.0.1` and `::127.0.0.1` are identical under 10.4.0 and 10.7.2 (checked with `express-rate-limit@8.7.0` on Linux). | **Patch** — lockfile bump; `overrides.ip-address` raised from `^10.4.0` to `^10.5.1` so the floor excludes both advisories |
| [GHSA-3wwx-pv8p-q78v](https://github.com/advisories/GHSA-3wwx-pv8p-q78v) (moderate — WebSocket client crashes the process on a malformed permessage-deflate message past the size limit) | `undici` | 7.29.0 → 7.30.0 | dashboard ← `jsdom@29.1.1` (a devDependency: the dashboard's vitest environment). **Not reachable:** jsdom's `WebSocket` is undici's, but no dashboard source or test opens a WebSocket (`grep -rn WebSocket dashboard/src`: no hits), and jsdom never ships: the built dashboard is static files. iris's server does not use WebSocket; Node's own bundled undici (`globalThis.WebSocket`) is patched with Node, not by this lockfile. | **Patch** — lockfile bump; `jsdom`'s range `^7.25.0` admits 7.30.0, so no override |

**iris's own guard had the same gap as GHSA-2vr4-cq9g-pvrc.** The citation fetcher's SSRF check (`isBlockedIpv6` in `src/eval/citation-verify/resolve.ts`) classifies IPv4 re-encoded through 6to4, Teredo, IPv4-mapped and IPv4-compatible addresses, but not NAT64. On a network with a NAT64 gateway, `64:ff9b::7f00:1` reaches 127.0.0.1 and `64:ff9b::a9fe:a9fe` reaches the cloud metadata endpoint. The well-known prefix `64:ff9b::/96` now applies the IPv4 blocklist to the address it embeds, and the local-use `64:ff9b:1::/48` is refused whole, because where it embeds the address depends on the prefix length an operator chose. Tests: `tests/unit/eval/citation-verify/resolve.test.ts` (the NAT64 case fails on the previous guard). The guard's link-local check was already `fe80::/10` (`/^fe[89ab]/`); a regression test now holds it, including `fe81::1`, the address GHSA-rpw4-54j3-4h4q uses. Citation fetching is opt-in, and the DNS-rebinding window recorded in the 0.20.0 security review still applies.

**Lockfile provenance.** Regenerated on Linux (`node:22-bookworm`, npm 11.20.0) from copies of the manifests and lockfiles, with `npm update ip-address --package-lock-only --ignore-scripts` at the root and `npm update undici --package-lock-only --ignore-scripts` in `dashboard/`. Each lockfile changed in exactly one entry (version, `resolved` and `integrity` of the package named); no entry added or removed, `libc` fields intact. (npm 10.9.9, the image's default, dropped every `libc` field, so it was not used.)

**Gate after:** `npm audit` reports 0 vulnerabilities in the root, `dashboard/` and `website/`.

### 2026-10-22 — `ip-address` patched by override and lockfile bump (Linux-regenerated); the MCP SDK floor raised to 1.32.0 and its tool-input element limit turned on

| Advisory(ies) | Package | Was → Now | Load path | Decision |
|---|---|---|---|---|
| [GHSA-rxp7-6hxx-x8q5](https://github.com/advisories/GHSA-rxp7-6hxx-x8q5) (moderate — `Address6` strips a zone identifier in quadratic time before its length limit; 100,000 `%` characters and a newline take 3.9 s) | `ip-address` | 10.7.2 → 10.7.4 | root ← `express-rate-limit@8.7.0` — runtime: shipped in the npm package, the image and the MCPB bundle. **Not reachable from a client:** `express-rate-limit` constructs `Address6` only in `ipKeyGenerator`, from `req.ip`, after `net.isIPv6()` accepts it. iris leaves Express's `trust proxy` off (`grep -rn "trust proxy" src`: no hits), so `req.ip` is the socket's remote address as the operating system reports it, never a string a client sends. iris's source does not import `ip-address`. | **Patch** — `overrides.ip-address` raised from `^10.5.1` to `^10.7.4` so the floor excludes the advisory, and the lockfile moved with it |
| [GHSA-46jr-4wx8-v453](https://github.com/advisories/GHSA-46jr-4wx8-v453) (high — one HTTP request within the default size limit could exhaust server memory during validation), and for the floor [GHSA-22jm-h49p-29qw](https://github.com/advisories/GHSA-22jm-h49p-29qw), [GHSA-rvq5-wwqv-78pq](https://github.com/advisories/GHSA-rvq5-wwqv-78pq), [GHSA-6prh-2h8m-c8cw](https://github.com/advisories/GHSA-6prh-2h8m-c8cw), [GHSA-6qxp-vccf-f47h](https://github.com/advisories/GHSA-6qxp-vccf-f47h), [GHSA-f897-62hf-6gxq](https://github.com/modelcontextprotocol/typescript-sdk/security/advisories/GHSA-f897-62hf-6gxq) | `@modelcontextprotocol/sdk` | range `^1.30.0` → `^1.32.0` (the lockfile already installed 1.32.0) | root, a direct runtime dependency. iris imports `server/mcp.js`, `server/stdio.js`, `server/streamableHttp.js` and `types.js` only, so of the six only GHSA-46jr-4wx8-v453 (tool-input validation in `McpServer`) and GHSA-f897-62hf-6gxq (HTTP body and batch size; iris's own `express.json` 1 MB limit runs before the SDK sees a body) touch code iris runs; the bearer-auth, tasks and client advisories are in modules iris never loads. | **Patch** — the floor, because a published package does not carry iris's lockfile and an install that already held 1.30.x or 1.31.x kept it; and an iris-side change, because GHSA-46jr-4wx8-v453's fix is an `McpServer` option that is off by default: `security.maxInputElements` (default 100,000, `IRIS_MAX_INPUT_ELEMENTS`; named `maxToolInputElements` until it also bounded the dashboard's request bodies, a name still read) is now set on every MCP server iris builds, stdio and HTTP. The measurements behind the number are in `src/config/defaults.ts`; tests: `tests/integration/tool-input-elements.test.ts` (five of its six fail without the option) |

**Lockfile provenance.** Regenerated on Linux (`node:24`, npm 11.19.0) with `npm install --package-lock-only --ignore-scripts --no-audit --no-fund` after the two `package.json` edits. The root lockfile changed in two places: the root package's declared SDK range, and the version, `resolved` and `integrity` of `ip-address`. No entry added or removed (`git diff origin/main -- package-lock.json | grep -cE '^-\s+"node_modules/'` = 0), `libc` fields (10) and integrity hashes (392) unchanged in number, `@emnapi` entries unchanged (0, as before).

**Gate after:** `npm audit` at the root reports only GHSA-86w9-cpqp-85rv (`node-forge`, recorded above).


### 2026-10-25 — `zod`, `body-parser`, `fast-uri` and `undici` patched (Linux-regenerated); floors for `zod` and `body-parser`; the image's Node.js moved to 24.22.1

**Why this batch exists.** The scheduled advisory inventory passed on 2026-10-23 and failed on 2026-10-24 and 2026-10-25: the advisory database had gained seven advisories at ≥moderate against packages in our lockfiles, six of them published on 2026-10-23. Every one has an upstream fix except the copy of `zod` inside the MCPB tooling, recorded above.

| Advisory(ies) | Package | Was → Now | Load path | Decision |
|---|---|---|---|---|
| [GHSA-mrhx-c7xc-m3w5](https://github.com/advisories/GHSA-mrhx-c7xc-m3w5) (high — memory exhaustion while collecting one issue per failing element of an array with no length limit) | `zod` | root, `packages/sdk`, `packages/langchain`: 4.6.5 → 4.6.7; `dashboard/`, `website/`: 4.3.6 → 4.6.7 | root: a direct runtime dependency, shipped in the npm package, the image and the bundle. iris validates every MCP tool call's arguments and every JSON body its HTTP servers accept with zod, so a client reaches the code path. **Guards:** the 1 MB request size limit on stdio and HTTP; and, from the release after 0.20.0, the element limit (`security.maxInputElements`, 100,000) counted before any schema runs, which bounds how many issues one request can make. 0.20.0 has the size limit only. `dashboard/` and `website/`: ← `eslint-plugin-react-hooks`, lint tooling. `packages/`: devDependencies of the side packages' tests. | **Patch** — lockfile bumps, and the root's range raised from `^4.4.3` to `^4.6.7`, because a published package does not carry iris's lockfile and an install that already holds 4.6.5 or earlier keeps it |
| [GHSA-27r3-jxmh-p828](https://github.com/advisories/GHSA-27r3-jxmh-p828) (high — a compressed request body followed by trailing bytes can end the process with an uncaught decoder error) | `body-parser` | 2.3.0 → 2.4.0, with its own `content-type` 2.0.0 → 2.1.0, `iconv-lite` 0.7.2 → 0.7.3 and `qs` 6.16.0 → 6.16.1 | root ← `express@5.2.1`: `express.json` on both HTTP servers, `express.raw` for OTLP protobuf and `express.urlencoded` for the sign-in form. Runtime, shipped. All three run before the API-key check and decompress bodies (OpenTelemetry exporters send gzip, so iris keeps decompression on), so any client that can reach a port reaches the code; the Docker image listens on every interface inside the container. We could not make 2.3.0 end the process with the request shapes the advisory describes (gzip, deflate and brotli bodies with trailing bytes in the same packet and in a later one; an unsupported `utf-*` charset on a compressed body), with Express's default error handler and with one that only replies, as iris's does, on Windows with Node.js 24.11.0 and on Linux with 24.22.1. We patch on the maintainers' report. | **Patch** — lockfile bump, and `body-parser` declared as a direct dependency at `^2.4.0`, as `ajv` is: express's own range (`^2.2.1`) admits 2.3.0, so without it a project that already holds 2.3.0 keeps it when it upgrades iris. npm dedupes to one copy |
| [GHSA-w74x-v6f9-j3xg](https://github.com/advisories/GHSA-w74x-v6f9-j3xg), [GHSA-wjr9-j795-jxcr](https://github.com/advisories/GHSA-wjr9-j795-jxcr) (moderate — scheme spoofing via percent-encoded scheme decoding; host confusion via unchecked WHATWG host canonicalization), [GHSA-xhq7-xmqj-769h](https://github.com/advisories/GHSA-xhq7-xmqj-769h), [GHSA-333x-w4r6-6crp](https://github.com/advisories/GHSA-333x-w4r6-6crp) (low) | `fast-uri` | 3.1.8 → 3.1.9 | root ← `ajv@8.20.0`, runtime. Same reachability as the 2026-05-08 fast-uri rows above: ajv calls fast-uri only for `format: "uri"`, iris's own ajv validates no formats, and the citation fetcher's URL checks do not depend on it | **Override** — `overrides.fast-uri` raised from `^3.1.8` to `^3.1.9` |
| [GHSA-xjj6-f33q-929c](https://github.com/advisories/GHSA-xjj6-f33q-929c) (high — unhandled error on excessive content-encodings), [GHSA-4qv8-2p9j-2685](https://github.com/advisories/GHSA-4qv8-2p9j-2685) (moderate — unbounded memory in the EventSource parser), [GHSA-f72v-6w45-q472](https://github.com/advisories/GHSA-f72v-6w45-q472) (moderate — Subresource Integrity bypass via non-lowercase algorithm tokens) | `undici` | `dashboard/`: 8.11.2 → 8.12.3; `packages/sdk`: 7.30.0 → 7.30.1 | `dashboard/` ← `jsdom`, the dashboard tests' environment (the built dashboard is static files); `packages/sdk` ← `openai` and `@ai-sdk/provider-utils`, devDependencies its provider tests use. Neither ships. The copy that matters to iris is the one inside Node.js: the citation fetcher calls Node's own `fetch` (`src/eval/citation-verify/resolve.ts`), and the 2026-10-20 security releases carry the fixed undici: 7.30.1 in Node.js 24.22.1, 6.29.1 in 22.23.4 | **Patch** — lockfile bumps, and the image's Node.js (below) |

**The image's Node.js.** `Dockerfile` moves `node:24-alpine` from the digest it pinned since September (Node.js 24.21.0, Alpine 3.24.2) to `sha256:06d7adf3…` (Node.js 24.22.1, the 2026-10-20 security release, with seven Node.js CVEs and undici 7.30.1; Alpine 3.24.3), read with `node -v` and `/etc/alpine-release` in each image. An npm install runs on the user's own Node.js, which this repository does not choose; the engines floor stays `>=22.13.0`.

**Lockfile provenance.** Regenerated on Linux (`node:24`, npm 11.19.0): `npm install --package-lock-only --ignore-scripts` at the root and in `packages/langchain` after their `package.json` edits; `npm update undici zod --package-lock-only --ignore-scripts` in `dashboard/` and `packages/sdk`; `npm update zod --package-lock-only --ignore-scripts` in `website/`. Per lockfile (root, dashboard, website, sdk, langchain): no entry added or removed (`git diff origin/main -- <lockfile> | grep -cE '^[-+]\s+"node_modules/'` = 0 both ways), and `libc` fields (10, 14, 28, 0, 0), integrity hashes (392, 478, 557, 22, 25) and `@emnapi` lines (0, 20, 22, 0, 0) unchanged in number. Only the packages named above moved. The `packages/langchain` lockfile also re-records the SDK's `@types/node` range, which `packages/sdk/package.json` already declared.

**Gate after:** `npm audit` reports 0 vulnerabilities in `dashboard/`, `website/`, `packages/sdk` and `packages/langchain`. At the root it reports only GHSA-86w9-cpqp-85rv (`node-forge`) and GHSA-mrhx-c7xc-m3w5 (the MCPB tooling's own `zod`), both recorded above.

### 2026-11-03 — `minimatch` 11, `glob` 14 and the MCPB tooling's `zod` by override (Linux-regenerated)

**Why.** [GHSA-g3hv-75wg-m249](https://github.com/advisories/GHSA-g3hv-75wg-m249) (`minimatch` before 11.0.1) and [GHSA-3g3m-2fjr-6pw4](https://github.com/advisories/GHSA-3g3m-2fjr-6pw4) (`glob` before 14.0.2) were tracked while ESLint, typescript-eslint and Storybook's docgen plugin still declared minimatch 10 and glob 13, and [GHSA-mrhx-c7xc-m3w5](https://github.com/advisories/GHSA-mrhx-c7xc-m3w5) (`zod` before 4.6.6) while the MCPB tooling still declared zod 3. Each fix is a major release above what its consumer declares, so each override was taken only after reading what the release changed against what its consumers here call, and after running every consumer.

| Advisory(ies) | Package | Was → Now | Load path | Decision |
|---|---|---|---|---|
| [GHSA-g3hv-75wg-m249](https://github.com/advisories/GHSA-g3hv-75wg-m249) (medium — denial of service via globparts amplification) | `minimatch` | root 10.2.6 → 11.0.4; `dashboard/` 10.2.5 → 11.0.4; `website/` 10.2.4 → 11.0.4 (the copy under `eslint-config-next`'s own typescript-eslint) | ← `eslint@10.13.0`, `@eslint/config-array@0.23.5` and `@typescript-eslint/typescript-estree` (8.72.x; 8.57.1 in `website/`), and in `dashboard/` `glob` (next row). Lint and Storybook tooling only | **Override** — `"minimatch@^10": "^11.0.1"` in the root; `"minimatch": "^11.0.1"` in `dashboard/`, where glob 14 asks for `^11.0.2` and a single rule keeps `npm ls` clean; in `website/`, `minimatch` `^11.0.1` under `@typescript-eslint/typescript-estree` only, so the 3.x copy keeps its own row above (npm 10, which CI's Node 22 jobs use, does not apply a `minimatch@^10` key to that nested copy the way npm 11 does; the lockfile is accepted by `npm ci` on npm 10.9.9 and 11.19.0) |
| [GHSA-3g3m-2fjr-6pw4](https://github.com/advisories/GHSA-3g3m-2fjr-6pw4) (medium — AbortSignal cancellation bypass allows post-timeout filesystem traversal) | `glob` | `dashboard/` 13.0.6 → 14.0.3, with `path-scurry` 2.0.2 → 3.0.0 | ← `@joshwooding/vite-plugin-react-docgen-typescript@0.7.0` ← `@storybook/react-vite@10.6.5`. The Storybook build only | **Override** — `"glob@^13": "^14.0.3"`. glob 13 reads each entry of `Minimatch#set` as a `RegExp`, which minimatch 11 no longer produces, so the two move together |
| [GHSA-mrhx-c7xc-m3w5](https://github.com/advisories/GHSA-mrhx-c7xc-m3w5) (high — memory exhaustion while collecting one issue per failing element of an array with no length limit) | `zod` | root: the copy nested under `@anthropic-ai/mcpb`, 3.25.76 → removed; the tooling now loads the root's 4.6.7 | ← `@anthropic-ai/mcpb@2.1.2`, the MCPB tooling CI and the release use. Not in the published package, the image or the bundle | **Override** — `"zod": "$zod"`, the root's own declared range (`^4.6.7`); the proof is in that advisory's row above. The published package's own `zod` range is unchanged: it has been `^4.6.7` since 0.21.0 |

**What the consumers call, and what changed.** minimatch 11 matches each pattern portion with a `Matcher` from `@isaacs/nonrecursive-glob-match` in place of a `RegExp`, and removes `makeRe()`, `Minimatch#regexp`, `matchOne()`, the `AST` class and the `debug` option. ESLint 10 and `@eslint/config-array` use `new Minimatch(pattern, options)`, `.match(path, partial)` and `.pattern`, and typescript-estree calls `minimatch(path, pattern, { dot: true })`; all four are unchanged. The docgen plugin calls `globSync(pattern, { absolute, cwd, ignore, nodir })`, unchanged in glob 14. The one new package, `@isaacs/nonrecursive-glob-match` 1.0.3, comes from minimatch's author under the same BlueOak-1.0.0 license.

**The tooling behaves the same.** ESLint was run over each package's lint targets on the old and the new lockfile, and reported the same files with the same error and warning counts and rule ids: 724 files at the root, 212 in `dashboard/`, 99 in `website/`. The dashboard's Storybook build (`npm run build-storybook`, a CI step) emitted the same component documentation for its 7 documented components, byte for byte. Lint, typecheck and build pass in all three packages, and the dashboard's 443 tests pass.

**Lockfile provenance.** Regenerated on Linux (`node:24`, npm 11.19.0) with `npm install --package-lock-only --ignore-scripts` in the root, `dashboard/` and `website/` after the `package.json` edits. Per lockfile (root, dashboard, website): one entry added in each (`@isaacs/nonrecursive-glob-match`) and one removed at the root (the MCPB tooling's nested `zod`), counted with `git diff origin/main -- <lockfile> | grep -cE '^[-+]\s+"node_modules/'`; `libc` fields (10, 14, 28) and `@emnapi` lines (0, 20, 22) unchanged in number; integrity hashes 394, 478 and 556 (394, 477 and 555 before). Only the packages named above moved.

**Gate after:** `npm audit` reports 0 vulnerabilities in every npm lockfile in the repository (the root, `dashboard/`, `packages/sdk`, `packages/langchain`, `examples/otel-recipes/js` and `tests/real-clients/clients`) except `website/`, where it reports only GHSA-g3hv-75wg-m249 on `minimatch` 3.1.5, recorded above. Queried against OSV, as OpenSSF Scorecard does, the npm lockfiles carried 6 vulnerable entries across these three advisories before this change (1,560 entries checked) and carry 1 after (1,562 checked): that same `minimatch` 3.1.5. The 19 pinned Python packages in `.github/requirements/build.txt` and `examples/otel-recipes/requirements-*.txt` have no OSV advisory.

### 2026-11-11 — `node-forge` 1.4.3 by lockfile bump (Linux-regenerated)

**Why.** GitHub published three `node-forge` advisories on 2026-11-10, each covering every release through 1.4.2 and fixed in 1.4.3: [GHSA-j8rw-jp99-435v](https://github.com/advisories/GHSA-j8rw-jp99-435v) (the TLS client crashes on a handshake record received without a session), [GHSA-6cv4-p8m7-4r25](https://github.com/advisories/GHSA-6cv4-p8m7-4r25) (a regular expression that trims response headers and cookies in `forge.http` can be made to backtrack) and [GHSA-w4xr-hqv8-ch44](https://github.com/advisories/GHSA-w4xr-hqv8-ch44) (the TLS client crashes on an unsupported ServerHello compression method).

| Advisory(ies) | Package | Was → Now | Load path | Decision |
|---|---|---|---|---|
| The three above (each medium) | `node-forge` | root 1.4.2 → 1.4.3 | ← `@anthropic-ai/mcpb@2.1.2`, an exact devDependency: the MCPB tooling CI and the release use. Not in the published package, the image or the bundle | **Patch** — the tooling's own range `^1.3.2` reaches 1.4.3, so no `overrides` entry |

**Exposure before the fix.** None of the three was reachable. All are in `node-forge`'s TLS client and HTTP client (`forge.tls`, `forge.http`). The MCPB tooling imports the library in one file, `dist/node/sign.js`, and calls its certificate, key, PKCS#7, ASN.1 and hashing functions (`forge.pki`, `forge.pkcs7`, `forge.asn1`, `forge.md`, `forge.util.createBuffer`); it opens no TLS or HTTP connection with it. What iris runs of that tooling is in the row for GHSA-86w9-cpqp-85rv above.

**Lockfile provenance.** Regenerated on Linux (`node:24`, npm 11.19.0) with `npm update node-forge --package-lock-only --ignore-scripts`. Three lines changed, all in the `node-forge` entry (its version, tarball and integrity); no entry was added or removed, and the integrity is the one the registry publishes for 1.4.3.

**Gate after:** `npm audit` at the root reports 0 vulnerabilities, and `node scripts/security/check-exposure-coverage.mjs` exits 0.

### 2026-11-12 — `@hono/node-server` 2.1.8 and `hono` 4.13.18 by lockfile bump

**Why.** GitHub published six advisories on 2026-11-12: two in `@hono/node-server`, fixed in 2.1.6, and four in `hono`, fixed in 4.13.16.

| Advisory(ies) | Package | Was → Now | Load path | Decision |
|---|---|---|---|---|
| [GHSA-jpvv-r467-5p4w](https://github.com/advisories/GHSA-jpvv-r467-5p4w) (medium — a backslash in the request path is read as a path separator, so the application and a reverse proxy in front of it can disagree about the path), [GHSA-qv5m-9pm6-hqp3](https://github.com/advisories/GHSA-qv5m-9pm6-hqp3) (medium — a connection reset while a WebSocket upgrade is being handled ends the process) | `@hono/node-server` | 2.1.5 → 2.1.8 | ← `@modelcontextprotocol/sdk@1.32.2`, whose `StreamableHTTPServerTransport` calls `getRequestListener`. Runtime, on the HTTP transport; not loaded on stdio | **Patch** — the root `overrides` entry is `^2.1.8` (#1029) |
| [GHSA-4m76-xfj5-7975](https://github.com/advisories/GHSA-4m76-xfj5-7975) (medium — `mount()` and `app.mount()` can forward a path past middleware scoped inside the mount prefix), [GHSA-h7mg-cq63-vhpq](https://github.com/advisories/GHSA-h7mg-cq63-vhpq) (medium — RegExpRouter skips wildcard middleware for some route sets and for a path with an encoded line terminator), [GHSA-46wx-v44x-9hh2](https://github.com/advisories/GHSA-46wx-v44x-9hh2) (medium — `csrf()` does not check a request sent by hyperlink auditing), [GHSA-4h7h-rv7c-7m2v](https://github.com/advisories/GHSA-4h7h-rv7c-7m2v) (medium — `validator('form')` skips a `multipart/form-data` request whose content type carries another parameter) | `hono` | 4.13.13 → 4.13.18 | ← `@hono/node-server` (its peer) and `@modelcontextprotocol/sdk@1.32.2` (`^4.11.4`). Runtime, on the HTTP transport: one file of it, named below | **Patch** — the SDK's range reaches 4.13.18, so no `overrides` entry (#1033) |

**Exposure before the fix.**

- **The backslash (GHSA-jpvv-r467-5p4w)** is in the function iris runs, and no request could bring it a path that holds one. `getRequestListener` builds each request's URL from the path as it was sent; before 2.1.6 a path holding a backslash went to the URL parser, which reads the backslash as `/` and resolves `..`. A request gets that far only after Express has matched `/mcp` on the path as sent, and Express 5.3.0 matches no such path. Sent to the HTTP transport with 2.1.5 installed, `/mcp\`, `/mcp\..\health`, `/x\..\mcp`, `/health\..\mcp` and `/mcp/..\mcp` each got Express's 404 and `\mcp` a 400, while `/mcp` opened a session (probed 2026-11-12). The transport behind the bridge chooses by the request's method, never by its path. From 2.1.6 the package answers 400 to such a path itself.
- **The WebSocket upgrade (GHSA-qv5m-9pm6-hqp3)** was not reachable. The package attaches its upgrade handler in `createAdaptorServer`, and so in `serve`, when it is handed a WebSocket server. The SDK calls neither: its one import from the package is `getRequestListener`. iris listens with Express's own `app.listen` and registers no `upgrade` listener.
- **The four in `hono`** were not reachable. They are in `mount()` and `app.mount()`, RegExpRouter, `csrf()` and `validator('form')`. iris builds no Hono application: nothing in `src/`, `dashboard/src/` or `website/src/` imports `hono`, and the SDK imports it only in a file under its `examples/`.

**The load graph at these versions (it supersedes "`getRequestListener` does not pull hono core" in the 2026-08-06 rows).** The package's entry module, the one `getRequestListener` is imported from, imports `defineWebSocketHelper` from `hono/ws`; it did at 2.1.5 as well. So on the HTTP transport one `hono` file is loaded: `dist/helper/websocket/index.js`, 1,306 bytes and the same bytes at 4.13.13 and 4.13.18. It imports nothing, and holds a context class and the helper that wraps an upgrade handler. None of the four is in it.

**Lockfile provenance.** Both changes are Dependabot's. #1029 changed the `@hono/node-server` entry (its version, tarball and integrity) and the `overrides` entry in `package.json`; #1033 changed the `hono` entry (the same three lines). No entry was added or removed.

**Gate after:** `npm audit` at the root reports 0 vulnerabilities, and `node scripts/security/check-exposure-coverage.mjs` exits 0.

### 2026-12-20 — `vite`, `minimatch`, `glob`, `ws`, `semver` and `node-forge` by lockfile bump; `cross-spawn` assessed

**Why.** GitHub published twelve advisories between 2026-12-01 and 2026-12-16 against versions in these lockfiles, eleven of them at moderate or above. None is reachable in what Iris ships. Nine are closed by this change. The three in `cross-spawn` are assessed here, and its update is #1129, #1130, #1131 and #1132. Each is recorded with what it could reach.

| Advisory(ies) | Package | Was → Now | Load path | Decision |
|---|---|---|---|---|
| [GHSA-ghv9-86vm-4v8m](https://github.com/advisories/GHSA-ghv9-86vm-4v8m) (critical — on Windows, arguments passed to a batch file can run commands), [GHSA-m6qr-m48x-3xhh](https://github.com/advisories/GHSA-m6qr-m48x-3xhh) (high — on Windows, backslashes before a double quote let one argument become several), [GHSA-w3gc-668g-rf8f](https://github.com/advisories/GHSA-w3gc-668g-rf8f) (high — on Windows, a command that is not a plain program name or path escapes the batch-file check) | `cross-spawn` | 7.0.6 in the root, `dashboard/`, `website/` and `examples/otel-recipes/js`; 7.1.2 in #1130, #1131, #1132 and #1129 | Root: ← `@modelcontextprotocol/sdk@1.32.2` (`^7.0.5`, a production package) and `eslint` (dev). `dashboard/` and `website/`: ← `eslint` only. The example: ← `@modelcontextprotocol/client`, an optional package of the OpenAI Agents SDK | **Patch** — every consumer's range reaches 7.1.2, so no `overrides` entry; the four pull requests carry it |
| [GHSA-p4f5-76q4-ffq7](https://github.com/advisories/GHSA-p4f5-76q4-ffq7) (critical — a Vite development server that was exposed to the network can be made to run code) | `vite` | 8.3.5 → 8.4.4 in the root and `dashboard/` | Root: a peer of `vitest` (dev). `dashboard/`: a direct devDependency, and a peer of `vitest` and of Storybook's builder | **Patch** |
| [GHSA-cf2h-pxjq-68xw](https://github.com/advisories/GHSA-cf2h-pxjq-68xw) (high — compiling a long pattern of wildcards takes quadratic time), [GHSA-c859-jr93-m5j4](https://github.com/advisories/GHSA-c859-jr93-m5j4) (medium — `minimatch.escape()` can return a string that matches more or less than its literal), [GHSA-hqmv-qgp3-jx75](https://github.com/advisories/GHSA-hqmv-qgp3-jx75) (medium — the pattern cache keeps large expansions, so a few patterns can exhaust memory) | `minimatch` | 11.0.4 → 11.0.10 in the root, in `dashboard/` and in the copy nested under `eslint-config-next` in `website/` | ← `eslint`, `@eslint/config-array` and `@typescript-eslint/typescript-estree`, and in `dashboard/` `glob`. Lint and Storybook tooling only. The website's other copy, 3.1.5, is outside all three ranges | **Patch** — under the existing overrides |
| [GHSA-qxr8-q827-836c](https://github.com/advisories/GHSA-qxr8-q827-836c) (medium — `ignore` patterns are not held to the brace-expansion limit that patterns are), [GHSA-c6wh-w8c3-cv3g](https://github.com/advisories/GHSA-c6wh-w8c3-cv3g) (medium — an absolute `ignore` pattern is skipped when the root path holds braces) | `glob` | `dashboard/` 14.0.3 → 14.0.7 | ← `@joshwooding/vite-plugin-react-docgen-typescript@0.7.0` ← `@storybook/react-vite`. The Storybook build only | **Patch** — the `glob@^13` override admits it |
| [GHSA-37g9-w4hg-h9qr](https://github.com/advisories/GHSA-37g9-w4hg-h9qr) (high — a peer on an open WebSocket can exhaust memory with a flood of pings) | `ws` | `dashboard/` 8.21.3 → 8.23.2; the example 8.22.0 → 8.23.2 | `dashboard/`: ← `storybook` (dev). The example: ← `openai` and `@openai/agents-realtime` | **Patch** — the `ws` override in `dashboard/` (`^8.21.0`) admits it |
| [GHSA-rfgr-cjwv-66j6](https://github.com/advisories/GHSA-rfgr-cjwv-66j6) (medium — parsing a crafted version range takes quadratic time) | `semver` | 7.7.4 and 7.8.5 → 7.8.6, and 6.3.1 → 6.3.2, in the root, `dashboard/`, `website/` and the example | Root: ← `@typescript-eslint/typescript-estree` (dev) and `node-abi` ← `prebuild-install` ← `better-sqlite3`, the optional native driver, which uses it while it installs. `dashboard/` and `website/`: lint and build tooling, and `sharp` in `website/`. The example: ← `@opentelemetry/instrumentation` | **Patch** |
| [GHSA-w73w-hhm4-q25p](https://github.com/advisories/GHSA-w73w-hhm4-q25p) (low — a multi-prime RSA private key is read as a two-prime key, and a signature made with it reveals a factor of the modulus) | `node-forge` | root 1.4.3 → 1.4.4 | ← `@anthropic-ai/mcpb@2.1.2`, the exact devDependency recorded under GHSA-86w9-cpqp-85rv above | **Patch** — the tooling's range `^1.3.2` reaches it |

**Exposure.**

- **`cross-spawn` is installed with what ships and never loaded.** The MCP SDK imports it in one file, `client/stdio.js` (the transport a client uses to start a server), in both its ESM and CommonJS builds, and no other file of the SDK imports that one. Iris imports the SDK's `server/mcp.js`, `server/stdio.js`, `server/streamableHttp.js` and `types.js`, and nothing under `client/`. So the copy in the Docker image and in the MCPB bundle is on disk and unused, in v0.21.0 (SDK 1.32.1, read the same way) as on `main`. The image is Linux, and all three faults are in how arguments are escaped for `cmd.exe` on Windows. The npm package ships no lockfile, so an install of it resolves the SDK's `^7.0.5` afresh and takes the fixed release. ESLint is development tooling here and passes the library arguments of its own. The example starts no MCP server.
- **`vite`, before the fix: nothing that ships starts a Vite server.** The package, the bundle and the image carry the dashboard as built files. `dashboard/vite.config.ts` sets `server.proxy` and no `server.host`, and the `dev` script is `vite` with no `--host`. Storybook's development server listens on 127.0.0.1 unless it is given `--host` (read in `storybook@10.6.5`), and the `storybook` script gives none. The one case was a contributor who chose to expose a development server to a network they did not trust.
- **`minimatch` and `glob`** compile this repository's own lint and Storybook patterns. No visitor, trace, agent output or tool argument reaches one.
- **`ws`** is a development server's socket in `dashboard/`, on loopback as above. The example opens no WebSocket: it is one file that runs one agent.
- **`semver`**: every range these tools parse is written in their own source or in a `package.json` of this repository.
- **`node-forge`**: no workflow or script here runs `mcpb sign` or `mcpb verify`. The bundle is signed with cosign.

**The example's `@openai/agents` stays at 0.21.0.** Releases 0.22.0 through 0.23.1 depend on `tar` 7.5.22 exactly, a release with open advisories, and 0.21.0 depends on no `tar` at all. The update Dependabot proposed (0.22.0, #1114) is therefore not taken, and the example moves next to a release that depends on a fixed `tar` (0.23.2 or later).

**Lockfile provenance.** The entries are Dependabot's, written on Linux in its pull requests of 2026-12-01 to 2026-12-17 and combined here into one change: `vite` (#1139, #1140), `minimatch` in the root and `dashboard/` (#1118, #1119), `glob` (#1117), `ws` in the example (#1133) and `node-forge` (#1128). Three updates had no pull request. `semver` was moved by `npm audit fix --package-lock-only --ignore-scripts` on Linux (`node:24`, npm 11.19.0) in each of its four folders. `ws` in `dashboard/` and the copy of `minimatch` nested in `website/` were set to the entries Dependabot wrote for the same releases in the example's and the root's lockfiles, and `@isaacs/nonrecursive-glob-match` in `website/` moved from 1.0.3 to 1.1.0 with it, the release `minimatch` 11.0.10 asks for. Run on the result, `npm install --package-lock-only --ignore-scripts` on Linux changes nothing in any of the seven lockfiles, and no entry is older than it was.

**Gate after:** across the seven lockfiles (the root, `dashboard/`, `website/`, `packages/sdk`, `packages/langchain`, `examples/otel-recipes/js` and `tests/real-clients/clients`), `npm audit` reports `cross-spawn` in the four that hold it and nothing else, and `node scripts/security/check-exposure-coverage.mjs`, which from this change audits all seven, exits 0.

### 2026-12-21 — `parse5` 8.1.1 by lockfile bump in `dashboard/`

**Why.** GitHub lists [GHSA-wp8c-jm64-5g84](https://github.com/advisories/GHSA-wp8c-jm64-5g84) (high) against `parse5` 7.0.0 up to 8.1.1: two low surrogates in a row in the HTML it reads throw an exception the parser does not catch, which can stop the process that called it. The one copy in these lockfiles is in `dashboard/`, under the dashboard's test environment. It is not reachable in what Iris ships, and this change closes it.

| Advisory(ies) | Package | Was → Now | Load path | Decision |
|---|---|---|---|---|
| [GHSA-wp8c-jm64-5g84](https://github.com/advisories/GHSA-wp8c-jm64-5g84) (high — two consecutive low surrogates throw an uncaught exception) | `parse5` | `dashboard/` 8.0.1 → 8.1.1, with `entities` 8.0.0 → 9.0.0, which `parse5` 8.1.1 requires (`^9.0.0`) | `dashboard/`: ← `jsdom` 30.1.3 (dev) ← `vitest`'s test environment (`dashboard/vitest.config.ts`, `environment: 'jsdom'`) | Patch |

**Exposure.** `jsdom` is a development dependency of `dashboard/`, and the dashboard's tests are what load it; the only HTML it parses is what those tests render. The npm package ships `dist`, `LICENSE`, `README.md` and `server.json`, with the dashboard in `dist` as built files. The image installs `dashboard/`'s dependencies in its build stage, and its production stage copies only `dist/` from there.

**Lockfile provenance.** `npm update parse5 --package-lock-only --ignore-scripts` on Linux (npm 10.8.2) wrote the two entries. That npm drops the `libc` fields newer npm keeps on platform-specific packages, so only the `parse5` and `entities` entries were taken from its output and the rest of the lockfile is unchanged. Both entries' `integrity` values match the registry's (`npm view parse5@8.1.1 dist.integrity`, `npm view entities@9.0.0 dist.integrity`). `npm ci` in `dashboard/` installs from it without changing it, and the dashboard's tests pass on it (74 files, 498 tests).

**Gate after:** across the seven lockfiles, `node scripts/security/check-exposure-coverage.mjs` exits 0, and the advisories it lists are the three in `cross-spawn` assessed on 2026-12-20.

### 2026-12-28 — `node-forge` 1.5.0 by lockfile bump

**Why.** GitHub published four `node-forge` advisories on 2026-12-28. The last two in the table are fixed in 1.4.6, and the first two in 1.5.0.

| Advisory(ies) | Package | Was → Now | Load path | Decision |
|---|---|---|---|---|
| [GHSA-9qhm-wq3j-j774](https://github.com/advisories/GHSA-9qhm-wq3j-j774) (high — the default certificate check of `forge.http` compares the host with the subject's common name only), [GHSA-j9p8-jr9h-jf4f](https://github.com/advisories/GHSA-j9p8-jr9h-jf4f) (medium — `pki.verifyCertificateChain()` does not apply the restrictions of an issuer that is in the CA store and not in the chain), [GHSA-q5xr-2c22-5qfr](https://github.com/advisories/GHSA-q5xr-2c22-5qfr) (high — a misplaced `=` in base64 text lets a certificate be changed while its signature still verifies), [GHSA-v27q-xm59-5w47](https://github.com/advisories/GHSA-v27q-xm59-5w47) (medium — a certificate can be issued for another name where a name holds a character above 0xFF) | `node-forge` | root 1.4.4 → 1.5.0 | ← `@anthropic-ai/mcpb@2.1.2`, the exact devDependency recorded under GHSA-86w9-cpqp-85rv above: the MCPB tooling CI and the release use. Not in the published package, the image or the bundle | **Patch** — the tooling's own range `^1.3.2` reaches 1.5.0, so no `overrides` entry |

**Exposure before the fix.** None of the four was reachable. The tooling imports the library in one file, `dist/node/sign.js`, which opens no HTTP connection with it, verifies no chain with it and issues no certificate. It decodes PEM text when it signs a bundle, and no workflow or script here runs `mcpb sign`. `mcpb info`, which CI and the release run on the bundle the same job built, returns before it calls `node-forge` when the bundle carries no signature, and this one carries none.

**Lockfile provenance.** The entry is Dependabot's (#1330): three lines, all in the `node-forge` entry (its version, tarball and integrity). The integrity is the one the registry publishes for 1.5.0.

**Gate after:** `node scripts/security/check-exposure-coverage.mjs`, which audits the seven lockfiles, exits 0.

### 2026-12-29 — `minimatch` 11.0.31 by lockfile bump, `tar` 8.2.3 by override in one example

**Why.** GitHub published five advisories on 2026-12-29 and 2026-12-30, one against `minimatch` and four against `tar`. Both packages have releases in which these are fixed, and this change takes them.

| Advisory(ies) | Package | Was → Now | Load path | Decision |
|---|---|---|---|---|
| [GHSA-p9q2-3w37-w9wr](https://github.com/advisories/GHSA-p9q2-3w37-w9wr) (medium — some long patterns with nested groups take seconds to compile) | `minimatch` | root 11.0.13 → 11.0.31; `dashboard/` and the copy nested in `website/` 11.0.10 → 11.0.31; with `brace-expansion` 5.0.12 → 5.1.6 and `@isaacs/nonrecursive-glob-match` 1.1.0 → 1.1.14, which that release requires | root, `dashboard/` and `website/`: ← ESLint and its TypeScript parser (dev) | **Patch** — the ranges already reach it |
| [GHSA-q6pp-gp3x-fc7h](https://github.com/advisories/GHSA-q6pp-gp3x-fc7h) (high — `ReadEntry.arrayBuffer()` can return more of the process's memory than the entry holds), [GHSA-qxp6-2fh7-hvwj](https://github.com/advisories/GHSA-qxp6-2fh7-hvwj) (high — extracting a gzip stream that breaks off partway can end the process), [GHSA-5vw7-xqq4-x9hg](https://github.com/advisories/GHSA-5vw7-xqq4-x9hg) (medium — writing a header again takes time that grows with the square of the path's length), [GHSA-4fq2-59rh-c7cw](https://github.com/advisories/GHSA-4fq2-59rh-c7cw) (medium — extraction can leave a symlink that points outside the folder, on Linux and macOS) | `tar` | `examples/otel-recipes/js` 8.1.0 → 8.2.3 | ← `@openai/agents-core` 0.24.0, which asks for 8.1.0 exactly ← `@openai/agents` 0.24.0 | **Override** — `"tar": "^8.2.3"`: 0.25.0, the newest `@openai/agents-core`, asks for 8.1.1 exactly, which all four cover |

**Exposure before the fix.** Nothing that ships holds either package. Every copy of `minimatch` is a development dependency, and the patterns it compiles are those of this repository's lint. `tar` is in one example, which is in no npm package, image or bundle: that example is one file that runs one agent with one function tool. It starts no sandbox, and it reads and writes no archive.

**Lockfile provenance.** Written by npm 11.19.0 on Linux (`node:24`): `npm update … --package-lock-only --ignore-scripts` in the first three folders, `npm install --package-lock-only --ignore-scripts` in the example. The entries that changed are the ones in the table. The integrity of each is the one the registry publishes, and the registry holds a provenance statement for each of the four releases. Run once more on the result, npm changes nothing in any of the four lockfiles.

**Gate after:** across the seven lockfiles, `node scripts/security/check-exposure-coverage.mjs` exits 0 and `npm audit` lists no advisory of medium severity or above.

### 2027-01-01 — `js-yaml` 4.3.3 by lockfile bump in `website/`

**Why.** GitHub published an advisory against `js-yaml` on 2026-12-30. The release that fixes it is out, and this change takes it.

| Advisory(ies) | Package | Was → Now | Load path | Decision |
|---|---|---|---|---|
| [GHSA-2xrw-5p2q-h55j](https://github.com/advisories/GHSA-2xrw-5p2q-h55j) (high — a YAML document whose mapping keys repeat one alias many times can take more memory than the process has) | `js-yaml` | `website/` 4.3.2 → 4.3.3 | ← `@eslint/eslintrc` 3.3.5 ← ESLint 9 (dev) | **Patch** — the range already reaches it |

**Exposure before the fix.** Nothing that ships holds the package: the lockfile of `website/` is the only one of the seven that has it, as a development dependency. `@eslint/eslintrc` loads it when it reads an ESLint configuration written in YAML, and this repository has none: the website's is `eslint.config.mjs`.

**Lockfile provenance.** Written by npm 11.19.0 on Linux (`node:24`): `npm update js-yaml --package-lock-only --ignore-scripts`. One entry changed. Its integrity is the one the registry publishes. Run once more on the result, npm changes nothing.

**Gate after:** across the seven lockfiles, `node scripts/security/check-exposure-coverage.mjs` exits 0 and `npm audit` lists no advisory of medium severity or above.

### Untrusted JSON Schema — the tool-argument path (v0.11.0+)

Not an advisory. A standing assessment, recorded here because it is the one place in iris where a
caller supplies something that is COMPILED rather than merely parsed.

A tools catalogue arrives over `log_trace` (unauthenticated in stdio mode), over `POST /api/v1/traces`,
and inline on `evaluate_output`. Its `inputSchema` is JSON Schema, and ajv does not interpret a schema —
it generates JavaScript from it, compiles that with `new Function`, and runs it on the main thread.

The guard ladder is in `src/eval/schema-validator.ts` and every rung has a test that fires it
(`tests/unit/eval/schema-validator.test.ts`). A reviewer changing that module checks this list:

1. Static caps first, before ajv is imported: 32 KiB serialised, depth 12, 2,000 nodes, 24 patterns.
   This is the real boundary against compile blowup — total, cheap, and it bounds every rung after it.
2. `$ref` must start with `#`. A remote reference is refused by the walk, and `loadSchema` is never
   configured, so nothing can be fetched even if the walk were bypassed. `$id`, `$dynamicRef`,
   `$dynamicAnchor`, `$recursiveRef` and `$vocabulary` are refused: their validation depth cannot be
   bounded from the schema alone. A root `$schema` other than `http://json-schema.org/draft-07/schema`
   or `http://json-schema.org/schema` (with `#`, `#/` or neither after it) or empty is refused before
   ajv sees it: ajv reads `$schema` as a reference, and on an instance that held the schema it checked,
   a pointer named the schema itself or a part of it, which ajv compiled in its check, past the rung
   that reads a compiled validator; and the instance that checks every schema here keeps whatever a
   reference resolves to, of which ajv resolves an endless family of spellings into the meta-schema.
   A schema whose root
   carries `$async` with a value that reads as true is refused once compiled: its validator answers with
   a promise, which a check that answers at once would read as a pass, and whose rejection nothing would
   catch. Below the root, ajv refuses `$async` wherever it would compile it into the check.
3. Every `pattern` and every `patternProperties` KEY: length cap, then syntax, then safe-regex2 star
   height, then the empirical probe behind the sandbox worker’s hard deadline. Star height sits ahead of
   the probe because the probe has to guess an igniting payload and cannot in general — an exponential
   pattern in a `patternProperties` key passed the probe during development and star height caught it.
4. `allErrors: false` (ajv’s own docs name it a DoS vector on untrusted schemas), `validateFormats:
   false`, `$data: false`, and `coerceTypes` / `useDefaults` / `removeAdditional` all false — a validator
   that mutated the instance would change what the repeat detector hashes.
5. Rejections are cached alongside acceptances, so a hostile catalogue resent a thousand times pays its
   probe cost once per process. Each schema is compiled on an ajv instance of its own, after one shared
   instance that compiles nothing a caller sends checks it against its meta-schema: an instance keeps
   every schema it compiles for as long as it lives, so what ajv keeps of a schema goes when the cache of
   256 lets its validator go, and nothing one schema leaves in ajv reaches another. What is checked and
   compiled is the schema the cache key describes, its JSON text read back, so two schemas filed under
   one key answer alike whoever sent them, and an object built in code is read once.
6. A rung that trips rejects the WHOLE tool’s schema. A partially applied schema reporting a call valid
   is a false all-clear about a security-relevant class.
7. A local `$ref` may refer to itself, and the validator generated for it calls itself: once for each
   level of the value, or as many times a level as a ring of definitions is long, or without end under a
   definition that is only itself. Neither the 64 KiB cap on the value nor the caps on the schema bound
   that. A check that runs out of stack leaves the call unchecked, with the reason, as a value over
   64 KiB is left; it is not thrown out of the rule, where it would leave the rule with no answer. A
   custom `json_schema` rule checks an output against its schema only when the output nests no deeper
   than 256 levels, and says so when it does not.

8. The compile and the checks run under a deadline the thread itself is stopped at (`src/eval/deadline.ts`):
   a script run through `node:vm` with a `timeout`, which another thread ends inside a loop, a recursion or
   a regular expression that is backtracking. One schema's compile has 1 s, one check 1 s, and
   everything one evaluation applies a schema to has 2 s in all: the run's calls 1.5 s of it, compiling
   their schemas 1 s of that, and the custom `json_schema` rules the rest, each check at most half of what
   is left when its turn comes, so costly rules leave the ones after them some. Schemas are compiled shortest
   first and calls checked shortest arguments first, and each has a short turn before a costly one has a
   longer one, so costly calls do not hold back a short wrong one. A wrong call can still be left
   unchecked where its arguments are longer than those of many costly ones, or its schema is longer than
   ten that are slow to compile, and the verdict says so. What was not reached is left unchecked, with the
   reason, and a schema there was no time to compile is not refused for good: the next run that needs it
   gives it twice as long, up to the 1 s.

9. A request that runs many evaluations (`evaluate_runs`, a batch sent to `POST /v1/traces` to be
   evaluated, a rule's preview over stored traces, the calls of a JSON-RPC batch in one `POST /mcp`)
   has those 2 s for all of them together
   (`schemaTimeForRequest` in `src/eval/schema-validator.ts`). Each evaluation's first 20 ms of schema work
   are its own, so an honest catalogue is checked on every trace of a long run. Past that, an evaluation
   spends the request's time, and once the request's time is spent, a costly trace costs its own 20 ms and
   the time it takes to stop a check. Each evaluation also runs in a turn of the thread of its own, after the
   event loop has gone round (`nextTurn` in `src/eval/deadline.ts`), so a ping, a health check and any request
   that runs no evaluation are answered between two evaluations. Another request's evaluation waits for
   the evaluations already waiting: one of each `evaluate_runs`, OpenTelemetry batch or preview, and every
   call of a JSON-RPC batch already read. An evaluation waiting on its relevance judge lets the next one run. The calls of one `POST /mcp` find one another by the request the SDK
   hands each of them (`schemaTimeOfPost` in `src/tools/post-time.ts`). A `deploy_rule` among them
   compiles its rule's schema or probes its pattern inside that time, in a turn of its own (a probe pays
   what its matches run in the sandbox worker, as a match at evaluation does). The stored rules it reads
   again are not checked again, except one whose pattern the sandbox could not probe: what the server found
   when it first read or deployed each is kept with the file (`judgedOnce` in `src/custom-rule-store.ts`),
   so a deploy beside many stored rules does not pay for their checks again. A deploy that
   finds the time spent is refused, nothing stored, saying to deploy it again in a request of its own, with
   `IRIS_REQUEST_TIME_SPENT` and `retryable: true`: nothing in the rule was found at fault, so the caller
   is not told to change it.
   Over stdio a batch is not read, so each call is a request of its own.
   The patterns of `regex_match` and `regex_no_match` rules, deployed or sent inline in the call, are
   matched on the same time (`runSandboxed` in `src/eval/rules/custom.ts`): each match is charged what it
   ran in the sandbox worker, not the wait for the worker to be scheduled, and is given what is left, up
   to its 100 ms. A match stopped at its limit is charged all it was given. A request waits at most
   five seconds in all for a busy host to start its matches, and a match not started in what is left of them
   is not run and is charged that wait. A match stopped short of the 100 ms says the time was spent and is not counted as a
   breach. A stopped match ends the worker, and the worker is started again only on the request's own
   time, not on an evaluation's first 20 ms, so once the request's time is spent and a match has been
   stopped, the request's later patterns are not run, and each says why. A verdict left without a check for want of
   this time is marked on what is stored (`src/eval/unfinished.ts`), and a later `evaluate_runs` over its run
   scores the trace again on that call's own 2 s. One that had the whole 2 s to itself and ran out of it is
   final and is not scored again by a repeat. One whose pattern was stopped at its 100 ms, or not run
   because such stops opened the breaker, is scored once more, after the others of the run, and is final
   if the pattern is stopped, or not run, again.

**One tuning note, because it is a trap this repository has fallen into before.** These limits are
wall-clock and therefore generous. A tight one refuses honest schemas on a loaded host — the guard-ladder
test caught a three-property object schema being rejected at 50ms during development — and a checker that
randomly stops checking is worse than one that occasionally pays a second.

**The residual, stated.** The probe is a courtesy and not a boundary: ajv inlines a pattern into generated
code and runs it on the main thread, and a polynomial pattern that survives star height and does not ignite
the probe will run there, until the deadline stops it. So one evaluation can hold the thread for the 2 s
its schemas may take and, on a host too busy to start its patterns' matches, for the five seconds one
request may wait for them; a request that runs many evaluations or deploys holds it for one at a time.
`eval.validateToolArguments: false` turns the check of tool calls off without an uninstall; a custom
`json_schema` rule with a `schema`, deployed or sent with a call, still applies it.
## Operational notes

- **When a new Dependabot alert opens:** add a section here within one PR cycle. The CI gate (`scripts/security/check-exposure-coverage.mjs`) will fail PRs that introduce or surface a new ≥medium alert without a corresponding row.
- **When an advisory is patched upstream:** update the affected sections to reflect the patched-and-installed state, or remove the section if the alert auto-closes.
- **When a pull request moves a package whose installed version a row names:** update the row in that pull request. Every pull request runs `node scripts/security/check-exposure-coverage.mjs --claims-only`, which compares each `(X.Y.Z installed` in this file with the root lockfile and fails when they differ.
- **When iris's call graph changes:** re-verify the reachability claims for any open advisory whose package is on the changed code path. The `Assessed against iris commit X` line records the snapshot.
- **When upstream releases a fix that removes a dep:** the affected section can be retired.

### The no-self-deadlock rule for dependency gates

**A blocking gate must always be satisfiable by a change made inside the pull request it blocks.** If clearing it requires some *other* pull request to merge first, the gate can deadlock the repository against itself.

This is not hypothetical. `lint-and-typecheck` used to run `npm audit --audit-level=high`, which fails on the *whole set* of open advisories. Once four independent HIGHs were outstanding (`brace-expansion`, `fast-uri`, `ip-address`, `postcss`), every PR went red — including each Dependabot PR that fixed one of them, because the other three remained. No single PR could turn the gate green, so nothing merged, so the advisories never drained: 4 advisories froze all 40 open PRs. Removed 2026-08-06.

`check-exposure-coverage.mjs` is the authoritative dependency-security gate because it satisfies the rule: both of its exits — add a triage row here, or bump the dependency — are edits within the PR being gated. It is also *stricter* than the check it replaced (≥moderate rather than ≥high, and it demands documented analysis rather than just a version number).

Remediation pressure is preserved without blocking: the gate prints a **REMEDIATION AVAILABLE** report for advisories npm can already fix. That is informational on purpose — making it fatal would recreate the deadlock, since the fix usually lives in a separate Dependabot PR.

When adding any future dependency gate, ask: *if this fires, can the PR author clear it without merging something else first?* If no, it belongs in a scheduled/reporting job, not a PR-blocking one.

This file is a working operational record, not a marketing document. It exists so any auditor or contributor can read the actual exposure analysis instead of guessing from a count of red dots.
