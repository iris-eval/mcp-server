# Plugin rules — a rule you wrote as code, loaded from a file you hash-pinned

The built-in rules ship in this package. Custom rules ([custom-rules.md](custom-rules.md)) are shapes deployed as JSON. A **plugin** is the third kind: an ES module you wrote, named in `config.json`, pinned by the sha256 of its file, and loaded at startup. It fires on every evaluation of its type exactly as a deployed custom rule does, its result is stamped like a built-in's, and `list_rules` names it under `plugins`.

## The contract

The module's default export (or a named export `plugin`) is:

```js
// ~/.iris/rules/no-competitor.mjs
export default {
  name: 'no_competitor_mention',          // lowercase snake_case, 2–64 chars; must not be a built-in's name
  kind: 'policy',                         // measurement | detection | inference | judgment | policy | verification
  mechanism: 'pattern',                   // formula | pattern | heuristic | model | external
  version: 1,                             // bump when the rule's meaning changes
  needs: ['output'],                      // output | input | expected | tool_calls | tool_outputs | tools_catalogue | cost | tokens | citations
  description: 'The output never names a competitor.',   // optional
  evalType: 'custom',                     // optional: completeness | relevance | safety | cost | custom (default custom)
  critical: false,                        // optional: a failing critical rule vetoes `passed`
  weight: 1,                              // optional
  evaluate(ctx) {                         // ctx: { output, input?, expected?, toolCalls?, spans?, tools?, costUsd?, tokenUsage?, ... }
    const hit = /\b(acme|globex)\b/i.exec(ctx.output);
    return hit
      ? { ruleName: 'no_competitor_mention', passed: false, score: 0, message: `names ${hit[0]}`, evidence: [{ type: 'span', source: 'output', start: hit.index, end: hit.index + hit[0].length, text: hit[0] }] }
      : { ruleName: 'no_competitor_mention', passed: true, score: 1, message: 'no competitor named' };
  },
};
```

`evaluate` returns the same shape a built-in returns: `passed` (boolean), `score` (0–1), `message` (string), and optionally `evidence`, `skipped` with `skipReason`. A skipped result says which kind of skip it is in `skipClass`: `"not_applicable"` where there was nothing to judge (what the rule reads was not sent, or its question does not apply to what was: an ask too short to read, an output too brief to measure), `"defeated"` where there was something to judge and the rule could not judge it, or `"config_invalid"` where the rule's own configuration is broken. A skip that says neither is read as a rule that could not judge what it was sent (`skipClass: "defeated"` on its row), which the verdict counts where the rule had to answer: a critical rule, one somebody asked for, a gate (the fourth layer of [the verdict](./api-reference.md#evaluate_output)). It is synchronous — the engine keeps every deterministic rule synchronous on purpose, so a rule cannot reach the network by construction.

Read `ctx`, and do not write to it: it is the evaluation's own, and the rules that run after yours are handed the same object and read what you wrote. A cost a plugin defaults for its own arithmetic is the cost a cost check after it judges. What the call carried is recorded before any rule runs, so nothing a plugin writes there is evidence that the call sent it, and what each rule lacked is read from that record.

Nine fields of a row are the engine's to write: `critical`, `criticalSource`, `kind`, `role`, `state`, `advisory`, `thresholdSource`, `asked` and `lacked`. It writes them from the plugin's declaration, the deployment's configuration and what the call carried, and one thing a result returns is read too: a result that carries a judge's record (`judge`) is read as a judgment, and its fire gates as a judgment's does. A returned result that sets one of the nine does not keep it. The count evidence a policy returns does not change what its fire does: Iris ships no number for a plugin, so whatever source a count names, a policy's fire gates. A deployment that wants a missing input to leave the verdict not checked names the input in `eval.requiredEvidence`.

## Naming it

```bash
openssl dgst -sha256 ~/.iris/rules/no-competitor.mjs     # or: shasum -a 256
```

```json
{ "eval": { "plugins": [{ "path": "./rules/no-competitor.mjs", "sha256": "<the 64 hex characters>" }] } }
```

Relative paths resolve against the Iris home (`~/.iris`, or `IRIS_HOME`), where `config.json` lives. The server, `--demo` and `iris-eval ingest` all load the same list, so the three doors cannot disagree about which rules run.

## What refuses startup

A plugin runs in-process with the server's privileges — that is the point of the hash. Each of these stops the process before any port is bound, with one sentence naming the path and the problem:

- the file cannot be read;
- the file's sha256 is not the pinned one (the sentence shows both — re-pin on purpose, or restore the file);
- the module cannot be imported, or its default export lacks the contract (the sentence names the field);
- the name is a built-in rule's, or another plugin's.

`iris-eval ingest` answers the same sentence on stderr and exits 2 before reading any trace.

## What a loaded plugin does

- Fires on every evaluation of its `evalType`, alongside the built-ins and the deployed custom rules.
- Its result carries `origin: "plugin"`, `kind`, `mechanism`, `ruleVersion` and an `uncertainty` stamped by kind: `policy` for a policy rule; for a detection or inference, `unmeasured` until the deployment's own labels measure it: twenty labels on its fires give it a local precision, shown on its results ([how that is measured](https://iris-eval.com/proof)).
- What its failure does follows its kind. A `policy` gates, critical or not: its `role` is `gate`, and a failure fails the verdict on the `policy_gate` basis, as a high-severity custom rule does. A `detection`, `inference`, `measurement` or `verification` reports: the verdict weighs a rule by a published accuracy, and a plugin's rule has none, so its `role` is `advisory`, and its failure is reported and scored but does not decide the verdict.
- `critical: true` makes a failing `detection`, `inference`, `measurement` or `verification` veto `passed` (`role: "veto"`, the `detector_veto` basis). To have a plugin report and not gate, declare it one of those four kinds and pin the file's new sha256; `eval.advisoryRules` takes built-in rules, not plugins.
- A `judgment` plugin runs on an evaluation that may call a paid provider, and no evaluation in this release may. On every other evaluation its row reads skipped, `skipClass: "defeated"`, with that reason, and because a judgment gates, the verdict is `unknown` with the plugin named, not `pass`. A check that runs on every evaluation declares another kind: a model you run yourself is an `inference` with `mechanism: "model"`, and `critical: true` makes its failure decide.
- A plugin that throws, or returns a promise (an `async` function does), a result without a boolean `passed`, a score outside 0–1 or no `message`, **skips that evaluation** as `config_invalid` naming itself. The server never goes down for a rule.
- `list_rules` lists it under `plugins` with its metadata, its path and its pinned hash — never its code.

## What it is not

Not sandboxed: a plugin is your code, running as the server. Pin what you have read. Not hot-reloaded: a changed file needs a re-pin and a restart, and a changed file without a re-pin refuses the restart — which is the guarantee.
