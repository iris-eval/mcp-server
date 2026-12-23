---
title: "Eval Drift: The Silent Quality Killer for AI Agents"
description: "Eval drift is the silent degradation of agent quality caused by upstream model changes you can't control. Learn how to detect and prevent it."
date: 2026-03-22
updated: 2026-12-22
author: Ian Parent
tags: [eval-drift, agent-eval, quality, mcp, vocabulary]
relatedPosts: [the-ai-eval-tax, self-calibrating-eval, the-eval-loop]
---

# Eval Drift: The Silent Quality Killer for AI Agents

Your agent worked perfectly last month. Your code hasn't changed. Your prompts are identical. But your users are complaining about quality, and you have no idea why.

Welcome to **eval drift** — the silent degradation of agent output quality over time, invisible to traditional monitoring, devastating in production.

## What Is Eval Drift?

Eval drift is what happens when your agent's quality scores decline without any change to your code, prompts, or infrastructure. Your dashboards show green. Your APM reports HTTP 200s. But the actual outputs — the things users see and depend on — are getting worse.

In traditional ML, we call this data drift or concept drift. The input distribution changes, or the world changes, and your model's predictions degrade. For LLM-based agents, both of those apply. But there's a third mechanism that's unique to the API-driven agent era: **provider drift**.

## The Provider Drift Problem

Upstream model providers — OpenAI, Anthropic, Google — update model weights, safety filters, and decoding parameters without public announcement. Your code stays identical. Your prompts stay identical. Outputs change anyway.

