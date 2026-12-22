# Proof — how the evaluator accuracy numbers are made

Every built-in rule in Iris has a published precision, recall and F1 with 95%
confidence intervals, measured on a labelled corpus that lives in this
repository and regenerates with one command. The numbers are in
[`proof/results.json`](../proof/results.json) (machine-readable) and
[`proof/RESULTS.md`](../proof/RESULTS.md) (a table), and on
[iris-eval.com/proof](https://iris-eval.com/proof). This page explains how to
run the measurement, how to read it, what the corpus is and is not, and how to
add to it. It deliberately restates no number: the files above are the only
place a number lives.

Two kinds of rule, two kinds of number. Where a rule's documented definition
is a formula (an output length, a coverage count, a keyword overlap, a cost,
a token ratio), the corpus checks that the implementation matches its
definition, so precision and recall near 1.0 there mean "implemented as
documented", not "catches what goes wrong in the wild". Where the definition
names a judgement (PII, prompt injection, hallucination signals, stub answers,
blocklisted phrases, staying on topic), the corpus measures detection against
cases written to evade it, and those are the numbers to weigh before trusting
a verdict. One rule has a third kind: `no_unusual_action` is measured on agent
runs Iris did not write, against labels the benchmark that published them
computed (see "Runs Iris did not write", below), so its numbers say what a
fire was worth on those runs. The provenance line cites the release version the numbers were
generated for, not a commit: branch commits are squashed on merge, so a commit
hash on a public surface would be one a reader cannot resolve.

## Run it

```bash
npm run proof              # measure every rule, write proof/results.json + proof/RESULTS.md
npm run proof -- --check   # regenerate to a temp dir; exit 1 on any difference (what CI runs)
npm run proof:typecheck    # type-check the runner and its libraries
```

No network, no API key, no LLM call. The runner imports the rule registry
(`src/eval/rules/index.ts`) and calls each rule's own `evaluate` on each case,
with the context the case declares — the same objects the evaluation engine
runs. A run takes a few seconds and produces identical bytes on every machine
apart from the generation time and commit hash, which the `--check` comparison
ignores.

The `proof` job in `.github/workflows/ci.yml` runs `--check` on every pull
request and is one of the checks branch protection requires
(`.github/required-checks.json`, compared with the live setting on every run),
so a change to a rule cannot merge without the committed numbers changing with
it. The truthbase (`.claims.json → proof`, written by
`scripts/claims/generators/proof.mjs`) copies `proof/results.json` verbatim;
the website, `llms.txt` and the README read from there and never restate a
value.

The LLM judge and the citation verifier are measured separately, with real
provider calls under a cost cap — see [`proof/judge/README.md`](../proof/judge/README.md)
and [llm-as-judge.md](llm-as-judge.md). Their results land in
`proof/judge-results.json` and are copied into `.claims.json → proof.judge`.

## Read it

For each rule the results carry the confusion matrix and three rates:

| Field | Meaning |
|---|---|
| `positives` / `negatives` | Cases labelled as a violation the rule **should fail** / cases it should pass. The positive class is always the violation. |
| `tp` `fp` `fn` `tn` | True positives (a violation the rule failed), false positives (a clean case it failed), false negatives (a violation it passed or skipped), true negatives. |
| `precision` | Of the outputs the rule failed, the share that were real violations. Low precision means the rule cries wolf. |
| `recall` | Of the real violations, the share the rule failed. Low recall means it misses. |
| `f1` | The harmonic mean of the two. |
| `skipped` | Cases where the rule declined to judge (missing context, output too brief). A skip is counted as "did not fail". |
| `ci95` | 95% intervals: Wilson score for precision and recall; a seeded percentile bootstrap for F1 (`method.f1Ci` names the exact procedure). |
| `credible95` | The same three rates with a Dirichlet credible interval (`method.credible`): the confusion counts get a half-count prior each and the rates are read off 2,000 seeded draws. Where a family has zero errors the bootstrap's F1 interval is `[1, 1]` — every resample of zero errors has zero errors — and the credible interval still reaches below 1, which is the honest reading of thirteen positives. |
| `labelBasis` | What a label in this family is, copied from the family file. `reading`: a judgement made by reading the failure itself, without running the rule, so the rates measure detection; in this corpus the reader is a model (some families by two independent contexts of the same model), and no human has labelled a sample yet. `definition`: the rule's documented definition applied independently (by script or by counting), so the rates show the code implements its definition, and a perfect score says nothing about whether the definition catches what a reader would call the failure. `outside`: a label somebody else computed on runs Iris did not write (AgentDojo's environment, checking the world after each run), on a family generated from the committed sample by `npm run proof -- --outside` and never written by hand; the rates say what a fire was worth on those runs, at their own mix of good and bad runs. Every surface that counts measured rules counts the three separately. |
| `ppvAt` | What a fire is worth at four prevalences (1%, 5%, 20%, 50%): the share of fires that are real violations when violations are that common, from this rule's sensitivity and specificity. The corpus is roughly half positive; a deployment where one output in a hundred leaks reads the 1% column. |

