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
 * It opens with what the run read before it judged anything: the Iris
 * home, whether a settings file was there, and how many rules of your own
 * it loaded (ingest's "read the Iris home" sentence); then the rules of
 * your own that fired and decided nothing. A job that ran none of your rules, or ran
 * your rule without letting it fail a run, says so where its result is read.
 *
 * Env: GATE_WORK (the directory with receipts.ndjson and ingest.log),
 * GATE_EXIT_CODE, GATE_TRACES, GATE_FAIL_ON, GATE_DATASET, GATE_ALLOW_EMPTY,
 * GATE_HOME (the Iris home the run was given), GATE_HOME_INPUT (the
 * `iris-home` input; empty is the scratch default); GITHUB_OUTPUT and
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

/**
 * What `ingest` said it read (src/cli/ingest.ts, readSentence): the home,
 * the settings file, the rules loaded and those not run. Null from a
 * version that does not say.
 */
export function parseRead(said) {
  for (const l of said) {
    const m = /\bingest: read the Iris home (.+?): (?:settings from (.+?)|no (.+?), so default settings); (\d+) custom rules? and (\d+) plugins? loaded(?:; not run: (.+))?$/.exec(l);
    if (m) return { home: m[1], configPath: m[2] ?? m[3], configFound: m[2] !== undefined, custom: Number(m[4]), plugins: Number(m[5]), notRun: m[6] ?? '' };
  }
  return null;
}

const plural = (n, one, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;

/** The lines that open the receipt: what was read, and the rules that fired and decided nothing. */
function readLines({ read, receipts, exitCode, home, homeInput }) {
  const out = [];
  const where = read?.home || home;
  const scratch = where && !homeInput ? ' (a scratch folder, gone after the job)' : '';
  if (read) {
    // The settings file by its name when it sits in the home, as it does unless the run was given --config.
    const inHome = read.configPath.startsWith(read.home) ? read.configPath.slice(read.home.length).replace(/^[\\/]/, '') : read.configPath;
    const settings = read.configFound ? `settings from \`${inHome}\`` : `no \`${inHome}\`, so default settings`;
    const notRun = read.notRun ? ` Not run: ${read.notRun}.` : '';
    out.push(`**Iris home** \`${read.home}\`${scratch}: ${settings}; ${plural(read.custom, 'custom rule')} and ${plural(read.plugins, 'plugin')} loaded.${notRun}`, '');
    if (read.custom === 0 && !read.notRun) out.push('No custom rule ran. To run yours, set the `iris-home` input to a folder that holds your `custom-rules.json`.', '');
    const reported = new Map();
    for (const r of receipts) if (Array.isArray(r.reported)) for (const n of r.reported) reported.set(n, (reported.get(n) ?? 0) + 1);
    if (reported.size > 0) {
      const named = [...reported.entries()].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0])).map(([n, c], i) => `\`${n}\` on ${i === 0 ? plural(c, 'trace') : c}`);
      out.push(`**${plural(reported.size, 'rule of your own', 'rules of your own')} fired and decided nothing:** ${named.join(', ')}. To have a custom rule fail runs, deploy it with severity \`high\`.`, '');
    }
  } else if (where && exitCode !== 2) {
    out.push(`**Iris home** \`${where}\`${scratch}. The Iris version that ran does not say which settings and rules it read.`, '');
  }
  return out;
}

/** The counts and the Markdown. Pure, so a test can hand it strings. */
export function buildReceipt({ stdout, stderr, exitCode, tracesPath, failOn, dataset, allowEmpty = false, home = '', homeInput = '' }) {
  const { receipts } = parseReceipts(stdout);
  const stored = receipts.length;
  const evaluated = receipts.filter((r) => typeof r.evaluation_id === 'string').length;
  const tripped = receipts.filter((r) => r.tripped !== undefined);
  const gated = dataset ? receipts.filter((r) => r.gated === true).length : evaluated;
  const bases = new Map();
  for (const r of receipts) {
    const basis = r.verdict && typeof r.verdict.basis === 'string' ? r.verdict.basis : 'stored only';
    bases.set(basis, (bases.get(basis) ?? 0) + 1);
  }
  const said = stderr
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter((l) => /\bingest: /.test(l));
  const sentence = said.filter((l) => /\bingest: \d+ stored\b/.test(l)).pop();
  // Exit 2 from a gate that did not judge every trace: the sentence after the count says which trace and why.
  const refusal = exitCode === 2 ? said.filter((l) => /cannot pass|is not a file|nothing stored/.test(l)).pop() : undefined;

  const lines = [];
  const title =
    exitCode === 0
      ? `### Iris gate — ${stored} stored, nothing tripped \`--fail-on ${failOn}\``
      : exitCode === 1
        ? `### Iris gate — ${tripped.length} of ${gated} tripped \`--fail-on ${failOn}\``
        : `### Iris gate — \`iris-eval ingest\` exited ${exitCode}`;
  lines.push(title, '');
  lines.push(...readLines({ read: parseRead(said), receipts, exitCode, home, homeInput }));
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
  if (tripped.length > 0) {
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
  }
  if (bases.size > 0) {
    lines.push('| Verdict basis | Traces |', '|---|---|');
    for (const [basis, n] of [...bases.entries()].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))) lines.push(`| \`${basis}\` | ${n} |`);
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
  const out = buildReceipt({ stdout: read('receipts.ndjson'), stderr: read('ingest.log'), exitCode, tracesPath, failOn, dataset, allowEmpty, home, homeInput });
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