This is not theoretical. A [Stanford/Berkeley study](https://arxiv.org/abs/2307.09009v3) (Chen et al., 2023, revised October 2023) compared the March 2023 and June 2023 versions of GPT-4 on the same tasks. The results were alarming:

- The share of GPT-4's answers to 50 coding problems that ran as written fell from **52.0% in March 2023 to 10.0% in June 2023**. The paper's explanation is formatting: the June model wrapped its code in Markdown fences, and with that text removed, GPT-4's score went from 52% in March to 70% in June.
- Its accuracy at telling prime from composite numbers, on 1,000 questions with chain-of-thought prompting, fell from 84.0% to 51.1%
- On that prime-number task, its average answer shrank from 638.3 characters to 3.9

The paper's own summary is that "when and how these models are updated over time is opaque," and it warns that a shift like June's formatting "can be particularly challenging to detect when LLM's generated code is used inside a larger software pipeline."

In December 2023, an OpenAI account on X put it this way: "training chat models is not a clean industrial process. different training runs even using the same datasets can produce models that are noticeably different in personality, writing style, refusal behavior, evaluation performance, and even political bias" ([post of December 9, 2023](https://x.com/ChatGPT/status/1733329175342420380)).

> **Correction (2026-12-22):** This section first gave the study's results as code generation accuracy falling from 52% to 10% in three months, prime-number accuracy falling from 97.6% to 2.4%, and code answers shrinking from about 821 characters to under 4, and it said none of this came with a changelog or an API version bump. The figures above are from the paper's revised version (v3), worded as it reports them; the length figure belongs to the prime-number task, and where the post said nothing was announced, the paper says when and how the models are updated is opaque. The quotation was first given as OpenAI's response to an April 2025 update to GPT-4o; it was posted on December 9, 2023.

Your agent's quality is a function of a dependency you do not control, and a version you pin lasts as long as the provider keeps it. This is one of the key mechanisms behind [the eval tax](/blog/the-ai-eval-tax) — the compounding cost of unscored outputs.

## The Scale of the Problem

This isn't an edge case. A [2022 study in *Scientific Reports*](https://www.nature.com/articles/s41598-022-15245-z) tested 128 pairs of model and dataset and "observed temporal model degradation in 91% of cases."

> **Correction (2026-12-22):** This section first said 91% of ML models degrade over time, citing the journal through a vendor's blog, and added that model performance commonly degrades significantly within months. The study is now linked directly and quoted as it reports its result, a share of 128 pairs of model and dataset; the second line had no source and is cut.

Every external LLM API is a live, mutating dependency. A tool call your agent makes today can produce different results next month, potentially worse ones, and you won't know unless you're measuring.

## The Software Analogy

Think of it like a shared library that updates its behavior without changing its version number. In traditional software, we have semver precisely to prevent this. When a dependency changes, the version number tells you. You can pin versions. You can test upgrades.

With LLM APIs, there is no semver, and a pin holds for a time, not for good. The study above compared two dated versions of GPT-4 that OpenAI's API offered, "one snapshotted in March 2023 and another in June 2023," and OpenAI's [model page for `chat-latest`](https://developers.openai.com/api/docs/models/chat-latest) (read December 22, 2026) says snapshots "let you lock in a specific version of the model so that performance and behavior remain consistent." Three things still move under you:

- **A pinned snapshot is retired on the provider's schedule.** [OpenAI's deprecations page](https://developers.openai.com/api/docs/deprecations), read the same day, gives at least six months' notice before a generally available model is retired, "unless safety or compliance concerns require a faster timeline." It lists both versions the study compared under past deprecations, with shutdown dates of March 26, 2026 for `gpt-4-0314` and October 23, 2026 for `gpt-4-0613`. Moving to the replacement is a model change, and one to measure.
- **A name that is not a dated snapshot moves on its own.** The `chat-latest` model page says it "points to the latest Instant model currently used in ChatGPT. The underlying model snapshot will be regularly updated."
- **A hosted product has no version to hold.** On April 29, 2025, OpenAI wrote that it had "rolled back last week's GPT-4o update in ChatGPT" ([post](https://openai.com/index/sycophancy-in-gpt-4o/)). On May 2 it wrote: "Because we expected this to be a fairly subtle update, we didn't proactively announce it" ([post](https://openai.com/index/expanding-on-sycophancy/)).

The dependency changes under you, and you find out by measuring the outputs.

> **Correction (2026-12-22):** This post had said, here and above, that the model behind an API cannot be pinned or versioned. The study it cites compared two dated snapshots that OpenAI's API offered, and a snapshot can be pinned. What moves under a pin is set out above: snapshots are retired on the provider's schedule, a name that is not a snapshot follows newer models, and a hosted product can change with no version to hold.

## How to Detect Eval Drift

The pattern is straightforward — if you have the infrastructure:

1. **Establish a baseline.** Run evals at deployment and record the scores.
2. **Continue scoring on every execution.** Not sampling. Every call.
3. **Track the trend.** A 7-day rolling average of quality scores should be flat or rising.
4. **Alert on degradation.** When the rolling average drops below baseline, something changed — and it wasn't your code.

Detecting drift requires [high eval coverage](/blog/eval-coverage-the-metric-your-agents-are-missing) — you cannot spot a trend in data you are not collecting. The critical insight: eval scores must be **persisted over time**. A point-in-time score tells you how your agent is doing right now. A time series tells you whether it's getting worse.

## What Iris Does About This

Iris persists every eval result with a timestamp to SQLite. The dashboard exposes eval score trends over time — quality scores bucketed by the hour, by six hours or by the day, depending on the period you pick. The rules breakdown surfaces which specific eval rules are failing most often, sorted by pass rate so the worst problems surface first.

> **Correction (2026-12-22):** This paragraph first said the dashboard buckets scores by hour, day or week. Its buckets are an hour, six hours or a day.

When your agent's quality drifts, Iris makes it visible. A flat trend line means stable quality. A declining trend is the early warning that the industry currently lacks.

For the fastest detection, use [heuristic eval rules](/blog/heuristic-vs-semantic-eval) that run on every execution in sub-millisecond time, building the time-series data that makes drift visible. The alternative is finding out from your users. They'll notice before your monitoring does — unless your monitoring actually evaluates the outputs.

## The Bottom Line

Eval drift is not a bug in your code. It's a property of the environment your code runs in. Model providers will continue updating silently. The input distribution will continue shifting. The only defense is continuous evaluation — not once at deployment, not weekly spot checks, but on every execution, with scores persisted over time.

Name the problem. Measure it. That's how you stop it from killing your product in silence.

*For the complete picture, see our [Agent Eval: A Guide to Evaluating AI Agents](/learn/agent-eval).*

---

*Iris is an open-source MCP server: send it an agent run and ask for a verdict on quality, safety, and cost. Add it to an MCP client's config and every session lists its eval tools, for the agent to call inline with no SDK and no code changes. Try it: [iris-eval.com/playground](https://iris-eval.com/playground)*
