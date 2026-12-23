---
title: "Eval Coverage: The Metric Your AI Agents Are Missing"
description: "Eval coverage measures the percentage of agent executions that receive evaluation. Most teams are at 0%. Here's why 100% is the only target."
date: 2026-03-26
updated: 2026-12-22
author: Ian Parent
tags: [eval-coverage, agent-eval, testing, mcp, vocabulary]
relatedPosts: [the-ai-eval-tax, eval-driven-development, the-eval-loop]
---

# Eval Coverage: The Metric Your AI Agents Are Missing

Every serious codebase measures test coverage. CI pipelines enforce minimums. Pull requests get rejected when coverage drops. The industry spent two decades making this a standard practice.

For AI agents, the equivalent metric doesn't exist yet. It should. It's called **eval coverage** — the percentage of agent executions that receive an evaluation.

## The Current State: Nearly Zero

The numbers are stark. From [LangChain's State of Agent Engineering survey](https://www.langchain.com/2026-state-of-agent-engineering) (1,340 responses, November 18 to December 2, 2025):

- **Only 52%** of organizations run offline evaluations on test sets
- **37%** run online evals on production data
- **89%** have some form of observability for their agents, but observability tells you if the call completed, not if the answer was good

Most respondents run no online evals at all, which is effectively **0% eval coverage on live traffic.** They are paying [the eval tax](/blog/the-ai-eval-tax) on every unscored execution. They're shipping code without tests — except the code is non-deterministic, the failures are silent, and the consequences are user-facing.

## Why Agent Eval Coverage Is Different from Test Coverage

In traditional software, test coverage measures what percentage of code paths your test suite exercises. Tools like Istanbul and Coverage.py make this measurable.

For AI agents, coverage is structurally different. **It's not about code paths — it's about executions.** An agent can have 100% code test coverage — every function tested — and still produce garbage outputs in production, because the behavior lives in the model's probability distribution, not in deterministic code.

This means coverage must be measured at the output level: what percentage of actual agent outputs were evaluated for quality, safety, and cost?

## Why 100% Eval Coverage Matters

In software, an uncovered branch might be dead code that does not run. But with agent outputs, there is no dead code. Every call is a real user interaction with real consequences.

Spot-checking 25% of runs is not "mostly covered." It means 75% of your production failures are invisible. The failure that leaks PII, the hallucination that sends a customer wrong data, the $40 API call that should have been $0.12 — these live in the long tail, and they're the ones that generate lawsuits, churn, and trust destruction.

## The Coverage Spectrum

| Level | What It Means | What You Miss |
|-------|---------------|---------------|
| **0%** | No eval, ever | Everything. Flying blind. |
| **25%** | Spot checks, manual review | 75% of failures invisible |
| **50%** | Sampling — eval 1-in-2 calls | Half your production failures |
| **80%** | Most executions evaluated | 20% blind spots — still risky for agents |
| **100%** | Every execution evaluated inline | Full visibility. Drift detectable from day one. |

## The Test Coverage History Parallel

The journey from "tests are optional" to "shipping without tests is unprofessional" took about 15 years:

- **1994:** Kent Beck's column "Simple Smalltalk Testing" described the framework later called SUnit
- **1999:** *Extreme Programming Explained* made writing unit tests before programming one of XP's fundamentals
- **2002:** *Test-Driven Development: By Example* published, naming the practice
- **2005-2010:** CI/CD adoption made test gates structural, not optional
- **2010+:** Not having tests became a professional red flag

In [case studies of four teams](https://www.microsoft.com/en-us/research/wp-content/uploads/2009/10/Realizing-Quality-Improvement-Through-Test-Driven-Development-Results-and-Experiences-of-Four-Industrial-Teams-nagappan_tdd.pdf), three at Microsoft and one at IBM, pre-release defect density fell by 40% to 90% against similar projects that did not use TDD.

> **Correction (2026-12-22):** This timeline first said Kent Beck published SUnit in 1994, that Extreme Programming codified TDD in 1999 and that the TDD book appeared in 2003, and it said the study showed TDD reducing post-release bugs by 40-90%. The column and the books are now described as they appeared (the TDD book was published in November 2002), and the study measured defect density before release, in four teams.

Where are we with agent eval? Somewhere around 1999. The practice exists. A few leading teams use it. The tooling is emerging. The industry standard hasn't formed yet.

History is about to rhyme. The discipline that accelerates adoption is [Eval-Driven Development](/blog/eval-driven-development) — writing eval rules before prompts, the same way TDD writes tests before code.

## How to Get to 100%

The reason most teams run at 0% eval coverage is that adding per-call evaluation is manual, fragile, and easy to forget. As we show in [How to Evaluate Agent Output Without Calling Another LLM](/blog/how-to-evaluate-agent-output-without-llm), heuristic rules make per-call evaluation fast and free enough to run on every execution. The same reason test coverage was low before CI made it structural.

The path to 100% follows the same pattern:

1. **Remove the per-call burden.** If evaluation requires developers to add instrumentation at every call site, coverage will always be incomplete. Building evaluation into the protocol layer — the channel every agent already uses — makes high coverage *reachable* without touching application code. It does not make it automatic: under MCP a tool call is always the model's decision, so protocol-native eval removes the instrumentation tax, not the uncertainty. Guaranteed capture needs a path that does not depend on the model choosing to call it — `POST /api/v1/traces` or an SDK.

2. **Measure it.** You can't improve what you don't measure. Track your eval coverage as a metric: (evaluated executions / total executions) × 100.

3. **Alert on drops.** When eval coverage drops below 100%, something is misconfigured. Treat it like test coverage: a metric that goes in one direction.

## The Iris Approach

Iris enables high eval coverage by integrating at the MCP protocol layer. Agents call Iris eval tools inline — the same way they call any other MCP tool — keeping evaluation within the agent's own workflow rather than requiring a separate instrumentation pass.

The architectural advantage: when eval is an MCP tool the agent can invoke on any output, adding coverage doesn't require per-call instrumentation in your application code. You configure Iris once, and the agent has access to eval on every execution.

This is why the coverage framing matters: protocol-native eval makes high coverage a matter of agent configuration rather than developer discipline. It is a large reduction in effort, not a guarantee — MCP hands the invocation decision to the model, which is exactly why Iris also ships `POST /api/v1/traces`, a CLI and SDKs. Use the protocol path for interactive work; use the ingest path for anything that must be recorded.

*For the complete picture, see our [Agent Eval: A Guide to Evaluating AI Agents](/learn/agent-eval).*

---

*Iris is an open-source MCP server: send it an agent run and ask for a verdict on quality, safety, and cost. Add it to your MCP config and the agent can ask for a verdict inline. Try it: [iris-eval.com/playground](https://iris-eval.com/playground)*
