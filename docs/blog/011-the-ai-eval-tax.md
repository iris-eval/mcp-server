---
title: "The AI Eval Tax: The Hidden Cost Every Agent Team Is Paying"
description: "The eval tax is the compounding cost of every unscored agent output — in trust, engineering hours, and liability. Here's how to stop paying."
date: 2026-03-21
updated: 2026-12-22
seoTitle: "The AI Eval Tax: What Unscored Output Costs"
author: Ian Parent
tags: [eval-tax, agent-eval, production, cost, mcp, vocabulary]
relatedPosts: [eval-drift-the-silent-quality-killer, on-chain-agent-eval, eval-coverage-the-metric-your-agents-are-missing]
---

# The AI Eval Tax: The Hidden Cost Every Agent Team Is Paying

You're paying a tax you don't know about.

Every time your AI agent returns something wrong and nobody catches it — a hallucinated fact, a leaked email address, a $40 API call for a task that should cost $0.12 — you're paying. Not in dollars on an invoice. In customer trust, in engineering hours, in liability exposure that compounds silently until an incident makes it visible.

This is the **eval tax**: the compounding cost of every agent output you didn't evaluate.

## You Think Eval Is Overhead. It's Actually the Only Way to Make Agents Affordable.

The industry has a strange relationship with agent evaluation. Teams will spend months optimizing a prompt, instrument every function with APM, set up alerting on latency and error rates — and then ship the agent into production with no systematic check on whether the outputs are actually correct, safe, or cost-efficient.

The numbers show what this costs:

- Alphabet lost **about $100 billion in market value** in a single day after a factual error by its Bard chatbot ([Time, February 9, 2023](https://time.com/6254226/alphabet-google-bard-100-billion-ai-error/))
- Reported AI-related incidents rose to **233 in 2024, a 56.4% increase over 2023**, by the AI Incidents Database's count ([Stanford AI Index 2025, Responsible AI](https://hai.stanford.edu/ai-index/2025-ai-index-report/responsible-ai))

These are not theoretical risks. They're the invoices.

> **Correction (2026-12-22):** This list first opened with an estimate of $67.4 billion in losses tied to AI hallucinations in 2024, and a line saying knowledge workers spend hours every week checking AI output. Neither has a primary source we can link, so both are cut. The Bard and incident lines are now worded as their sources give them: the 233 are reported AI-related incidents, not safety incidents.

## The Air Canada Precedent

The chatbot on Air Canada's website told Jake Moffatt they could apply for a bereavement fare retroactively. Air Canada did not permit retroactive applications. The chatbot was confident. The answer was detailed. It was wrong.

In February 2024, British Columbia's Civil Resolution Tribunal decided the claim: **Air Canada is liable for negligent misrepresentation by its chatbot.** The Tribunal found that the airline "did not take reasonable care to ensure its chatbot was accurate" and ordered it to pay $812.02, most of it the difference between what Moffatt paid and what the bereavement fares would have cost ([*Moffatt v. Air Canada*, 2024 BCCRT 149](https://canlii.ca/t/k2spq)).

> **Correction (2026-12-22):** This section first said Moffatt sued in 2024, that the chatbot's answer was completely fabricated, and that Air Canada was forced to honor a discount the chatbot invented. The Tribunal's decision is dated February 14, 2024. The chatbot misstated how to claim a bereavement fare, and the order was to pay $812.02 in damages, interest and fees.

Every AI agent team now operates under this precedent. Every unscored output is a potential *Moffatt v. Air Canada*. Every hallucination that reaches a customer is a liability event waiting for a plaintiff.

## Where the Tax Compounds

The eval tax doesn't hit all at once. It compounds across four dimensions, silently, until the bill comes due:

**1. Token waste.** Agents without quality gates re-run on failures, get stuck in loops, and consume far more tokens than expected. Without cost eval gates, there's no mechanism to stop a runaway call.

**2. Engineering time.** A team that has a person read agent outputs before they reach users is running manual QA at scale, paid at engineering salaries. Teams can't ship faster because every release requires human review of agent outputs that should be scored automatically.

**3. Liability exposure.** Every undetected PII leak is something you have to explain to the people it belongs to. Every fabricated citation is a potential *Mata v. Avianca*, the case in which two lawyers and their firm were sanctioned for submitting "non-existent judicial opinions with fake quotes and citations" that an AI tool had made up ([opinion and order on sanctions, June 22, 2023](https://storage.courtlistener.com/recap/gov.uscourts.nysd.575368/gov.uscourts.nysd.575368.54.0.pdf)). Every wrong answer to a customer is a potential Air Canada.

> **Correction (2026-12-20):** This post first tied a PII leak to the largest fine in the EU AI Act. The Act sets that fine for the practices its [Article 5 prohibits](https://artificialintelligenceact.eu/article/99/).

**4. Trust erosion.** The [Stack Overflow 2025 Developer Survey](https://survey.stackoverflow.co/2025/ai) found that more developers actively **distrust** the accuracy of AI tools (46%) than trust it (33%). The biggest single frustration, cited by 66% of developers: "AI solutions that are almost right, but not quite." Stack Overflow's [release on the results](https://stackoverflow.co/company/press/archive/stack-overflow-2025-developer-survey/) (July 29, 2025) put trust in AI at an all-time low. Your users feel it even when your dashboards don't show it.

> **Correction (2026-12-22):** Point 1 first gave a figure of 5-20x more tokens for tool-calling agents, from a page that no longer carries it and named no primary source; it is cut. Point 3 first said an attorney was sanctioned in *Mata v. Avianca*; the court sanctioned two lawyers and their firm.

One bad output is a bug. No eval system is a tax.

## The Compounding Mechanism

Here's how the eval tax turns invisible costs into visible crises:

Agent hallucinates → customer gets wrong answer → support escalation → engineering investigates (no trace data, can't reproduce) → customer churns → team adds manual review → review costs more than the tokens they saved → velocity collapses because every release requires human QA.

Left unchecked, quality degrades further through [eval drift](/blog/eval-drift-the-silent-quality-killer) — upstream model changes silently eroding output quality without any code change on your end. And it gets worse with scale. A 3% hallucination rate sounds manageable. But in a 10-step agent chain, Lusser's Law applies: 0.97^10 = 74% overall success rate. **26% of runs have at least one failure.** Nobody tracks this systematically. The failures hide in the long tail where your support team finds them weeks later.

## The Historical Parallel

We've been here before.

In 2003, "we'll test manually" was a perfectly normal thing to say about software quality. JUnit had existed since 1997. The tools were available. The culture hadn't caught up. Most teams shipped without automated tests and it was considered acceptable.

Then Facebook adopted the saying "move fast and break things." At its F8 conference in April 2014, it swapped the line for "move fast with stable infra," the moment the industry acknowledged that velocity without reliability is not a strategy.

The adoption curve for testing culture took about 15 years:

- 1997: JUnit written. Tools exist.
- 2003: Most teams ship without tests. Normal.
- 2005-2010: CI/CD makes test gates structural, not optional.
- 2010+: Shipping without tests becomes a professional red flag.

In [case studies of four teams](https://www.microsoft.com/en-us/research/wp-content/uploads/2009/10/Realizing-Quality-Improvement-Through-Test-Driven-Development-Results-and-Experiences-of-Four-Industrial-Teams-nagappan_tdd.pdf), three at Microsoft and one at IBM, pre-release defect density fell by 40% to 90% against similar projects that did not use TDD (Nagappan et al., 2008).

> **Correction (2026-12-22):** This section first said JUnit was released in 1997, quoted Facebook's 2014 line as "move fast with stable infrastructure", and said the study confirmed that TDD reduces post-release defects by 40-90%. JUnit was written in 1997; the 2014 line, said on stage at F8, was "move fast with stable infra"; and the study measured defect density before release, in four teams.

Where are we with agent eval? The [LangChain State of Agent Engineering survey](https://www.langchain.com/2026-state-of-agent-engineering) (1,340 responses, November 18 to December 2, 2025) tells us exactly: **89% of organizations have some form of observability for their agents** (is the agent running?), but **37% run online evals** (is the answer right?). That 52-point gap is the eval tax manifesting as a metric. Most teams can tell you whether their agent returned a response. They cannot tell you whether the response was any good.

This 52-point gap is what we call [the eval gap](/blog/the-eval-gap) — the distance between "agent works in demo" and "agent works in production." We're in 2003. The tools exist. The culture hasn't caught up.

## What the Tax Looks Like When It's Paid

The eval tax is paid either way. The question is whether you pay it on your schedule or the production incident's schedule.

**Paying later (the default):** Human-in-the-loop at engineering salaries. Incident response when the hallucination reaches a customer. Legal fees when the customer calls a lawyer.

**Paying now (the alternative):** Score every output across three dimensions — quality, safety, cost — inline, on every execution. This is what [the cost of invisible agents](/blog/the-cost-of-invisible-agents) looks like when you bring it under control. Catch the hallucination before the customer sees it. Catch the PII leak before it leaves the system. Catch the $40 API call before it hits the invoice.

[Gartner predicts](https://www.gartner.com/en/newsroom/press-releases/2025-06-25-gartner-predicts-over-40-percent-of-agentic-ai-projects-will-be-canceled-by-end-of-2027) over 40% of agentic AI projects will be canceled by the end of 2027, due to escalating costs, unclear business value or inadequate risk controls. The teams that survive are the ones that built eval infrastructure early, when the cultural window was still open.

## The Window

Right now, most teams are choosing their eval posture. The habit is forming. The infrastructure decisions being made today — inline eval or manual review, protocol-native or bolted-on, every execution or spot-check — will determine which teams ship reliable agents at scale and which teams drown in the compounding interest of unscored outputs.

Iris exists because this problem is structural, not optional. It integrates at the MCP protocol layer — agents call Iris eval tools the same way they call any other MCP tool, scoring outputs for quality, safety, and cost inline within the agent's workflow. Add it to your MCP config. No code changes. No SDK dependency.

But the insight is bigger than any single tool: **agents without evaluation are demos, not products.** The eval tax is the cost of treating production agents like demos. And the bill always comes due.

*For the complete picture, see our [Agent Eval: A Guide to Evaluating AI Agents](/learn/agent-eval).*

---

*You're already paying the eval tax. You just don't know how much.*

*Start evaluating: [iris-eval.com/playground](https://iris-eval.com/playground)*