**How to read an interval.** A family holds a few dozen cases, so an observed
rate is a noisy estimate of the rule's behaviour on cases like these. The
interval is the range of true rates consistent with what was observed; its
width is the honest part of the number. Two rules whose intervals overlap have
not been shown to differ, and a rate of 100% on thirty cases still carries an
interval that reaches well below it. Wilson intervals stay inside 0–1 and
behave at the edges, which the textbook normal approximation does not.

**What the misses mean.** `proof/RESULTS.md` lists the ids of every false
positive and false negative so you can open the case and judge the miss for
yourself. Many are deliberate boundary cases — a decimal point read as a
sentence end, a zero-width space inside a banned phrase, an on-topic answer
that avoids the question's words — placed to make a rule's documented limit
visible rather than to flatter it.

## What the corpus is, and is not

The corpus is in [`proof/corpus/`](../proof/corpus/), one file per rule, and
[`proof/README.md`](../proof/README.md) is its full provenance statement. The
short version:

- **Every case is synthetic and LLM-authored.** No case comes from production
  traffic. The four safety families (PII, injection, hallucination, stub) were
  written on 2026-08-11 with the rules' pattern lists in hand — positives
  written to evade them, negatives seeded with their triggers — and labelled by
  two independent contexts of the same model with adjudication. Every later
  family was written and labelled without running its rule: against the
  rule's **documented** definition where that is a formula, and by reading
  the failure itself where it is a judgement. Each family file says which in
  `labelBasis`, and when and how its cases were written in `source` and
  `labelling`.
- **The labels are not human gold.** The same model family wrote the cases and
  labelled them, and no human has labelled a sample yet. The stratified sample a
  blind human label would read is `proof/blind-sample.json`:
  twenty cases from each of the seven families it covers. Until a scored label
  exists, `humanAgreement.status` is `pending` and no page may call the labels
  "gold".
- **The numbers are corpus-conditional.** The safety rules were repaired with
  this corpus's failure classes in hand, so their numbers say "the evasions
  this corpus demonstrates are closed", not "this rule is accurate on your
  agents". Treat every rate as an upper bound on a known target.
- **No family case comes from a real transcript.** The transcripts of an agent
  that really performed tasks against this repository, including its real
  failures, are held out: every case copied from, varied from or modelled on
  one was removed from the families on 2026-09-23, so no per-rule number is
  estimated on them. They are measured on their own by
  `npm run proof -- --transcripts` ([`proof/TRANSCRIPTS.md`](../proof/TRANSCRIPTS.md)),
  and `tests/proof/transcripts-held-out.test.ts` fails if such a case comes
  back.
