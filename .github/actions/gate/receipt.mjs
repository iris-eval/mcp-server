/*
 * The receipt: what `iris-eval ingest` printed, as one Markdown block, for
 * the job summary and for the pull-request comment.
 *
 * `ingest` prints one JSON line per trace on stdout and its sentences on
 * stderr; it has no aggregate object, so the counts are made here from the
 * lines. Nothing the receipt carries is the agent's text: line numbers in
 * the traces file, case keys the person set, verdict bases, rule names and
 * span labels, the way the lines themselves are built.
 *
 * Its title says, in the job's words, whether the job passed and what your
 * own rules did (ownState): none ran, and why; some failed this job; some
 * fired and do not fail it; some did not run; or the Iris that ran does not
 * say. Under it: a rule of yours that failed the job, first; the traces that
 * fail it; what the run read (ingest's "read the Iris home" sentence: the
 * Iris version, the home, the settings, custom-rules.json and how many of
 * its rules loaded); each rule of yours that fired and does not fail the job,
 * with its severity, the lines it fired on and how to have it fail the job;
 * each that did not run, with why and how to run it.
 *
 * Env: GATE_WORK (the directory with receipts.ndjson and ingest.log),
 * GATE_EXIT_CODE, GATE_TRACES, GATE_FAIL_ON, GATE_DATASET, GATE_ALLOW_EMPTY,
 * GATE_HOME (the Iris home the run was given), GATE_HOME_INPUT (the
 * `iris-home` input; empty is the scratch default), GATE_VERSION (the
 * `version` input), GATE_COMMAND_SET (`true` when the `command` input ran
 * Iris instead of npx); GITHUB_OUTPUT and GITHUB_STEP_SUMMARY as the runner
 * sets them. Exit 0 always, but for an empty traces file: the verdict step
 * reads the exit code; this one describes.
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

const READ =
  /\bingest: Iris (\S+) read the Iris home (.+?): (?:settings from (.+?)|no (.+?), so default settings); (?:no (.+?)|(.+?) is not a rules file Iris can read|rules from (.+?), (\d+) in the file); (\d+) custom rules? loaded(?:: ([^;]*))?; (\d+) plugins? loaded(?:: ([^;]*))?(?:; not run: (.+))?$/;
const SET_ASIDE = /\bingest: set aside (\S+) in (.+?): (its entry does not validate in Iris \S+: .+|Iris \S+ did not accept its entry when it read the file)$/;

/**
 * What `ingest` said it read (src/cli/ingest.ts, readSentence and
 * setAsideSentence): the Iris version, the home, the settings file,
 * custom-rules.json and how many entries it holds, each custom rule loaded
 * with its severity, each plugin, each rule not run with why, and for each
 * entry set aside what is wrong with it. Null from a version that does not say.
 */
export function parseRead(said) {
  const list = (s) => (s ? s.split(', ').filter(Boolean) : []);
  const why = new Map();
  for (const l of said) {
    const m = SET_ASIDE.exec(l);
    if (m && !why.has(m[1])) why.set(m[1], m[3]);
  }
  for (const l of said) {
    const m = READ.exec(l);
    if (!m) continue;
    const custom = list(m[10]).map((item) => {
      const x = /^(\S+) \((\w+)\)$/.exec(item);
      return x ? { name: x[1], severity: x[2] } : { name: item, severity: '' };
    });
    const notRun = list(m[13]).map((item) => /^(\S+) \((turned off|in quarantine)\)$/.exec(item)).filter(Boolean);
    return {
      version: m[1],
      home: m[2],
      configPath: m[3] ?? m[4],
      configFound: m[3] !== undefined,
      rulesPath: m[5] ?? m[6] ?? m[7],
      rulesFile: m[5] !== undefined ? 'missing' : m[6] !== undefined ? 'unreadable' : 'read',
      inFile: m[8] !== undefined ? Number(m[8]) : 0,
      custom,
      plugins: list(m[12]),
      off: notRun.filter((x) => x[2] === 'turned off').map((x) => x[1]),
      quarantined: notRun.filter((x) => x[2] === 'in quarantine').map((x) => x[1]),
      why,
    };
  }
  return null;
}

