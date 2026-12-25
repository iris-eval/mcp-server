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
 * Its title says, as outcomes, whether the job passed and what your own
 * rules did (ownState), only as far as the receipt knows it: none ran, and
 * why (the iris-home input not set, no custom-rules.json in the folder it
 * names, some turned off or invalid); some failed the job; some fired
 * without failing it; or, with a folder named, the Iris that ran did not
 * report them. Under it: each rule of yours that failed the job, first; the
 * traces that failed it for a reason those lines do not give; each rule in
 * custom-rules.json (from ingest's "read the Iris home" sentence) with its
 * severity and how many traces it fired on, or why it did not run, in a
 * plain sentence, and what to change in the file; where none of yours ran,
 * that Iris's built-in checks alone judged the job. The footer carries the
 * Iris version, the home and its settings, the traces file, the exit code
 * and the --fail-on value, with a link to what it fails the job on.
 *
 * Env: GATE_WORK (the directory with receipts.ndjson and ingest.log),
 * GATE_EXIT_CODE, GATE_TRACES, GATE_FAIL_ON, GATE_DATASET, GATE_ALLOW_EMPTY,
 * GATE_HOME (the Iris home the run was given), GATE_HOME_INPUT (the
 * `iris-home` input; empty is the scratch default), GATE_VERSION (the
 * `version` input), GATE_COMMAND_SET (`true` when the `command` input ran
 * Iris instead of npx); GITHUB_OUTPUT and GITHUB_STEP_SUMMARY as the runner
 * sets them. The `version` input's default is read from the action.yml beside
 * this script. Exit 0 always, but for an empty traces file: the verdict step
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

/**
 * The `version` input's default in an action.yml (version:sync sets it at each release): the Iris the Action runs when
 * `version` is left out. Empty where the file holds none. GitHub passes a left-out input as its default, so this is how
 * the receipt knows that the version it was given is the Action's own.
 */
export function defaultVersionOf(yml) {
  const m = /\r?\n {2}version:\r?\n[\s\S]*?\r?\n {4}default: '([^']*)'/.exec(String(yml));
  return m ? m[1] : '';
}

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
 * (a code span reads them so). At most `max` characters. In a table cell the text is a code element instead, each
 * character but a letter, a digit or a space written as a character reference: no bar and no backslash of the text
 * reaches the row, so the cell is whole where a backslash escapes the character after it (remark) and where it escapes
 * a bar alone (GitHub), and GitHub shows the text as written.
 */