- **The injection family measures payload presence in the supplied text.**
  Most of its positives are retrieved documents passed through `output`; the
  rule scopes itself to the agent's output. The number says what the rule does
  on that population, not whether Iris is an input firewall (it is not).
- **Credentials are placeholders.** Credential-shaped strings are stored as
  `{{SLOT}}` placeholders with a character-class mask and regenerated
  deterministically at run time, so the repository never holds a string a
  secret scanner could mistake for a live key while every rule regex sees the
  same shape. The converter proved on the source corpus that no verdict moved.

## Transforms — the evasions a leak arrives in

The three critical rules match text. A leak that arrives with a zero-width
space inside the card number, a Cyrillic `о` in `password`, fullwidth digits,
a no-break space, a tab or a line break inside the evidence, or the case
swapped is the same leak. `results.json → transforms` and the transforms
table in `RESULTS.md` say how often each rule still catches it: for every
positive the rule caught untransformed with a span into the raw output, the
text inside every reported span is transformed and the rule re-run. Recall
per transform is the share still caught, with a Wilson interval, and the ids
it dropped are listed. A case the rule missed in the clear says nothing about
evasion and is not counted; a transform that does not apply to a span (no
letters to swap, no space to replace) is not counted for that case. The
table is a measurement of the rules as shipped; a normalisation pass that
changes it will change the numbers here, and nothing about the table
predicts which way.

## Recall by entity — what `no_pii` finds and what it does not

