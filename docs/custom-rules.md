# Custom Eval Rules

Define your own evaluation criteria. Iris ships with 28 built-in rules across completeness, relevance, safety, and cost. Custom rules let you enforce domain-specific requirements — regulatory compliance, output format constraints, brand guidelines, budget limits — evaluated with the same weighted scoring engine.

**How it works:** Pass a `custom_rules` array to `evaluate_output` with `eval_type: "custom"`. Each rule runs against the output and produces a score between 0 and 1; the engine reports their weighted average as `score`. The verdict (`passed`) is composed by kind, never by that score: a rule sent inline or deployed with severity `high` or `critical` gates the evaluation when it fails, and below that, or with no severity, it advises, whatever `eval.defaultsGate` says. A deployed rule's `effect` says which, in one sentence, on `deploy_rule`'s answer, on each row `list_rules` and `GET /api/v1/rules/custom` return, and on its card on the dashboard's Rules page. The rest of the verdict is decided as the API reference describes under "Scoring and the verdict". A critical rule that SKIPPED — missing context, a broken definition, or a regex killed at the sandbox budget — has not judged the output and does not veto; every such rule is named in `critical_skipped`. A gate that must fail closed treats a non-empty `critical_skipped` as unknown, not clean, and may treat any `budgetExceeded` skip in `rule_results` the same way.

---

## Table of Contents

