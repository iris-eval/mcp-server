# Semantic Citation Verification

When an AI agent writes output with citations — `[1]`, `https://arxiv.org/abs/...`,
`10.1038/nature05.001`, `(Smith, 2019)` — how do you know the cited sources actually
support the claims?

Iris ships a dedicated MCP tool (`verify_citations`) that runs the full pipeline:

1. **Extract** citations from the output (four recognized kinds)
2. **Resolve** URL and DOI citations by fetching the source, behind an SSRF-guarded resolver
3. **Verify** each (claim, source) pair with an LLM judge asking "does this source support this claim in context?"

It returns a per-citation verdict + an overall support ratio.

> **Bring your own key.** Same as `evaluate_with_llm_judge` — Iris uses your `IRIS_ANTHROPIC_API_KEY` or `IRIS_OPENAI_API_KEY` to call the LLM directly. No proxy, no hosted-judge tier, no bundled credits. Outbound HTTP for source-fetching is **also opt-in** via `allow_fetch=true` or `IRIS_CITATION_ALLOW_FETCH=1`.

---

## TL;DR

```ts
await callTool('verify_citations', {
  output: 'A 2019 Stanford study found 73% of users prefer dark mode [1]. See https://arxiv.org/abs/1234.5678 for methodology.',
  model: 'claude-haiku-4-5-20251001',
  domain_allowlist: ['arxiv.org', 'doi.org'],  // fetches need IRIS_CITATION_ALLOW_FETCH=1 on the server
});
// →
// {
//   "overall_score": 1.0,    // supported / judged — 1/1
//   "passed": true,     // every judged citation was supported
//   "total_citations_found": 2,
//   "total_resolved": 1,     // [1] is unresolvable — no URL to fetch
//   "total_judged": 1,
//   "total_supported": 1,
//   "total_cost_usd": 0.000612,
//   "citations": [
//     { "citation": {"raw": "[1]", "kind": "numbered", ...}, "resolve_status": "skipped", "resolve_error": {"kind": "unresolvable_kind", ...} },
//     { "citation": {"raw": "https://arxiv.org/...", "kind": "url", ...}, "resolve_status": "ok", "source": {...}, "judge": {"supported": true, "confidence": 0.9, "rationale": "Source confirms the 73% figure in the abstract."} }
//   ]
// }
```

---

## Setup

### Enable outbound HTTP

Iris fetches nothing until the operator turns fetching on, and only the operator can:

```bash
# Off by default; 1 turns it on for this server
export IRIS_CITATION_ALLOW_FETCH=1
```

A call can turn it off for itself with `allow_fetch: false`, never on. An agent's arguments can be steered by what it read, including text stored in Iris, so `allow_fetch: true` with the variable unset fetches nothing, and the response says why with an `IRIS_ARGUMENT_NARROWED` warning.

### Lock down which hostnames you'll fetch from

```bash
# Env: comma-separated, suffix match. arxiv.org matches papers.arxiv.org too.
export IRIS_CITATION_DOMAINS=doi.org,arxiv.org,pubmed.ncbi.nlm.nih.gov,nature.com,science.org
```

```ts
// Per call, a list that narrows the operator's
callTool('verify_citations', { ..., domain_allowlist: ['arxiv.org'] });
```

A call's list narrows `IRIS_CITATION_DOMAINS` and never adds to it: an entry outside the operator's list is dropped, with an `IRIS_ARGUMENT_NARROWED` warning, and when nothing is left nothing is fetched. With no operator list, the call's list applies as given.

With fetching on and no list from either, Iris fetches **any public URL** (still SSRF-guarded). For production deployments we strongly recommend an explicit allowlist of sources you trust.

### Install an LLM judge key (shared with `evaluate_with_llm_judge`)

```bash
export IRIS_ANTHROPIC_API_KEY=sk-ant-...
# OR
export IRIS_OPENAI_API_KEY=sk-...
```

---

## Citation kinds

| Kind           | Example                      | Resolvable? | Notes                                          |
|----------------|------------------------------|-------------|------------------------------------------------|
| `numbered`     | `[1]`, `[27]`                | No          | Needs a footnote/bibliography Iris can't see   |
| `author_year`  | `(Smith, 2019)`              | No          | Needs a bibliography Iris can't see            |
| `url`          | `https://arxiv.org/abs/...`  | Yes         | Fetched via SSRF-guarded resolver              |
| `doi`          | `10.1038/nature05.001`       | Yes         | Normalized to `https://doi.org/<doi>` + fetched |

For the two unresolvable kinds, Iris reports them as `resolve_status: "skipped"` with
`resolve_error.kind: "unresolvable_kind"`. Future work could parse a bibliography block
out of the output and link numbered refs to it.

