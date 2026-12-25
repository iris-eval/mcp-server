# Contributing to Iris

Thank you for your interest in contributing to Iris. We welcome contributions that improve the project for everyone.

## Contributor License Agreement

By submitting a pull request, you agree to our [Contributor License Agreement](.github/CLA.md). This is required before any contribution can be reviewed or merged. The CLA ensures that the project can be maintained, distributed, and — if necessary — relicensed in the future.

## AI-Generated Code

You are welcome to use AI tools (Copilot, Claude, etc.) to assist with your contributions. However, by submitting a PR, you represent that you have reviewed all code for correctness and security, and that you accept full responsibility for the contribution under the CLA — regardless of how it was generated.

If a coding agent is doing the work, point it at [AGENTS.md](AGENTS.md): the build, test and pull-request rules on this page, condensed for an agent.

## Security

If you discover a security vulnerability, **do not open a public issue**. Please email security@iris-eval.com instead. See [SECURITY.md](SECURITY.md) for details.

## Development Setup

Node.js 22.13 or later (`node --version`); the `engines` field in `package.json` is the floor the server itself needs.

```bash
git clone https://github.com/iris-eval/mcp-server.git
cd mcp-server
npm install
cd dashboard && npm install && cd ..   # the dashboard is its own workspace; `npm run build` and its tests need it
```

## Commands

| Command | Description |
|---------|-------------|
| `npm run dev` | Start dev server with tsx |
| `npm run build` | Build TypeScript |
| `npm run typecheck` | Type check `src/` without emitting |
| `npm run typecheck:tests` | Type check `tests/` and the end-to-end specs |
| `npm test` | Run unit tests |
| `npm run test:integration` | Run integration tests |
| `npm run test:coverage` | Run tests with coverage |
| `npm run lint` | Lint source code |
| `npm run preflight` | The checks a branch most often fails CI on, in a few minutes: claims and renders, lint, types, and the test files your branch changes. `-- --full` runs every check CI runs that can run here; `-- --list` shows both, and the jobs only CI runs |

## Dashboard Development

```bash
cd dashboard
npm install
npm run dev    # Starts Vite dev server with HMR
```

The dev server proxies API requests to `http://localhost:6920`.

## Versioning