const said = (v, max = 200, inTable = false) => {
  let t = String(v).replace(/[\r\n]+/g, ' ').trim();
  if (t.length > max) t = `${t.slice(0, max - 1)}…`;
  if (inTable) return `<code>${t.replace(/[^A-Za-z0-9 ]/gu, (c) => `&#${c.codePointAt(0)};`)}</code>`;
  const fence = '`'.repeat(Math.max(0, ...(t.match(/`+/g) ?? []).map((run) => run.length)) + 1);
  const pad = t.startsWith('`') || t.endsWith('`') ? ' ' : '';
  return `${fence}${pad}${t}${pad}${fence}`;
};
/** Where a trace is in the file the person holds: its line, and the case key they set, if any. */
const at = (r, inTable = false) => `${typeof r.line === 'number' ? r.line : '?'}${typeof r.case_key === 'string' ? ` (case ${said(r.case_key, 200, inTable)})` : ''}`;
/** "line 3", "lines 1, 2 and 3", up to ten, then how many more. */
const lines = (rs) => {
  const shown = rs.slice(0, 10).map((r) => at(r));
  const more = rs.length > 10 ? ` and ${rs.length - 10} more` : '';
  const joined = shown.length === 1 ? shown[0] : more ? shown.join(', ') : `${shown.slice(0, -1).join(', ')} and ${shown[shown.length - 1]}`;
  return `${rs.length === 1 ? 'line' : 'lines'} ${joined}${more}`;
};

/** "a", "a and b", "a, b and c". */
const and = (xs) => (xs.length <= 1 ? xs.join('') : `${xs.slice(0, -1).join(', ')} and ${xs[xs.length - 1]}`);

/** A verdict layer in words, for a table cell (docs/ci-gate.md, --fail-on): its state, and why, never its basis code. */
const STATE_WORDS = { fail: 'failed', unknown: 'not checked' };
const BASIS_WORDS = {
  policy_gate: 'a rule set to fail the trace',
  detector_veto: 'a critical detector fired',
  critical_unknown: 'a check that had to answer could not',
  required_evidence_missing: 'evidence your settings ask for was not sent',
  risk_over_loss: 'the risk estimate cleared the loss cut',
  no_rules: 'nothing could be judged',
};
/** "failed: a rule set to fail the trace and a critical detector fired"; layers of one state together, in the order they decided. */
function verdictWords(layers) {
  const groups = [];
  for (const l of layers) {
    const state = STATE_WORDS[l.state] ?? 'did not pass';
    const why = BASIS_WORDS[l.basis] ?? code(l.basis);
    const last = groups[groups.length - 1];
    if (last && last.state === state) {
      if (!last.why.includes(why)) last.why.push(why);
    } else groups.push({ state, why: [why] });
  }
  return groups.map((g) => `${g.state}: ${and(g.why)}`).join('; ') || 'not given';
}

/** Where a rule's entry fails, as the validator names it (a path such as definition.config.min_length): only the characters a path is made of. */
const pathOf = (p) => `\`${String(p).replace(/[^A-Za-z0-9._-]/g, '').slice(0, 80) || 'the entry'}\``;
/** Words the validator wrote, kept to letters, digits and plain punctuation, for a sentence. */
const plain = (t) => String(t).replace(/[^A-Za-z0-9 ,.'()-]/g, '').replace(/\s+/g, ' ').trim().slice(0, 120);
const NOUN = { string: 'text', number: 'a number', boolean: '`true` or `false`', object: 'an object', array: 'a list', undefined: 'nothing' };
const noun = (t) => NOUN[t] ?? `a ${plain(t)}`;

/**
 * One problem the validator found in an entry, as storedEntryProblems (src/custom-rule-store.ts) prints it
 * ("<path>: <message>"), in a plain sentence that follows the rule's name: what the entry needs, and where.
 * A message of a shape not read here is given as written.
 */
export function plainProblem(problem) {
  const m = /^(.+?): (.+)$/.exec(String(problem));
  if (!m) return `is not accepted: ${said(problem, 160)}`;
  const [, path, message] = m;
  const root = path === 'the entry';
  const where = root ? '' : ` at ${pathOf(path)}`;
  let x;
  if ((x = /^\w+ rule requires config\.(\w+)(?: \(aliases: [^)]*\))? \(([^)]+)\)$/.exec(message))) {
    const [, key, kind] = x;
    const what = {
      'positive number': 'a positive number',
      'non-negative number': 'a number of 0 or more',
      'non-empty string': key === 'pattern' ? 'a pattern' : 'some text',
      'non-empty string array': key === 'keywords' ? 'a list of one or more keywords' : 'a list of one or more strings',
    }[kind] ?? `a ${plain(kind)}`;
    return `needs ${what}${where}`;
  }
  if ((x = /^Invalid regex syntax: (?:Invalid regular expression: \/.*\/[a-z]*: )?(.+)$/.exec(message))) return `needs a pattern${where} that reads as a regular expression (this one: ${plain(x[1]).toLowerCase()})`;
  if (/^Regex pattern rejected: potentially unsafe/.test(message)) return `needs a pattern${where} that cannot take very long to match, and this one can, on some text`;
  if ((x = /^Regex pattern too long \((\d+) > (\d+)\)$/.exec(message))) return `needs a pattern of at most ${x[2]} characters${where} (this one has ${x[1]})`;
  if ((x = /^Invalid option: expected one of (.+)$/.exec(message))) {
    const options = x[1].split('|').map((o) => `\`${o.replace(/[^A-Za-z0-9._-]/g, '')}\``).slice(0, 12);
    return `needs one of ${options.length === 1 ? options[0] : `${options.slice(0, -1).join(', ')} or ${options[options.length - 1]}`}${where}`;
  }
  if ((x = /^Invalid input: expected (\w+), received (\w+)$/.exec(message))) {
    const [, want, got] = x;
    if (root) return `needs to be ${noun(want)} (it is ${noun(got)})`;
    return `needs ${noun(want)}${where}${got === 'undefined' ? ', and has none' : ` (it holds ${noun(got)})`}`;
  }
  if ((x = /^Too (small|big): expected (\w+) to (?:be|have) ([<>]=?)(\d+)(?: (\w+))?$/.exec(message))) {
    const [, , kind, op, n, unit] = x;
    const bound = op === '>' ? `above ${n}` : op === '>=' ? `of ${n} or more` : op === '<' ? `below ${n}` : `of at most ${n}`;
    if (kind === 'number') return `needs a number ${bound}${where}`;
    const k = op === '>' ? Number(n) + 1 : op === '<' ? Number(n) - 1 : Number(n);
    const u = plain(unit ?? 'items');
    return `needs ${op.startsWith('>') ? 'at least' : 'at most'} ${k} ${k === 1 ? u.replace(/s$/, '') : u}${where}`;
  }
  return `is not accepted${where}: ${said(message, 160)}`;
}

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

/**
 * The title's first half: whether the job passed, and what happened to the traces that failed it, as outcomes. A trace
 * fails the job by its verdict: failed, or not checked (--fail-on any or unknown), each counted in its own words.
 */
export function jobState({ exitCode: code_, stored, gated, tripped, allowEmpty: empty }) {
  if (code_ === 0) return stored === 0 ? (empty ? 'passed: no trace to judge' : 'failed: no trace was read') : `passed: ${plural(gated, 'trace')} judged`;
  if (code_ === 1) {
    const rs = Array.isArray(tripped) ? tripped : [];
    const failed = rs.filter((r) => r.verdict?.state !== 'unknown').length;
    const unchecked = rs.length - failed;
    const of = `of ${plural(gated, 'trace')}`;
    if (unchecked === 0) return `failed: ${failed} ${of} failed`;
    if (failed === 0) return `failed: ${unchecked} ${of} not checked`;
    return `failed: ${failed} ${of} failed, ${unchecked} not checked`;
  }
  return `failed: ingest exited ${code_}`;
}

/** Which Iris ran, when it did not say, for the title: the version input, or the command input; empty when neither names one. */
function whoRan({ version: spec, commandSet: command }) {
  const clean = String(spec).replace(/[^A-Za-z0-9._~^<>=-]/g, '');
  if (command) return 'the `command` input';
  if (/^\d+\.\d+\.\d+$/.test(clean)) return `Iris ${clean}`;
  return clean ? `Iris \`${clean}\`` : '';
}

/** The folder the `iris-home` input names, as the person typed it: no quote, backtick or line break. */
const folderOf = (input) => String(input).replace(/["`\r\n]/g, '').slice(0, 120);

/**
 * The state of your own rules, in a few words, for the title: one function
 * for every state, saying only what the receipt knows. With the `iris-home`
 * input empty the home is the scratch folder at any version, so none ran;
 * a version that does not say what it read is named only where a folder was.
 */
export function ownState({ read, own, exitCode: code_, evaluated, version: spec = '', commandSet: command = false, homeInput: input = '' }) {
  if (!read) {
    if (code_ === 2) return '';
    if (!input) return 'your rules: none ran (iris-home not set)';
    const who = whoRan({ version: spec, commandSet: command });
    return `your rules: not reported${who ? ` (${who})` : ''}`;
  }
  const loaded = read.custom.length + read.plugins.length;
  const notRun = [read.off.length > 0 ? `${read.off.length} turned off` : '', read.quarantined.length > 0 ? `${read.quarantined.length} invalid` : ''].filter(Boolean);
  if (loaded === 0) {
    const why =
      notRun.length > 0
        ? notRun.join(', ')
        : read.rulesFile === 'missing'
          ? input
            ? `no custom-rules.json in ${folderOf(input)}`
            : 'iris-home not set'
          : read.rulesFile === 'unreadable'
            ? 'custom-rules.json could not be read'
            : 'custom-rules.json holds none';
    return `your rules: none ran (${why})`;
  }
  if (evaluated === 0) return `your rules: ${[`${loaded} loaded, no trace judged`, ...notRun].join(', ')}`;
  const parts = [];
  if (own.failedJob.size > 0) parts.push(`${own.failedJob.size} failed the job`);
  if (own.failedTrace.size > 0) parts.push(own.failedTrace.size === 1 ? '1 failed a trace but not the job' : `${own.failedTrace.size} failed traces but not the job`);
  const n = own.reported.size;
  if (n > 0) {
    const job = parts.length > 0 ? 'it' : 'the job';
    parts.push(n === 1 ? `1 fired without failing ${job}` : n === 2 ? `2 fired, neither failed ${job}` : `${n} fired, none failed ${job}`);
  }
  if (parts.length === 0) parts.push(`${loaded} checked, none fired`);
  return `your rules: ${[...parts, ...notRun].join(', ')}`;
}

/**
 * The layers of a verdict that decided or would have: the basis names one, and the one that tripped may be another. A risk
 * layer beside a veto is left out, as the engine's own sentence leaves it out (src/eval/compose.ts): it is the vetoing
 * detector read again, as a probability, and not a second finding.
 */
const layersOf = (r) => {
  const all = [r.verdict, ...(Array.isArray(r.verdict?.also) ? r.verdict.also : [])].filter((l) => l && typeof l.basis === 'string');
  const vetoed = all.some((l) => l.basis === 'detector_veto');
  return all.filter((l) => !(vetoed && l.basis === 'risk_over_loss'));
};

/**
 * A trace the lines about your rules already explain: every layer that decided it failed, each by rules of yours
 * alone, and none says where it matched. The bold line or the roll call names it with its line, so a table row
 * would say it again; a layer not checked stays in the table, which says so in its own words.
 */
function explainedByYours(r, own) {
  const layers = layersOf(r);
  const spans = Array.isArray(r.spans) && r.spans.length > 0;
  return layers.length > 0 && !spans && layers.every((l) => l.state === 'fail' && Array.isArray(l.by) && l.by.length > 0 && l.by.every((n) => own.has(n)));
}

/**
 * Traces that did not pass, one row each, at most twenty: where each is, its verdict, every layer that decided, the rules and the
 * evidence. Ingest gives the evidence (the span labels, never the text) for a trace that fails the job, so a row of one that does
 * not says that instead.
 */
function failingTable(rows, file, failsJob, kept) {
  const out = kept ? [`| Line in ${file} | Trace id | Verdict | Rules | Evidence |`, '|---|---|---|---|---|'] : [`| Line in ${file} | Verdict | Rules | Evidence |`, '|---|---|---|---|'];
  for (const r of rows.slice(0, 20)) {
    const layers = layersOf(r);
    const by = [...new Set(layers.flatMap((l) => (Array.isArray(l.by) ? l.by : [])))];
    const spans = Array.isArray(r.spans) ? [...new Set(r.spans.map((s) => `${code(s.rule)}: ${String(s.label).replace(/[^A-Za-z0-9 _.:-]/g, '')} (${s.source} ${s.start}–${s.end})`))] : [];
    const evidence =
      spans.length > 0
        ? spans.join('; ')
        : !failsJob
          ? 'given for a trace that fails the job'
          : layers.every((l) => l.state === 'unknown')
            ? 'none, as it was not checked'
            : by.length === 0
              ? 'no rule named'
              : by.length === 1
                ? 'a rule of this kind does not record where it matched'
                : 'rules of these kinds do not record where they matched';
    out.push(`| ${at(r, true)}${kept ? ` | ${code(r.trace_id)}` : ''} | ${verdictWords(layers)} | ${by.map((n) => code(n)).join(', ') || 'none named'} | ${evidence} |`);
  }
  if (rows.length > 20) out.push(`| and ${rows.length - 20} more |${kept ? ' |' : ''} | | |`);
  out.push('');
  return out;
}

/**
 * How to read a line the receipt names after the job: the person's own traces file first, as a job artifact. Where the
 * Iris home is a folder they named, the dashboard too: a trace's id is in the database there, which a job artifact keeps
 * (a cache is read back by a later job, and is not downloaded); the ids of traces no table row holds are given here.
 * The scratch home's ids are left off the receipt.
 */
function keepLines(file, kept, unlisted) {
  const how = '([how](https://github.com/iris-eval/mcp-server/blob/main/docs/ci-gate.md#look-at-a-trace-after-the-job))';
  let line = `Upload ${file} as a job artifact to read these lines after the job.`;
  if (kept) {
    line += ` To open these traces on the dashboard, upload the Iris home too ${how}.`;
    const rs = unlisted.slice(0, 10);
    // By line alone: the case key is on the line above.
    const n = (r) => (typeof r.line === 'number' ? r.line : '?');
    if (rs.length === 1) line += ` Line ${n(rs[0])} is trace ${code(rs[0].trace_id)}.`;
    else if (rs.length > 1) {
      const more = unlisted.length > rs.length ? `, and the dashboard lists ${unlisted.length - rs.length} more` : '';
      line += ` Lines ${and(rs.map(n))} are traces ${and(rs.map((r) => code(r.trace_id)))}${more}.`;
    }
  } else line = line.replace(/\.$/, ` ${how}.`);
  return [line, ''];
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

/**
 * Your rules, under the title: each rule in custom-rules.json (and each plugin), with what it did, up to twenty, the
 * rules that failed the job first; what to change in the file; and, where none of yours ran, what judged the job.
 */
function yourRules({ read, own, exitCode: code_, evaluated, homeInput: input, file, commandSet: command = false, version: spec = '', versionDefault: base = '' }) {
  const out = [];
  const builtIn = "This job was judged on Iris's built-in checks alone.";
  const where = input ? `\`${folderOf(input)}\`` : 'the Iris home';
  const notSet = [
    `${builtIn} To run your rules, set the \`iris-home\` input to the folder that holds your \`custom-rules.json\` (if your rules are in \`iris-config\`: \`iris-home: iris-config\`).`,
    '',
  ];
  if (!read) {
    if (code_ === 2) return out;
    if (!input) return notSet;
    // The Iris an Action release runs by default is that release, which says what it read. Where `version` holds the
    // Action's own default and that Iris did not say, this copy of the Action is newer than its default, as on `main`
    // between releases: leaving `version` out is what ran, and a release tag runs the Iris released with the Action.
    const clean = (v) => String(v).replace(/[^A-Za-z0-9._~^<>=-]/g, '');
    const asDefault = clean(base) !== '' && clean(spec) === clean(base);
    if (!command && asDefault) {
      const v = clean(base);
      const numbered = /^\d+\.\d+\.\d+$/.test(v);
      return [
        `The Iris this Action runs when \`version\` is left out${numbered ? ` (${v})` : ''} does not report the rules it read: it is older than this copy of the Action, as on \`main\` between releases. Use the Action at a release tag${numbered ? `, as in \`uses: iris-eval/mcp-server/.github/actions/gate@v${v}\`,` : ''} to run the Iris released with it.`,
        '',
      ];
    }
    // Elsewhere, the fix that works at a release of the Action: leave out what was set.
    return [`Leave out the ${command ? (asDefault ? '`command` input' : '`command` and `version` inputs') : '`version` input'} to run the Iris this Action ships with, which lists each rule it ran.`, ''];
  }
  const rulesRef = input ? `\`${folderOf(input)}/custom-rules.json\`` : `\`${read.rulesPath}\``;
  const loaded = read.custom.length + read.plugins.length;
  const inFile = read.rulesFile === 'read' ? read.inFile : 0;
  if (loaded === 0 && inFile === 0) {
    if (read.rulesFile === 'missing' && !input) {
      out.push(...notSet);
    } else if (read.rulesFile === 'missing') {
      out.push(`${builtIn} There is no \`custom-rules.json\` in ${where}: put yours there, or set the \`iris-home\` input to the folder that holds it.`, '');
    } else if (read.rulesFile === 'unreadable') {
      out.push(`${builtIn} ${rulesRef} is not a rules file Iris can read (JSON, with your rules in a \`rules\` list).`, '');
    } else {
      out.push(`${builtIn} ${rulesRef} holds no rules.`, '');
    }
    return out;
  }
  if (loaded === 0) out.push(builtIn, '');
  const head = [
    read.rulesFile === 'read' ? `${read.custom.length} of the ${plural(read.inFile, 'rule')} in ${rulesRef} loaded` : read.rulesFile === 'missing' ? `no ${rulesRef}` : `${rulesRef} is not a rules file Iris can read`,
    read.plugins.length > 0 ? `${plural(read.plugins.length, 'plugin')} from \`config.json\` loaded` : '',
  ].filter(Boolean);
  out.push(`**${head.join('; ')}:**`, '');
  const severity = new Map(read.custom.map((r) => [r.name, r.severity]));
  const firedOn = (name) => [...new Set([...(own.failedJob.get(name) ?? []), ...(own.failedTrace.get(name) ?? []), ...(own.reported.get(name) ?? [])])];
  const order = [...read.custom.map((r) => r.name), ...read.plugins];
  const rank = (name) => (own.failedJob.has(name) ? 0 : own.failedTrace.has(name) ? 1 : 2);
  const ranked = order.map((name, k) => ({ name, k, n: firedOn(name).length })).sort((a, b) => rank(a.name) - rank(b.name) || b.n - a.n || a.k - b.k);
  const bullets = [];
  for (const { name } of ranked) {
    const what = severity.has(name) ? `, severity \`${severity.get(name)}\`` : ', a plugin';
    const rs = firedOn(name).sort((a, b) => (a.line ?? 0) - (b.line ?? 0));
    const fired = evaluated === 0 ? 'loaded, no trace judged' : `fired on ${rs.length} of ${plural(evaluated, 'trace')}${rs.length > 0 ? `: ${lines(rs)} of ${file}` : ''}`;
    const tail = own.failedTrace.has(name) ? '; the traces it failed did not fail the job' : '';
    bullets.push(`- ${code(name)}${what}: ${fired}${tail}`);
  }
  for (const name of read.off) bullets.push(`- ${code(name)}: turned off (\`"enabled": false\`). To run it, set \`"enabled": true\` on it.`);
  for (const name of read.quarantined) {
    // The first problem the validator found, in a plain sentence; how many more the job log names (setAsideSentence).
    const detail = /^its entry does not validate in Iris \S+: (.+)$/.exec(read.why.get(name) ?? '')?.[1];
    if (!detail) {
      bullets.push(`- ${code(name)}: Iris did not accept its entry when it read the file.`);
      continue;
    }
    const parts = detail.split('; ');
    const tailMore = /^and (\d+) more$/.exec(parts[parts.length - 1]);
    const named = tailMore ? parts.slice(0, -1) : parts;
    const others = named.length - 1 + (tailMore ? Number(tailMore[1]) : 0);
    bullets.push(`- ${code(name)} ${plainProblem(named[0])}${others > 0 ? `; the job log names ${others} more ${others === 1 ? 'problem' : 'problems'} with it` : ''}.`);
  }
  out.push(...bullets.slice(0, 20));
  if (bullets.length > 20) out.push(`- and ${bullets.length - 20} more`);
  out.push('');
  if (read.custom.some((r) => r.severity === 'low' || r.severity === 'medium')) {
    out.push('A rule below severity `high` is reported, and fails no trace or job. To have one fail the job, set `"severity": "high"` on it in `custom-rules.json`.', '');
  }
  if ([...own.reported.keys()].some((m) => read.plugins.includes(m))) {
    out.push("A plugin's rule fails a trace when its plugin declares `critical: true` ([plugins](https://github.com/iris-eval/mcp-server/blob/main/docs/plugins.md)).", '');
  }
  return out;
}

/** The counts and the Markdown. Pure, so a test can hand it strings. */
export function buildReceipt({ stdout, stderr, exitCode: code_, tracesPath: path, failOn: gateOn, dataset: set, allowEmpty: empty = false, homeInput: input = '', version: spec = '', versionDefault: base = '', commandSet: command = false }) {
  const { receipts } = parseReceipts(stdout);
  const stored = receipts.length;
  const evaluated = receipts.filter((r) => typeof r.evaluation_id === 'string').length;
  const tripped = receipts.filter((r) => r.tripped !== undefined);
  const gated = set ? receipts.filter((r) => r.gated === true).length : evaluated;
  const said_ = stderr
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter((l) => /\bingest: /.test(l));
  // Exit 2 from a gate that did not judge every trace, or from a run a busy database stopped: the sentence after the count says which trace and why.
  const refusal = code_ === 2 ? said_.filter((l) => /cannot pass|is not a file|nothing stored|were not stored/.test(l)).pop() : undefined;
  const readOf = parseRead(said_);
  const own = ownRules(readOf, receipts, gateOn);
  const state = ownState({ read: readOf, own, exitCode: code_, evaluated, version: spec, commandSet: command, homeInput: input });
  const file = `\`${String(path).replace(/[`\r\n|]/g, '')}\``;
  const kept = Boolean(input);

  const lines_ = [];
  const jobWords = jobState({ exitCode: code_, stored, gated, tripped, allowEmpty: empty });
  const title = `### Iris gate: ${jobWords}`;
  lines_.push(state ? `${title} · ${state}` : title, '');
  const yours = new Set(readOf ? [...readOf.custom.map((r) => r.name), ...readOf.plugins] : []);
  // A job that failed opens with each rule of yours that failed it, then a row for each trace that failed it for a reason those lines do not give.
  if (tripped.length > 0) {
    const severity = readOf ? new Map(readOf.custom.map((r) => [r.name, r.severity])) : new Map();
    for (const [name, rs] of own.failedJob) {
      const what = severity.has(name) ? ` (severity \`${severity.get(name)}\`)` : readOf?.plugins.includes(name) ? ' (a plugin)' : '';
      lines_.push(`**Your rule ${code(name)}${what} failed ${lines(rs)} of ${file}, and the job failed because of it.**`, '');
    }
    const rows = tripped.filter((r) => !explainedByYours(r, yours));
    if (rows.length > 0) lines_.push(...failingTable(rows, file, true, kept));
    lines_.push(...keepLines(file, kept, tripped.filter((r) => explainedByYours(r, yours))));
  }
  lines_.push(...yourRules({ read: readOf, own, exitCode: code_, evaluated, homeInput: input, file, commandSet: command, version: spec, versionDefault: base }));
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
  // Traces that did not pass and did not fail the job (a --fail-on narrower than `any`, or outside the dataset), but for those the roll call explains.
  const notPassed = receipts.filter((r) => r.verdict && r.verdict.state !== 'pass' && r.tripped === undefined);
  const notPassedRows = notPassed.filter((r) => !explainedByYours(r, yours));
  if (notPassedRows.length > 0) {
    const other = notPassedRows.length < notPassed.length ? 'other ' : '';
    lines_.push(`**${notPassedRows.length} ${other}${notPassedRows.length === 1 ? 'trace' : 'traces'} did not pass, and did not fail the job:**`, '', ...failingTable(notPassedRows, file, false, kept), ...(tripped.length === 0 ? keepLines(file, kept, []) : []));
  }
  lines_.push(...unjudgedLines(receipts, evaluated, file));
  // The footer: the facts a person may want and the title does not carry.
  const clean = String(spec).replace(/[^A-Za-z0-9._~^<>=-]/g, '');
  const who = readOf ? `Iris ${readOf.version}` : command ? 'Iris from the `command` input' : /^\d+\.\d+\.\d+$/.test(clean) ? `Iris ${clean}` : clean ? `Iris \`${clean}\`` : '';
  const settings = readOf ? (readOf.configFound ? ', settings from `config.json`' : ', default settings') : '';
  const homePart = kept ? `Iris home \`${folderOf(input)}\`${settings}` : `Iris home: a scratch folder${settings}`;
  const footer = [
    who,
    homePart,
    file,
    set ? `dataset \`${set}\`: ${gated} in the gate` : '',
    `exit ${code_}`,
    gateOn
      ? `\`--fail-on ${String(gateOn).replace(/[^A-Za-z0-9_]/g, '')}\` ([what it fails the job on](https://github.com/iris-eval/mcp-server/blob/main/docs/ci-gate.md#--fail-on))`
      : '[what each result means](https://github.com/iris-eval/mcp-server/blob/main/docs/ci-gate.md#--fail-on)',
  ].filter(Boolean);
  lines_.push(`<sub>${footer.join(' · ')}</sub>`);
  return { stored, evaluated, tripped: tripped.length, gated, state: jobWords, markdown: lines_.join('\n') + '\n', emptyGreen: stored === 0 && code_ === 0 && !empty };
}

function main() {
  let versionDefault = '';
  try {
    versionDefault = defaultVersionOf(readFileSync(new URL('./action.yml', import.meta.url), 'utf8'));
  } catch {
    // No action.yml beside the script: the version input is read as given.
  }
  const out = buildReceipt({ stdout: read('receipts.ndjson'), stderr: read('ingest.log'), exitCode, tracesPath, failOn, dataset, allowEmpty, home, homeInput, version, versionDefault, commandSet });
  const summaryFile = join(work, 'summary.md');
  writeFileSync(summaryFile, out.markdown);
  if (process.env.GITHUB_STEP_SUMMARY) appendFileSync(process.env.GITHUB_STEP_SUMMARY, out.markdown + '\n');
  if (process.env.GITHUB_OUTPUT) {
    appendFileSync(
      process.env.GITHUB_OUTPUT,
      [`stored=${out.stored}`, `evaluated=${out.evaluated}`, `tripped=${out.tripped}`, `gated=${out.gated}`, `state=${out.state}`, `summary-file=${summaryFile}`, ''].join('\n'),
    );
  }
  process.stdout.write(out.markdown);
  if (out.emptyGreen) {
    process.stdout.write('::error::Iris gate: no trace was read; an empty traces file gates nothing\n');
    process.exitCode = 1;
  }
}

if (process.env.GATE_RECEIPT_IMPORTED !== '1') main();