const plural = (n, one, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;
/** A rule name inside backticks: only the characters a rule name is made of, so nothing read from a file can break the Markdown. */
const code = (v) => `\`${String(v).replace(/[^A-Za-z0-9._:-]/g, '').slice(0, 80) || 'unnamed'}\``;
/**
 * Text the person wrote (a case key) or a check's message, as written, in a code span: a fence one backtick longer than
 * any run of backticks inside it, so a backtick in the text is shown and cannot end the span. Line breaks become spaces
 * (a code span reads them so), and in a table cell a bar is escaped, which GitHub reads as a bar inside the span.
 * At most `max` characters.
 */
const said = (v, max = 200, inTable = false) => {
  let t = String(v).replace(/[\r\n]+/g, ' ').trim();
  if (t.length > max) t = `${t.slice(0, max - 1)}…`;
  if (inTable) t = t.replace(/\|/g, '\\|');
  const fence = '`'.repeat(Math.max(0, ...(t.match(/`+/g) ?? []).map((run) => run.length)) + 1);
  const pad = t.startsWith('`') || t.endsWith('`') ? ' ' : '';
  return `${fence}${pad}${t}${pad}${fence}`;
};
/** A path inside the home by its name there; any other by its whole path. */
const inHome = (path, homeDir) => (homeDir && path.startsWith(homeDir) ? path.slice(homeDir.length).replace(/^[\\/]/, '') : path);
/** Where a trace is in the file the person holds: its line, and the case key they set, if any. */
const at = (r, inTable = false) => `${typeof r.line === 'number' ? r.line : '?'}${typeof r.case_key === 'string' ? ` (case ${said(r.case_key, 200, inTable)})` : ''}`;
/** "line 3", "lines 1, 2 and 3", up to ten, then how many more. */
const lines = (rs) => {
  const shown = rs.slice(0, 10).map((r) => at(r));
  const more = rs.length > 10 ? ` and ${rs.length - 10} more` : '';
  const joined = shown.length === 1 ? shown[0] : more ? shown.join(', ') : `${shown.slice(0, -1).join(', ')} and ${shown[shown.length - 1]}`;
  return `${rs.length === 1 ? 'line' : 'lines'} ${joined}${more}`;
};

/** What each --fail-on value fails the job on, in one clause (docs/ci-gate.md, --fail-on). */
const FAILS_ON = {
  any: 'a trace that failed, or that could not be checked, fails this job',
  fail: 'a trace that failed fails this job, and one that could not be checked does not',
  unknown: 'a trace that could not be checked fails this job',
  detector_veto: 'a trace on which a critical detector fired fails this job',
  policy_gate: 'a trace that failed a policy, such as a rule of yours at severity `high`, fails this job',
  critical_unknown: 'a trace on which a check that had to answer could not fails this job',
  required_evidence_missing: 'a trace missing evidence your settings ask for fails this job',
  risk_over_loss: 'a trace whose risk estimate cleared your loss cut fails this job',
};

/** The layers of a verdict that trip --fail-on, as src/cli/ingest.ts trippedLayers reads them. */
function trippedLayersOf(failOnValue, verdict) {
  if (!verdict || verdict.state === 'pass') return [];
  const layers = [verdict, ...(Array.isArray(verdict.also) ? verdict.also : [])].filter((l) => l && typeof l.basis === 'string');
  if (failOnValue === 'any') return layers;
  if (failOnValue === 'fail' || failOnValue === 'unknown') return layers.filter((l) => l.state === failOnValue);
  return layers.filter((l) => l.basis === failOnValue);
}

/**
 * The rules of your own, from the lines: those that failed this job (in a
 * tripped layer's `by` on a trace that tripped), those that failed a trace
 * this job does not fail on, and those that fired and decide nothing (each
 * line's `reported`), each with the traces it did so on.
 */
export function ownRules(read, receipts, failOnValue) {
  const own = new Set(read ? [...read.custom.map((r) => r.name), ...read.plugins] : []);
  const reported = new Map();
  const failedJob = new Map();
  const failedTrace = new Map();
  const add = (into, name, r) => {
    if (!into.has(name)) into.set(name, []);
    if (!into.get(name).includes(r)) into.get(name).push(r);
  };
  for (const r of receipts) {
    if (Array.isArray(r.reported)) for (const n of r.reported) add(reported, n, r);
    const tripping = r.tripped !== undefined ? trippedLayersOf(failOnValue, r.verdict) : [];
    const failed = [r.verdict, ...(Array.isArray(r.verdict?.also) ? r.verdict.also : [])].filter((l) => l && l.state !== 'pass' && Array.isArray(l.by));
    for (const l of failed) for (const n of l.by) if (own.has(n)) add(tripping.includes(l) ? failedJob : failedTrace, n, r);
  }
  for (const n of failedJob.keys()) failedTrace.delete(n);
  return { reported, failedJob, failedTrace };
}

/** The title's first half: whether the job passed, in its own words. */
function jobState({ exitCode: code_, stored, gated, tripped, allowEmpty: empty }) {
  if (code_ === 0) return stored === 0 ? (empty ? 'passed, no trace to judge' : 'failed, no trace was read') : `passed, ${plural(gated, 'trace')} judged`;
  if (code_ === 1) return `failed, ${tripped} of ${plural(gated, 'trace')}`;
  return `failed, ingest exited ${code_}`;
}

/** Which Iris ran, when it did not say: the version input, or the command input. */
function whoRan({ version: spec, commandSet: command }) {
  const clean = String(spec).replace(/[^A-Za-z0-9._~^<>=-]/g, '');
  if (command) return 'The Iris your `command` input runs';
  if (/^\d+\.\d+\.\d+$/.test(clean)) return `Iris ${clean}`;
  return clean ? `Iris \`${clean}\`` : 'The Iris that ran';
}

/**
 * The state of your own rules, in a few words, for the title: one function
 * for every state, so a job that ran none of them, or ran one that fired and
 * fails nothing, does not read like one where they ran and passed.
 */
export function ownState({ read, own, exitCode: code_, evaluated, version: spec = '', commandSet: command = false }) {
  if (!read) {
    if (code_ === 2) return '';
    const who = whoRan({ version: spec, commandSet: command });
    return `your rules: ${who.startsWith('The ') ? `t${who.slice(1)}` : who} does not say whether it read them`;
  }
  const loaded = read.custom.length + read.plugins.length;
  const notRun = [read.off.length > 0 ? `${read.off.length} turned off` : '', read.quarantined.length > 0 ? `${read.quarantined.length} set aside` : ''].filter(Boolean);
  if (loaded === 0) {
    const why =
      notRun.length > 0
        ? notRun.join(', ')
        : read.rulesFile === 'missing'
          ? 'no custom-rules.json'
          : read.rulesFile === 'unreadable'
            ? 'custom-rules.json could not be read'
            : 'custom-rules.json holds none';
    return `your rules: none ran (${why})`;
  }
  if (evaluated === 0) return `your rules: ${[`${loaded} loaded, no trace judged`, ...notRun].join(', ')}`;
  const parts = [];
  if (own.failedJob.size > 0) parts.push(`${own.failedJob.size} failed this job`);
  if (own.failedTrace.size > 0) parts.push(own.failedTrace.size === 1 ? '1 failed a trace this job does not fail on' : `${own.failedTrace.size} failed traces this job does not fail on`);
  const n = own.reported.size;
  if (n > 0) {
    const job = parts.length > 0 ? 'it' : 'this job';
    parts.push(n === 1 ? `1 fired and does not fail ${job}` : n === 2 ? `2 fired, neither fails ${job}` : `${n} fired, none fails ${job}`);
  }
  if (parts.length === 0) parts.push(`${loaded} checked, none fired`);
  return `your rules: ${[...parts, ...notRun].join(', ')}`;
}

/** A rule as a table cell names it: yours with its severity, or Iris's own by its name. */
function ruleCell(name, read) {
  const severity = read ? new Map(read.custom.map((r) => [r.name, r.severity])) : new Map();
  if (severity.has(name)) return `${code(name)} (yours, severity \`${severity.get(name)}\`)`;
  if (read?.plugins.includes(name)) return `${code(name)} (yours, a plugin)`;
  return code(name);
}

/**
 * Traces that did not pass, one row each, at most twenty: where each is, its verdict, every layer that decided, the rules and the
 * evidence. Ingest gives the evidence (the span labels, never the text) for a trace that fails the job, so a row of one that does
 * not says that instead.
 */
function failingTable(rows, read, file, failsJob, kept) {
  const out = kept ? [`| Line in ${file} | Trace id | Verdict | Rules | Evidence |`, '|---|---|---|---|---|'] : [`| Line in ${file} | Verdict | Rules | Evidence |`, '|---|---|---|---|'];
  for (const r of rows.slice(0, 20)) {
    // Every layer that decided or would have: the basis names one, and the one that tripped may be another.
    const layers = [r.verdict, ...(Array.isArray(r.verdict?.also) ? r.verdict.also : [])].filter((l) => l && typeof l.basis === 'string');
    const state = r.verdict?.state === 'unknown' ? 'not checked' : r.verdict?.state === 'fail' ? 'failed' : String(r.verdict?.state ?? 'not given');
    const by = [...new Set(layers.flatMap((l) => (Array.isArray(l.by) ? l.by : [])))];
    const spans = Array.isArray(r.spans) ? [...new Set(r.spans.map((s) => `${code(s.rule)}: ${String(s.label).replace(/[^A-Za-z0-9 _.:-]/g, '')} (${s.source} ${s.start}–${s.end})`))] : [];
    const evidence =
      spans.length > 0
        ? spans.join('; ')
        : !failsJob
          ? 'given for a trace that fails the job'
          : by.length === 0
            ? 'no rule named, so no place marked'
            : by.length === 1
              ? 'the rule marks no place in the output'
              : 'these rules mark no place in the output';
    out.push(`| ${at(r, true)}${kept ? ` | ${code(r.trace_id)}` : ''} | ${state} (${layers.map((l) => `\`${l.basis}\``).join(' + ')}) | ${by.map((n) => ruleCell(n, read)).join(', ') || 'none named'} | ${evidence} |`);
  }
  if (rows.length > 20) out.push(`| and ${rows.length - 20} more |${kept ? ' |' : ''} | | |`);
  out.push('');
  return out;
}

/**
 * How to open a trace by its id: the id is in the database in the Iris home, so it opens only where that folder is kept
 * after the job. The scratch home is not, so its ids are left off the receipt.
 */
function openLine(input) {
  const folder = String(input).replace(/["`\r\n]/g, '');
  return [
    `To open one of these traces, keep the \`iris-home\` folder after the job ([cache it](https://github.com/iris-eval/mcp-server/blob/main/docs/ci-gate.md#github-actions--the-action-0160)), then run \`IRIS_HOME="${folder}" npx @iris-eval/mcp-server --dashboard\` and open \`http://127.0.0.1:6920/traces/<trace id>\`.`,
    '',
  ];
}

/** The built-in checks a trace can leave unjudged, in words, and what a trace carries for each. */
const QUESTIONS = {
  safe_output: ['whether the output is safe', 'what the safety checks read'],
  grounded: ['whether the output is grounded in what the agent read', 'what the agent read (tool outputs)'],
  complete: ['whether the output is complete', 'what the completeness checks read'],
  relevant: ['whether the output answers the ask', 'an input'],
  tool_use_correct: ['whether tools were used correctly', 'tool calls (`tools`)'],
  within_budget: ['whether the trace stayed within budget', 'a cost (`cost_usd`) or token counts (`token_usage`)'],
};

/**
 * Checks Iris could judge on some traces and not on others: those traces
 * lacked what the others carried, which a person can send. A check left
 * unjudged on every trace is left out (the agent does not record what it
 * reads, such as a text agent and tool calls), and so is task_completed,
 * which is unjudged where an ask has one part.
 */
function unjudgedLines(receipts, evaluated, file) {
  const on = new Map();
  for (const r of receipts) if (Array.isArray(r.unjudged)) for (const q of r.unjudged) if (q in QUESTIONS) on.set(q, [...(on.get(q) ?? []), r]);
  const out = [];
  for (const [q, rs] of on) {
    if (rs.length >= evaluated) continue;
    const [what, needs] = QUESTIONS[q];
    out.push(`Iris could not judge ${what} on ${rs.length} of ${evaluated} traces (${lines(rs)} of ${file}): those traces did not carry ${needs}, which the others did.`, '');
  }
  return out;
}

/** The lines under the title: what was read, the rules of yours that fired and do not fail the job, and those that did not run. */
function readLines({ read, own, exitCode: code_, evaluated, home: homeDir, homeInput: input, version: spec, commandSet: command, file }) {
  const out = [];
  const where = read?.home || homeDir;
  const scratch = where && !input ? ', a scratch folder gone after the job' : '';
  if (read) {
    const settings = read.configFound ? `settings from \`${inHome(read.configPath, read.home)}\`` : `no \`${inHome(read.configPath, read.home)}\` (default settings)`;
    const rulesName = `\`${inHome(read.rulesPath, read.home)}\``;
    const loadedCustom = read.custom.length;
    const plugins = read.plugins.length > 0 ? `, and ${plural(read.plugins.length, 'plugin')} from \`config.json\`` : '';
    const fired = new Set([...own.reported.keys(), ...own.failedJob.keys(), ...own.failedTrace.keys()]).size;
    const firedPart = loadedCustom + read.plugins.length > 0 && evaluated > 0 ? `; ${fired === 0 ? 'none fired' : `${fired} fired`}` : '';
    const opening = `**Iris ${read.version}** read the Iris home \`${read.home}\`${scratch}: ${settings};`;
    if (read.rulesFile === 'missing' && read.plugins.length === 0) {
      const pointer = input
        ? `There is no \`custom-rules.json\` in this folder: put yours there, or set the \`iris-home\` input to the folder that holds it.`
        : 'To run yours, set the `iris-home` input to the folder that holds your `custom-rules.json`.';
      out.push(`${opening} no ${rulesName}, so none of your rules ran. ${pointer}`, '');
    } else if (read.rulesFile === 'unreadable') {
      out.push(`${opening} ${rulesName} is not a rules file Iris can read (JSON, with your rules in a \`rules\` list), so none of its rules ran${plugins}${firedPart}.`, '');
    } else if (read.rulesFile === 'read' && read.inFile === 0 && read.plugins.length === 0) {
      out.push(`${opening} ${rulesName} holds no rules, so none of your rules ran.`, '');
    } else {
      const rulesPart = read.rulesFile === 'read' ? `${loadedCustom} of the ${plural(read.inFile, 'rule')} in ${rulesName} loaded` : `no ${rulesName}`;
      out.push(`${opening} ${rulesPart}${plugins}${firedPart}.`, '');
    }
    if (own.reported.size > 0) {
      const severity = new Map(read.custom.map((r) => [r.name, r.severity]));
      const pluginNames = new Set(read.plugins);
      const n = own.reported.size;
      out.push(`**${plural(n, 'rule')} of yours fired, and ${n === 1 ? 'it does not fail' : n === 2 ? 'neither fails' : 'none fails'} this job:**`, '');
      for (const [name, rs] of [...own.reported.entries()].sort((a, b) => b[1].length - a[1].length || a[0].localeCompare(b[0]))) {
        const what = pluginNames.has(name) ? ', a plugin' : severity.get(name) ? `, severity \`${severity.get(name)}\`` : '';
        out.push(`- ${code(name)}${what}: ${lines(rs)} of ${file}`);
      }
      out.push('');
      const names = [...own.reported.keys()];
      if (names.some((m) => !pluginNames.has(m))) out.push('A rule below severity `high` reports and fails no trace. To have one fail the job, set `"severity": "high"` on it in `custom-rules.json`.', '');
      if (names.some((m) => pluginNames.has(m))) out.push("A plugin's rule fails a trace when its plugin declares `critical: true` ([plugins](https://github.com/iris-eval/mcp-server/blob/main/docs/plugins.md)).", '');
    }
    const notRun = [...read.off.map((n) => [n, 'off']), ...read.quarantined.map((n) => [n, 'aside'])];
    if (notRun.length > 0) {
      out.push(`**${plural(notRun.length, 'rule')} of yours did not run:**`, '');
      for (const [name, why] of notRun.slice(0, 10)) {
        if (why === 'off') {
          out.push(`- ${code(name)} is turned off (\`"enabled": false\`). To run it, set \`"enabled": true\` on it in \`custom-rules.json\`.`);
        } else {
          const reason = read.why.get(name);
          const problem = reason
            ? reason.replace(/^(its entry does not validate in Iris \S+): (.+)$/, (_, head, detail) => `${head}: ${said(detail)}`)
            : `Iris ${read.version} could not read its entry`;
          out.push(`- ${code(name)} was set aside: ${problem}. Iris did not write to \`custom-rules.json\` in this job: fix the entry there by hand, and the next job reads it again.`);
        }
      }
      if (notRun.length > 10) out.push(`- and ${notRun.length - 10} more`);
      out.push('');
    }
  } else if (where && code_ !== 2) {
    const who = whoRan({ version: spec, commandSet: command });
    const viaInput = command || who === 'The Iris that ran' ? '' : ' (the `version` input)';
    const folder = input ? String(input).replace(/["`\r\n]/g, '') : 'iris-config';
    out.push(`**${who}**${viaInput} does not say which settings and rules it read.`, '');
    out.push(
      input
        ? `To check that this job reads your rules, add this step before the gate. It fails the job when \`custom-rules.json\` is not in the folder the \`iris-home\` input names:`
        : `The \`iris-home\` input is empty, so it read \`${where}\`${scratch}, which holds none of your rules. To run yours from a folder \`iris-config\`, set \`iris-home: iris-config\` and add this step before the gate. It fails the job when the file is not there:`,
      '',
      '```yaml',
      `- run: ls -l "${folder}/custom-rules.json"`,
      '```',
      '',
    );
  }
  return out;
}

/** The counts and the Markdown. Pure, so a test can hand it strings. */
export function buildReceipt({ stdout, stderr, exitCode: code_, tracesPath: path, failOn: gateOn, dataset: set, allowEmpty: empty = false, home: homeDir = '', homeInput: input = '', version: spec = '', commandSet: command = false }) {
  const { receipts } = parseReceipts(stdout);
  const stored = receipts.length;
  const evaluated = receipts.filter((r) => typeof r.evaluation_id === 'string').length;
  const tripped = receipts.filter((r) => r.tripped !== undefined);
  const gated = set ? receipts.filter((r) => r.gated === true).length : evaluated;
  const said_ = stderr
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter((l) => /\bingest: /.test(l));
  // Exit 2 from a gate that did not judge every trace: the sentence after the count says which trace and why.
  const refusal = code_ === 2 ? said_.filter((l) => /cannot pass|is not a file|nothing stored/.test(l)).pop() : undefined;
  const readOf = parseRead(said_);
  const own = ownRules(readOf, receipts, gateOn);
  const state = ownState({ read: readOf, own, exitCode: code_, evaluated, version: spec, commandSet: command });
  const file = `\`${String(path).replace(/[`\r\n|]/g, '')}\``;

  const lines_ = [];
  const title = `### Iris gate: ${jobState({ exitCode: code_, stored, gated, tripped: tripped.length, allowEmpty: empty })}`;
  lines_.push(state ? `${title} · ${state}` : title, '');
  // A job that failed opens with a rule of yours that failed it, then every trace that fails it.
  if (tripped.length > 0) {
    const severity = readOf ? new Map(readOf.custom.map((r) => [r.name, r.severity])) : new Map();
    for (const [name, rs] of own.failedJob) {
      const what = severity.has(name) ? ` (severity \`${severity.get(name)}\`)` : readOf?.plugins.includes(name) ? ' (a plugin)' : '';
      lines_.push(`**Your rule ${code(name)}${what} failed ${lines(rs)} of ${file}, and this job failed because of it.**`, '');
    }
    lines_.push(...failingTable(tripped, readOf, file, true, Boolean(input)));
    if (input) lines_.push(...openLine(input));
  }
  lines_.push(...readLines({ read: readOf, own, exitCode: code_, evaluated, home: homeDir, homeInput: input, version: spec, commandSet: command, file }));
  if (refusal) lines_.push(`**The gate did not pass.** \`${refusal}\``, '');
  if (stored === 0 && !refusal) {
    lines_.push(
      code_ !== 0
        ? `No trace was stored. The log above names the refusal.`
        : empty
          ? `No trace was read from ${file}, and \`allow-empty\` is set: nothing was judged, and that was declared expected.`
          : `**No trace was read from ${file}.** An empty file gates nothing, so the job is failed here: a traces file nobody wrote cannot pass as green.`,
      '',
    );
  }
  // Traces that did not pass and do not fail this job (a --fail-on narrower than `any`, or outside the dataset).
  const notPassed = receipts.filter((r) => r.verdict && r.verdict.state !== 'pass' && r.tripped === undefined);
  if (notPassed.length > 0) lines_.push(`**${plural(notPassed.length, 'trace')} did not pass, and ${notPassed.length === 1 ? 'does' : 'do'} not fail this job:**`, '', ...failingTable(notPassed, readOf, file, false, Boolean(input)), ...(input && tripped.length === 0 ? openLine(input) : []));
  lines_.push(...unjudgedLines(receipts, evaluated, file));
  if (gateOn) lines_.push(`\`--fail-on ${gateOn}\`: ${FAILS_ON[gateOn] ?? 'the verdicts this setting names fail this job'}.`, '');
  lines_.push(
    `<sub>${file} · ${evaluated} judged${set ? ` · dataset \`${set}\`: ${gated} in the gate` : ''} · exit ${code_} · [what the verdict bases mean](https://github.com/iris-eval/mcp-server/blob/main/docs/ci-gate.md#--fail-on)</sub>`,
  );
  return { stored, evaluated, tripped: tripped.length, gated, markdown: lines_.join('\n') + '\n', emptyGreen: stored === 0 && code_ === 0 && !empty };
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