---

## SSRF defense layers (what Iris refuses, by default)

**Every fetch goes through this gauntlet:**

| Layer | What's blocked                                                              |
|-------|-----------------------------------------------------------------------------|
| 1     | Scheme: only `http:` / `https:` allowed (no `file:`, `data:`, `javascript:`) |
| 2     | Host: localhost, `127.0.0.0/8`, link-local `169.254.0.0/16` (incl AWS IMDS) |
| 2     | Host: RFC 1918 private ranges `10.0.0.0/8`, `172.16.0.0/12`, `192.168.0.0/16` |
| 2     | Host: IPv6 `::1`, `fc00::/7`, `fe80::/10`                                   |
| 2     | Host substrings: `localhost`, `.local`, `.internal`, `metadata.google*`, `metadata.azure*` |
| 3     | Optional: domain allowlist (when `IRIS_CITATION_DOMAINS` is set)            |
| 4     | Redirects: max 3 hops, every hop re-checked against layers 1-3              |
| 5     | Status: 4xx / 5xx reject; only 2xx advances to content extraction           |
| 6     | Content-type: text-like only (`text/*`, `xml`, `json`). Binaries rejected.  |
| 7     | Size: 5MB cap (configurable per call). Larger bodies truncate with a flag.  |
| 8     | Timeout: 10s per URL (configurable). Hard abort via AbortController.        |

Iris does **not** send cookies, authentication headers, or any identifying info beyond a
`user-agent: iris-eval-citation-verifier/0.4 (+https://iris-eval.com)` header and a standard
`accept` list.

---

## Cost controls

Same structure as `evaluate_with_llm_judge`:

- **Per-call cost cap** — `max_cost_usd_total`, at most the operator's `IRIS_CITATION_MAX_COST_USD_TOTAL` (default $1.00): an argument can lower it for a call, never raise it. Budget across all judge calls in one `verify_citations` invocation. When the next call's pessimistic estimate would push total cost past the cap, the pipeline stops: the citation it stopped on reports `judge_error.kind: "cost_cap_reached"`, and later citations are not attempted (`total_citations_found` still counts them).
- **Per-citation pessimistic estimate** — before each judge call, worst-case cost is computed. If adding it exceeds the cap, skip.
- **Daily budget** — every judge call Iris makes on the key, this tool's, `evaluate_with_llm_judge`'s and the relevance judge's, draws on the operator's `IRIS_LLM_JUDGE_DAILY_BUDGET_USD` (default $1.00 per UTC day, per tenant, kept in the database). Each citation's worst case must fit in what is left today; one that does not gets `judge_error.kind: "daily_budget_reached"`, and later citations are not attempted.
- **Typical cost** — on haiku with 5 citations averaging 2KB source text: ~$0.002-$0.005 total. On opus with the same: ~$0.10-$0.25.

---

## Tuning knobs

| Argument                   | Default     | Notes                                                           |
|----------------------------|-------------|-----------------------------------------------------------------|
| `max_citations`            | 20          | Cap extraction count — protects against DoS-by-spam             |
| `max_cost_usd_total`       | 1.00        | Hard cost ceiling; at most `IRIS_CITATION_MAX_COST_USD_TOTAL`   |
| `per_source_timeout_ms`    | 10000       | Per-URL fetch timeout, at most 2147483647                       |
| `per_source_max_bytes`     | 5_242_880   | Per-URL body cap (5MB)                                          |
| `allow_fetch`              | the server's | `false` skips fetching; `true` cannot turn it on               |
| `domain_allowlist`         | null        | Narrows `IRIS_CITATION_DOMAINS`, never adds to it               |

---

## Failure modes

A citation that got no verdict says which stage failed, in one of two fields. Either way it is unverified, never unsupported: it is left out of `total_judged` and of the score.

### The source was not resolved: `resolve_error`

Set when `resolve_status` is `skipped` or `error`.

| `resolve_error.kind`      | Meaning                                                                   |
|---------------------------|---------------------------------------------------------------------------|
| `unresolvable_kind`       | Numbered or author-year citation with no URL/DOI to fetch                 |
| `fetch_disabled`          | `IRIS_CITATION_ALLOW_FETCH` is not 1, the call passed `allow_fetch: false`, or its `domain_allowlist` left no domain the operator allows |
| `bad_scheme`              | Citation URL uses `file:` / `data:` / unusual scheme                      |
| `ssrf`                    | Hostname is, or resolves to, a private / localhost / cloud-metadata address, or does not resolve (a host over 1,024 characters, written outside ASCII or in `xn--`, is refused before any lookup) |
| `not_allowed_domain`      | Host not in configured allowlist                                          |
| `timeout`                 | Fetch exceeded `per_source_timeout_ms`                                    |
| `too_large`               | (rare — we truncate; only thrown on pathological streams)                 |
| `bad_status`              | 4xx/5xx response, or redirect with no Location header                     |
| `redirect_loop`           | More than `max_redirects` hops                                            |
| `not_text`                | Content-type is binary (PDF, octet-stream, etc.) — future work: PDF parse |

