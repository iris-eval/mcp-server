/*
 * The receipt: what `iris-eval ingest` printed, as one
 * Markdown block — for the job summary and for the pull-request comment.
 *
 * `ingest` prints one JSON line per trace on stdout and one summary
 * sentence on stderr; it has no aggregate object, so the counts are made
 * here from the lines. Nothing the receipt carries is the agent's text:
 * trace ids, verdict bases, rule names and span labels only, the way the
 * receipt lines themselves are built.
 *
 * Its title carries the state of your own rules (ownState): none ran,
 * some fired and failed no run, some did not run, or the Iris that ran does
 * not say. Under it: what the run read before it judged anything (ingest's
 * "read the Iris home" sentence: the home, the settings file, each rule of
 * your own loaded and each not run); each rule of yours that fired and
 * failed no run, with its severity, the traces it fired on and how to have
 * it fail runs; each that did not run, with why and how to run it. A job
 * that tripped opens with what tripped it.
 *
 * Env: GATE_WORK (the directory with receipts.ndjson and ingest.log),
 * GATE_EXIT_CODE, GATE_TRACES, GATE_FAIL_ON, GATE_DATASET, GATE_ALLOW_EMPTY,
 * GATE_HOME (the Iris home the run was given), GATE_HOME_INPUT (the
 * `iris-home` input; empty is the scratch default), GATE_VERSION (the
 * `version` input), GATE_COMMAND_SET (`true` when the `command` input ran
 * Iris instead of npx); GITHUB_OUTPUT and
 * GITHUB_STEP_SUMMARY as the runner sets them. Exit 0 always — the verdict
 * step reads the exit code; this one only describes.
 */