Iris follows [Semantic Versioning](https://semver.org/). While the version
starts with `0.`, the minor is the compatibility lever: anything an existing
caller can observe changing bumps the minor and is written in `CHANGELOG.md` as
a bold **Behaviour change:** sentence. The full policy, including what has to be
true before 1.0, is in [VERSIONING.md](VERSIONING.md). If your change alters
what a caller sees, say so in the PR description and write that sentence.

## PR Process

1. Fork the repo and create a feature branch
2. Make your changes, and commit them
3. Run `npm run preflight`. It needs `npm ci` in the root, `dashboard/` and `website/`. In a few minutes it runs the claims and render checks, lint, the type checks, the dashboard's and the website's checks when your branch touches them, and the test files your branch adds or changes. CI then runs everything in parallel: the whole suite on both Node lines and both SQLite drivers, the builds, the proofs, and the jobs that need other operating systems. `npm run preflight -- --full` runs every check that can run here, one after another, in about 25 minutes on a desktop, for a change wide enough that you want that answer before CI's. The test totals in `.claims.json` are counted at a release, not on each pull request.
4. Submit a PR against `main` with a clear description of changes

To have git refuse a push the preflight has not passed, run `git config core.hooksPath scripts/git-hooks` once. The preflight records the tree it verified, and the hook lets a branch go only at that tree.

Match the formatting of the file you are editing. CI does not run Prettier, and the tree is not Prettier-clean, so `npm run format` would rewrite files your change does not touch; leave it out of a pull request.

### What to expect after you open a PR

- **CI must pass.** A ruleset blocks merge until every required check is green, and nobody can bypass it, maintainers included. These are the exact context names, as GitHub reports them; the list is [`.github/required-checks.json`](.github/required-checks.json), which CI compares on every run with what the live settings require (branch protection and rulesets together):

  | Check | What it covers |
  |---|---|
  | `Workflows lint (actionlint)` | Every workflow file parses, and its expressions and shell steps lint |
  | `lint-and-typecheck` | ESLint, `tsc --noEmit` over `src/`, the version and product-claim checks |
  | `typecheck-tests` | `tsc` over `tests/` and the Playwright specs |
  | `test (22)` | Unit suite on Node 22 |
  | `test (24)` | Unit suite on Node 24 |
  | `test (22, macOS)` | Unit suite on Node 22 on macOS. On a PR, it runs when the PR changes code macOS can break in its own way (below) |
  | `integration` | `tests/integration/` |
  | `e2e` | Playwright end-to-end |
  | `build` | The dashboard and the server build, and the pack carries both |
  | `docker-build` | The published image builds |
  | `native addon built from source (ubuntu-latest, Node 24)` | The SQLite addon compiled from source on Node 24: Iris predicts where that binary is unsafe, never loads it there, and still ends every session cleanly |
  | `Real clients (ubuntu-latest)` | Claude Code and Gemini CLI connect to this commit through the config `iris-eval install` writes |
  | `Real clients (macos-latest)` | The same, on macOS. On a PR, it runs as `test (22, macOS)` does |
  | `Real clients (windows-latest)` | The same, on Windows |
  | `security-exposure` | On a pull request: no dependency it adds carries an advisory of moderate or above, unless `SECURITY-EXPOSURE.md` already triages it. On main: every open advisory has an assessed row there |
  | `website-lint-and-typecheck` | Lint, typecheck and production build of `website/` |
  | `Hardcoded-claim scanner` | No number/claim restated outside the truthbase |
  | `Truthbase regen vs committed` | `.claims.json` and the rendered files regenerate identical to what you committed |
  | `Proof — rule accuracy regen vs committed` | The published accuracy numbers regenerate identical, so a rule change carries its numbers |
  | `Build the sdist and the wheel` | The Python client builds |
  | `analyze (javascript-typescript)` | CodeQL static analysis |
  | `CodeQL` | GitHub's code-scanning result for that analysis: no new alert of the severity it blocks on |

  **The two macOS checks** run on every push to `main`. macOS runners are scarce, so a PR runs them when it changes one of these:

  | What macOS can break | The change |
  |---|---|
  | Storage: the SQLite drivers, their worker threads and the store | Anything under `src/storage/` |
  | Code that reaches the operating system, where macOS answers differently | A source file under `src/`, or a test file under `tests/`, that holds or removes `process.platform`, `darwin`, `worker_threads`, `new Worker`, `homedir(`, `better-sqlite3`, `node:sqlite`, `os.tmpdir`, `fsync`, `EBUSY` or `EPERM`; a source file deleted or renamed |
  | Startup | `src/index.ts`, `src/self-test.ts`, `src/runtime-guard.ts`, `src/config/`, `src/utils/iris-home.ts` |
  | The installer, which writes each client's config at that client's path on the OS (what `Real clients` tests) | `src/cli/` |
  | The dashboard server | `src/dashboard/` |
  | What npm installs | The root `package.json` and `package-lock.json`, `.npmrc`, `.nvmrc`, and any file the root `package.json` runs at install time |
  | CI and the test harness | `.github/`, `scripts/ci/`, `tests/real-clients/`, `tests/setup/`, `tests/helpers/`, `vitest.config.ts` |

  On any other PR (docs, the website, the dashboard's UI, a rule or a test with none of that code in it) the two report as skipped, which GitHub counts as passed, and they run on `main` once the PR merges. The list is [`scripts/ci/macos-gate.mjs`](scripts/ci/macos-gate.mjs); if the job that reads it (`Which jobs this change runs`) fails, both run. The macOS cells that block no merge, and the WebKit end-to-end run, run once a day on `main`'s head.

  **Which Mac they run on.** `test (22, macOS)` runs on Apple Silicon (`macos-latest`), what most Macs run, on every run, PRs included. `Real clients (macos-latest)` runs on Apple Silicon on `main`, in the daily run and in a run by hand. A PR runs it on Intel (`macos-26-intel`, the same macOS), whose runners GitHub hands out sooner, unless it changes what npm builds for each architecture: the root `package.json` or `package-lock.json`, `.npmrc`, `.nvmrc`, a file the root `package.json` runs at install time, or `tests/real-clients/clients/package.json` or its `package-lock.json`. Such a PR runs it on Apple Silicon. It keeps the name `Real clients (macos-latest)` on either Mac. The rule is `macosRunner()` in [`scripts/ci/change-gate.mjs`](scripts/ci/change-gate.mjs); if that job fails, it runs on Apple Silicon. From 2026-12-16 to 12-23, of 234 PR run attempts that held both checks on Apple Silicon, 40% had one of the two cancelled by GitHub as not acquired by a runner, and 29% had `test (22, macOS)` cancelled; where both got a runner, the later of the two started a median 19.6 minutes after it was queued, and `test (22, macOS)` 15.6.

  **The root suite on Windows**, `test (22, windows, 1/2)` and `test (22, windows, 2/2)`, runs on every push to `main` and blocks no merge. A PR runs it wherever it runs the two macOS checks, and also when it changes this:

  | What Windows can break | The change |
  |---|---|
  | Code that reaches the operating system, where Windows answers differently: file paths and their separators, child processes, the OS module, line endings, `.cmd` shims and the profile folders | A source file under `src/` that holds or removes an import of `path`, `child_process`, `fs`, `fs/promises` or `os`, or `path.sep`, `path.win32`, `path.delimiter`, `os.EOL`, `.cmd`, `APPDATA` or `USERPROFILE` |

  The two halves run every file of the suite between them, `tests/integration/` included. A test there is given 30 s, where the other test jobs give 5 s: on a Windows runner, a test that opens a store has run past 5 s. The rule is in [`scripts/ci/change-gate.mjs`](scripts/ci/change-gate.mjs).

  Other workflows (Lighthouse, the upgrade and bundle jobs) run on PRs and are worth reading, but they do **not** block merge. A website change gets no preview deployment: CI builds the site on the PR (lint, typecheck and the production build), and the live site deploys when the PR merges. One of them is `Workflows security (zizmor)`: if your change touches `.github/`, fix what it reports (a step that interpolates `${{ }}` into a script, a checkout without `persist-credentials: false`, and so on) or, when a finding is intended, say why in `.github/zizmor.yml` or with a `# zizmor: ignore[...]` comment on the step. `npm run preflight -- --full` runs it too.

  A PR runs each of the CI jobs that do not block merge only when it changes a file that job reads: a docs or website PR runs none of them, and a change to `src/` runs the ones that build or start the server. [`scripts/ci/change-gate.mjs`](scripts/ci/change-gate.mjs) lists each job's files and says why; `npm run preflight` prints its answer for your branch before it runs anything else. A change to CI itself or to the root dependencies runs everything, and every push to `main` runs everything.

  **The release rehearsal** (the `Release rehearsal` check, [`.github/workflows/release-rehearsal.yml`](.github/workflows/release-rehearsal.yml)) runs the release workflow's jobs and steps on a PR with nothing published: no write permission, no OIDC identity, no environment and no secret, and the image is built with `push: false`. A step that publishes, or needs the real tag, is left out where it stood, with the reason. [`scripts/ci/release-rehearsal.mjs`](scripts/ci/release-rehearsal.mjs) derives it from `release.yml`: after a change to `release.yml`, run `node scripts/ci/release-rehearsal.mjs --write` and commit both files. The same gate runs it when a PR changes one of these, and whenever it runs everything:

  | What the release reads | The change |
  |---|---|
  | The release workflow, its rehearsal, and the script that derives one from the other | `.github/workflows/release.yml`, `.github/workflows/release-rehearsal.yml`, `scripts/ci/release-rehearsal.mjs` |
  | The scripts the release runs | `scripts/check-version.sh`, `scripts/changelog-section.mjs`, `scripts/check-npm-packages.mjs`, `scripts/claims/packages.mjs`, `scripts/check-pack.mjs`, `scripts/mcpb/`, `scripts/release/` |
  | The bundle's manifest and the test that starts it | `mcpb/`, `tests/mcpb/` |
  | The registry entry and the image | `server.json`, `Dockerfile`, `.dockerignore` |
  | What the release installs and packs from | `package.json` and `package-lock.json` at the root and in `dashboard/`, `packages/sdk/` and `packages/langchain/`; `packages/iris-eval/package.json` |

- **The two claims checks are the ones docs contributors hit first.** Every public number in Iris — rule counts, pattern counts, tool counts, the current version — is generated into [`.claims.json`](.claims.json) from source. If you change any of those, or any doc that quotes them, run `npm run claims:generate` and commit the regenerated `.claims.json` in the same PR; use `npm run claims:check-hardcoded` locally to see what the scanner sees before you push.
- **One CODEOWNER approval** is required (see [.github/CODEOWNERS](.github/CODEOWNERS)). Direct pushes to `main` are forbidden — every change goes through the PR cycle, no exceptions, including hotfixes.
- **Squash-merge** is the default. Your branch is deleted automatically on merge; the squash commit message is what lands in `main` history, so write the PR title carefully.
- **Conventional Commits** for the PR title: `fix(scope):`, `feat(scope):`, `chore(scope):`, `docs(scope):`, `test(scope):`. Scope examples: `claims`, `security`, `website`, `dashboard`, `cors`, `tests`.

## Issues, labels and milestones

Every issue carries a kind (`bug` / `enhancement`), exactly one priority (`P0`–`P3`), at least one area (`server`, `dashboard`, `website`, `docs`, `security`, `dx`), and — when we know it — a provenance (`acceptance-testing`, `review`, `user-report`). The templates apply the kind and `needs-triage`; a maintainer sets the rest at triage and removes `needs-triage`. Open `P0`/`P1` issues always have a milestone, and a milestone is closed the day its version ships. The full vocabulary, what each label means, and the milestone rules are in [.github/LABELS.md](.github/LABELS.md).

If you are picking something up: `good first issue` is scoped for a newcomer, and the priority label tells you how much it matters — a `P0` is a shipped surface reporting success while failing.

### Dependabot PRs

Dependabot opens dependency PRs weekly (config: [.github/dependabot.yml](.github/dependabot.yml)). If one required check is red on *every* Dependabot PR at once, the cause is on `main`, not in the PRs — typically a regenerated file (`.claims.json`) the branches were cut before. Fix `main` first, then comment `@dependabot rebase` on each PR; Dependabot rebuilds the branch on the repaired base. Never merge a Dependabot PR by bypassing the red check, and never "fix" one by pushing to its branch (Dependabot will overwrite it).

## Contributing a built-in rule

The path from an idea to a shipped, measured, documented rule — every file it touches and the test that refuses the PR if a step is skipped — is [docs/contributing-a-rule.md](docs/contributing-a-rule.md). For a rule that only your deployment needs, see [custom rules](docs/custom-rules.md) or [plugin rules](docs/plugins.md) instead.

## Coding Standards

- TypeScript strict mode
- ESM modules (no CommonJS)
- Vitest for testing
- Write to stderr for logging (stdout reserved for stdio transport)
- Serialize complex objects as JSON in SQLite columns
- Use Zod schemas for MCP tool input validation