### The source resolved and the judge gave no verdict: `judge_error`

Set when `resolve_status` is `ok` and `judge` is absent. Until 0.20.0 these were reported under `resolve_error`, which read as a failed source when the source had resolved; a `timeout` there could have been either stage.

| `judge_error.kind`        | Meaning                                                                   |
|---------------------------|---------------------------------------------------------------------------|
| `cost_cap_reached`        | The next judge call would pass `max_cost_usd_total`; later citations are not attempted |
| `daily_budget_reached`    | The next judge call does not fit in what is left of the day's `IRIS_LLM_JUDGE_DAILY_BUDGET_USD`; later citations are not attempted |
| `escape_levels`           | The claim or the page it cites writes JSON escapes nested more than four levels deep, deeper than Iris decodes when it replaces what `no_pii` flags in the texts a judge call sends, so neither was sent and nothing was spent; the next citation is checked |
| `malformed_judge_response`| The judge replied, but not with a readable verdict: the reply is not the JSON object it was asked for (asked for as structured output, the whole reply must be that object; from `o1-mini`, asked in text, it is read from the first brace to the last), or the object has no boolean under `supported`, or no number from 0 to 1 under `confidence`. The judge is asked once for each citation. The citation is not judged and takes no part in `passed`: the verdict rests on the citations that were judged. Until 0.22.0 a reply with no `supported`, or with `null` or `"true"` in quotes there, read as "not supported" and counted against the output, and a confidence of `null` read as 0 |
| `auth`                    | The key was refused: by the provider, or before any request where it holds an ASCII control character other than a tab inside it, such as a line break, or a character above U+00FF, such as a curly quote or a zero-width space |
| `rate_limit`              | The provider rate-limited the call: asked again once where its wait ended before the call's deadline, else answered at once |
| `bad_request`             | The provider refused the request (for example, a model it does not serve) |
| `server_error`            | The provider returned a 5xx                                               |
| `timeout`                 | The judge call did not answer within its deadline (50 seconds)            |
| `unreachable`             | The provider could not be reached, or a reply with a success status was cut off before its end |
| `malformed_response`      | The provider's reply was not of the shape its API documents, its compressed body could not be decoded, or it held no answer: an OpenAI model declined (its `refusal`), or its reply reached its output limit before any answer (`finish_reason: "length"`). The message says which |
| `unknown`, `llm_judge_error` | Any other failure of the judge call                                    |

When no resolved citation is judged, because the judge failed on each or it was not sent (`escape_levels`), the call returns `IRIS_JUDGE_FAILED` naming the kinds, and nothing is stored. With every citation not sent, it says that no judge call was made.

The stored evaluation keeps the split too. Its rule message names what was not judged, by stage: for example `1/1 judged sources supported the output. Not judged: the judge failed on 1 resolved source (timeout); 1 source was not resolved (bad_status).`

---

## Design rationale

**Why opt-in fetch?**
Arbitrary URL fetching based on LLM-generated content is an amplifier for any output-shaping attack. Even with SSRF guards, letting an agent trick Iris into fetching arbitrary endpoints is a bad default. Opt-in via flag + env keeps the operator in the loop.

**Why an LLM for the verify step instead of keyword matching?**
Citations support claims in context, not just by having matching keywords. "The capital of France is Paris [source]" with a source about the geography of Germany keyword-matches "capital" + "France" but does not support the claim. Only a semantic judge catches that; heuristics don't.

**Why a domain allowlist instead of just SSRF guard?**
SSRF guards block private hosts — they don't limit *which public hosts* an agent can trick Iris into fetching. Allowlist turns citation verification into "fetch from these 8 sources I trust", which is the safer default for production. Leaving it open is supported but discouraged.

**Why `10.5555/x.y.z` as the DOI floor in tests?**
Real DOI registrant codes are a minimum of 4 digits per the ISO DOI specification. Accepting 1-3 digits would cause false positives on version strings like "Node 10.1/foo" or "run 10.2 of the experiment". 4-digit minimum is the conservative cut-off.

**Why eval_type='custom' again?**
Same rationale as `evaluate_with_llm_judge`. Citation verify spans safety + accuracy + completeness; shoehorning it into one category loses information. Custom bucket + rule_results provenance wins until LLM-era usage patterns stabilize.