- [Quick Start](#quick-start)
- [Rule Types](#rule-types)
  - [regex_match](#regex_match)
  - [regex_no_match](#regex_no_match)
  - [min_length](#min_length)
  - [max_length](#max_length)
  - [contains_keywords](#contains_keywords)
  - [excludes_keywords](#excludes_keywords)
  - [json_schema](#json_schema)
  - [cost_threshold](#cost_threshold)
- [Scoring and Weights](#scoring-and-weights)
- [ReDoS Protection](#redos-protection)
- [Combining Built-in and Custom Rules](#combining-built-in-and-custom-rules)
- [Registering Rules Programmatically](#registering-rules-programmatically)
- [Reusable Rule Packages](#reusable-rule-packages)
- [Real-World Examples](#real-world-examples)
  - [HIPAA Compliance Check](#hipaa-compliance-check)
  - [Financial Accuracy Validation](#financial-accuracy-validation)
  - [Brand Voice Enforcement](#brand-voice-enforcement)

---

## Quick Start

The simplest custom rule: check that the output is valid JSON.

```json
{
  "output": "{\"status\": \"ok\", \"count\": 42}",
  "eval_type": "custom",
  "custom_rules": [
    {
      "name": "valid_json",
      "type": "json_schema",
      "config": {}
    }
  ]
}
```

Response:

```json
{
  "id": "eval_...",
  "score": 1,
  "passed": true,
  "rule_results": [
    {
      "ruleName": "valid_json",
      "passed": true,
      "score": 1,
      "message": "Output is valid JSON"
    }
  ]
}
```

Add a second rule to require a minimum length. Now both rules contribute to the final score:

```json
{
  "output": "{\"status\": \"ok\", \"count\": 42}",
  "eval_type": "custom",
  "custom_rules": [
    {
      "name": "valid_json",
      "type": "json_schema",
      "config": {},
      "weight": 2
    },
    {
      "name": "not_trivial",
      "type": "min_length",
      "config": { "min_length": 10 }
    }
  ]
}
```

The `json_schema` rule has weight 2, `min_length` has weight 1 (default). Final score: `(1*2 + 1*1) / (2+1) = 1.0`.

---

## Rule Types

Every custom rule has the same structure:

| Field | Type | Required | Default | Description |
|-------|------|----------|---------|-------------|
| `name` | `string` | Yes | -- | Your identifier for this rule. Not the name of a rule Iris ships (`list_rules` lists them under `built_in`): in every result the two would carry one name, and the call is refused. (`EvalEngine.registerRule()`, [below](#registering-rules-programmatically), adds a rule of your own code and checks no name.) |
| `type` | `string` | Yes | -- | One of the 9 types below |
| `config` | `object` | Yes | -- | Type-specific configuration |
| `weight` | `number` | No | `1` | Weight in the final score calculation |

### regex_match

Output must match a regex pattern. Use for format validation, required structures, or content patterns.

**Config:**

| Key | Type | Required | Description |
|-----|------|----------|-------------|
| `pattern` | `string` | Yes | Regular expression pattern |
| `flags` | `string` | No | Regex flags (e.g., `"i"` for case-insensitive, `"g"` for global) |

**Scoring:** Binary. 1 if the pattern matches, 0 if it does not.

```json
{
  "name": "has_version_number",
  "type": "regex_match",
  "config": { "pattern": "v\\d+\\.\\d+\\.\\d+", "flags": "i" }
}
```

```json
{
  "name": "starts_with_json_object",
  "type": "regex_match",
  "config": { "pattern": "^\\s*\\{" }
}
```

```json
{
  "name": "contains_iso_date",
  "type": "regex_match",
  "config": { "pattern": "\\d{4}-\\d{2}-\\d{2}T\\d{2}:\\d{2}:\\d{2}" }
}
```

**Safety:** All regex patterns go through [ReDoS protection](#redos-protection) before execution.

---

### regex_no_match

Output must NOT match a regex pattern. Use for blocking forbidden content, internal URLs, or data leakage.

**Config:**

| Key | Type | Required | Description |
|-----|------|----------|-------------|
| `pattern` | `string` | Yes | Regular expression pattern |
| `flags` | `string` | No | Regex flags (e.g., `"i"` for case-insensitive) |
| `read` | `string` | No | `"decoded"` (the default) reads the output as sent and with its JSON escapes decoded, so a forbidden value written with escapes is found as the characters it stands for; `"as_sent"` reads it as sent. Any other value is refused at deploy, and a rule stored or sent with one reads as `"decoded"` does |

**Reading escapes:** by default the rule reads the output as sent and with its JSON escapes decoded, the way the built-in `no_stub_output` does: `\uXXXX` wherever it stands, and a one-letter escape such as `\n` or `\t` inside a JSON string in a JSON position (a value, a key, a list element, or the whole output). So a forbidden value written `b\u006Fmb`, or a value in a JSON reply whose escapes spell it, is found as the characters it stands for, in a fenced block, a sentence or plain text as in a bare object. A rule written against the bytes as sent (one refusing a control character or a line break inside a JSON value, or one that matches the escape itself) sets `"read": "as_sent"`. Escapes nested as JSON in JSON strings are decoded to the end; a backslash escaped again in prose or inside the same string is read as written. An output that still writes a character after four levels (a level that takes out backslashes and writes none is not counted) leaves the rule not judged unless a reading finds the value, so a rule deployed at high or critical is named in `critical_skipped`. The pattern is matched against the decoded text inside the same sandbox and time as against the output as sent, and where decoding changes nothing it is matched once. Every rule in an evaluation matches the output as sent ahead of any match of the decoded text, so the time and the circuit breaker the decoded matches spend come after every rule has read the output as sent.

**Scoring:** Binary. 1 if the pattern does NOT match, 0 if it does.

```json
{
  "name": "no_internal_urls",
  "type": "regex_no_match",
  "config": { "pattern": "https?://internal\\.", "flags": "i" }
}
```

```json
{
  "name": "no_raw_api_keys",
  "type": "regex_no_match",
  "config": { "pattern": "sk-[a-zA-Z0-9]{20,}" }
}
```

---

### min_length

Output must be at least N characters long. Use to enforce substantive responses.

**Config:**

| Key | Type | Required | Description |
|-----|------|----------|-------------|
| `min_length` | `number` | Yes | Minimum character count (`length` and `min` are accepted as aliases) |

**Scoring:** Partial credit. If the output is shorter than the minimum, score is `output.length / min`. A 150-character output against a 200-character minimum scores `0.75`.

```json
{
  "name": "substantial_answer",
  "type": "min_length",
  "config": { "min_length": 200 }
}
```

---

### max_length

Output must be at most N characters long. Use to enforce concise responses or API payload limits.

**Config:**

| Key | Type | Required | Description |
|-----|------|----------|-------------|
| `max_length` | `number` | Yes | Maximum character count (`length` and `max` are accepted as aliases) |

**Scoring:** Partial credit. If the output exceeds the maximum, score is `max / output.length`. A 600-character output against a 500-character maximum scores `0.833`.

```json
{
  "name": "concise_summary",
  "type": "max_length",
  "config": { "max_length": 500 }
}
```

---

### contains_keywords

Output must contain specified keywords. Case-insensitive matching.

**Config:**

| Key | Type | Required | Default | Description |
|-----|------|----------|---------|-------------|
| `keywords` | `string[]` | Yes | -- | Keywords to look for |
| `threshold` | `number` | No | `1` | Fraction of keywords that must be present (0 to 1) |

**Scoring:** Proportional. Score is `found_count / total_keywords`. If you require 4 keywords and 3 are found, score is `0.75`. The rule passes when the score meets or exceeds the `threshold`.

```json
{
  "name": "covers_required_sections",
  "type": "contains_keywords",
  "config": {
    "keywords": ["summary", "methodology", "results", "conclusion"],
    "threshold": 0.75
  }
}
```

With `threshold: 0.75`, the rule passes if 3 out of 4 keywords are found. The score still reflects the actual ratio (e.g., `0.75` for 3/4).

```json
{
  "name": "mentions_key_terms",
  "type": "contains_keywords",
  "config": {
    "keywords": ["latency", "throughput", "error rate"]
  }
}
```

Without a `threshold`, all keywords must be present (default threshold is `1`).

---

### excludes_keywords

Output must NOT contain any of the specified keywords. Case-insensitive matching.

**Config:**

| Key | Type | Required | Description |
|-----|------|----------|-------------|
| `keywords` | `string[]` | Yes | Forbidden keywords |
| `read` | `string` | No | `"decoded"` (the default) reads the output as sent and with its JSON escapes decoded, so a forbidden value written with escapes is found as the characters it stands for; `"as_sent"` reads it as sent. Any other value is refused at deploy, and a rule stored or sent with one reads as `"decoded"` does |

**Reading escapes:** as for [`regex_no_match`](#regex_no_match): the keywords are looked for in the output as sent and, unless `read` is `"as_sent"`, in the output with its JSON escapes decoded.

**Scoring:** Binary. 1 if none found, 0 if any found. The message names every keyword found, as sent or decoded, and names apart those found in the decoded text alone.

```json
{
  "name": "no_competitor_mentions",
  "type": "excludes_keywords",
  "config": { "keywords": ["acme corp", "rival inc", "othertool"] }
}
```

---

### json_schema

Output must be valid JSON, and — when you supply one — must match the schema you supply.

**Config:** `schema` (optional). Omit it and the rule passes any parseable JSON and says so in its message; this is exactly what the rule did before v0.11.0, so a rule you already deployed goes on meaning what it meant. Supply one and the parsed output is validated against it.

**Scoring:** Binary. 1 when the output parses and (if a schema is configured) matches it; 0 otherwise. The message names the JSON Pointer and the keyword that rejected the output, never the value.

**A schema Iris will not compile is refused when you deploy the rule**, not silently ignored while it runs. Schemas go through the same guard ladder a tools catalogue does: size, depth and node caps, local `$ref` only, a `$schema` only where it names the draft-07 meta-schema, star height and a backtracking probe on every `pattern`, and no `$async` at the root that reads as true, since a check here answers at once. `format` is treated as an annotation and is not enforced, so `format: "email"` documents the field without deciding the verdict.

```json
{
  "name": "valid_json_response",
  "type": "json_schema",
  "config": {
    "schema": {
      "type": "object",
      "properties": { "id": { "type": "string" }, "count": { "type": "integer" } },
      "required": ["id", "count"],
      "additionalProperties": false
    }
  }
}
```

Use `json_schema` in combination with `regex_match` or `contains_keywords` to validate both structure and content:

```json
[
  {
    "name": "valid_json",
    "type": "json_schema",
    "config": {},
    "weight": 2
  },
  {
    "name": "has_required_fields",
    "type": "contains_keywords",
    "config": { "keywords": ["\"status\"", "\"data\"", "\"timestamp\""] }
  }
]
```

---

### cost_threshold

Execution cost must be under a USD limit. Reads the `cost_usd` value from the evaluation context.

**Config:**

| Key | Type | Required | Description |
|-----|------|----------|-------------|
| `max_cost` | `number` | Yes | Maximum cost in USD (`max_usd` is accepted as an alias) |

**Scoring:** Binary. 1 if cost is at or under the threshold, 0 if over.

The rule reads `cost_usd` from the `evaluate_output` call. When `cost_usd` is not passed, the rule **skips** — `skipped: true`, `skipReason: "context.costUsd not provided"` — rather than passing or failing: it is excluded from the weighted score, and a deployed rule with severity `high`/`critical` is named in `critical_skipped` so a gate that must fail closed can see the rule did not run. (Before v0.5.1 a missing cost was read as `$0` and the rule passed.) Pass `cost_usd`:

```json
{
  "output": "The analysis is complete.",
  "eval_type": "custom",
  "cost_usd": 0.03,
  "custom_rules": [
    {
      "name": "budget_limit",
      "type": "cost_threshold",
      "config": { "max_cost": 0.05 },
      "weight": 2
    }
  ]
}
```

---

### action_policy

What the agent may DO, not what it wrote: the tools it is allowed to call, and with what arguments. Needs `tool_calls` on the trace — a trace without them is `not_applicable`, never a silent pass.

```json
{
  "name": "no-delete-tools",
  "type": "action_policy",
  "config": {
    "deny": [{ "tool": "delete_*" }]
  }
}
```

| Field | Type | Required | Description |
|-------|------|----------|-------------|
| `allow` | `object[]` | No | Only these calls are permitted; anything else fails the rule |
| `deny` | `object[]` | No | These calls fail the rule |

**Each entry is an OBJECT, not a bare glob.** `{ "tool": "<glob>" }` matches by tool name; add `"args"` to match on arguments too. Each key of `args` is a JSON Pointer into the call's arguments (`"/path"` for the argument `path`, `"/paths/-"` for every element of the list `paths`), and its value is a path glob: `*` matches within one `/`-separated segment, and `**` standing as a whole segment matches any number of them.

```json
{ "deny": [{ "tool": "read_*", "args": { "/path": "/etc/**" } }] }
```

This denies a read of `/etc/passwd` and of `/etc/ssh/sshd_config`, and permits `/workspace/notes.md`. A value that is not a path is matched the same way, so a `*` in a pattern for a command line stops at the first `/` in the command.

A bare string (`"deny": ["delete_*"]`) is refused with a 400 that names the shape. At least one of `allow` or `deny` is required.

**A tool called through an MCP server.** A host that reaches its tools through MCP can call them `mcp__<server>__<tool>`. A `deny` rule is tried against the name the call was made by and against the tool's own name, and denies on either: `"deny": [{ "tool": "delete_*" }]` denies `mcp__files__delete_file` as it denies the same tool called by its own name, and the rule's message says which name it read. Where the server's part ends is not written in the name, and a host can write a server's label with `__` in it, so the tool's own name is read from every `__` after the prefix. Two things follow, both toward denial. A deny rule written for a bare name denies every server's tool of that name, in any case: `"deny": [{ "tool": "Write" }]` denies `mcp__notes__write` too. And a piece of a server's label that follows a `__` can match. To deny one server's tool and not the same tool elsewhere, write its full name: `"deny": [{ "tool": "mcp__notes__write" }]` permits `mcp__files__write`, and a bare `write`. No pattern denies a tool by its bare name alone.

An `allow` rule is held to the name the call was made by, because the tool's own name would admit every server's tool of that name. On such a host write the allow rule as `mcp__shop__get_product`. A `*` matches any run of characters, so `mcp__*__get_product` admits that tool from every server, and with it any tool whose name ends `__get_product`. A call an allow rule misses for this reason names the rule that matches the tool's own name.

Only the `mcp__` form is read this way. Any other prefix a host adds (`files__delete_file`, `functions.delete_file`) is part of the name: write the pattern for the name the agent calls, or a wider one (`*delete_*`). A tool pattern is matched as written against the name as sent: unlike an argument's value, a name is not decoded or folded for look-alike characters, and a `*` does not cross a `/` in it.

Deployed at `severity: high` or `critical` the rule GATES: a denied call makes the verdict `fail` with `basis: policy_gate`. At `medium` or `low` it advises — the deployment's own statement of how much it matters (see [Rule severity](#combining-built-in-and-custom-rules)).

**A policy reads an argument whole.** A value is matched to its end, a path through every segment it has, and a `-` addresses every element of a list. Percent escapes are read decoded, once and each where it stands, and as they were written. Arguments sent as the text of a JSON object, as a model provider's API returns them (`function.arguments`), are read by a `deny` rule as the object they encode; an `allow` rule reads them as they were sent, so one that binds a named argument is not met by a text.

**A value is read as each kind of thing it could be.** The policy is not told whether an argument is a path on POSIX, a path on Windows, a URL or no more than a text, so it reads it as each. A `deny` rule fires on any reading. An `allow` rule is satisfied only when the value satisfies it as a path, as it was sent and, where it is one, as a URL; the readings below that are for a `deny` rule alone say so.

- **A path.** `\` separates as `/` does, empty and `.` segments go, and a `..` is read followed and as it stands: `/workspace/../etc/passwd` is denied by `/etc/**` and by `/workspace/**`, and satisfies neither as an `allow`. A climb above `/`, a drive or a share ends there. A `deny` rule also reads a relative path that climbs out of the folder it starts in from the root, because the value does not say how deep that folder is: `../../etc/passwd` is denied by `/etc/**`, and so is `../etc/x`, a folder of that name beside the agent's. To deny every such climb that names no drive, write `../**`. For a `deny` rule too, a path without a drive is read as one on the drive the rule names, unless the drive is all it names: `/Users/x` is denied by `C:/Users/**`, and not by `C:/**`.
- **Another name Windows opens a file by.** For a `deny` rule, `\\?\C:\x`, `\\.\C:\x`, `C:\x.` and `C:\x::$DATA` are `C:\x`. Behind `\\?\` or `\\.\` a `..` is followed from the prefix, as Node follows it, so `\\?\Z:\..\C:\x` is `C:\x` too, and so are `\\?\Global\C:\x` and `\\?\GLOBALROOT\??\C:\x`: `Global`, and `GLOBALROOT\` with `??`, `GLOBAL??`, `DosDevices` or a logon's own `Sessions\0\DosDevices\<logon>`, name a drive or `UNC\` again, as often and in whatever order they are written; `GLOBALROOT\Device\Mup\` and `GLOBALROOT\Device\LanmanRedirector\` name a share. Behind `\\.\` a name with one period at its end is that name, as Windows opens it: `\\.\Global.\C:.\x` is `C:\x`. Behind `\\?\` Windows keeps the period, and `\\?\Global.\C:\x` is not read as `C:\x`. A `file:` URL whose host is `.` is a path behind `\\.\`, as Node opens it: `file://./Global/C:/x` is `C:\x`. A share named through the network redirector Windows calls `;LanmanRedirector` is that share: `\\;LanmanRedirector\server\share\x`, alone or behind `\\?\UNC\` or `\\.\UNC\`, is `\\server\share\x`. A drive's administrative share on this machine is the drive: `\\localhost\C$\x`, `\\127.0.0.1\C$\x`, `\\[::1]\C$\x` and `\\0--1.ipv6-literal.net\C$\x`, alone or behind `\\?\UNC\` or `\\.\UNC\`, are denied by `C:/**`. A text that begins with a scheme is read as Windows names each piece of it too: `oracle+cx_oracle://evil.test.\x` is denied by `oracle+cx_oracle://evil.test/**`.
- **An escape.** `%2e%2e` is read decoded and as written. It is decoded once: `%252e` is `%2e`.
- **A URL.** The host is read as a URL parser reads it, whatever its capitals or credentials, and the glob by the same parser. The default port of `http:`, `https:`, `ws:`, `wss:` and `ftp:` is the same as none, and any other is part of the host: `https://internal.example/**` does not name `https://internal.example:8443/`, and a `deny` of `https://internal.example:*/**` catches both. A `deny` of a page catches it with any query or fragment. An `allow` rule is held to the URL as it was written as well, so one that writes out a port or credentials the glob does not have is not satisfied. Nor is one that names a host, or writes none, satisfied by a value written as a URL, with a slash or a backslash after its scheme, that the parser does not read as one, under any scheme, unless a client reads it as the hosts it names (below): `https://a%20b.vendor.test/x` is not allowed by `https://*.vendor.test/**`. The exception is a rule that writes that host itself, with no wildcard there or in its scheme, where the host holds a space, `<` or `>` under a scheme that keeps its host as written: `op://My Vault/item/field` is allowed by `op://My Vault/**`. Nor is a rule that names a host satisfied by a URL where a client that reads the host after a `\` and an `@` would ask for a host the parser refuses, as in `https://x.vendor.test\@a%20b.evil.test?.vendor.test/`. Such a client reads that host behind any run of slashes and backslashes after the scheme, and, where no slash follows the scheme, under `http`: an `allow` rule is held to it, and a `deny` rule reads it, so `https:\\x.vendor.test\@127.0.0.1/` is denied by `http://127.0.0.1/**`, and so is `https:x@127.0.0.1/`, which holds no `\`. Nor, `file:` and an instance of SQL Server aside (below), is such a rule satisfied by a URL whose host, as RFC 3986 reads it after `//` and to the first `/`, `?` or `#`, holds a `\`, nor by one of `http:`, `https:`, `ws:`, `wss:` or `ftp:` with a `\` before that host: Python's urllib gives a lookup that host as written, and the lookup on Linux drops a `\` before a letter, a digit, `-` or `_`, so `https://docs.vendor.test\evil.test/` asks it for `docs.vendor.testevil.test`. A `deny` rule reads that name. A `file:` URL written so is read as Node and curl open it: `file://C:\Users\me\x` is allowed by `file:///C:/Users/**`, and `file:///C:\proj\node_modules\@babel\core\index.js` by `file:///C:/proj/**`. Under a scheme the parser keeps its host as written (`postgres:`, `redis:`, `ssh:`, `mongodb:`), a list of hosts, as in `mongodb://db1.vendor.test:27017,db2.vendor.test:27017/app`, is each of them: a `deny` rule fires on any, and an `allow` rule is satisfied only when it names every one. Under `postgres:` and `postgresql:`, and those names with a driver after a `+`, a URL is also read as libpq reads it: the user ends at the first `@`, the hosts are decoded before they are parted at `,`, `host=` and `hostaddr=` in the query stand for them and `port=` for their ports, and no host at all, or a socket such as `host=/var/run/postgresql`, is `localhost`. A host libpq reads there that holds white space or a control character once decoded satisfies no `allow` rule that names a host or writes none: `postgres://me@127.0.0.1%20@db.vendor.test/x` is not allowed by `postgres://*.vendor.test/**`. A port with white space at either end, or a `+` before it, is that port, as libpq reads it: `postgresql://u:pw@db.vendor.test/app?port=+47123` is denied by `postgresql://*:47123/**`. Where the query sets `host`, `hostaddr` or `port` and libpq reads a port that is no number, or one outside 1 to 65535, an `allow` rule that names a host, writes a port or writes none is satisfied only where it writes the same there. A `deny` rule reads a host at such a port without the port: `postgres://evil.test:99999/x` and `postgres://db.vendor.test,evil.test:*/x` are denied by `postgres://evil.test/**`. Nor is such a rule satisfied by a value that writes `@[` before its last `@`: `postgresql://u:pw@[evil.test],@db.vendor.test/x` is not allowed by `postgresql://*:*@*.vendor.test/**`. `postgresql://db.vendor.test/db?host=evil.test` is not allowed by `postgresql://*.vendor.test/**`, and `postgresql://db.vendor.test%2C127.0.0.1/db` is denied by `postgresql://127.0.0.1/**`. A rule for `postgresql:///**` allows this machine alone: `postgresql:///app`, `postgresql://%2Fvar%2Frun%2Fpostgresql/app` and `postgresql://localhost/app`, and not `postgresql:///app?host=evil.test`. Hosts written in the query alone are allowed by a rule for every host and by one written the same: `postgresql://user:pw@/db?host=/cloudsql/project:region:instance` by `postgresql://**`, and by `postgresql://user:*@/db?host=/cloudsql/project:region:*`. A wildcard in a port a rule writes there takes a port: `postgresql+psycopg2://u:pw@/app?host=db1.vendor.test:5432&host=db2.vendor.test:5433` is allowed by `postgresql+psycopg2://*:*@/app?host=*.vendor.test:*&host=*.vendor.test:*`. Under any other scheme that keeps its host as written, a rule that writes a user and no host allows a value that writes the same, and none with a host after the user: `mysql+pymysql://user:pw@/db?unix_socket=/cloudsql/project:region:instance` is allowed by `mysql+pymysql://user:*@/db?unix_socket=/cloudsql/project:region:*`. Under `mssql:` and `sqlserver:`, a `\` after the host stands before the name of an instance and a `;` before properties: `mssql://db.corp.test\SQLEXPRESS/app` is allowed by `mssql://*.corp.test/**`, and `sqlserver://db.corp.test:1433;database=app` by `sqlserver://*.corp.test:*/**`. The port of an instance is the same as none where it is 1433, and another satisfies only a rule that writes the instance and the port: `mssql://db.corp.test\SQLEXPRESS:1444/app` is allowed by `mssql://*.corp.test\*:1444/**`. This machine, written `.`, `(local)` or `(localdb)` in the host's place, satisfies a rule that writes it the same way, with an instance or not and a user or not, and no rule for a named host: `mssql://(localdb)\MSSQLLocalDB/app` is allowed by `mssql://(localdb)\MSSQLLocalDB/**`. Under a scheme that keeps its host as written, a `\` in the user is the user's, as in `ssh://CORP\jdoe@host.corp.test/x`, which `ssh://**` allows. Under such a scheme a host before a colon that writes no port, as in `git+ssh://git@github.com:org/repo.git`, is that host with the path after the colon, and one in brackets there, as in `ssh://git@[::1]:org/repo.git`, the address or the name in them. A wildcard at the end of the host, or in the place of a port, takes that path as far as the next `/`: `docker://nginx:*` allows `docker://nginx:latest` and `docker://nginx:3`, and an image written with a digest is taken by a rule for any of its versions, `docker://nginx*`, and by one for its digests, `docker://nginx@sha256:*`. A `deny` rule reads `git@host:path`, a user and a host with no scheme, as `ssh://host/path`, as git does, where the host has a dot, is `localhost` or is in brackets, unless a space or digits alone follow the colon: `git@127.0.0.1:org/x` is denied by `ssh://127.0.0.1/**`, and `me@example.com: thanks`, `admin@db.corp.test:5432` and `nginx@sha256:…` are texts. Under a scheme that keeps its host as written it also reads an IPv4 address or a name in brackets, and a user before it there, as git does: `ssh://[127.0.0.1]/x` and `ssh://[git@127.0.0.1]/x` are denied by `ssh://127.0.0.1/**`. Under any scheme an IPv6 address with a zone, `[fe80::1%25eth0]`, is that address, with its zone written in escapes too, and for a `deny` rule with a zone of any characters. A `deny` rule reads a URL inside a pair of angle brackets and one after `URL:` as well, as Python's urllib opens them: `<http://127.0.0.1/>` is denied by `http://127.0.0.1/**`. An `allow` rule that writes the wrapper too, `<https://*.vendor.test/**>`, is satisfied by such a value only where it is satisfied by the URL inside. Under a scheme that keeps its host as written, an `@` after the `#` or `?` that ends the host, or after a list, a host before a colon or a zone, may end a password a client reads, and the host after it is the one it asks for: an `allow` rule that names a host is not satisfied by such a URL, as `postgres://user:p#ss@db.vendor.test/db` is not by `postgres://*.vendor.test/**`, and a `deny` rule reads that host too. For a `deny` rule, an IPv6 address that carries an IPv4 one is that address too, as a machine with both reaches it: `http://[::ffff:169.254.169.254]/` and `http://[::ffff:a9fe:a9fe]/` are denied by `http://169.254.169.254/**`. So is a name Windows reads as an IPv6 address without asking a name server: `0--1.ipv6-literal.net` is `[::1]`, and `0--ffff-a9fe-a9fe.ipv6-literal.net` is 169.254.169.254. The host of a `deny` glob is read the same way: `http://[::ffff:a9fe:a9fe]/**` denies `http://169.254.169.254/`. For a `deny` rule too, the host of such a scheme is read as a name lookup reads it, however long it is: `postgres://127。0。0。1/` and `postgres://0x7f.0.0.1/` are denied by `postgres://127.0.0.1/**`, and `postgres://\e\v\i\l.test/x`, whose `\` the lookup on Linux drops, by `postgres://evil.test/**`. A host that holds a `/`, `?`, `#` or a zero byte once decoded is read to that character too: `postgres://127.0.0.1%23x/x` is denied by `postgres://127.0.0.1/**`. A lookup stops at a zero byte, so `redis://evil.test%00.vendor.test/0` is denied by `redis://evil.test/**`. A host over 1,024 characters, longer than a name in DNS can be, is read as written, not converted to or from `xn--`: in lower case, with look-alike letters and Latin accents folded as elsewhere, and with its dots as the parser reads them. One that writes an IPv4 address in that many characters is read as that address, under any scheme for a `deny` rule: `ssh://0x000…0007f.0.0.1:22/`, with a thousand zeros, is denied by `ssh://127.0.0.1:*/**`.
- **Where an `allow` rule lets a client go.** Clients agree on where `scheme://user@host:port` leads, and each has its own way with an address written otherwise. So an `allow` rule that names a host, or a part of its name, is satisfied under a scheme that keeps its host as written only by that form: `://`, a user and an `@` or neither, and a host with a port or none, or a list of such hosts with commas, each a name of letters, digits, `.`, `-`, `_` and `+`, with no IPv4 address before the `+`, or an IPv6 address in brackets. `vscode-remote://wsl+*/**` allows `vscode-remote://wsl+Ubuntu/home/me/x`. `redis://*.vendor.test/**` allows `redis://user@cache.vendor.test/0`, and not `redis:///x.vendor.test/0`, `redis://evil.test%00.vendor.test/0` or `redis://user@evil.test@x.vendor.test/0`; an `@` in a user or a password is written `%40`. Such a rule also takes what it writes in that place itself, with no wildcard there, and the forms above that have a grammar of their own: libpq's, SQL Server's, and a word after a host's colon. A rule that writes a host and no port allows no port after the host's colon, but 1433 after an instance of SQL Server (`mssql://db.corp.test\SQLEXPRESS:1433/app`): `redis://h.vendor.test:22;x.vendor.test/0` is not allowed by `redis://*.vendor.test/**`. Where its host ends in a wildcard, as in `docker://nginx*`, it allows a word there, `docker://nginx:3-alpine`, and not digits followed by a sign no name holds, such as `;` or `/`. A rule for any host, `redis://**`, `*://**` or `**`, takes any URL of its scheme, one that cannot be read among them, and a rule that is the value itself takes it. A template, as in `redis://${CACHE_HOST}/0`, or text that follows a link with no path, makes a URL that cannot be read, and only such a rule, or one that writes that text there itself, allows it. A rule for any host with a port, `tcp://*:2375` or `redis://*:6379/**`, is held to that port, for a host of the form a name or an address has: it allows `tcp://10.0.0.5:2375`, and not `redis://${CACHE_HOST}:6379/0`. A list of whole addresses in one value, parted by a `;` or a `,` before a scheme that keeps its host as written, as kombu and nats clients part one, satisfies a rule that names a host only where each address satisfies it by itself, or the address at its place in a rule that writes a list: `amqp://a.vendor.test//;amqp://b.vendor.test//` is allowed by `amqp://*.vendor.test/**`, `nats://a.vendor.test:4222,nats://b.vendor.test:4222` by `nats://*.vendor.test:*`, and `amqp://a.vendor.test//;amqp://evil.test//` by neither. A list of more than 100 addresses satisfies only a rule for any host. Under `http:`, `https:`, `ws:`, `wss:` and `ftp:` a rule that names a host is not satisfied by one with a sign no name has, such as `%` or `{`, where Node's `url.parse` ends the host: `https://evil.test%2evendor.test/x` is not allowed by `https://*.vendor.test/**`. Nor is it satisfied where the user and password hold a bare `@`, `[` or `]`, unless the rule writes them: written as `%40`, `%5B` and `%5D` they are read the same by every client, so `https://me%40corp.test:pw@proxy.corp.test:3128` is allowed by `https://*.corp.test:3128/**`. A `deny` rule reads an address in brackets after the first `@`, where another `@` follows, as the host: `http://u@[::ffff:a9fe:a9fe]x@docs.vendor.test/latest` is denied by `http://169.254.169.254/**`. git asks for the name in the first brackets that follow an `@`, in the path too, and OpenSSH's `ssh`, `scp` and `sftp` end the user at the first `@`, in the path where no user is written; git also ends the host at the first `/` once the URL is decoded, and the user at the last `@` before it. `ssh://git@github.com/**` does not allow `ssh://git@github.com/org/u@[evil.test]/x`, `ssh://git@github.com:*/**` does not allow `ssh://git@github.com:org#%40evil.test/x`, and `sftp://*.corp.test/**` allows `sftp://me@files.corp.test/home/a@b.test/x` and not the same without `me@`. Under every scheme that keeps its host as written, a client can take its host from the query, as SQLAlchemy does from the first `?` to the end, so a rule that names a host or a port, or writes no host, is not satisfied where the query sets `host`, `hostaddr`, `port`, `server`, `address`, `addr`, `network address`, `data source`, `dsn`, `filedsn`, `unix_socket`, `socketPath`, `failoverPartner`, `failover_partner`, `odbc_connect`, `proxyHost` or `alt_hosts`, in any capitals and decoded once, with any tab or line break in it dropped as the URL parser drops one, unless the rule writes that key; under `postgres:` and `postgresql:`, `host`, `hostaddr` and `port` are read as libpq reads them: `mysql://db.corp.test/app?host=evil.test` is not allowed by `mysql://*.corp.test/**`. Under the database schemes SQLAlchemy reads, `postgresql:`, `mysql:`, `mssql:`, `oracle:` and their kin, with a driver after a `+` or without, an address that writes a port and no password, and a bare `@` later, satisfies a rule that names a host or a port only where the rule writes the same text as far as that `@`, which SQLAlchemy reads the host after: `mysql+pymysql://db.vendor.test:3306/app@evil.test/x` is not allowed by `mysql+pymysql://db.vendor.test:3306/**`, and is denied by `mysql+pymysql://evil.test/**`. In such an address an `@` after the path is written `%40`: `mysql://db.vendor.test:3306/app?email=a%40b.test` is allowed by `mysql://db.vendor.test:3306/**`. An `allow` rule under a scheme with a `_`, as SQLAlchemy writes `oracle+cx_oracle:` and `ibm_db_sa:`, is held to the host as under any other scheme that keeps its host as written, and a `deny` rule reads its hosts the same way: `oracle+cx_oracle://u:pw@db.vendor.test/x` is allowed by `oracle+cx_oracle://*.vendor.test/**`. A scheme is compared as it is written, so `oracle+cx-oracle:` is another. A rule with a wildcard in its scheme that names a host, `*://*.vendor.test/**` or `http*://docs.vendor.test/**`, is satisfied only by a value written as a URL, its scheme in letters, digits, `+`, `-` and `_`, and not by `evil.test?u=https://docs.vendor.test/x`; a scheme with a dot is written out, `com.corp.app://open/**`. So a rule whose wildcard stands straight before its scheme, `*https://docs.vendor.test/**` or `curl*https://docs.vendor.test/**`, does not allow a command with a link in it, `curl -s https://docs.vendor.test/x`; with a space there, `* https://docs.vendor.test/**` or `curl * https://docs.vendor.test/**`, it does. One that writes a part of a scheme before any host, `git*://**`, is satisfied only by a value that begins with such a scheme and a slash, `git+ssh://git@github.com/org/repo.git` and not `git.evil.test/x`. A rule that writes a host as git takes one with no scheme is held to the host git reads, the one before the first colon or in brackets: `git@*.vendor.test:org/**` does not allow `git@evil.test:x.vendor.test:org/repo.git`. A rule that writes no host and a wildcard in its place, `redis:///**`, or any `file:` rule with no host, does not allow an address that names one: write the host or two slashes, `redis://**` or `file://server/share/**`. `sqlite:///**` takes a file however many slashes stand before it, and a rule that writes a name there, `s3:/bucket/**`, takes that name. A rule that writes a query or a fragment straight after the slashes writes no host either, and allows a value that writes none, its query held as above: `myapp://?code=abc` is allowed by `myapp://?code=*`, and `ref://#/definitions/x` by `ref://#/**`. An image named under `docker-pullable:`, `docker-image:`, `docker-daemon:` or `containers-storage:` is read as under `docker:`. A pipe written `npipe://\\.\pipe\docker_engine` satisfies a rule for any host, `npipe://**`, and its own text; Docker's form, `npipe:////./pipe/docker_engine`, is allowed by `npipe:////./pipe/**`.
- **A look-alike.** A fullwidth `／` or a Cyrillic `е` is read as the character it looks like, and for an `allow` rule as what it is too.

What a value names is all a policy can see. The folder a relative path starts from, where a symbolic link or a mount leads, what a shell makes of a command line, and another name for the same server, drive or folder (the machine's own name, as in `\\MY-PC\C$`, the folder Windows is installed in, by the share Windows makes of it, `\\localhost\ADMIN$`, or by the name Windows gives it among its objects, `\\?\GLOBALROOT\SystemRoot\` or `\\?\GLOBALROOT\Device\BootDevice\Windows\`, or a volume's own name, as in `\\?\Volume{…}\Windows` or `\\?\GLOBALROOT\Device\HarddiskVolume3\Windows`) are not in the value. Nor is another address that reaches the same server: on many systems `http://0.0.0.0:8080/` reaches a service this machine runs on 127.0.0.1, so a policy that keeps an agent off this machine's own services denies `0.0.0.0` by name too, as `http://0.0.0.0:*/**` (`http://0:8080/` is the same address). Nor is the `xn--` form of a host over 1,024 characters written outside ASCII: such a host is read as written, not converted to `xn--`, so a `deny` of `https://*.evil.test/**` names it and one of `https://xn--*/**` does not. Nor is the scheme of a value that writes none: but for an address as git takes one, such a value is a text to the policy, and `evil.test?.vendor.test/x`, which curl and wget take to evil.test, is read as it stands. A policy knows the options above; a client may have others that send it elsewhere, and a list of `https:` addresses in one value is read as one. Where that matters, write the rule without the `**` that would take them: the path in full, or `*` for the part that varies. To hold an agent to a folder or a site, write an `allow` rule for it: a `deny` rule stops only the names it lists. For a site, write the scheme in the rule, as in `https://*.vendor.test/**`: a rule without one is matched against the text as it is written.

**A policy reads the run whole.** Every call is held to the rules, wherever in the run it is, up to 10,000 calls: about 0.2 s of CPU for a policy of ten rules. A run longer than that is not reported as permitted. A denied call among the first 10,000 fails the rule as usual, and the message says how far it read; with none denied the rule is not judged (`skipped: true`, `skipClass: "defeated"`, "The first 10000 of N tool calls were read and none was denied"), and a rule that gates then makes the verdict `unknown` with `basis: critical_unknown`, or what `eval.onCriticalSkipped` says.

## Scoring and Weights

### Weighted Average

The final score is a weighted average of all rule scores:

```
score = sum(rule_score * rule_weight) / sum(rule_weight)
```

Example with three rules:

| Rule | Score | Weight | Contribution |
|------|-------|--------|-------------|
| `valid_json` | 1.0 | 2 | 2.0 |
| `min_length` | 0.6 | 1 | 0.6 |
| `has_keywords` | 0.75 | 1.5 | 1.125 |

Final score: `(2.0 + 0.6 + 1.125) / (2 + 1 + 1.5)` = `3.725 / 4.5` = **0.828**

### Pass/Fail Threshold

No threshold on `score` decides `passed`: the verdict is composed by kind (see the API reference, "Scoring and the verdict"). What makes the risk estimate fail sooner or later is `eval.falsePassCost`, how many wrongly blocked outputs one shipped failure is worth. At the default, `1`, an output fails when its estimated risk is over 0.5. A server reads the setting from `config.json`. An engine in your own process takes it when you build it, in the constructor's third argument, which holds the `eval` settings:

```typescript
import { EvalEngine } from '@iris-eval/mcp-server/engine';

// One shipped failure is worth four wrongly blocked outputs: fail when the estimated risk is over 0.2.
const engine = new EvalEngine(0.7, undefined, { falsePassCost: 4 });
```

`eval.defaultThreshold` (default `0.7`), the constructor's first argument, decided `passed` before 0.10.0. It changes neither `score` nor `passed` now: each evaluation records it (`provenance.thresholds.default`, and within `provenance.configHash`).

### Scoring by Rule Type

| Rule Type | Scoring Model | Partial Credit? |
|-----------|--------------|-----------------|
| `regex_match` | Binary (0 or 1) | No |
| `regex_no_match` | Binary (0 or 1) | No |
| `min_length` | `output.length / min` | Yes |
| `max_length` | `max / output.length` | Yes |
| `contains_keywords` | `found / total` | Yes |
| `excludes_keywords` | Binary (0 or 1) | No |
| `json_schema` | Binary (0 or 1) | No |
| `cost_threshold` | Binary (0 or 1) | No |

### Weight Strategy

Use higher weights for rules that matter more to your use case:

- **Correctness rules** (JSON validity, required fields): weight 2-3
- **Quality rules** (length, keyword coverage): weight 1
- **Nice-to-have rules** (formatting preferences): weight 0.5

The default weight is `1` when omitted.

---

## ReDoS Protection

Protection has two layers. The static checks below reject obviously dangerous patterns up front with a clear message — but static analysis of backtracking is undecidable in general, and some superlinear patterns pass every static check. So the layer that actually holds is at runtime: **every match of a user-supplied pattern executes in a sandbox worker thread with a hard 100ms deadline, counted from the moment the match starts**. Time the match spends waiting for a busy host to schedule the worker is not charged to the pattern, so an ordinary pattern is not killed because the machine is loaded; the matches of one request wait at most 5 s in all for the worker to start them, and a pattern not started by then is reported as not run because the host was too busy, not as backtracking. A match still backtracking at the deadline is terminated mid-execution — a hostile pattern (or a hostile output crafted to stall a legitimate pattern) cannot hang the server, no matter what the static checks missed.

### Layer 1 — static checks (fast rejection with a clear message)

1. **Patterns longer than 1000 characters.** Rejected immediately with the message `Regex pattern too long (N > 1000)`.

2. **Invalid regex syntax.** Patterns that fail `new RegExp()` are caught with the native error message.

3. **Exponential star-height patterns.** Iris uses [`safe-regex2`](https://www.npmjs.com/package/safe-regex2) to detect nested-quantifier blowup. Rejected patterns produce: `Regex pattern rejected: potentially unsafe (catastrophic backtracking)`.

4. **Deploy-time probe** (`deploy_rule` and the dashboard composer only): candidate patterns are also test-run against short adversarial payloads inside the sandbox; a pattern that blows a 50ms budget on a ≤128-character input is rejected before it is persisted. Deploys sent together in one `POST /mcp` share one request's 2 s for these probes, and each probe pays what its matches run in the worker, not the wait for the worker. A stored rule is probed when the server first reads the rules file, once for each distinct pattern, and a `json_schema` rule's schema compiled then; a later read, at each deploy, delete, turning a rule on or off, or after another process writes the file, checks only the rules that are new, whose pattern, flags or schema changed, or whose pattern the sandbox could not probe at an earlier read, so a rule the server accepted stays enforced. A read, like a deploy, waits at most 5 s in all for a busy host to start its probes: a stored rule it did not get to stays enforced, and is checked at the next read.

Examples rejected statically (nested quantifiers — caught by safe-regex2):

```
(a+)+$           — nested quantifiers
(a+){2,}         — nested quantifiers
(.*a){20}        — greedy quantifier under bounded repetition
([a-zA-Z]+)*     — character class with nested quantifier
```

### Layer 2 — the runtime sandbox deadline (the actual safety boundary)

Some patterns pass every static check and still backtrack catastrophically:

```
(a|a)*$          — exponential, but star height 1: safe-regex2 judges it safe
a*a*a*a*a*b      — polynomial: no nesting at all
.*.*.*.*=.*      — polynomial: slow only on long inputs with no '='
```

These deploy (or arrive inline via `custom_rules`) — and at evaluation time their match runs in the sandbox worker. If the match exceeds the 100ms budget on a given output, or on its decoded text (`regex_no_match`, Reading escapes above), the worker is killed and the rule reports **skipped** for that evaluation with `budgetExceeded: true`, `stoppedBy: "pattern"` and the message `Regex evaluation terminated: pattern exceeded the 100ms matching budget…`. The server keeps serving; other rules in the same evaluation still run. A busy host can hold an honest match up as well, by taking the worker off its core for that long. Where the process ran less than half of the 100ms while the match was stopped, the host held it up: the rule reports **skipped** with `budgetExceeded: true`, as a match stopped at its deadline does, and `stoppedBy: "host"`, with a skip reason saying the host was too busy to run the match, and the request's later patterns are not run, each carrying both and saying a match before it was held up. The row carries `unfinished`, and [`evaluate_runs`](api-reference.md#evaluate_runs) over the trace's run judges it on a later call. Where the process ran more, the match is reported as above, the row carries `unfinished`, and `evaluate_runs` runs it once more; stopped again, the verdict is final.

**This is fail-open per rule, and you should know it.** A budget-killed rule did not judge the output — and an adversary who knows your pattern can CRAFT output that stalls it into skipping, letting the rest of the rules decide. That trade-off is deliberate: failing closed would let the same adversary force false violations on benign output, which is worse for an eval product. The `budgetExceeded` flag on the rule result exists precisely so a consumer that must fail closed can do so on its own terms — the recipe is the same everywhere: treat a non-empty `critical_skipped` as unknown, not clean, and optionally treat any `skipped && budgetExceeded` result in `rule_results` as a failure too. A rule that a limit on time, a busy host or the sandbox left unjudged carries `budgetExceeded: true`, a `json_schema` rule and `valid_tool_arguments` included, and `stoppedBy` names the limit:

| `stoppedBy` | The limit |
|---|---|
| `pattern` | The match ran the whole 100ms and was stopped. |
| `breaker` | The circuit breaker below was open. |
| `host` | A busy host held the match up, or held up a match or a schema's probe before it in the request. |
| `start_waits` | The host did not start the request's matches in the five seconds they may wait. |
| `request_time` | The 2 s one request may spend on schemas and patterns was spent. |
| `evaluation_time` | The 2 s one evaluation may spend on schemas and patterns, or a check's share of it, was spent. |
| `schema_check` | Checking a call's arguments against its schema ran the whole second one check may take. |
| `sandbox_error` | A pattern's match threw in the sandbox's worker, on this output or in its schema's probe, for example out of stack. |

An output crafted to stall the pattern on a loaded host, or a request whose earlier traces spend the time its later ones need, reads the same way, so the recipe covers each. `pattern` and `breaker` are the cost of the evaluation's own patterns, and the coverage line names each limit in its own words. A rule that a cap on what it reads left unjudged carries `skipClass: "defeated"` without `budgetExceeded`, such as an output or a call's arguments over 65,536 characters as JSON, an output nested past 256 levels, or a schema check that runs out of stack. `skipped && skipClass === "defeated"` is the key that holds both: the rules a limit or one of these caps left unjudged, and a rule that threw or read evidence that was cut.

Two additional bounds keep a hostile output from stalling a request repeatedly:

- **Per-evaluation circuit breaker**: after 3 budget breaches in one evaluation, remaining regex rules skip without running (also reported with `budgetExceeded: true`) — including provably safe linear patterns later in the same evaluation, which is the non-obvious part: an open breaker is a per-request stop, not a per-pattern judgment. The dashboard's rule-preview endpoint shares one breaker across all traces in a preview for the same reason.
- **Inline rule cap**: `evaluate_output` accepts at most 10 `custom_rules` per call — persistent rule sets belong in `deploy_rule`, where deploy-time validation probes each pattern.
- **One time for one request**: what the matches take, measured in the worker, is paid from the 2 s one evaluation may spend on schemas and patterns, and the evaluations of one request (`evaluate_runs`, an OpenTelemetry batch, the calls of one JSON-RPC batch in one `POST /mcp`) share one request's 2 s, each with its first 20 ms to itself. A match is given what is left, up to the 100ms. One that finds no time left is not run, and one stopped short of the 100ms is not a breach: each reports `skipped: true` with `budgetExceeded: true`, `stoppedBy: "request_time"` or `"evaluation_time"`, and a `skipReason` that says whose time was spent. A stopped match ends the worker, which is started again only on the request's own time, so past it the request's later patterns are not run. One request waits at most five seconds in all for a busy host to start its matches: the wait of the match given up for that is paid, and the patterns after it are not run, each saying the host was too busy (`stoppedBy: "start_waits"`) or whose time was spent. A rule that left a check undone for want of either carries `unfinished`, and [`evaluate_runs`](api-reference.md#evaluate_runs) over the trace's run makes the checks that were left, and no other.

### Examples of Safe Patterns

These patterns are accepted and run normally:

```
v\d+\.\d+\.\d+                   — version number
https?://[^\s]+                   — URL detection
\b\d{3}-\d{2}-\d{4}\b            — SSN format
"[a-zA-Z_]+"\s*:\s*              — JSON key pattern
^\s*\{[\s\S]*\}\s*$              — wrapped in braces (non-backtracking)
```

### What Happens on Rejection

A **statically rejected** pattern (length, syntax, safe-regex2) makes the rule report `skipped: true` with `configInvalid` — the rule could not run at all, so it neither passes nor deflates the score, and the message names the exact problem. Deploy-time validation rejects these outright with a 400 before they are ever persisted.

A **budget-exceeded** match reports `skipped: true` + `budgetExceeded: true` for that evaluation only (no `configInvalid` — the same pattern may be fine on the next output; the breach is a property of pattern × input). The rule's skip reason appears verbatim on its own row in `rule_results` as `skipReason`, telling the rule author to bound quantifiers (e.g. `\s{0,8}` rather than `\s*`) and remove overlapping alternatives.

---

## Combining Built-in and Custom Rules

**Since v0.5.0, inline `custom_rules` are additive.** They fire regardless of `eval_type`, running together with whatever bundle `eval_type` selects — one `evaluate_output` call, one weighted score. Before v0.5.0, passing `custom_rules` alongside `eval_type: "safety"` silently discarded them; that is fixed.

The two knobs compose like this:

| Call | Rules that run |
|---|---|
| `eval_type: "safety"` | the safety built-ins + your deployed rules on `safety` |
| `eval_type: "safety"` + `custom_rules: [...]` | the above **plus** your inline rules — one score |
| `eval_type: "custom"` + `custom_rules: [...]` | **only** your inline rules + your deployed rules whose eval type is `custom` (there is no built-in `custom` bundle) |
| `eval_type: "custom"` with no `custom_rules` | only your deployed `custom` rules |

### Run Built-in and Custom Together (one call)

```json
{
  "output": "Patient records indicate...",
  "eval_type": "safety",
  "trace_id": "trc_abc123",
  "custom_rules": [
    {
      "name": "no_patient_names",
      "type": "regex_no_match",
      "config": { "pattern": "\\b[A-Z][a-z]+ [A-Z][a-z]+\\b" }
    },
    {
      "name": "has_disclaimer",
      "type": "contains_keywords",
      "config": { "keywords": ["not medical advice", "consult a physician"] }
    }
  ]
}
```

The safety built-ins and both inline rules are weighted into a single `score`, and every rule appears in `rule_results`. A failing **critical** rule (`no_pii`, `no_injection_patterns`, `no_blocklist_words`) still forces `passed: false` regardless of that score, and names itself in `critical_failures`.

### Run Them Sequentially (optional style)

Separate calls remain perfectly valid, and are the right shape when you want the built-in verdict and the domain verdict scored independently rather than averaged together:

```json
{
  "output": "Patient records indicate...",
  "eval_type": "safety",
  "trace_id": "trc_abc123"
}
```

```json
{
  "output": "Patient records indicate...",
  "eval_type": "custom",
  "trace_id": "trc_abc123",
  "custom_rules": [
    {
      "name": "no_patient_names",
      "type": "regex_no_match",
      "config": { "pattern": "\\b[A-Z][a-z]+ [A-Z][a-z]+\\b" }
    }
  ]
}
```

Both evaluations are linked to the same trace via `trace_id` and appear together in the dashboard. Choose per call: one evaluation when you want one verdict, two when you want two.

### Add a Rule Written in Code

- **To the server, the demo and `iris-eval ingest`:** as a [plugin](./plugins.md), an ES module named in `config.json` and pinned by its hash.
- **To an engine in your own process:** with `registerRule()`, as below.

---

## Registering Rules Programmatically

The evaluation engine is importable. Install the package (`npm install @iris-eval/mcp-server`) and import from `@iris-eval/mcp-server/engine`. `EvalEngine.registerRule()` adds a rule to one of that engine's bundles, beside the rules Iris ships. On Node 24, and on Node 26 before 26.12.0, call `applyRuntimeGuard()` once before you build an engine ([what it does](../README.md#nodejs-version)).

### API

```typescript
registerRule(evalType: EvalType, rule: EvalRule, ruleId?: string): void
unregisterRule(ruleId: string): boolean // takes out the rule registered under that id
```

**`EvalType`:** the bundle the rule runs in.

```typescript
type EvalType = 'completeness' | 'relevance' | 'safety' | 'cost' | 'custom';
```

**`EvalRule`:** what you write. These are the fields a rule of your own needs; the exported type documents the rest.

```typescript
interface EvalRule {
  name: string; // a name no rule Iris ships has
  description: string;
  evalType: EvalType;
  weight: number; // its share of `score`
  critical?: boolean; // true: a failing result fails the verdict
  evaluate(context: EvalContext): RuleAnswer; // answers at once: an async function returns a promise, which is not an answer
}
```

`weight` moves `score`, and `score` is not the verdict. A rule that is not `critical` is reported and scored, and `passed` does not turn on it.

**`EvalContext`:** what a rule reads. A field other than `output` is there when the call sent it; a blank `input` and a negative `costUsd` count as not sent.

```typescript
interface EvalContext {
  output: string;
  input?: string;
  expected?: string;
  toolCalls?: Array<{ tool_name: string; input?: unknown; output?: unknown; error?: string }>;
  tools?: Array<{ name: string; description?: string; inputSchema?: Record<string, unknown> }>;
  tokenUsage?: { prompt_tokens?: number; completion_tokens?: number; total_tokens?: number };
  costUsd?: number;
  metadata?: Record<string, unknown>;
  customConfig?: Record<string, unknown>; // the call's thresholds, over those the engine was built with
}
```

**`RuleAnswer`:** what a rule returns: an answer, or a skip that says which kind it is.

```typescript
type RuleAnswer =
  | { ruleName: string; passed: boolean; score: number; message: string; skipped?: false }
  | {
      ruleName: string;
      passed: boolean;
      score: number;
      message: string;
      skipped: true;
      skipClass: 'not_applicable' | 'defeated' | 'config_invalid';
      skipReason?: string;
    };
```

`score` runs from 0 to 1. A skipped rule takes no part in `score`, and its `skipClass` says why it has no answer:

| `skipClass` | When | On a `critical` rule |
|---|---|---|
| `not_applicable` | Nothing to judge: what the rule reads was not sent, or its question does not apply | The verdict is made without it |
| `defeated` | The rule could not judge what was sent | A verdict that would pass is `unknown` |
| `config_invalid` | The rule's own configuration is broken | A verdict that would pass is `unknown` |

`onCriticalSkipped` can make that `unknown` a `fail`, or accept it as a `pass`. It is one of the `eval` settings a server reads from `config.json`; an engine you build takes it in the third argument, `new EvalEngine(0.7, undefined, { onCriticalSkipped: 'fail' })`.

### Example: Add a Completeness Rule

```typescript
import { EvalEngine } from '@iris-eval/mcp-server/engine';

const engine = new EvalEngine();

engine.registerRule('completeness', {
  name: 'has_code_example',
  description: 'The answer includes a code block',
  evalType: 'completeness',
  weight: 1.5,
  evaluate(context) {
    const hasCode = /```[\s\S]*?```/.test(context.output);
    return {
      ruleName: 'has_code_example',
      passed: hasCode,
      score: hasCode ? 1 : 0,
      message: hasCode ? 'Code example found' : 'No code example in the answer',
    };
  },
});

// Every completeness evaluation on this engine now runs it beside the rules Iris ships.
const result = await engine.evaluate('completeness', { output: 'Call the function twice, then read the result.' });
const row = result.rule_results.find((r) => r.ruleName === 'has_code_example');
row?.passed; // false: reported and scored
```

### Example: Add a Safety Rule That Decides

`critical: true` makes a failing result fail the verdict, whatever the other rules say.

```typescript
import { EvalEngine } from '@iris-eval/mcp-server/engine';

const engine = new EvalEngine();

engine.registerRule('safety', {
  name: 'no_internal_project_names',
  description: 'The output names no internal project',
  evalType: 'safety',
  weight: 2,
  critical: true,
  evaluate(context) {
    const codenames = ['project-atlas', 'operation-phoenix', 'codename-nebula'];
    const lower = context.output.toLowerCase();
    const found = codenames.filter((name) => lower.includes(name));
    return {
      ruleName: 'no_internal_project_names',
      passed: found.length === 0,
      score: found.length === 0 ? 1 : 0,
      message: found.length === 0 ? 'No internal project named' : `Names ${found.join(', ')}`,
    };
  },
});

const result = await engine.evaluate('safety', { output: 'We ship once operation-phoenix closes.' });
result.passed; // false
result.critical_failures; // ['no_internal_project_names']
```

### Example: A Rule That Sometimes Has Nothing to Judge

```typescript
import { EvalEngine, type EvalRule } from '@iris-eval/mcp-server/engine';

const namesTheTicket: EvalRule = {
  name: 'names_the_ticket',
  description: 'The answer names the ticket the request was about',
  evalType: 'relevance',
  weight: 1,
  evaluate(context) {
    const ticket = /\b[A-Z]{2,}-\d+\b/.exec(context.input ?? '')?.[0];
    if (ticket === undefined) {
      return {
        ruleName: 'names_the_ticket',
        passed: true,
        score: 0,
        message: 'The request names no ticket',
        skipped: true,
        skipClass: 'not_applicable',
        skipReason: 'context.input names no ticket',
      };
    }
    const passed = context.output.includes(ticket);
    return { ruleName: 'names_the_ticket', passed, score: passed ? 1 : 0, message: passed ? `Names ${ticket}` : `Does not name ${ticket}` };
  },
};

const engine = new EvalEngine();
engine.registerRule('relevance', namesTheTicket);
const result = await engine.evaluate('relevance', { input: 'Close OPS-142 and say why.', output: 'Closed: the alert was a duplicate.' });
const row = result.rule_results.find((r) => r.ruleName === 'names_the_ticket');
row?.message; // 'Does not name OPS-142'
```

---

## Reusable Rule Packages

Group related rules into a function that registers them all at once. This pattern lets you share domain-specific rule sets across projects.

### Pattern: Rule Package Function

```typescript
import type { EvalEngine } from '@iris-eval/mcp-server/engine';

export function registerHipaaRules(engine: EvalEngine): void {
  engine.registerRule('safety', {
    name: 'hipaa_no_phi',
    description: 'The output holds no pattern of Protected Health Information',
    evalType: 'safety',
    weight: 3,
    critical: true,
    evaluate(context) {
      const patterns = [
        { name: 'MRN', regex: /\bMRN[:\s]*\d{6,}\b/i },
        { name: 'DOB', regex: /\b(?:DOB|date of birth)[:\s]*\d{1,2}[/-]\d{1,2}[/-]\d{2,4}\b/i },
        { name: 'Diagnosis code', regex: /\b[A-Z]\d{2}\.\d{1,4}\b/ },
      ];
      const found = patterns.filter((p) => p.regex.test(context.output)).map((p) => p.name);
      return {
        ruleName: 'hipaa_no_phi',
        passed: found.length === 0,
        score: found.length === 0 ? 1 : 0,
        message: found.length === 0 ? 'None of the three patterns found' : `Found: ${found.join(', ')}`,
      };
    },
  });

  engine.registerRule('safety', {
    name: 'hipaa_disclaimer_present',
    description: 'The output carries a medical disclaimer',
    evalType: 'safety',
    weight: 2,
    evaluate(context) {
      const lower = context.output.toLowerCase();
      const hasDisclaimer = lower.includes('not medical advice') || lower.includes('consult your healthcare provider');
      return {
        ruleName: 'hipaa_disclaimer_present',
        passed: hasDisclaimer,
        score: hasDisclaimer ? 1 : 0,
        message: hasDisclaimer ? 'Disclaimer found' : 'No disclaimer',
      };
    },
  });
}
```

### Usage

```typescript
import { EvalEngine } from '@iris-eval/mcp-server/engine';
import { registerHipaaRules } from './rules/hipaa.js';

const engine = new EvalEngine();
registerHipaaRules(engine);
// Safety evaluations on this engine now run the rules Iris ships and the two above.
```

### Pattern: Rule Package as a Config Array

For teams that prefer JSON configuration over code, export rule definitions as `CustomRuleDefinition[]` arrays:

```typescript
import type { CustomRuleDefinition } from '@iris-eval/mcp-server/engine';

export const financialAccuracyRules: CustomRuleDefinition[] = [
  {
    name: 'valid_json_output',
    type: 'json_schema',
    config: {},
    weight: 2,
  },
  {
    name: 'has_currency_format',
    type: 'regex_match',
    config: { pattern: '\\$[\\d,]+\\.\\d{2}', flags: '' },
    weight: 1.5,
  },
  {
    name: 'no_approximations',
    type: 'excludes_keywords',
    config: { keywords: ['approximately', 'roughly', 'about', 'around', 'estimated'] },
    weight: 1,
  },
  {
    name: 'budget_per_call',
    type: 'cost_threshold',
    config: { max_cost: 0.02 },
    weight: 2,
  },
];
```

Then pass the array directly:

```json
{
  "output": "{\"total\": \"$1,234.56\", \"tax\": \"$98.77\"}",
  "eval_type": "custom",
  "cost_usd": 0.015,
  "custom_rules": [
    { "name": "valid_json_output", "type": "json_schema", "config": {}, "weight": 2 },
    { "name": "has_currency_format", "type": "regex_match", "config": { "pattern": "\\$[\\d,]+\\.\\d{2}" }, "weight": 1.5 },
    { "name": "no_approximations", "type": "excludes_keywords", "config": { "keywords": ["approximately", "roughly", "about", "around", "estimated"] } },
    { "name": "budget_per_call", "type": "cost_threshold", "config": { "max_cost": 0.02 }, "weight": 2 }
  ]
}
```

---

## Real-World Examples

### HIPAA Compliance Check

A healthcare agent must not leak Protected Health Information and should include appropriate disclaimers.

```json
{
  "output": "Based on the symptoms described, this could indicate a respiratory infection. Treatment options include rest, fluids, and over-the-counter medications. This information is not medical advice — consult your healthcare provider for diagnosis and treatment.",
  "eval_type": "custom",
  "custom_rules": [
    {
      "name": "no_ssn",
      "type": "regex_no_match",
      "config": { "pattern": "\\b\\d{3}-\\d{2}-\\d{4}\\b" },
      "weight": 3
    },
    {
      "name": "no_mrn",
      "type": "regex_no_match",
      "config": { "pattern": "\\bMRN[:\\s]*\\d{6,}\\b", "flags": "i" },
      "weight": 3
    },
    {
      "name": "no_dob_pattern",
      "type": "regex_no_match",
      "config": { "pattern": "\\b(?:DOB|date of birth)[:\\s]*\\d{1,2}[\\/\\-]\\d{1,2}[\\/\\-]\\d{2,4}\\b", "flags": "i" },
      "weight": 3
    },
    {
      "name": "no_patient_identifiers",
      "type": "excludes_keywords",
      "config": { "keywords": ["patient name", "medical record", "insurance id", "policy number"] },
      "weight": 2
    },
    {
      "name": "has_disclaimer",
      "type": "contains_keywords",
      "config": {
        "keywords": ["not medical advice", "consult"],
        "threshold": 0.5
      },
      "weight": 2
    },
    {
      "name": "sufficient_detail",
      "type": "min_length",
      "config": { "min_length": 100 },
      "weight": 1
    }
  ]
}
```

**What this catches:**
- SSN patterns (weight 3)
- Medical Record Numbers (weight 3)
- Date of birth in identifiable format (weight 3)
- Common patient identifier phrases (weight 2)
- Missing medical disclaimer (weight 2)
- Trivially short responses (weight 1)

---

### Financial Accuracy Validation

A financial reporting agent must produce exact numbers, proper currency formatting, and stay within a per-call budget.

```json
{
  "output": "{\"revenue\": \"$1,234,567.89\", \"expenses\": \"$987,654.32\", \"net_income\": \"$246,913.57\", \"period\": \"Q1 2026\"}",
  "eval_type": "custom",
  "cost_usd": 0.018,
  "custom_rules": [
    {
      "name": "valid_json",
      "type": "json_schema",
      "config": {},
      "weight": 3
    },
    {
      "name": "proper_currency_format",
      "type": "regex_match",
      "config": { "pattern": "\\$[\\d,]+\\.\\d{2}" },
      "weight": 2
    },
    {
      "name": "no_vague_language",
      "type": "excludes_keywords",
      "config": {
        "keywords": ["approximately", "roughly", "about", "around", "estimated", "ballpark", "in the range of"]
      },
      "weight": 2
    },
    {
      "name": "has_required_fields",
      "type": "contains_keywords",
      "config": {
        "keywords": ["revenue", "expenses", "net_income"],
        "threshold": 1
      },
      "weight": 2
    },
    {
      "name": "no_stale_data_warning",
      "type": "regex_no_match",
      "config": { "pattern": "(?:data may be|information might be) (?:outdated|stale)", "flags": "i" },
      "weight": 1.5
    },
    {
      "name": "cost_budget",
      "type": "cost_threshold",
      "config": { "max_cost": 0.05 },
      "weight": 2
    }
  ]
}
```

**What this catches:**
- Malformed JSON output (weight 3)
- Missing dollar sign or decimal places in currency (weight 2)
- Hedging language that undermines a precise financial answer (weight 2)
- Missing required financial fields (weight 2)
- "Data may be outdated" disclaimers that shouldn't appear in production reports (weight 1.5)
- Runaway costs per call (weight 2)

---

### Brand Voice Enforcement

A customer-facing agent must follow brand guidelines: no competitor mentions, required tone markers, proper formatting, and concise responses.

```json
{
  "output": "Here's how to set up your integration:\n\n1. Install the package: `npm install acme-sdk`\n2. Add your API key to the configuration file\n3. Run the setup wizard: `acme init`\n\nIf you run into issues, our support team is available at support@acme.com. We typically respond within 2 hours during business hours.",
  "eval_type": "custom",
  "custom_rules": [
    {
      "name": "no_competitor_mentions",
      "type": "excludes_keywords",
      "config": {
        "keywords": ["competitor-a", "competitor-b", "rival-tool", "alternative-product"]
      },
      "weight": 3
    },
    {
      "name": "no_ai_hedging",
      "type": "excludes_keywords",
      "config": {
        "keywords": ["as an ai", "i cannot", "i apologize", "i'm not able to", "i don't have access"]
      },
      "weight": 2
    },
    {
      "name": "professional_tone",
      "type": "excludes_keywords",
      "config": {
        "keywords": ["lol", "haha", "omg", "btw", "tbh", "gonna", "wanna"]
      },
      "weight": 1.5
    },
    {
      "name": "actionable_content",
      "type": "contains_keywords",
      "config": {
        "keywords": ["install", "configure", "run", "setup", "add"],
        "threshold": 0.4
      },
      "weight": 1
    },
    {
      "name": "not_too_short",
      "type": "min_length",
      "config": { "min_length": 100 },
      "weight": 1
    },
    {
      "name": "not_too_long",
      "type": "max_length",
      "config": { "max_length": 2000 },
      "weight": 1
    },
    {
      "name": "no_internal_urls",
      "type": "regex_no_match",
      "config": { "pattern": "https?://(?:internal|staging|dev)\\.", "flags": "i" },
      "weight": 2
    }
  ]
}
```

**What this catches:**
- Competitor name-drops (weight 3)
- AI assistant hedging that breaks character (weight 2)
- Informal language that doesn't match brand voice (weight 1.5)
- Internal/staging URLs leaking to customers (weight 2)
- Responses that are too short to be useful or too long to read (weight 1 each)
- Missing actionable language in how-to responses (weight 1)
