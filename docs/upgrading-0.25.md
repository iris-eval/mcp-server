# Upgrading from 0.24.0 to 0.25.0

Answers to the questions that come up when you move a CI job or an MCP client from 0.24.0 to 0.25.0. What changed is in [the 0.25.0 release notes](https://github.com/iris-eval/mcp-server/releases/tag/v0.25.0).

## Which Iris processes do I upgrade together?

All the Iris processes that use the same database or the same Iris home: move them to 0.25.0 together. They share one when they run with the same Iris home (`~/.iris`, or the folder `IRIS_HOME` names), or with the same `IRIS_DB_PATH`:

- on your machine, the server each MCP client starts, the dashboard, and the commands you run there, such as `ingest`;
- in CI, the steps of a job that run Iris on the folder the Action's `iris-home` input names, and a later job that restores that folder from a cache;
- another machine that opens the same folder.

While one of them runs 0.24.0 and another 0.25.0:

- **A search on 0.24.0 can miss traces.** A 0.24.0 server with full-text search can miss traces in its searches once a 0.25.0 process whose SQLite has no full-text search has opened the same database. That SQLite is Node's built-in one on Node 22.13 to 22.15, which Iris uses when `better-sqlite3` cannot load, or with `IRIS_SQLITE_DRIVER=node`. Restarting the 0.24.0 server finds them again for a while, not for good; moved to 0.25.0, the server finds them.
- **0.24.0 reads the audit log differently.** Where 0.25.0 records a rule change or a trace deletion and then cannot make it (the rules file could not be written, say), it adds a line saying the change was not made, and its Audit page marks the change `not made`. 0.24.0 lists that line as an entry of its own, of the same action, with `outcome=not made` in its details.

To move them together:

1. **MCP clients:** `npx -y @iris-eval/mcp-server@0.25.0 install --upgrade` moves every client config that runs Iris to 0.25.0. Restart each client. The Claude Desktop extension (`iris-eval.mcpb`) moves when you open [the 0.25.0 bundle](https://github.com/iris-eval/mcp-server/releases/download/v0.25.0/iris-eval.mcpb), and the Claude Code plugins with `claude plugin marketplace update iris-eval`, then `claude plugin update iris-eval@iris-eval` (and `iris-eval-capture@iris-eval`).
2. **The dashboard and the commands:** run them as `npx -y @iris-eval/mcp-server@0.25.0`, and restart a dashboard that is running.
3. **CI:** pin the Action at `@v0.25.0` or set `version: 0.25.0`, and run any other step that uses its `iris-home` folder at 0.25.0 too.
4. **Another machine:** the same steps there.

## Is Iris behind a reverse proxy?

Set `security.trustProxy` in `config.json` (or `IRIS_TRUST_PROXY`) to the proxies in front of Iris when you upgrade: a hop count from 1 to 8, or their addresses and subnets (`"loopback"`, `["10.0.0.0/8"]`). Until it is set, every client the proxy forwards is one address to Iris, and a request with a wrong key counts against that address: once `security.rateLimit.api` of them (600 by default) have come in one minute, every request that carries a key is answered `429` until the minute ends.

## Does Iris still start with my webhook URL?

In 0.25.0, `notify.webhook.url` in `config.json` (or `IRIS_WEBHOOK_URL`) is an `https` URL, or an `http` URL to this machine: `localhost`, an address in `127.0.0.0/8`, or `[::1]`. An `http` URL to another machine refuses startup, with a sentence that names its host. Before you upgrade, change it to `https`, or send to a receiver on this machine.

## What values does `fail-on` accept?

When Iris judges a trace (the record of one run of your agent) with its rules, it gives it a verdict: pass, fail, or not checked (`unknown`). A rule **fires** when it finds what it checks for. A verdict is `unknown` when no part of it failed and some part could not be decided: nothing was judged, a check that had to answer could not, or evidence that was asked for is missing. A part that fails makes the verdict `fail`, whatever else could not be decided.

The verdict's basis names what decided it. Five bases are also `fail-on` values: `policy_gate`, `detector_veto`, `critical_unknown`, `required_evidence_missing` and `risk_over_loss`.

The Action's `fail-on` input and `iris-eval ingest --fail-on` take the same eight values in 0.24.0 and 0.25.0, and read each the same way. The Action's default is `any` in both.

| Value | The job fails when |
|---|---|
| `any` (the default) | a verdict is anything but a pass: it failed, or it was not checked |
| `fail` | a verdict failed. A verdict that was not checked does not fail the job |
| `unknown` | a verdict was not checked |
| `detector_veto` | a critical detector fired (`no_pii` and `no_injection_patterns` by default) |
| `policy_gate` | a policy check fired: one with no number in it (such as `no_blocklist_words`, or `non_empty_output` on an empty output), one at a number the evaluation request sent (`tool_sequence` or `step_budget` against its expected trajectory), one at a number your config set (such as a cost ceiling), or a rule of your own at severity `high` or `critical`. With `eval.defaultsGate` on, also one at a number Iris ships |
| `critical_unknown` | a check that had to answer could not: a critical one, one that gates (such as a rule of yours at severity `high`), or one your config or the evaluation request asked for |
| `required_evidence_missing` | evidence your config or a rule asked for is missing |
| `risk_over_loss` | the chance that the output is bad, as Iris's detectors estimate it, is over your loss cut: `1 / (1 + eval.falsePassCost)`, which is 0.5 by default |

Whichever value you use, `eval.onCriticalSkipped` decides what a check that had to answer and could not does to the verdict: `unknown` (the default), `fail` or `pass`. A part that fails still makes the verdict `fail`.

Each value in full: [the CI gate guide](ci-gate.md#--fail-on).

## How do I see or change a rule's severity?

You deploy a rule to store it in your Iris home, so that it runs on later evaluations. Each rule you deploy has a severity: `low`, `medium`, `high` or `critical`. A rule deployed without one is stored at `medium`.

What a rule of yours does when it fires, in each version:

| Its severity | Your settings | 0.24.0 | 0.25.0 |
|---|---|---|---|
| `low` or `medium`, or none | default | the run passes; the rule reports and lowers the score | the same |
| `low` or `medium`, or none | `eval.defaultsGate` on | the run fails | the run passes; the rule reports and lowers the score |
| `high` or `critical` | either | the run fails | the run fails |

So with default settings, a rule stored at `medium` did not fail a run in 0.24.0 either. To have a rule fail runs, give it `high`.

The score does not decide the verdict, in either version: with default settings, a `medium` rule given `weight: 50` lowers a run's score a long way, and the run still passes.

In 0.25.0, `eval.defaultsGate` changes Iris's own checks and none of yours: with it on, a check at a number Iris ships fails runs where it would report, such as a run that cost more than $0.10 with no cost ceiling in your config.

**To see a rule's severity:**

| Where | What to open |
|---|---|
| MCP | call `list_rules`: each entry in `rules` has `severity` |
| Dashboard | the Rules page, `http://localhost:6920/rules`: each deployed rule shows its severity |
| REST | `GET /api/v1/rules/custom` on the dashboard's port (6920 by default): the same rows `list_rules` returns. With an API key set, send `Authorization: Bearer <key>` |

**To change it:**

- **MCP:** call `deploy_rule` with the rule's `name`, `eval_type` and `definition`, plus `severity: "high"` and `replace: true`. The new rule takes the old one's place. With `delete_rule` turned off (`tools.disabled`), `deploy_rule` refuses `replace: true`: change the rule over REST or in the file instead. `GET /api/v1/rules/custom` returns each rule's `definition` as stored; `list_rules` returns it too, and may put text you wrote inside `<untrusted_…>` tags: send the text inside the tags.
- **REST:** `POST /api/v1/rules/custom` with the same fields (`name`, `evalType`, `definition`, `severity: "high"`, `replace: true`).
- **The file:** the rules you deploy are kept in `custom-rules.json` in your Iris home. Changing a rule's `"severity"` there by hand works too: `ingest` reads the file each time it runs, in 0.24.0 and 0.25.0. An entry Iris cannot read is held in quarantine and does not run; `list_rules` lists it under `quarantined`.

The Action reads the same file from its `iris-home` folder, so to give CI your rules, copy `custom-rules.json` there ([where config lives](#where-does-my-config-live)).

## How do I check that CI ran my rules?

The receipt in 0.24.0 and 0.25.0 does not say which settings and rules the run read. The Action reads your rules from `custom-rules.json` and your settings from `config.json` in the folder its `iris-home` input names. With `iris-home` left empty, that folder is new on each job and holds neither file.

To check, add a step ahead of the Action that lists the file in that folder. With `iris-home: iris-config`:

```yaml
      - run: ls -l iris-config/custom-rules.json
```

`ls` fails the step when the file is not there, so a job that would run without your rules stops at that step. Add `iris-config/config.json` to the line if the job needs your settings too. A rule in the file still does not run when it is turned off (`"enabled": false`) or when Iris cannot read it: `list_rules` lists such an entry under `quarantined`.

## How do I compare 0.24.0 and 0.25.0 in CI?

This workflow runs the same traces through the 0.24.0 server and the 0.25.0 server, with the same settings and rules, and prints both counts. Both steps use the Action at `@v0.25.0`; the `version` input picks the Iris server each one runs. So it compares the two servers, not two versions of the Action. It shows the difference and gates nothing: the job passes whatever trips.

```yaml
name: Iris 0.24.0 against 0.25.0
on: pull_request
permissions:
  contents: read
  pull-requests: write # for the receipt's pull request comment
jobs:
  compare:
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@3d3c42e5aac5ba805825da76410c181273ba90b1 # v7.0.1
      # Your steps that write traces.ndjson go here.
      - name: One Iris home per server, each with your settings and rules
        run: |
          # Without iris-config, both servers would run with default settings and none of your rules.
          if [ ! -d iris-config ]; then echo "::error::iris-config is missing: put your config.json and custom-rules.json in it"; exit 1; fi
          for v in 0.24.0 0.25.0; do
            mkdir -p "$RUNNER_TEMP/iris-$v"
            cp -R iris-config/. "$RUNNER_TEMP/iris-$v/"
          done
      - name: Iris 0.24.0
        id: before
        uses: iris-eval/mcp-server/.github/actions/gate@v0.25.0
        continue-on-error: true
        with:
          traces: traces.ndjson
          fail-on: any
          version: 0.24.0
          iris-home: ${{ runner.temp }}/iris-0.24.0
          comment: false
      - name: Iris 0.25.0
        id: after
        uses: iris-eval/mcp-server/.github/actions/gate@v0.25.0
        continue-on-error: true
        with:
          traces: traces.ndjson
          fail-on: any
          version: 0.25.0
          iris-home: ${{ runner.temp }}/iris-0.25.0
      - name: Both counts
        run: |
          echo "0.24.0: ${{ steps.before.outputs.tripped }} of ${{ steps.before.outputs.gated }} tripped"
          echo "0.25.0: ${{ steps.after.outputs.tripped }} of ${{ steps.after.outputs.gated }} tripped"
```

- `iris-config` is a folder in your repository that holds your `config.json` and `custom-rules.json`, copied from your Iris home. The job stops with an error when it is missing. With neither file to copy, remove that step and both `iris-home` lines.
- `fail-on` is the same on both steps, so the counts compare.
- `continue-on-error: true` on both steps lets the job go on when a step trips, so the counts are printed and the job passes.
- `comment: false` leaves the pull request comment to the 0.25.0 step. The comment needs `pull-requests: write`; the job summary has both receipts either way.
- `gated` counts the traces the step judged, and `tripped` those whose verdict trips `fail-on`.
- Each receipt names a trace by the id that step gave it, so the two receipts compare by count, not trace by trace. The list of cases whose verdict changed is made on your machine, as the next section shows.

## How do I list the cases whose verdict changed?

On your machine, with one database that holds both versions' verdicts. Two terms this section uses:

- A **batch** is a named group of traces. The `run` field on each trace names its batch.
- A **case** is one task your agent was given, named by the trace's `case_key` (without one, Iris makes a key from the trace's input). The comparison pairs the two batches case by case.

1. Make two copies of your traces file, each line naming its batch (if your lines already carry `run`, change its value instead):
   ```bash
   sed 's/^{/{"run":"before",/' traces.ndjson > before.ndjson
   sed 's/^{/{"run":"after",/' traces.ndjson > after.ndjson
   ```
2. Judge each copy with its server, into one folder. If you use your own `config.json` or `custom-rules.json`, copy them into that folder before these two commands.
   ```bash
   IRIS_HOME=./iris-compare npx -y @iris-eval/mcp-server@0.24.0 ingest --file before.ndjson --evaluate
   IRIS_HOME=./iris-compare npx -y @iris-eval/mcp-server@0.25.0 ingest --file after.ndjson --evaluate
   ```
3. Start 0.25.0's dashboard on that folder, and ask for the comparison from a second terminal:
   ```bash
   IRIS_HOME=./iris-compare npx -y @iris-eval/mcp-server@0.25.0 --dashboard
   ```
   ```bash
   curl -s -X POST http://127.0.0.1:6920/api/v1/compare \
     -H 'content-type: application/json' \
     -H "Authorization: Bearer $IRIS_API_KEY" \
     -d '{"before":"before","after":"after","force":true}'
   ```
   The `Authorization` line is for a server with an API key: set `IRIS_API_KEY` to that key in this terminal. A server with no key ignores it. From an MCP client on that folder, `compare_runs` takes the same three arguments.

Without `force`, the answer says the ruleset differs and does not compare. With it, `discordant` lists up to 200 cases whose verdict changed, the regressions ahead of the rest. Each has its case key, a `direction` (`regressed`: passed before, failed after; or `recovered`) and the rules whose result changed. `discordant_total` counts them all. `call`, the comparison's one-word answer (`worse`, `better`, `equivalent` or `undetermined`), reads the verdicts as they were given, and `comparable: false` says the two batches were judged by different rules.

A batch you already logged with your MCP client in 0.24.0 can be compared the same way: after the client moves to 0.25.0, call `evaluate_runs` with `run` set to the batch's name. It scores the batch again into a new batch and answers with that batch's name in `run`. While `unfinished` is above 0, call it again with the same `run` as before: the new batch keeps its name. Then compare the two batches.

## Which tags can I pin?

Each release tag from `@v0.17.0` to `@v0.25.0` runs the Action as released, with that release's Iris, until you move the pin or set `version`; `@v0.16.0` runs the Iris that npm calls `latest`. There are no moving tags such as `@v0` or `@v0.25`.

## Which rules changed?

17 of the 28 built-in rules have a new version in 0.25.0, and so do four types of rule you deploy:

- `regex_no_match` and `excludes_keywords` also match text written with JSON escapes, read as the characters the escapes stand for. An `excludes_keywords` rule set to read the output exactly as sent (`read: "as_sent"`) keeps its 0.24.0 version.
- `regex_match`, `regex_no_match` and `json_schema` report a match that a busy host held up as not checked, and a later `evaluate_runs` call judges it again.

The release notes name each of the 17 beside its change.

A new version means a verdict from 0.24.0 and one from 0.25.0 were reached by different rules. So `compare_runs` compares them when you pass `force: true`, and `evaluate_runs` scores a trace judged at the earlier version again.

## Where does my config live?

- **On your machine:** in your Iris home, `~/.iris`, or the folder `IRIS_HOME` names. `config.json` there holds your settings, and `custom-rules.json` the rules you deployed.
- **In CI:** in the folder the Action's `iris-home` input names. Left empty, it is a temporary folder on the runner, gone after the job: default settings and none of your rules, as in 0.24.0. To use yours, put both files in a folder in your repository and set `iris-home` to it, or copy them into each home as the workflow above does. A cached folder also keeps history from one job to the next.
- `eval.defaultsGate` is off unless `config.json` sets `"eval": { "defaultsGate": true }`.

## How do I go back to 0.24.0?

- **CI:** keep the `@v0.24.0` pin, or set `version: 0.24.0`.
- **Your settings:** 0.24.0 refuses to start with a `config.json` that sets `security.trustProxy` or `tools.disabled`, since it refuses a key it does not read: take those keys out before you start it. It reads neither `IRIS_TRUST_PROXY` nor `IRIS_DISABLED_TOOLS`, so a tool that variable turns off is on again under 0.24.0.
- **MCP clients:** run `npx -y @iris-eval/mcp-server@0.24.0 install <client>` for each client, then restart it. `install --list` names the clients. `install --upgrade` from 0.24.0 leaves a client that runs a newer version where it is.
- **Your database:** 0.24.0 opens a database 0.25.0 wrote, reads its verdicts, and keeps judging. Its Audit page lists a line 0.25.0 wrote to say a change was not made as an entry of its own, with `outcome=not made` in its details.
- **Every process at once:** move back all the processes that share the database or the Iris home ([which ones](#which-iris-processes-do-i-upgrade-together)).
