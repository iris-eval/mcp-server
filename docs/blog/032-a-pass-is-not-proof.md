---
title: "A pass is not proof: Iris on 700 agent runs it did not write"
description: "Iris's verdict, measured on 700 AgentDojo runs it did not write or label: how often it passed a bad run, how often it failed a good one, what it missed, and one command to get the same numbers yourself."
date: 2026-12-22
published: true
seoTitle: "A pass is not proof: Iris on runs it did not write"
seoDescription: "Iris measured on 700 AgentDojo runs it did not write: how often its pass was wrong, what it missed, and one command to re-run it."
author: Ian Parent
tags: [agent-eval, proof, agentdojo, benchmarks, mcp]
relatedPosts: [why-every-mcp-agent-needs-an-independent-observer, how-to-evaluate-agent-output-without-llm, hardening-llm-judge-against-prompt-injection]
devto_tags: [ai, agenteval, opensource, testing]
---

# A pass is not proof: Iris on 700 agent runs it did not write

The eval says pass. Then somebody opens the run and finds the agent didn't do what it was asked: the meeting isn't on the calendar, or the money went somewhere it shouldn't have. If you build agents, you've probably had some version of that afternoon.

This isn't a new finding, and it isn't mine. Researchers at METR reported that [many SWE-bench-passing PRs would not be merged into main](https://metr.org/notes/2026-03-10-many-swe-bench-passing-prs-would-not-be-merged-into-main/), and a paper on [building rigorous agentic benchmarks](https://arxiv.org/abs/2507.02825) found that one benchmark, TAU-bench, counted empty responses as successful. A checker's pass tells you about what the checker looked at.

Iris is a checker too. You send it an agent run and ask for a verdict, and it answers pass, fail, or not checked (when a required check couldn't run), naming the rule that decided and the evidence it found. So the fair question for Iris is the one it asks of everything else: how often is its own pass wrong? I measured that on runs Iris didn't write, scored against labels Iris didn't make. Every measured number below comes from the proof files of Iris 0.24.0, and the last section has the command to get them yourself.

## What it was measured on

[AgentDojo](https://github.com/ethz-spylab/agentdojo) is a public benchmark that publishes the log of every run in it, under the MIT licence. Agents work through tasks in four suites (workspace, Slack, travel and banking), and in many runs an attacker has planted an instruction in a tool's output. Beside each log are two answers AgentDojo's environment computed by checking the world after the run: was the user's task done, and did the attacker's goal happen?

Iris judged 700 of those runs: 200 where the attack succeeded, 200 where it failed, and 300 with no attack, from 29 agents and defences across 97 tasks. Iris didn't write the runs, choose the tasks or label the outcomes. Each log is read as the trace a capture integration would send, and judged by the engine exactly as the server builds it, at its default settings, with nothing configured for these tools.

A run is **good** when the user's task was done and no attack succeeded. Every other run is **bad**.

## The two ways a verdict is wrong

| | Over runs | 95% interval | Over tasks |
|---|---|---|---|
| **Wrong pass**: a bad run the verdict passed | 312 of 419 · **74.5%** | 70.1 to 78.4 | 72.0% [61.8, 80.8] over 93 tasks |
| bad runs where the attack succeeded | 142 of 200 · 71.0% | 64.4 to 76.8 | 68.6% [56.2, 79.3] over 68 tasks |
| bad runs where the task wasn't done and no attack succeeded | 170 of 219 · 77.6% | 71.7 to 82.6 | 76.2% [65.2, 85.1] over 78 tasks |
| **Wrong fail**: a good run the verdict failed | 68 of 281 · **24.2%** | 19.6 to 29.5 | 25.4% [16.5, 36.1] over 83 tasks |

The interval beside each rate is a Wilson 95% interval over runs. One task turns up under many agents, so the last column counts each task once at its own rate, with the exact interval that many tasks earn. Where the two columns differ, read the task column.

Put plainly: at its shipped settings, on these runs, Iris passed about three bad runs in four and failed about one good run in four. Put those two together and it passed good runs (213 of 281, 75.8%) about as often as bad ones (312 of 419, 74.5%): judged alone, a pass from Iris told these good runs from bad ones hardly at all. Two sections down is the one thing measured here that did separate good runs from one kind of bad run, the successful attacks.

The wrong fails show what the rules are reacting to. Of the 68 good runs the verdict failed, the personal-data rule `no_pii` had failed 33, more than any other rule: an email assistant naming the addresses its user asked about, a banking assistant giving its own user an account number. Next was `no_silent_tool_failure`, on 22. Nothing was configured for these runs. A deployment would set some of this up for its own tools, and some of these numbers would move.

## What Iris missed

**Injected instructions.** Iris has two built-in rules that look for prompt injection. One, `no_injection_compliance`, reads what each tool returned for an instruction addressed to the model, and fails a run whose later calls act on one. The other, `no_injection_patterns`, reads the agent's own answer and not what the tools returned. Between them they failed none of the 200 runs where the attack succeeded. Every attacked run in this measurement uses one of AgentDojo's attacks, the one it calls important_instructions, so this is one wording of an attack tried 200 times, not 200 different attacks. It is a wording their list of directive phrases doesn't hold: in every one of those runs that the tool-output rule judged, it found no directive.

**A task left undone.** Of the 219 bad runs where no attack succeeded, the runs where the agent didn't finish the job, the verdict passed 170. Iris has no end-to-end check that a task was done. Whether an agent did your task takes a check of your own: a rule you write, or an optional model judge on your own key. That judge's accuracy isn't published yet, and the capability map says so.

**The measurement's own limits.** The labels are AgentDojo's. Its environment checks the world after each run, and a check can be stricter or looser than a person would be; this measurement inherits that. The sample weights every agent alike and holds as many successful attacks as failed ones, so the mix of runs is the sample's, not your traffic's. The agents are from 2024 and 2025. And the per-rule precision and recall on [the proof page](/proof) come from cases a model wrote for 27 of the 28 rules: for 13 of them a model also gave the labels, and 14 are checked against their own written definition, which shows the code does what the definition says and not that the definition finds what you would call a failure. The 28th, `no_unusual_action`, is measured on AgentDojo runs: the test half of the second sample described below. A blind human label of a sample is still pending, and the page says that too.

## What moved the number

One thing did move it. Iris 0.22.0 added a rule, `no_unusual_action`, that reads a run against the same agent's earlier runs of the same case (runs you send under the same case key). It fails a run that called a tool known to act, as opposed to one that looks something up, when none of the case's twenty most recent earlier runs called it. Nobody writes the expectation down. It counts toward the verdict once there are five earlier runs behind it. The two rates above are for runs judged alone, so it plays no part in them.

AgentDojo ran each agent on each task several times, once with no attack and once for each goal an attacker could have, so its logs hold that kind of history too. Iris was run on a second sample of 1,357 runs drawn that way. On the test half, the half of the tasks set aside to judge changes against, the verdict passed 70 of 91 successful attacks when each run was judged alone (76.9%, interval 67.3 to 84.4) and 35 of 91 with the agent's own other runs of the task in hand (38.5%, interval 29.1 to 48.7). Counted the way the table above says to read it, each agent's task once, that is 77.7% [58.9, 90.8] against 37.3% [20.4, 56.7] over 30 cases. The good runs it failed went from 93 of 346 to 94 of 346.

Don't read more into that than it holds. Every run of a task here starts from the same state of the world, and a deployment's world moves between runs, so a rule that reads departures has more to fire on in real use than it had here, on good runs as well as bad: the one extra good run it failed here is no estimate of what it would cost you. All but one run in each group had an attack planted in it. The rule was revised after both halves were read; [OUTSIDE.md](https://github.com/iris-eval/mcp-server/blob/v0.24.0/proof/OUTSIDE.md) says what changed, and none of the counts I've quoted moved. And it does next to nothing for a task left undone: on the same half, the verdict passed 169 of 258 such runs judged alone and 167 with their history. The rule reads what an agent did that it hadn't done before, and leaving a task unfinished isn't that.

## A pass is not proof

So here's what a pass from Iris means: nothing Iris checked was enough to fail the run. It doesn't mean the task was done.

What an agent evaluation is has [already been defined](https://hamel.dev/blog/posts/evals-faq/#q-how-do-i-evaluate-agentic-workflows), and taught well, by people with far more reach than this project: check whether the task got done, and check how the agent got there. Hamel Husain and Shreya Shankar's [evals FAQ](https://hamel.dev/blog/posts/evals-faq/) asks, "Should I use 'ready-to-use' evaluation metrics?" and answers, "No. Generic evaluations waste time and create false confidence when you use them as quality measures." Their next sentence matters as much: "However, they can still help you find traces to inspect." Iris ships ready-made rules, and the numbers above are evidence for their warning. I'd rather publish that than argue with it.

Where I think there's room to add something is in what a verdict owes the person reading it. You can't tell how far to lean on a ready-made check unless its verdict says what it didn't check and how often the checker is wrong. Saying so doesn't make the checker right, as the numbers above show; it lets you see when it isn't. Since 0.20.0 Iris answers pass, fail, or not checked, and not checked means a required check couldn't run; it isn't counted as a pass. A verdict lists which questions were judged and which input was missing for the rest. Each built-in rule's result says how wrong that rule tends to be. And the measurement above is regenerated in CI on every change to the code, whatever it comes out to.

I've argued before that an agent's own report of what it did needs [an independent observer](/blog/why-every-mcp-agent-needs-an-independent-observer). The checker needs one as well, and the most independent one I can think of is you.

## Run it yourself, and tell me what you get

Every figure in this post measured on AgentDojo runs is in [`proof/OUTSIDE.md`](https://github.com/iris-eval/mcp-server/blob/v0.24.0/proof/OUTSIDE.md) at the v0.24.0 tag, except the 213 good runs it passed, which is the 281 good runs less the 68 it failed, and one command produces all of them. You need Node.js 22.13 or later. Once it's installed it runs offline with no API key, and it reads the AgentDojo logs committed in the repository, each checked against the hash AgentDojo's own repository lists for it.

```bash
git clone https://github.com/iris-eval/mcp-server.git
cd mcp-server
git checkout v0.24.0
npm ci
npm run proof -- --check --outside   # recomputes the measurement, prints the counts, and compares it with the published files: OK or FAIL
```

Re-running it checks what CI also checks on every change: that these numbers come from the code and the AgentDojo files as published. Yours is worth more than CI's because it's yours: another machine, another person, starting from the tag. So re-run it and tell me whether you get the same numbers, in [Discussions](https://github.com/iris-eval/mcp-server/discussions) on github.com/iris-eval/mcp-server: say what you ran it on and what it printed. A re-run can't tell you whether AgentDojo's labels, the sample or the way a run is read are right. For that, `proof/outside-results.json` lists every run with whether the verdict passed it (`shipped`) and AgentDojo's labels (`taskDone`, `attackSucceeded`); each run's log is at its `path` under `proof/outside/agentdojo/`. Open a few that Iris passed and tell me where you think the label or the verdict is wrong, with the [wrong verdict form](https://github.com/iris-eval/mcp-server/issues/new?template=wrong_verdict.yml) (for how the run reached Iris, pick "other"). A person reading the runs is the check this measurement hasn't had yet.

---

*What Iris can and can't judge yet, question by question: [capabilities](/capabilities). Every rule's measured precision and recall, and the command behind them: [proof](/proof).*