import { appendFileSync, existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

const work = process.env.GATE_WORK ?? '';
const exitCode = Number(process.env.GATE_EXIT_CODE ?? '2');
const tracesPath = process.env.GATE_TRACES ?? '';
const failOn = process.env.GATE_FAIL_ON ?? '';
const dataset = process.env.GATE_DATASET ?? '';
const allowEmpty = process.env.GATE_ALLOW_EMPTY === 'true';
const home = process.env.GATE_HOME ?? '';
const homeInput = process.env.GATE_HOME_INPUT ?? '';
const version = process.env.GATE_VERSION ?? '';
const commandSet = process.env.GATE_COMMAND_SET === 'true';

const read = (name) => {
  const p = join(work, name);
  return existsSync(p) ? readFileSync(p, 'utf8') : '';
};

/** The JSON lines `ingest` printed; anything else on stdout is kept aside. */
export function parseReceipts(stdout) {
  const receipts = [];
  const other = [];
  for (const line of stdout.split(/\r?\n/)) {
    const t = line.trim();
    if (!t) continue;
    try {
      const v = JSON.parse(t);
      if (v && typeof v === 'object' && typeof v.trace_id === 'string') {
        receipts.push(v);
        continue;
      }
    } catch {
      /* not a receipt */
    }
    other.push(t);
  }
  return { receipts, other };
}

/** The first Iris version whose ingest says what it read (the "read the Iris home" sentence). */
export const READS_SINCE = '0.26.0';

const READ =
  /\bingest: read the Iris home (.+?): (?:settings from (.+?)|no (.+?), so default settings); (\d+) custom rules? loaded(?:: ([^;]*))?; (\d+) plugins? loaded(?:: ([^;]*))?(?:; not run: (.+))?$/;

/**
 * What `ingest` said it read (src/cli/ingest.ts, readSentence): the home,
 * the settings file, each custom rule loaded with its severity, each plugin,
 * and each rule not run with why. Null from a version that does not say.
 */
export function parseRead(said) {
  const list = (s) => (s ? s.split(', ').filter(Boolean) : []);
  for (const l of said) {
    const m = READ.exec(l);
    if (!m) continue;
    const custom = list(m[5]).map((item) => {
      const x = /^(\S+) \((\w+)\)$/.exec(item);
      return x ? { name: x[1], severity: x[2] } : { name: item, severity: '' };
    });
    const notRun = list(m[8]).map((item) => /^(\S+) \((turned off|in quarantine)\)$/.exec(item)).filter(Boolean);
    return {
      home: m[1],
      configPath: m[2] ?? m[3],
      configFound: m[2] !== undefined,
      custom,
      plugins: list(m[7]),
      off: notRun.filter((x) => x[2] === 'turned off').map((x) => x[1]),
      quarantined: notRun.filter((x) => x[2] === 'in quarantine').map((x) => x[1]),
    };
  }
  return null;
}

const plural = (n, one, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;
/** A rule name or trace id inside backticks: only the characters they are made of, so nothing read from a file can break the Markdown. */
const code = (v) => `\`${String(v).replace(/[^A-Za-z0-9._:-]/g, '').slice(0, 80) || 'unnamed'}\``;
/** Up to three trace ids, then how many more. */
const someTraces = (ids) => (ids.length <= 3 ? ids.map(code).join(', ') : `${ids.slice(0, 3).map(code).join(', ')} and ${ids.length - 3} more`);

/**
 * The rules of your own that fired, from the lines: those that failed no
 * run (each line's `reported`) and those in a failed layer's `by`, each with
 * the traces it fired on; and, per trace, the rules of yours that fired on it.
 */
export function ownRules(read, receipts) {
  const own = new Set(read ? [...read.custom.map((r) => r.name), ...read.plugins] : []);
  const reported = new Map();
  const failed = new Map();
  const onTrace = new Map();
  const add = (into, name, id) => {
    if (!into.has(name)) into.set(name, []);
    if (!into.get(name).includes(id)) into.get(name).push(id);
  };
  for (const r of receipts) {
    const names = new Set();
    if (Array.isArray(r.reported)) for (const n of r.reported) (add(reported, n, r.trace_id), names.add(n));
    const layers = [r.verdict, ...(Array.isArray(r.verdict?.also) ? r.verdict.also : [])].filter((l) => l && l.state === 'fail' && Array.isArray(l.by));
    for (const l of layers) for (const n of l.by) if (own.has(n)) (add(failed, n, r.trace_id), names.add(n));
    onTrace.set(r, [...names].sort());
  }
  return { reported, failed, onTrace };
}

/**
 * The state of your own rules, in a few words, for the title: one function
 * for every state, so a job that ran none of them, or ran one that fired and
 * failed nothing, does not read like one where they ran and passed.
 */
export function ownState({ read, own, exitCode, evaluated }) {
  if (!read) return exitCode === 2 ? '' : 'your rules: this Iris version does not say which ran';
  const loaded = read.custom.length + read.plugins.length;
  const notRun = read.off.length + read.quarantined.length;
  const parts = [];
  if (loaded === 0) {
    if (notRun === 0) parts.push('none ran');
  } else if (evaluated === 0) {
    parts.push(`${loaded} loaded, no trace judged`);
  } else {
    const runs = new Set([...own.failed.values()].flat()).size;
    if (own.failed.size > 0) parts.push(`${own.failed.size} failed ${runs === 1 ? 'a run' : `${runs} runs`}`);
    if (own.reported.size > 0) parts.push(`${own.reported.size} fired and failed no run`);
    if (parts.length === 0) parts.push(`${loaded} ran, none fired`);
  }
  if (notRun > 0) parts.push(`${notRun} did not run`);
  return `your rules: ${parts.join(', ')}`;
}

/** The lines under the title: what was read, the rules of yours that fired and failed no run, and those that did not run. */
function readLines({ read, own, exitCode, evaluated, home, homeInput, version, commandSet }) {
  const out = [];
  const where = read?.home || home;
  const scratch = where && !homeInput ? ' (a scratch folder, gone after the job)' : '';
  if (read) {
    // The settings file by its name when it sits in the home, as it does unless the run was given --config.
    const inHome = read.configPath.startsWith(read.home) ? read.configPath.slice(read.home.length).replace(/^[\\/]/, '') : read.configPath;
    const settings = read.configFound ? `settings from \`${inHome}\`` : `no \`${inHome}\`, so default settings`;
    const loaded = read.custom.length + read.plugins.length;
    const notRun = [...read.off, ...read.quarantined];
    const kinds = read.plugins.length > 0 ? ` (${plural(read.custom.length, 'custom rule')}, ${plural(read.plugins.length, 'plugin')})` : '';
    const fired = new Set([...own.reported.keys(), ...own.failed.keys()]).size;
    const said = [loaded === 0 ? 'none of your rules loaded' : `${loaded} of your rules loaded${kinds}`];
    if (loaded > 0 && evaluated > 0) said.push(fired === 0 ? 'none fired' : `${fired} fired`);
    if (notRun.length > 0) said.push(`${notRun.length} did not run`);
    out.push(`**Iris home** \`${read.home}\`${scratch}: ${settings}; ${said.join('; ')}.`, '');
    if (loaded === 0 && notRun.length === 0) out.push('No custom rule ran. To run yours, set the `iris-home` input to a folder that holds your `custom-rules.json`.', '');
    if (own.reported.size > 0) {
      const severity = new Map(read.custom.map((r) => [r.name, r.severity]));
      const plugins = new Set(read.plugins);
      const n = own.reported.size;
      out.push(`**${plural(n, 'rule')} of yours found what ${n === 1 ? 'it looks' : 'they look'} for, and this job did not fail because of ${n === 1 ? 'it' : 'them'}:**`, '');
      for (const [name, ids] of [...own.reported.entries()].sort((a, b) => b[1].length - a[1].length || a[0].localeCompare(b[0]))) {
        const what = plugins.has(name) ? ', a plugin' : severity.get(name) ? `, severity \`${severity.get(name)}\`` : '';
        out.push(`- ${code(name)}${what}, on ${plural(ids.length, 'trace')}: ${someTraces(ids)}`);
      }
      out.push('');
      const names = [...own.reported.keys()];
      if (names.some((m) => !plugins.has(m)))
        out.push('A custom rule below severity `high` reports and fails no run. To have one fail runs in this CI, set `"severity": "high"` on it in `custom-rules.json` in the Iris home above, or deploy it again with `deploy_rule`, `severity: "high"` and `replace: true`.', '');
      if (names.some((m) => plugins.has(m))) out.push("A plugin's rule fails runs when its plugin declares `critical: true` ([plugins](https://github.com/iris-eval/mcp-server/blob/main/docs/plugins.md)).", '');
    }
    if (notRun.length > 0) {
      out.push(`**${plural(notRun.length, 'rule')} of yours did not run:**`, '');
      const shown = [...read.off.map((n) => [n, 'off']), ...read.quarantined.map((n) => [n, 'quarantine'])];
      for (const [name, why] of shown.slice(0, 10)) {
        out.push(
          why === 'off'
            ? `- ${code(name)} is turned off: \`"enabled": false\` in \`custom-rules.json\`. To run it, set \`"enabled": true\` there.`
            : `- ${code(name)} is in quarantine: this version of Iris could not read its entry in \`custom-rules.json\`, so it set the rule aside. To put it back, deploy it again with \`deploy_rule\` and \`replace: true\`: the answer says what it does not accept, and a rule it accepts replaces the entry. \`list_rules\` shows the entry as stored, under \`quarantined\`.`,
        );
      }
      if (shown.length > 10) out.push(`- and ${shown.length - 10} more: \`list_rules\` names each`);
      out.push('');
    }
  } else if (where && exitCode !== 2) {
    // The version input as given: a version, a range or a dist-tag, in the characters a package spec is made of.
    const spec = version.replace(/[^A-Za-z0-9._~^<>=-]/g, '');
    const ran = commandSet ? 'The `command` input ran Iris, and that Iris does' : spec ? `\`@iris-eval/mcp-server@${spec}\` ran, and it does` : 'The Iris that ran does';
    out.push(`**Iris home** \`${where}\`${scratch}. ${ran} not say which settings and rules it read; ${READS_SINCE} and later say it here.`, '');
  }
  return out;
}

/** The traces that tripped, one row each: the verdict, every layer that decided, the rules and the evidence. */
function trippedTable(tripped) {
  const lines = [];
  // The verdict first: under `--fail-on any` a trace trips for failing and for not being checked, and those are different things to fix.
  lines.push('| Trace | Verdict | Basis | Rules, classes or missing inputs | Evidence |', '|---|---|---|---|---|');
  for (const r of tripped) {
    // Every layer that decided or would have: the basis names one, and the one that tripped may be another.
    const layers = [r.verdict, ...(Array.isArray(r.verdict?.also) ? r.verdict.also : [])].filter((l) => l && typeof l.basis === 'string');
    const verdict = r.verdict?.state === 'unknown' ? 'not checked' : r.verdict?.state === 'fail' ? 'failed' : String(r.verdict?.state ?? '—');
    const basis = layers.map((l) => `\`${l.basis}\``).join(' + ');
    const by = [...new Set(layers.flatMap((l) => (Array.isArray(l.by) ? l.by : [])))].join(', ');
    const spans = Array.isArray(r.spans) ? [...new Set(r.spans.map((s) => `${s.rule}: ${s.label} (${s.source} ${s.start}–${s.end})`))].join('; ') : '';
    lines.push(`| \`${r.trace_id}\` | ${verdict} | ${basis} | ${by} | ${spans || '—'} |`);
  }
  lines.push('');
  return lines;
}

/** The counts and the Markdown. Pure, so a test can hand it strings. */
export function buildReceipt({ stdout, stderr, exitCode, tracesPath, failOn, dataset, allowEmpty = false, home = '', homeInput = '', version = '', commandSet = false }) {
  const { receipts } = parseReceipts(stdout);
  const stored = receipts.length;
  const evaluated = receipts.filter((r) => typeof r.evaluation_id === 'string').length;
  const tripped = receipts.filter((r) => r.tripped !== undefined);
  const gated = dataset ? receipts.filter((r) => r.gated === true).length : evaluated;
  const said = stderr
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter((l) => /\bingest: /.test(l));
  const sentence = said.filter((l) => /\bingest: \d+ stored\b/.test(l)).pop();
  // Exit 2 from a gate that did not judge every trace: the sentence after the count says which trace and why.
  const refusal = exitCode === 2 ? said.filter((l) => /cannot pass|is not a file|nothing stored/.test(l)).pop() : undefined;

  const read = parseRead(said);
  const own = ownRules(read, receipts);
  const state = ownState({ read, own, exitCode, evaluated });

  const lines = [];
  const title =
    exitCode === 0
      ? `### Iris gate: ${stored} stored, nothing tripped \`--fail-on ${failOn}\``
      : exitCode === 1
        ? `### Iris gate: ${tripped.length} of ${gated} tripped \`--fail-on ${failOn}\``
        : `### Iris gate: \`iris-eval ingest\` exited ${exitCode}`;
  lines.push(state ? `${title} · ${state}` : title, '');
  // A job that tripped opens with what tripped it; what was read follows.
  if (tripped.length > 0) lines.push(...trippedTable(tripped));
  lines.push(...readLines({ read, own, exitCode, evaluated, home, homeInput, version, commandSet }));
  if (sentence) lines.push(`\`${sentence}\``, '');
  if (refusal) lines.push(`**The gate did not pass.** \`${refusal}\``, '');
  if (stored === 0 && !refusal) {
    lines.push(
      exitCode !== 0
        ? `No trace was stored. The log above names the refusal.`
        : allowEmpty
          ? `No trace was read from \`${tracesPath}\`, and \`allow-empty\` is set: nothing was judged, and that was declared expected.`
          : `**No trace was read from \`${tracesPath}\`.** An empty file gates nothing — the job is failed here so an unwritten traces file cannot pass as green.`,
      '',
    );
  }
  // One row per basis, and per set of your rules that fired: a trace on which one of yours fired does not read a bare `clean`.
  const rows = new Map();
  for (const r of receipts) {
    const basis = r.verdict && typeof r.verdict.basis === 'string' ? r.verdict.basis : 'stored only';
    const yours = own.onTrace.get(r) ?? [];
    const key = JSON.stringify([basis, yours]);
    rows.set(key, { basis, yours, n: (rows.get(key)?.n ?? 0) + 1 });
  }
  if (rows.size > 0) {
    const withYours = [...rows.values()].some((row) => row.yours.length > 0);
    lines.push(withYours ? '| Verdict basis | Your rules that fired | Traces |' : '| Verdict basis | Traces |', withYours ? '|---|---|---|' : '|---|---|');
    for (const row of [...rows.values()].sort((a, b) => b.n - a.n || Number(b.yours.length > 0) - Number(a.yours.length > 0) || a.basis.localeCompare(b.basis) || a.yours.join().localeCompare(b.yours.join())))
      lines.push(withYours ? `| \`${row.basis}\` | ${row.yours.length > 0 ? row.yours.map(code).join(', ') : 'none'} | ${row.n} |` : `| \`${row.basis}\` | ${row.n} |`);
    lines.push('');
  }
  const unjudged = new Map();
  for (const r of receipts) if (Array.isArray(r.unjudged)) for (const q of r.unjudged) unjudged.set(q, (unjudged.get(q) ?? 0) + 1);
  if (unjudged.size > 0) {
    lines.push(`Unjudged questions: ${[...unjudged.entries()].map(([q, n]) => `\`${q}\` (${n})`).join(', ')} — a trace that did not carry what a rule needs.`, '');
  }
  lines.push(
    `<sub>\`${tracesPath}\` · ${evaluated} evaluated${dataset ? ` · dataset \`${dataset}\`: ${gated} in the gate` : ''} · exit ${exitCode} · [what the bases mean](https://github.com/iris-eval/mcp-server/blob/main/docs/ci-gate.md#--fail-on)</sub>`,
  );
  return { stored, evaluated, tripped: tripped.length, gated, markdown: lines.join('\n') + '\n', emptyGreen: stored === 0 && exitCode === 0 && !allowEmpty };
}

function main() {
  const out = buildReceipt({ stdout: read('receipts.ndjson'), stderr: read('ingest.log'), exitCode, tracesPath, failOn, dataset, allowEmpty, home, homeInput, version, commandSet });
  const summaryFile = join(work, 'summary.md');
  writeFileSync(summaryFile, out.markdown);
  if (process.env.GITHUB_STEP_SUMMARY) appendFileSync(process.env.GITHUB_STEP_SUMMARY, out.markdown + '\n');
  if (process.env.GITHUB_OUTPUT) {
    appendFileSync(
      process.env.GITHUB_OUTPUT,
      [`stored=${out.stored}`, `evaluated=${out.evaluated}`, `tripped=${out.tripped}`, `gated=${out.gated}`, `summary-file=${summaryFile}`, ''].join('\n'),
    );
  }
  process.stdout.write(out.markdown);
  if (out.emptyGreen) {
    process.stdout.write('::error::Iris gate: no trace was read; an empty traces file gates nothing\n');
    process.exitCode = 1;
  }
}

if (process.env.GATE_RECEIPT_IMPORTED !== '1') main();
