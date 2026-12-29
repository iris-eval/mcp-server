# A CI gate with `iris-eval ingest`

`ingest` is the third door into Iris, after the MCP tools and `POST /api/v1/traces`, and the one that needs no server: a job pipes its traces in, Iris stores them, evaluates them under exactly the rules `evaluate_output` runs, prints one JSON line per trace, and can fail the job on a named verdict basis.

```bash
# one trace on stdin, evaluated, fail the job unless its verdict is a pass
echo '{"agent_name":"release-bot","input":"...","output":"...","tool_calls":[...],"cost_usd":0.04}' \
  | npx -y @iris-eval/mcp-server ingest --evaluate --fail-on any

# a batch (NDJSON, one trace per line) from a file, failing only when a critical detector fired
npx -y @iris-eval/mcp-server ingest --file traces.ndjson --evaluate --fail-on detector_veto
```

Each line printed is `{ "trace_id", "line", "case_key"?, "evaluation_id", "passed", "verdict": { "state", "basis", "by", "also"?: [{ "basis", "state", "by" }] }, "unjudged"?: [...], "reported"?: [...], "spans"?: [{ "rule", "label", "source", "start", "end" }] }` and, when a verdict tripped the gate, `"tripped": "<basis>"`. `line` is the line of the traces file the trace starts on, and `case_key` the key the trace set, when it set one. `reported` names the rules of your own (custom rules and plugins) that fired on the trace and failed no trace, such as a custom rule below severity `high`. Before it reads a trace, `ingest` says on stderr what it read: `iris-eval ingest: Iris <version> read the Iris home /srv/iris: settings from /srv/iris/config.json; rules from /srv/iris/custom-rules.json, 4 in the file; 2 custom rules loaded: no_internal_draft (medium), no_drop_table (high); 0 plugins loaded`, and, when the home holds rules that do not run, each with why: `; not run: style_guide (turned off), old_rule (in quarantine)`. For up to 10 entries set aside, it names what fails in each, by field, with the check `deploy_rule` runs: `iris-eval ingest: set aside old_rule in /srv/iris/custom-rules.json: its entry does not validate in Iris <version>: definition.config.min_length: ...`. Reading the file does not change what it holds: fix the entry by hand, and the next run reads it. A rule whose name holds characters other than letters, digits, dot, dash and underscore is named by its id, or `unnamed`. Exit codes: **0** every trace read was judged and nothing tripped · **1** at least one verdict tripped `--fail-on` · **2** usage error, nothing was stored, a run the database stopped, or a gate that did not judge every trace it read ([below](#what-exit-0-means)).

## `--fail-on`

| Value | Trips when |
|---|---|
| `any` | the verdict is anything but a pass: it failed, or it was not checked. **The gate to start with**, and the action's default |
| `fail` | any failing verdict. A verdict that was not checked is not a failing one: a job gated on `fail` exits 0 when a check could not answer. Gate on `any`, or set `eval.onCriticalSkipped` to `"fail"` so that such a verdict fails |
| `unknown` | any verdict that was not checked: nothing was judged, a check that had to answer could not, or evidence somebody asked for was not sent |
| `detector_veto` | a critical detector fired — `no_pii` and `no_injection_patterns` by default. A blocklisted phrase (`no_blocklist_words`) trips `policy_gate` |
| `policy_gate` | a policy you configured failed (a threshold your config set, a custom rule at severity high or critical), or `no_blocklist_words` found a blocklisted phrase |
| `critical_unknown` | a check that had to answer could not: a critical rule or a gate, a rule the deployment or the call asked for, or a rule the risk estimate weighs that failed as it ran |
| `required_evidence_missing` | evidence somebody asked for was not sent: an input `eval.requiredEvidence` names, what a rule you configured (a threshold you set, a rule you promoted or deployed as a gate) could not run without, or a field the trace's capture source declared it records in full |
| `risk_over_loss` | the risk estimate cleared your loss cut |

**A gate on one basis passes everything else.** `--fail-on detector_veto` exits 0 on an output the evaluation failed for any other reason (a silent tool failure, an invented figure, a broken policy) and on every verdict that was not checked. It is the right gate for "never ship a leak, whatever else", and the wrong one for "ship only what passed". Until 0.20.0 it was the action's default and the first example on this page.

**A basis trips when that layer decided the verdict or would have.** The layers are asked in order (a policy you configured or `no_blocklist_words`, a critical detector, a check that had to answer and could not, required evidence, the risk estimate) and `verdict.basis` names the first layer that fails, or when none fails the first that could not check. They do not exclude each other: an output can break your cost policy and leak a credential. `verdict.also` lists every other layer that would have decided on its own, and `--fail-on` reads both, so that output trips `detector_veto` as well as `policy_gate`:

```json
{ "verdict": { "state": "fail", "basis": "policy_gate", "by": ["cost_under_threshold"],
               "also": [{ "basis": "detector_veto", "state": "fail", "by": ["no_pii"] }] },
  "tripped": "detector_veto",
  "spans": [{ "rule": "no_pii", "label": "SSN", "source": "output", "start": 38, "end": 49 }] }
```

`fail` and `unknown` read the state of every layer the same way: a verdict left `unknown` by a check that could not answer still trips `fail` when the risk estimate is over your loss cut. The spans printed are those of the layer that tripped.

## What exit 0 means

With `--fail-on`, exit 0 says every trace that was read was judged and none matched. A verdict that tripped is exit 1 whatever else happened, apart from a run the database stopped (the last row). When none tripped and something was not judged, the exit is 2, with a sentence on stderr saying which:

| What happened | Exit |
|---|---|
| A trace was rejected: a malformed field, or no `output` to score (the run that crashed before answering) | 2 |
| A trace was stored without being evaluated: no `--evaluate`, and no `"evaluate": true` on the trace | 2 |
| No trace was in the gate: an empty file, or with `--dataset` a run that held none of its cases | 2, or 0 with `--allow-empty` |
| `--file` names a path that is not a file | 2 |
| A trace was stored and not scored: the database was busy with another writer for longer than a write waits. Score it with `evaluate_output` and its trace id | 2 |
| The database was busy with another writer for longer than a write waits, so a trace and the ones after it were not stored. The sentence names the trace and its line, to ingest from it again. Exit 2 with or without `--fail-on` | 2 |

`--allow-empty` is for a job that legitimately has nothing to gate, such as one shard of a split run. It needs `--fail-on`, and it never excuses a rejected or unevaluated trace. Without `--fail-on` nothing is promised and an empty input is exit 0.

## `--dataset` — gate only the cases the reader chose (0.15.0)

`--dataset <id|label>` restricts `--fail-on` to the case keys in a dataset. Every trace is still stored and evaluated; only a trace whose case key (supplied as `case_key`, or derived from `input`) is in the dataset can trip the gate. Each receipt gains `"gated": true|false`, and the summary line says how many of the evaluated traces were in the gate:

```
iris-eval ingest: 40 stored, 1 tripped --fail-on detector_veto (12 of 40 evaluated in dataset "release-gate")
```

Create the dataset once from a run's case keys — `POST /api/v1/datasets` with `{ "label": "release-gate", "from_run": "nightly-1" }` — or name the keys explicitly. `--dataset` needs `--fail-on` (it restricts the gate, nothing else); an unknown dataset is a usage error (exit 2) before any trace is read, and a run with none of the dataset's cases exits 2 unless `--allow-empty` is passed. The same dataset restricts `compare_runs` to the same cases.

## The walk-through — from a fresh install to a gate that names the leak (0.15.0)

Four steps, in the order the person who gates deploys does them; each prints one thing that proves it happened. The stranger harness runs this walk-through against the published package on every release (its gate phase, `tests/acceptance/stranger/run.mjs`, rows H-G1 to H-G4) and `tests/integration/deploy-gate-walkthrough.test.ts` runs it on every CI run.

1. **Start it where it will run, without a key, and read the refusal.** `IRIS_TRANSPORT=http IRIS_HOST=0.0.0.0 npx -y @iris-eval/mcp-server` — or, where a command cannot be prefixed with a variable (some agent sessions refuse it), the same through the strict config file: `npx -y @iris-eval/mcp-server --config gate.json` with `gate.json` reading `{ "transport": { "type": "http", "host": "0.0.0.0" } }` — (or `docker compose up` with `IRIS_API_KEY` unset) does not start: *"Refusing to bind the HTTP transport to 0.0.0.0 without an API key … Set IRIS_API_KEY (or --api-key, or IRIS_API_KEY_FILE), bind to 127.0.0.1 instead, or set IRIS_ALLOW_UNAUTHENTICATED=1 to run open on purpose."* The compose file refuses one step earlier (`IRIS_API_KEY=${IRIS_API_KEY:?…}`), before a container exists. Set the key and it starts.
2. **Say what evidence a verdict must rest on.** `eval.requiredEvidence: ["tool_calls"]` in the config: a trace that arrives without its tool calls is evaluated and its verdict is `unknown` with `basis: required_evidence_missing` — never `pass` on a trace that could not show what it did. An empty list counts only from a capture source that records every call and says so (`capture: { name, complete: ["tool_calls"] }` on a trace sent whole to `POST /api/v1/traces` or `iris-eval ingest`; not over OTLP, where one trace can arrive in several requests): then it is an observation that no tool was called, and an honest turn that used none passes. The same list from the agent's own report reads `unknown`. See [the evidence contract](api-reference.md#the-evidence-contract-who-recorded-the-trace).
3. **Deploy the policy that gates.** `deploy_rule` (or `POST /api/v1/rules/custom`) with an `action_policy` rule at `severity: high` — for example, no tool named `delete_*` may be called. Over REST that body is `{ "name": "no-delete-tools", "evalType": "custom", "severity": "high", "definition": { "name": "no-delete-tools", "type": "action_policy", "config": { "deny": [{ "tool": "delete_*" }] } } }` — note `evalType` (the MCP tool spells the same field `eval_type`) and that each `deny` entry is an object, not a bare glob. A trace that calls one gets `basis: policy_gate`, `by: ["<your rule>"]`, and the rule's own message says it gates rather than advises.
4. **Gate the release cases, and read where the leak is.** Create the dataset once (`POST /api/v1/datasets` with `{ "label": "release-gate", "from_run": "…" }` or explicit case keys), then `iris-eval ingest --file traces.ndjson --evaluate --fail-on detector_veto --dataset release-gate`. A trace in the gate whose output carries a credential exits the job with 1; its receipt reads `"tripped": "detector_veto"`, `"verdict": { "by": ["no_pii"] }`, and `"spans": [{ "rule": "no_pii", "label": "AWS Access Key", "source": "output", "start": 45, "end": 65 }]` — the offsets and the label, never the secret. The stored evaluation (`iris://evaluations/{id}`, or `GET /api/v1/evaluations` filtered by trace) carries the same span; `--redact critical_spans` redacts the stored text, not the receipt's offsets.

## GitHub Actions — the action (0.16.0)

```yaml
- uses: iris-eval/mcp-server/.github/actions/gate@v0.26.0
  with:
    traces: traces.ndjson
```

From 0.20.0 that runs `iris-eval ingest --file traces.ndjson --evaluate --fail-on any` (the action at `@v0.19.0` and earlier defaults to `detector_veto`), fails the job when a verdict is not a pass, writes the receipt to the job summary and, on a pull request, posts it as **one comment updated in place** on every run (found by a marker naming the traces file, so two gates in one workflow keep two comments). The job needs `permissions: pull-requests: write` for the comment; without it, or on a pull request from a fork (whose token is read-only), the receipt still reaches the summary and the action says the comment was skipped and why. A traces file that is empty fails the job: an unwritten file cannot pass as green. So does a trace the gate could not judge ([what exit 0 means](#what-exit-0-means)).

| Input | Default | What it is |
|---|---|---|
| `traces` | — (required) | The traces file: NDJSON, or one JSON trace |
| `fail-on` | `any` | What trips the gate — the table above. `detector_veto` until 0.20.0: a workflow that relied on that default names it now |
| `dataset` | — | Restrict the gate to a dataset's case keys (id or label) that exists under `iris-home` |
| `allow-empty` | `false` | Pass the job when no trace was in the gate: an empty file, or a run with none of the dataset's cases |
| `eval-type` | every bundle | `completeness` · `relevance` · `safety` · `cost` · `custom` · `all` |
| `redact` | the server's default | `none` · `critical_spans` |
| `iris-home` | a scratch directory | Where the database lives, and where your settings (`config.json`) and your rules (`custom-rules.json`) are read from. Empty: default settings and none of your rules. A cached directory keeps history across runs and holds the dataset |
| `version` | the version this action was released with | The `@iris-eval/mcp-server` version `npx` runs. Pinned, so a workflow on `@vX.Y.Z` runs server X.Y.Z until you move the tag |
| `command` | `npx -y @iris-eval/mcp-server@<version>` | Advanced: the command that runs `iris-eval` instead — `node dist/index.js` in a checkout of this repo |
| `comment` | `true` | On a pull request, the comment |
| `github-token` | `${{ github.token }}` | The token that posts it |

Outputs: `exit-code` (ingest's own: 0 · 1 · 2), `stored`, `evaluated`, `tripped`, `gated`, `summary-file`, and `comment` — `posted` · `updated` · `skipped-not-pr` · `skipped-fork` · `skipped-off` · `skipped-no-token` · `skipped-error`.

The receipt's title says whether the job passed and what happened, counted in traces (`passed: 4 traces judged`, `failed: 1 of 2 traces failed`, `failed: 1 of 2 traces not checked`), and what your own rules did: none ran, with why (`iris-home not set`, `no custom-rules.json in iris-config`, `1 turned off, 1 invalid`); some failed the job; some failed a trace but not the job; some fired without failing it; all were checked and none fired; or, with `iris-home` set and an Iris that does not list them, they were not reported (`not reported (Iris <version>)`), and the receipt opens with the fix: leave out the `version` input, and the Action runs the Iris it ships with, which lists each rule it ran. Where `version` was left out and the Iris it ran does not list them, that copy of the Action is newer than the Iris it runs by default, as on `main` between releases, and the receipt names the release tag to use the Action at. A job that failed opens with each rule of yours that failed it, with its severity and the lines it failed, then a row for each trace that failed the job for a reason those lines do not give (up to 20, then how many more): its line in the traces file and the case key it set (and its trace id, where `iris-home` names a folder), its verdict in words, the rules that decided, and the span labels that mark where. To read those lines after the job, it offers the traces file as a job artifact, and, where `iris-home` names a folder, the Iris home too, to open the traces on the dashboard ([below](#look-at-a-trace-after-the-job)). Then each rule in `custom-rules.json` and each plugin, up to 20, then how many more: a rule's severity, or that it is a plugin, and how many traces it fired on (`fired on 3 of 4 traces`, naming up to 10 lines), or why it did not run (turned off, with the setting that runs it, or what its entry needs, in a sentence made from what the check found, with how many more problems the job log names); then, for a rule below `high`, the change in `custom-rules.json` that has it fail the job. Where none of your rules ran, the receipt says the job was judged on Iris's built-in checks alone. A check Iris judged on some traces and not on others is named with the lines that lacked what it reads. The footer names the Iris version, the Iris home and its settings, the traces file, the exit code, and the `--fail-on` value, with a link to what it fails the job on. The receipt holds line numbers, case keys, trace ids for a named home, verdicts in words, rule names and severities, span labels, what an invalid entry needs, and the names of the files and folders the job read; none of the agent's text. To keep history across runs and compare them with `compare_runs` (pass `run` and `case_key` on each trace), cache `iris-home`:

```yaml
permissions:
  contents: read
  pull-requests: write
steps:
  - uses: actions/checkout@v7
  - uses: actions/cache@v6
    with:
      path: ${{ runner.temp }}/iris
      key: iris-${{ github.ref_name }}
  - uses: iris-eval/mcp-server/.github/actions/gate@v0.26.0
    with:
      traces: traces.ndjson
      fail-on: detector_veto
      dataset: release-gate
      iris-home: ${{ runner.temp }}/iris
```

The action is dogfooded on this repository's own CI (`gate-action` in `ci.yml`): the walk-through's three traces with the dataset seeded, one leak inside the gate caught and one outside ignored, a clean file passing, and the comment updated rather than duplicated on a second run.

Without the action, the same gate is one line:

```yaml
- name: Evaluate the agent's traces
  run: npx -y @iris-eval/mcp-server ingest --file traces.ndjson --evaluate --fail-on any
  env:
    IRIS_HOME: ${{ runner.temp }}/iris
```

The database lives under `IRIS_HOME` (`iris.db`); point it at a scratch directory in CI, or at a persistent one to keep history across runs.

### Look at a trace after the job

The receipt names each trace by its line in the traces file. To read those lines after the job, upload the traces file as a job artifact, in a step after the gate that runs whether the gate passed or failed:

```yaml
  - uses: actions/upload-artifact@v7
    if: always()
    with:
      name: traces
      path: traces.ndjson
      retention-days: 7
```

To open the traces on the dashboard as well, upload the folder `iris-home` names too. A cache is read back by a later job, and is not downloaded:

```yaml
  - uses: actions/upload-artifact@v7
    if: always()
    with:
      name: iris-home
      path: ${{ runner.temp }}/iris
      retention-days: 7
```

Download the `iris-home` artifact from the run's page and unzip it, then run `IRIS_HOME=<the unzipped folder> npx @iris-eval/mcp-server --dashboard` and open `http://127.0.0.1:6920/traces/<trace id>`, with the id from the receipt. Both artifacts hold the agent's text: the traces file, and `iris.db` with each trace's input and output as Iris stored them. Anyone with read access to the repository can download them until they expire.

## What it does not do

It never sweeps retention (the server does that once at start; a hook that swept on every turn would be a retention policy nobody set), it never proxies a key, and it never leaves the machine. It can run while a server holds the same database — SQLite's write-ahead log and the adapter's busy timeout make the two safe together, and the schema migrations take the write lock before they read, so two processes opening a fresh file at once both succeed.