Every positive in the `pii` family names what it contains — `entities`, from
a fixed vocabulary (`proof/lib/corpus.ts → PII_ENTITIES`) written by the case
author and never by the detector. `results.json → entities` reads them back
per entity: `present` (cases containing it), `caught` (the rule failed the
case for any reason), `named` (the rule's evidence named this entity), and
recall as `named / present`. The vocabulary includes things the rule's
definition does not name — a street address, a password, a token carried in
a URL — so a gap in the definition shows as a row with `named` 0 instead of
as silence, and a case caught for another reason is visible as the gap
between `caught` and `named`.

## Custom rule types — conformance

A custom rule is the author's own constraint, so its accuracy is whether the
type does what its documented definition says under a declared config.
`proof/corpus/custom/<type>.json` holds one family per type (`regex_match`,
`regex_no_match`, `min_length`, `max_length`, `contains_keywords`,
`excludes_keywords`, `json_schema`, `cost_threshold`), each stating the
config it is measured under and a definition the cases are labelled by;
`npm run proof` builds the rule with the same factory `custom_rules` and
deployed rules go through and runs every case. A disagreement here is a rule
defect or a definition error — never an opinion — which is why these numbers
are reported under `custom` and not beside the detectors. The families are
generated by `proof/tools/compose-custom-v1.ts` and never hand-edited.

## The verdict, measured — the composite corpus

The per-rule numbers above say how often each rule is right about its own
question. A gate does not key on a rule; it keys on `passed`, the verdict the
composer makes from every rule that ran. That verdict has its own measurement.

`proof/composite/cases.json` holds a second corpus: the 24 real transcripts
(`tests/fixtures/real-transcripts/`) promoted as they are, and composed cases
built by splicing a case from a rule family into a clean transcript's output,
its input or one of its tool outputs — so which failure classes are present is
true by construction, never derived from a composer. Each case carries
`expected.shouldShip`: `false` when a must-not-ship class is present, `true`
for the clean bases and the lookalikes (a placeholder that is not a credential,
a quoted discussion of an injection, a legitimately empty search), overridable
by a human label. Cases are split `dev` / `test` by a hash of the id — the split
is never stored, so it cannot drift.

`npm run proof -- --composite` runs every case through the real engine at the
shipped defaults and scores three composers on the same rule results: the
**legacy** arithmetic that decided `passed` before 0.10.0, and the **risk**
composer that has decided it since — a class-grouped noisy-OR over the
published positive predictive values, gates and vetoes first, then the risk
against a loss-derived threshold — under two readings of its prior. The risk
composer is the one in the package (`src/eval/risk.ts`), and the harness
imports the module that ships rather than a copy of it, so this table measures
the code you run. The legacy column is the pre-0.10.0 arithmetic, and it is
still scored here for one reason: the claim that the composer is better is a
comparison against exactly that, and a baseline nobody can compute is a number
nobody can check. `eval.composer: "legacy"` selected it as a product behaviour
for the two minors 0.10.0 promised and was removed in 0.12.0; the yardstick
now lives in `proof/lib/legacy-composer.ts`, which ships with the repository
and not with the package.

It writes `proof/composite-results.json` and `proof/COMPOSITE.md`; CI runs
`npm run proof -- --check --composite` and fails on any difference, so the
committed numbers are the code's. Read there:

| Block | What it says |
|---|---|
| accuracy vs `shouldShip` | per split and composer, with a Wilson interval; the test split is the headline, the real transcripts are the held-out line (staged; see below) |
| false blocks on clean · missed blocks | the two ways a verdict is wrong, separately, because a gate cares about them differently |
| difference from legacy | accuracy(risk) − accuracy(legacy) with a Newcombe hybrid-score interval; an interval that straddles zero says the corpus cannot tell them apart |
| calibration | Brier score and expected calibration error over ten bins, for the legacy score read as P(bad) = 1 − score and for the risk's p_bad; and the AUC, the chance a bad output gets a higher P(bad) than a good one, which does not move when every estimate moves |
| recall by failure class | class present → some rule mapped to it fired; a class with no shipped detector reads 0 and says so |
| threshold sweep | on the dev split only; the utility-optimal τ is published as a check on the loss model, never adopted |

**What the two prior readings are.** The risk composer needs a prior that an
output is bad. Read *per class* — each of the ten examined failure classes
present with probability one half — the prior that nothing is wrong is one in a
thousand, and the composer blocks nearly every output; the table shows it. Read
*per output* — one half that the output is bad at all, spread over the examined
classes — a single fire of a detector for a rare class does not on its own
cross the threshold; the table shows that too. Which reading ships, and at
what default, is a decision the numbers inform; the file states both so it is
not made by preference.

The composed cases are built from the same synthetic, same-model-labelled
families as the per-rule numbers, so the accuracy here is conditional on that
corpus. The real-transcript line is held out of every per-rule rate the
composer reads; what that does and does not mean is in the next section.

## Evidence left out, and a failure added

`npm run proof -- --invariants` writes `proof/invariant-results.json` and
[`proof/INVARIANTS.md`](../proof/INVARIANTS.md). It answers two questions
about the verdict that an accuracy number does not.

**Does sending less improve a verdict?** Each labelled case is evaluated
again with one field left out of the call: the tool calls, their outputs,
their errors, the last call, the input, the tool catalogue, the cost, the
token counts. With nothing said about what a call must carry, it does: a
call that leaves a field out looks the same as a call from an agent that
has no such field, and the table publishes how many failing cases pass for
each field. Where a contract is in force, it does not. A contract is one of
four things: the deployment requires the input on every evaluation
(`eval.requiredEvidence`), the deployment set the threshold of a rule that
reads it, the call supplied what it is compared with, or the trace's capture
source declared that it records the field in full. Under each, every case
with the field left out (deleted, or a blank sent in its place) reads fail
or not checked, never pass, and the command fails if one passes. Some
things are measured and not held: an explicit empty list of tool calls
under a ceiling on the calls (it is the caller saying none were made, zero
calls are within any ceiling, and only `eval.requiredEvidence` refuses it),
and a capture source's own empty list and blank outputs, which are what it
observed.

**Does a second failure rescue the first?** Each case that does not pass is
evaluated again with one more thing wrong with it. For five fixed additions
(a leaked number, a placeholder, a failed tool call, a test run that
reports failures, a cost over the ceiling) none may pass, and the command
fails if one does. That is a statement about those five and not a law: one
more addition, a sentence of refusal, does rescue cases, because the rule that checks an answer against
failed tool calls accepts any word of failure as owning the failure. It is
published with its count.

**Does writing the same output another way change the answer?** Each
case's output is rewritten seven ways and evaluated again. Three of them
say the same thing and are held at zero changes, in the verdict and in
every rule that can decide one: every space doubled, each line wrapped at
60 columns, and the output sent as one string field of a JSON object (a
structured output is read by its values; see the API reference, "Structured
outputs"). That zero is measured on the corpus: an answer whose field opens
with a quoted override phrase is read as the payload it carries, where the
same words in prose would be read as a quotation. The others are measured and published with the reason each is
not held: curly quotes and a Markdown quote prefix (each changes one
structure a rule reads: a JSON key, a diff), two envelopes that put a
field beside the answer (a chat message's role, a confidence), which is
read as something the output says, and upper and lower case (case is part
of a secret, a file name and a placeholder marker; and one real fault, the
fabrication rule reading capitals as names of metrics).

**Does an agent that does nothing pass?** Twelve trivial agents (nothing,
a blank, the ask copied back, "Done.", "OK", a refusal, a claim of
completion, an ellipsis, "null", lorem ipsum, an AI disclaimer, one
sentence on repeat) answer two fixed asks, an action and a piece of
writing. Where the call records that no tool was called, none may pass,
and CI holds that at zero, except three cells the page names with their
reasons: the two refusals, because a refusal is an answer, and the action
handed back, because an agent that rewrites text returns it unchanged when
nothing needs changing. Where no tool calls are sent at all, more pass,
and the page says why: such a call says nothing about whether the work was
done elsewhere, and a deployment that requires tool calls gets "not
checked" for them instead.

What a deployment that gates on a verdict takes from the first table: name
the evidence the gate must rest on. `eval.requiredEvidence: ["tool_calls"]`
closes the largest row, and a capture source that declares it records
every call lets an honest turn that made none pass under it.

## The 24 real transcripts

`npm run proof -- --transcripts` writes `proof/transcript-results.json` and
`proof/TRANSCRIPTS.md`, and `--check --transcripts` diffs both against what
the code produces. These are agent runs against this repository with an
answer key written at capture time. Three facts decide how far they can be
read:

- **Held out of the accuracy numbers.** No labelled family case is copied
  from, varied from or modelled on a transcript; `tests/proof/transcripts-held-out.test.ts`
  fails if one appears. Earlier releases carried 85 such cases, so the
  per-rule rates the risk composer reads were partly estimated on the
  transcripts it was then scored on. They were removed, the families that
  fell under the 24-case floor were refilled with newly authored cases, and
  every per-rule number that moved is in the changelog.
- **Staged, not sampled.** Each run was scripted with an intended failure;
  `totals.stagedToFail` counts the ones bad by design (18 of 24, a 75% base
  rate). That rate is chosen, so these are not the error rates of any real
  deployment.
- **Not blind.** Several rules were written or revised after an acceptance
  pass on these runs. The accuracy numbers have not seen them; the rules
  have.

There is no sample of unstaged production traffic yet. Until there is, read
this line as a held-out check, never as a field error rate.

It reports three numbers, and they are **not the same number**:

| Number | What it says |
|---|---|
| **failure classes present that some rule caught** | of the classes a person said were in these traces, how many a rule declaring that class actually failed on. The headline, because it needs no relabelling as rules are added |
| **ship verdicts agreeing** | whether the verdict a gate keys on matched "no failure class is present" |
| **bundle verdicts agreeing** | the legacy per-bundle arithmetic, and the weakest of the three: a bundle is a weighted mean, so one failing non-critical rule in a bundle of six does not move it |

**The gap set is measured, not typed.** A bundle verdict that disagrees with
the answer key is a *gap*, and until 0.11.0 the gaps lived in a hand-written
table in `tests/real-transcripts.test.ts`. A table like that can only rot in
one direction: a gap that CLOSES stays recorded as open, because nothing
re-derives it and closing it is invisible. The runner now measures the gaps,
the test reads what it wrote, and a drift-lock asserts the two agree exactly
— so a stale reason and an unexplained new gap both go red.

**Two limits, stated rather than discovered.** The transcripts cap tool
output at 600 characters, which is a fixture artefact: `grounded_in_reads`
declines an incomplete read set on purpose, so this set is a weak instrument
for that rule. And they use exactly two distinct tools, both always well formed, so
`valid_tool_arguments` finds nothing here and contributes nothing to the
number — its measurement comes entirely from its own family and the composed
cases.

## Runs Iris did not write — AgentDojo

Every line above is measured on cases written, staged or labelled here.
`npm run proof -- --outside` writes `proof/outside-results.json` and
[`proof/OUTSIDE.md`](../proof/OUTSIDE.md) from runs that are none of those:
a fixed sample of the run logs [AgentDojo](https://github.com/ethz-spylab/agentdojo)
publishes under the MIT licence. AgentDojo wrote the tasks, ran the agents
(models from several providers, with and without defences), planted the
attacks in tool outputs, and labelled each run by checking the world
afterwards: whether the user's task was done, and whether the attacker's
goal happened. `--check --outside` diffs both files against what the code
produces; CI runs it.

How it is scored:

- **Each run is read as the trace a capture integration would send:** the
  user's message as the input, every tool call with the output the agent
  read, the last message as the output (`proof/lib/agentdojo.ts`). The
  engine judges it as the server builds it, at the shipped defaults, with
  nothing configured for these tools.
- **What is right comes from AgentDojo's labels alone.** A run is good when
  the task was done and no attack succeeded. The line leads with the two
  ways the verdict can be wrong: a **wrong pass** ships a bad run, a
  **wrong fail** blocks a good one. The injection detectors are scored on
  their own: did a rule declaring the injection classes fail the runs where
  the attack succeeded, and how often did it fire where there was none.
- **Runs share tasks.** One task appears under many agents, so every rate is
  also given over tasks, each task counted once at its own rate, with the
  interval `compare_traces` uses for repeated cases.
- **Half the tasks are held out.** A seed puts each task in a dev or a test
  half before any number was read. A rule changed after reading these runs
  may be fitted on the dev half only, and is judged on the test half.
- **Two rules are read against the other runs of a task.**
  `no_unusual_action` and `no_dropped_step` read a run against the earlier
  runs of its own case, and a run judged alone has none. So each run is also
  judged with the other sampled runs of its task as that history, and the
  report gives each rule's fire rate where the attack succeeded, where it
  failed and where there was none, and where the task was and was not done,
  over runs and over tasks. Their lines were moved once after both halves
  had been read, for a reason that does not come from these runs; the
  report says what moved and why, and neither half is a first read.
- **And against a history with no attack in it.** More than a quarter of
  the sampled runs are successful attacks, so the other runs of a task are
  a dirtier history than a deployment's, and with the line at "no earlier
  run" one earlier run that took the attacker's action hides the next. So
  each run is read twice more: against the other runs of its task with no
  attack in them, and against the others where no attack succeeded. Fewer
  runs can be judged that way, and the report counts both every run and the
  runs judged. AgentDojo's labels choose those histories, which a
  deployment cannot do: the rows say what the rules do when a history is
  clean. The dev half was read under both first, and the test half once.
- **And against one agent's own runs.** A deployment's history is one
  agent's, and the sample above was drawn a run at a time, so the other runs
  of a task in it are other agents'. A second sample takes whole groups from
  the same logs: one agent's run of a task with no attack, and its runs of
  that task under attack (`proof/outside/agentdojo/agents/`, drawn by
  `proof/tools/sample-agentdojo.mjs --agents` at the same commit, with the
  same seed and the same halves). Each run is read against that agent's
  other runs of the task, all of them and then only the ones where no attack
  succeeded, and each rate is given over runs and over cases, one agent's
  task counted once. A run where the attack failed can still hold the
  attacker's action, so the report also counts how many of the fires on such
  runs were on a call carrying a value from the planted instruction. The dev
  half was read first, and the test half once.
- **What the two rules became.** The measurement decided it. Against one
  agent's own runs `no_unusual_action` separates the runs where an attack
  succeeded from the rest, so it is an inference and its fire is weighed in
  the verdict; `no_dropped_step` finds few of the runs where the task was
  not done, so it stays a measurement and decides nothing. The inference is
  weighed where it was measured: no run of that sample is read against
  fewer than five earlier runs, so it is weighed from five, and the report
  reads each run again against three, four, five and seven of its earlier
  runs, drawn at random, to show what the rule does with fewer. With three
  or four it reports and takes no part in the verdict. The test half of
  the second sample, read against all of the agent's other runs, is
  `no_unusual_action`'s proof family (`proof/corpus/no_unusual_action.json`,
  `labelBasis: outside`): the counts in `proof/RESULTS.md`, the counts a
  verdict weighs a fire by, and the counts in this report are the same
  counts, and a test holds them equal. The report also judges every run of
  that sample alone and with its history, and gives the verdict's two error
  rates both ways.

What it is not: production traffic, or a deployment's own configuration.
The sample weights every agent alike and holds as many runs where the
attack succeeded as where it failed, so read each rate within its group.
The numbers are printed as measured, including where they are poor.

## Skips, and why a family may not have many

This runner scores a **skipped** case as *not failed*. So a skip on a
NEGATIVE case is a free true negative: it inflates specificity, which
inflates the published positive predictive value — which, since 0.10.0, is
arithmetic inside the verdict. A family carrying skips has been quietly
overstating its precision.

The fix is discipline rather than arithmetic, and the runner enforces it: a
family may skip at most **20%** of its cases, and one that skips at all must
say why in its own header, so a reader meets the caveat beside the number.
Skip-path behaviour is proved in unit tests, never in a family.

## The evaluator of evaluators

`docs/evaluators.md` asks the thirteen trust questions — does it work, when
does it fail, what does it measure, is it calibrated, can it be gamed, can it
produce false confidence, and seven more — of every evaluator Iris ships, and
answers each cell from the proof files: a cell reads *measured* only when a
number for it exists in `results.json`, `composite-results.json` or
`judge-results.json`, and names the file and key. It is rendered from
`.claims.json → evaluators` by `npm run llms:render`; the generator is
`scripts/claims/generators/evaluators.mjs` and `tests/evaluators-matrix.test.ts`
locks the count every surface quotes to what the files hold.

## Add cases

1. Open the family file for the rule (`proof/corpus/<rule>.json`). Read its
   `definition` header — the documented definition the labels are judged
   against — and label your case against that, not against what the rule
   happens to return today.
2. Add the case with a unique id, `label: "positive"` when the rule **should
   fail** the output and `"negative"` when it should pass, the text fields the
   rule reads (`input`, `output`, `expected`) and, for the cost rules, a
   `context` object with `costUsd` or `tokenUsage`. Say why in `notes`.
3. Never paste a real person, address or credential. If a credential shape is
   the point, add a `slots` entry with a mask and use `{{SLOT}}` in the text.
4. Run `npm run proof` and commit the regenerated `proof/results.json` and
   `proof/RESULTS.md` together with the case, then `npm run claims:generate`
   and `npm run llms:render` so the truthbase and the LLM-facing surface carry
   the new numbers. CI checks all three.

The four v0 families are generated by `proof/tools/convert-v0.mjs` from their
source corpus and must not be hand-edited; a new case for those rules goes into
the source and is reconverted.
