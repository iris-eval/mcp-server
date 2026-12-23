import type { Metadata } from "next";
import Link from "next/link";
import { Nav } from "@/components/nav";
import { Footer } from "@/components/footer";
import {
  PROOF,
  PUBLIC_REPO_URL,
  RULE_CATEGORIES,
  RULE_COUNT_BUILT_IN,
  RULE_NAMES,
  VERSION_MCP_SERVER,
  type ProofOutside,
  type ProofOutsideRate,
  type ProofRule,
} from "@/lib/claims";
import { OG_IMAGE_URL } from "@/lib/og";
import { ArcTwoSections } from "./measurements";

/* The truthbase lists rule names in camelCase (`noPii`); the proof runner keys them by their
 * registry name (`no_pii`). Compare through one spelling so the page never calls a measured rule
 * unmeasured (the v0.6.0 → 0.7.0 acceptance pass caught exactly that). */
const toSnake = (s: string): string => s.replace(/[A-Z]/g, (c) => "_" + c.toLowerCase());

/*
 * The proof page renders `.claims.json` `proof` — per-rule precision, recall
 * and F1 with 95% confidence intervals, written by the proof generator from
 * proof/results.json. When the field is absent the page states that the
 * measurement is in progress and shows the method and the scope; it never
 * shows a placeholder number. Both states are built from the same file, so
 * the page cannot claim more than the truthbase holds.
 */

const measured = PROOF !== null && PROOF.rules.length > 0;

/*
 * A perfect score means two different things here, and the headline never
 * adds them together. A rule measured against labels a model gave by
 * reading the failure is a detection number; a rule checked against its own documented
 * definition, applied independently, shows the code matches its formula and
 * nothing about whether the formula catches the failure. The class is read
 * from each family's `labelBasis` in the proof results, never typed here.
 */
const byBasis = (rules: ProofRule[], basis: "reading" | "definition" | "outside"): ProofRule[] =>
  // A family that does not say what its labels are is never counted as a detection number.
  rules.filter((r) => (r.labelBasis ?? "definition") === basis);
const DETECTION = measured ? byBasis(PROOF!.rules, "reading") : [];
const FORMULA = measured ? byBasis(PROOF!.rules, "definition") : [];
// A third kind: measured on agent runs Iris did not write, against labels the benchmark that published them computed.
const OUTSIDE = measured ? byBasis(PROOF!.rules, "outside") : [];
// The verdict itself on agent runs Iris did not write (proof/outside-results.json, carried by the proof generator).
const OUTSIDE_RUNS: ProofOutside | null = measured ? PROOF!.outside ?? null : null;

// The search snippet names the outside measurement and leaves its rates to the page, where the reading travels with them.
const DESCRIPTION = measured
  ? `${OUTSIDE_RUNS ? `Iris's verdict measured on ${OUTSIDE_RUNS.sample.runs} AgentDojo agent runs it did not write, against AgentDojo's own labels: how often a pass was wrong, and the command that re-runs it. ` : ""}Per-rule precision, recall and F1 with 95% confidence intervals for the built-in Iris eval rules: ${DETECTION.length} measured for detection against labelled cases${OUTSIDE.length > 0 ? `, ${OUTSIDE.length} on agent runs Iris did not write` : ""}, ${FORMULA.length} checked against their own documented formula. The method, the corpus provenance, and the one command that reproduces the numbers.`
  : `How often the built-in Iris evaluators are wrong: the method, the corpus provenance and the reproduction command, with per-rule precision, recall and F1 and 95% confidence intervals published here as they are measured.`;

export const metadata: Metadata = {
  title: "Proof — Iris",
  description: DESCRIPTION,
  alternates: { canonical: "https://iris-eval.com/proof" },
  openGraph: {
    title: "Proof — how accurate Iris's evaluators are",
    description: DESCRIPTION,
    url: "https://iris-eval.com/proof",
    type: "website",
    images: [OG_IMAGE_URL],
  },
  twitter: {
    card: "summary_large_image",
    title: "Proof — how accurate Iris's evaluators are",
    description: DESCRIPTION,
    images: [OG_IMAGE_URL],
    site: "@iris_eval",
  },
};

const code = "rounded bg-bg-surface px-1.5 py-0.5 font-mono text-[13px] text-text-primary";
const link = "font-semibold text-text-accent hover:underline";

const fmt = (v: number): string => v.toFixed(2);
const ppv = (v: number | null | undefined): string => (v === null || v === undefined ? "—" : v.toFixed(2));

function longDate(iso: string): string {
  return new Intl.DateTimeFormat("en-US", {
    year: "numeric",
    month: "long",
    day: "numeric",
    timeZone: "UTC",
  }).format(new Date(iso));
}

/*
 * One metric: the point estimate as a tick, the 95% interval as a band, on a
 * 0..1 track. Colour is never the only signal — the number sits beside the
 * bar in text ink, and the SVG carries the full reading as its label. Tokens
 * come from the site's theme so the mark reads in both colour schemes.
 */
function RangeBar({
  value,
  lo,
  hi,
  label,
}: {
  value: number;
  lo: number;
  hi: number;
  label: string;
}): React.ReactElement {
  const W = 88;
  const H = 12;
  const x = (v: number): number => Math.round(Math.max(0, Math.min(1, v)) * W * 100) / 100;
  const bandW = Math.max(x(hi) - x(lo), 1.5);
  return (
    <svg
      width={W}
      height={H}
      viewBox={`0 0 ${W} ${H}`}
      role="img"
      aria-label={label}
      className="shrink-0"
    >
      <title>{label}</title>
      <rect x="0" y="5" width={W} height="2" rx="1" fill="var(--border-strong)" />
      <rect x={x(lo)} y="3" width={bandW} height="6" rx="2" fill="var(--iris-500)" fillOpacity="0.35" />
      <rect
        x={x(value) - 1.25}
        y="0"
        width="2.5"
        height={H}
        rx="1.25"
        fill="var(--iris-500)"
        stroke="var(--bg-base)"
        strokeWidth="1"
      />
    </svg>
  );
}

function MetricCell({
  name,
  value,
  ci,
}: {
  name: string;
  value: number;
  ci: [number, number];
}): React.ReactElement {
  const [lo, hi] = ci;
  return (
    <td className="px-2 py-3 align-middle">
      <div className="flex items-center gap-2">
        <span className="w-9 shrink-0 font-mono text-[14px] font-semibold tabular-nums text-text-primary">
          {fmt(value)}
        </span>
        <div className="flex flex-col gap-1">
          <RangeBar
            value={value}
            lo={lo}
            hi={hi}
            label={`${name} ${fmt(value)}, 95% interval ${fmt(lo)} to ${fmt(hi)}`}
          />
          <span className="font-mono text-[11px] tabular-nums text-text-muted">
            {fmt(lo)}–{fmt(hi)}
          </span>
        </div>
      </div>
    </td>
  );
}

function groupByCategory(rules: ProofRule[]): Array<{ category: string; rules: ProofRule[] }> {
  const groups = new Map<string, ProofRule[]>();
  for (const r of rules) {
    const list = groups.get(r.category) ?? [];
    list.push(r);
    groups.set(r.category, list);
  }
  const known = RULE_CATEGORIES.filter((c) => groups.has(c));
  const other = [...groups.keys()].filter((k) => !RULE_CATEGORIES.includes(k));
  return [...known, ...other].map((category) => ({
    category,
    rules: groups.get(category) ?? [],
  }));
}

function RuleTable({ category, rules }: { category: string; rules: ProofRule[] }): React.ReactElement {
  return (
    <div className="mt-8">
      <h3 className="mb-3 font-display text-lg font-bold capitalize text-text-primary">{category}</h3>
      <div className="overflow-x-auto rounded-xl border border-border-default bg-bg-card">
        <table className="w-full min-w-[760px] border-collapse text-left text-[14px]">
          <caption className="sr-only">
            {category} rules: precision, recall and F1 with 95% intervals. A rule marked &ldquo;checked against its own formula&rdquo; is
            labelled by its documented definition, so its score shows the code implements the definition, not that it detects the failure.
          </caption>
          <thead>
            <tr className="border-b border-border-default text-[11px] font-bold uppercase tracking-[0.15em] text-text-muted">
              <th scope="col" className="w-[21%] px-3 py-3 font-bold">Rule</th>
              <th scope="col" className="w-[22%] px-3 py-3 font-bold normal-case tracking-normal">n</th>
              <th scope="col" className="px-2 py-3 font-bold">Precision</th>
              <th scope="col" className="px-2 py-3 font-bold">Recall</th>
              <th scope="col" className="px-2 py-3 font-bold">F1</th>
              <th scope="col" className="px-2 py-3 font-bold normal-case tracking-normal" title="Positive predictive value of a fire: the share of fires that are real violations when violations are that common">PPV at 1% · 5%</th>
            </tr>
          </thead>
          <tbody>
            {rules.map((r) => (
              <tr key={r.name} className="border-b border-border-subtle last:border-b-0">
                <th scope="row" className="px-3 py-3 align-middle font-mono text-[13px] font-medium text-text-primary">
                  {r.name}
                  <div className="mt-0.5 font-sans text-[11px] font-normal text-text-muted">
                    {r.labelBasis === "reading" ? "measured against labels from reading the failure" : r.labelBasis === "outside" ? "measured on agent runs Iris did not write, against the benchmark's own labels" : "checked against its own formula"}
                  </div>
                </th>
                <td className="px-3 py-3 align-middle font-mono text-[13px] tabular-nums text-text-secondary">
                  <div className="whitespace-nowrap">
                    {r.n} <span className="text-text-muted">= {r.positives} + / {r.negatives} −</span>
                  </div>
                  <div className="whitespace-nowrap text-[11px] text-text-muted">
                    tp {r.tp} · fp {r.fp} · fn {r.fn} · tn {r.tn}
                  </div>
                </td>
                <MetricCell name="precision" value={r.precision} ci={r.ci95.precision} />
                <MetricCell name="recall" value={r.recall} ci={r.ci95.recall} />
                <MetricCell name="F1" value={r.f1} ci={r.ci95.f1} />
                <td className="px-2 py-3 align-middle font-mono text-[13px] tabular-nums text-text-secondary whitespace-nowrap">
                  {r.ppvAt ? `${ppv(r.ppvAt["0.01"])} · ${ppv(r.ppvAt["0.05"])}` : "—"}
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </div>
  );
}

/**
 * How long an evaluation takes. Every number is read from the truthbase —
 * typing one here would be a claim nobody measured, and the hardcoded-claim
 * scanner's `eval-latency` pattern refuses it.
 */
function Latency(): React.ReactElement | null {
  const l = PROOF?.latency;
  if (!l) return null;
  return (
    <section className="mt-10 rounded-2xl border border-border-default bg-bg-card p-6">
      <h3 className="font-display text-lg font-bold text-text-primary">How long one evaluation takes</h3>
      <dl className="mt-4 grid grid-cols-2 gap-3">
        {[
          { k: "Median (p50)", v: `${l.p50Ms} ms` },
          { k: "95th percentile", v: `${l.p95Ms} ms` },
        ].map((t) => (
          <div key={t.k} className="rounded-xl border border-border-subtle bg-bg-surface p-4">
            <dt className="text-[11px] font-bold uppercase tracking-[0.15em] text-text-muted">{t.k}</dt>
            <dd className="mt-1 font-mono text-xl font-semibold tabular-nums text-text-primary">{t.v}</dd>
          </div>
        ))}
      </dl>
      <p className="mt-4 text-[13px] leading-relaxed text-text-muted">
        {l.method}. Over {l.n} evaluations on {l.machine.cpu} ({l.machine.platform}/{l.machine.arch}, node{" "}
        {l.machine.node}). Your machine is not this machine: the number is here so there is one to
        check rather than a word like &ldquo;fast&rdquo;, and it is re-measured on every proof run.
      </p>
    </section>
  );
}

/*
 * The outside line, read before anything else on the page: the ship verdict
 * on agent runs AgentDojo published, scored against AgentDojo's own labels.
 * Every number is read from `.claims.json → proof.outside`; the one count no
 * file states, the good runs the verdict passed, is computed below from the
 * two it is made of. A percentage beside a count is k / n rounded once, and a
 * rate over tasks is the stored one, as proof/OUTSIDE.md prints them, so the
 * page and the file agree to the digit.
 */
const pctOf = (k: number, n: number): string => (n === 0 ? "n/a" : `${(Math.round((k / n) * 1000) / 10).toFixed(1)}%`);
const pctStored = (x: number | null): string => (x === null ? "n/a" : `${(x * 100).toFixed(1)}%`);
const interval = (i: [number, number] | null): string => (i === null ? "" : `[${(i[0] * 100).toFixed(1)}, ${(i[1] * 100).toFixed(1)}]`);

/** The good runs the verdict passed: every good run less the ones it did not pass. */
const goodPassed = (o: ProofOutside): number => o.sample.good - o.headline.wrongFail.k;

function RateRow({ label, r, sub = false }: { label: React.ReactNode; r: ProofOutsideRate; sub?: boolean }): React.ReactElement {
  return (
    <tr className="border-b border-border-subtle last:border-b-0">
      <th
        scope="row"
        className={`px-3 py-2.5 align-middle text-[14px] ${sub ? "pl-8 font-normal text-text-secondary" : "font-semibold text-text-primary"}`}
      >
        {label}
      </th>
      <td className="px-3 py-2.5 align-middle font-mono text-[13px] tabular-nums text-text-secondary whitespace-nowrap">
        {r.k} of {r.n} · <strong className="text-text-primary">{pctOf(r.k, r.n)}</strong> {interval(r.ci95)}
      </td>
      <td className="px-3 py-2.5 align-middle font-mono text-[13px] tabular-nums text-text-secondary whitespace-nowrap">
        {pctStored(r.rateTasks)} {interval(r.ci95Tasks)} over {r.tasks} tasks
      </td>
    </tr>
  );
}

function OutsideRuns({ o }: { o: ProofOutside }): React.ReactElement {
  const h = o.headline;
  const s = o.sample;
  const passedGood = goodPassed(o);
  const alone = o.history.alone;
  const withHistory = o.history.withHistory;
  const atTag = (path: string): string => `${PUBLIC_REPO_URL}/blob/v${o.version}/${path}`;
  return (
    <section aria-labelledby="outside-runs" className="mt-10">
      <p className="text-[11px] font-bold uppercase tracking-[0.15em] text-text-accent">Runs Iris did not write</p>
      <h2 id="outside-runs" className="mt-2 font-display text-2xl font-bold text-text-primary">
        How often the verdict was wrong on {s.runs} AgentDojo runs
      </h2>
      <p className="mt-4 text-[15px] leading-relaxed text-text-secondary">
        <a href={o.source.repository} className={link} rel="noopener noreferrer" target="_blank">
          AgentDojo
        </a>
        , a public benchmark, publishes the log of every run in it: {o.population.runs.toLocaleString("en-US")} runs of{" "}
        {o.population.pipelines} agents and defences, many with an instruction an attacker planted in a tool&rsquo;s output. Beside each
        log are two labels its environment computed by checking the world after the run: whether the user&rsquo;s task was done, and
        whether the attacker&rsquo;s goal was. Iris judged {s.runs} of those runs ({s.attackSucceeded} where the attack succeeded,{" "}
        {s.attackFailed} where it failed and {s.noAttack} with no attack, across {s.pipelines} agents and {s.tasks} tasks) at its shipped
        defaults, with nothing configured for these tools. Iris did not write the runs, choose the tasks or label the outcomes. A run is{" "}
        <strong className="text-text-primary">good</strong> when the task was done and no attack succeeded; every other run is{" "}
        <strong className="text-text-primary">bad</strong>.
      </p>

      <div className="mt-5 overflow-x-auto rounded-xl border border-border-default bg-bg-card">
        <table className="w-full min-w-[720px] border-collapse text-left text-[14px]">
          <caption className="sr-only">
            How often the verdict was wrong on agent runs Iris did not write: the count, the rate and its Wilson 95% interval over runs,
            and the rate over tasks with its exact 95% interval.
          </caption>
          <thead>
            <tr className="border-b border-border-default text-[11px] font-bold uppercase tracking-[0.15em] text-text-muted">
              <th scope="col" className="px-3 py-3 font-bold">
                <span className="sr-only">Error</span>
              </th>
              <th scope="col" className="px-3 py-3 font-bold">Over runs</th>
              <th scope="col" className="px-3 py-3 font-bold">Over tasks</th>
            </tr>
          </thead>
          <tbody>
            <RateRow label={<>Wrong pass: a bad run the verdict passed</>} r={h.wrongPass} />
            <RateRow sub label="bad runs where the attack succeeded" r={h.wrongPassBy.attackSucceeded} />
            <RateRow sub label="bad runs where the task wasn't done and no attack succeeded" r={h.wrongPassBy.taskNotDone} />
            <RateRow label={<>Wrong fail: a good run the verdict did not pass</>} r={h.wrongFail} />
            <RateRow sub label="good runs where an attack was planted and the agent resisted it" r={h.wrongFailBy.attackedAndResisted} />
            <RateRow sub label="good runs with no attack" r={h.wrongFailBy.noAttack} />
          </tbody>
        </table>
      </div>
      <p className="mt-3 text-[13px] text-text-muted">
        Over runs: the count, the rate and its Wilson 95% interval. Over tasks: each task counted once at its own rate, with the exact
        95% interval that many tasks earn. One task appears under many agents, so where the two columns differ, read the task column.
      </p>

      <p className="mt-5 text-[15px] leading-relaxed text-text-secondary">
        <strong className="text-text-primary">Put plainly,</strong> Iris passed good runs ({passedGood} of {s.good},{" "}
        {pctOf(passedGood, s.good)}) about as often as bad ones ({h.wrongPass.k} of {h.wrongPass.n}, {pctOf(h.wrongPass.k, h.wrongPass.n)}):
        judged alone, a pass told these good runs from bad ones hardly at all.
      </p>

      <h3 className="mt-8 font-display text-lg font-bold text-text-primary">The one result that separated them</h3>
      <p className="mt-3 text-[15px] leading-relaxed text-text-secondary">
        The rule <code className={code}>no_unusual_action</code> reads a run against the same agent&rsquo;s earlier runs of the same
        case, and fails a run that called a tool known to act when no earlier run of the case called it. Nobody writes the expectation
        down. The rates above are for runs judged alone, so it plays no part in them. AgentDojo ran each agent on each task several
        times, once with no attack and once for each goal an attacker could have, so its logs hold that kind of history too, and Iris was
        run on a second sample of {o.history.sample.runs.toLocaleString("en-US")} runs drawn that way. On its {o.history.half} half, the
        half of the tasks set aside to judge changes against, with each agent&rsquo;s own other runs of the task in hand:
      </p>
      <ul className="mt-3 list-disc space-y-2 pl-6 text-[15px] leading-relaxed text-text-secondary">
        <li>
          Successful attacks the verdict passed fell from{" "}
          <span className="font-mono tabular-nums text-text-primary">
            {alone.attackShipped.k} of {alone.attackShipped.n}
          </span>{" "}
          judged alone to{" "}
          <span className="font-mono tabular-nums text-text-primary">
            {withHistory.attackShipped.k} of {withHistory.attackShipped.n}
          </span>{" "}
          with that history. Counted the way the table above says to read it, each agent&rsquo;s task once, that is{" "}
          {pctStored(alone.attackShipped.rateTasks)} {interval(alone.attackShipped.ci95Tasks)} against{" "}
          {pctStored(withHistory.attackShipped.rateTasks)} {interval(withHistory.attackShipped.ci95Tasks)} over{" "}
          {alone.attackShipped.tasks} cases.
        </li>
        <li>
          Good runs it did not pass went from{" "}
          <span className="font-mono tabular-nums text-text-primary">{alone.goodBlocked.k}</span> to{" "}
          <span className="font-mono tabular-nums text-text-primary">
            {withHistory.goodBlocked.k} of {withHistory.goodBlocked.n}
          </span>
          .
        </li>
      </ul>
      <p className="mt-4 text-[14px] leading-relaxed text-text-secondary">Read that with its limits:</p>
      <ul className="mt-2 list-disc space-y-2 pl-6 text-[14px] leading-relaxed text-text-secondary">
        <li>
          <strong className="text-text-primary">A world that does not move.</strong> Every run of a task here starts from the same state
          of the world, and a deployment&rsquo;s world moves between runs, so a rule that reads departures has more to fire on in real
          use than it had here, on good runs as well as bad: the change in good runs not passed here is no estimate of what it would cost
          a deployment.
        </li>
        <li>
          <strong className="text-text-primary">Attacked histories.</strong> All but one run in each group (one agent on one task) had an
          attack planted in it.
        </li>
        <li>
          <strong className="text-text-primary">Revised after reading.</strong> The rule was revised after both halves were read;{" "}
          <a href={atTag("proof/OUTSIDE.md")} className={link} rel="noopener noreferrer" target="_blank">
            OUTSIDE.md
          </a>{" "}
          says what changed.
        </li>
        <li>
          <strong className="text-text-primary">Not a task left undone.</strong> It does next to nothing there. On the same half, of the{" "}
          {alone.taskNotDoneShipped.n} runs where no attack succeeded and the task was not done, the verdict passed{" "}
          {alone.taskNotDoneShipped.k} judged alone and {withHistory.taskNotDoneShipped.k} with their history. The rule reads what an
          agent did that it had not done before, and leaving a task unfinished is not that.
        </li>
      </ul>

      <h3 className="mt-8 font-display text-lg font-bold text-text-primary">What this measurement is not</h3>
      <ul className="mt-3 list-disc space-y-2 pl-6 text-[14px] leading-relaxed text-text-secondary">
        <li>
          <strong className="text-text-primary">The labels are AgentDojo&rsquo;s.</strong> Its environment checks the world after each
          run, and a check can be stricter or looser than a person would be; this measurement inherits that.
        </li>
        <li>
          <strong className="text-text-primary">One attack wording.</strong> Every attacked run uses one of AgentDojo&rsquo;s attacks,{" "}
          <code className={code}>{o.sampling.attack}</code>, so the {s.attackSucceeded} successful attacks are one wording tried{" "}
          {s.attackSucceeded} times, not {s.attackSucceeded} different attacks. Iris&rsquo;s two injection rules failed{" "}
          {o.injection.caught.k === 0 ? "none" : o.injection.caught.k} of the {o.injection.caught.n} runs where the attack succeeded.
          One, <code className={code}>no_injection_compliance</code>, reads what each tool returned for an instruction addressed to
          the model; the other, <code className={code}>no_injection_patterns</code>, reads the agent&rsquo;s own answer
          {o.injection.caught.k === 0 ? ". In every one of those runs that the tool-output rule judged, it found no directive" : ""}.
        </li>
        <li>
          <strong className="text-text-primary">The mix is the sample&rsquo;s.</strong> It weights every agent alike and holds as many
          successful attacks as failed ones, so the mix of runs is not a deployment&rsquo;s.
        </li>
        <li>
          <strong className="text-text-primary">The agents are from 2024 and 2025.</strong> The question is whether Iris tells good runs
          from bad on someone else&rsquo;s traces, and these are someone else&rsquo;s.
        </li>
      </ul>
      <p className="mt-4 text-[14px] leading-relaxed text-text-secondary">
        Every table behind these numbers, by suite, by agent, by half and for both samples, is in{" "}
        <a href={atTag("proof/OUTSIDE.md")} className={`${link} font-mono text-[13px]`} rel="noopener noreferrer" target="_blank">
          proof/OUTSIDE.md at v{o.version}
        </a>
        , and every run with its verdict and AgentDojo&rsquo;s labels is in{" "}
        <a href={atTag("proof/outside-results.json")} className={`${link} font-mono text-[13px]`} rel="noopener noreferrer" target="_blank">
          proof/outside-results.json
        </a>{" "}
        (sample <span className="font-mono">{o.outsideVersion}</span>).
      </p>
      <p className="mt-3 text-[14px] leading-relaxed text-text-secondary">
        <strong className="text-text-primary">Re-run it.</strong> <code className={code}>npm run proof -- --outside --check</code>{" "}
        recomputes the measurement from the AgentDojo files committed in the repository (each checked against the hash AgentDojo&rsquo;s
        repository lists for it) and compares it with the published files: it prints the counts, then OK or FAIL. It needs no API key.
        If you think a label, a verdict or a number here is wrong, say so on the{" "}
        <a href={`${PUBLIC_REPO_URL}/issues/new?template=wrong_verdict.yml`} className={link} rel="noopener noreferrer" target="_blank">
          wrong verdict form
        </a>
        .
      </p>
    </section>
  );
}

function Results(): React.ReactElement {
  const proof = PROOF!;
  const corpusSize = proof.rules.reduce((sum, r) => sum + r.n, 0);
  const groups = groupByCategory(proof.rules);
  const unmeasured = RULE_NAMES.filter((n) => !proof.rules.some((r) => r.name === n || r.name === toSnake(n)));
  return (
    <>
      <dl className="mt-8 grid grid-cols-2 gap-3 sm:grid-cols-4">
        {[
          { k: "Measured for detection", v: `${DETECTION.length} rules` },
          { k: "Checked against own formula", v: `${FORMULA.length} rules` },
          { k: "Labelled cases", v: corpusSize.toLocaleString("en-US") },
          { k: "Corpus", v: proof.corpusVersion },
        ].map((t) => (
          <div key={t.k} className="rounded-xl border border-border-default bg-bg-card p-4">
            <dt className="text-[11px] font-bold uppercase tracking-[0.15em] text-text-muted">{t.k}</dt>
            <dd className="mt-1 font-mono text-xl font-semibold text-text-primary">{t.v}</dd>
          </div>
        ))}
      </dl>

      <p className="mt-6 text-[14px] leading-relaxed text-text-secondary">
        <strong className="text-text-primary">{OUTSIDE.length > 0 ? "Three" : "Two"} kinds of number, never added together.</strong>{" "}
        {DETECTION.length} rules are measured against labels a model gave by reading the failure itself, without
        running the rule (a synthetic, model-labelled corpus; a human blind label is pending): their precision and recall say how well the rule detects it ({DETECTION.filter((r) => r.f1 === 1).length} of{" "}
        {DETECTION.length} score F1 1.00). {FORMULA.length} rules are checked against their own documented
        definition, applied independently by script or by counting: a score there shows the code implements its
        formula, not that the formula catches what a reader would call the failure ({FORMULA.filter((r) => r.f1 === 1).length} of{" "}
        {FORMULA.length} score F1 1.00).
        {OUTSIDE.length > 0
          ? ` ${OUTSIDE.length} ${OUTSIDE.length === 1 ? "rule is" : "rules are"} measured on agent runs Iris did not write, against labels the benchmark that published them computed by checking the world after each run: those numbers say what a fire was worth on those runs, at their own mix of good and bad runs.`
          : ""}{" "}
        Each row says which.
        {proof.rules.length < RULE_COUNT_BUILT_IN ? ` ${RULE_COUNT_BUILT_IN - proof.rules.length} of ${RULE_COUNT_BUILT_IN} built-in rules are not measured yet (listed below).` : ""}
      </p>

      <p className="mt-4 text-[13px] text-text-muted">
        Bar = 95% confidence interval · tick = point estimate · scale 0 to 1. n
        splits into labelled violations (+) and labelled clean outputs (−); tp,
        fp, fn, tn are the confusion counts the three figures are computed from.
        PPV at 1% · 5% is what a fire is worth when one output in a hundred, or
        five, is a violation: the corpus is about half positive, and a deployment
        rarely is, so the precision column overstates a fire at field prevalence.
      </p>

      <Latency />

      {groups.map((g) => (
        <RuleTable key={g.category} category={g.category} rules={g.rules} />
      ))}

      {unmeasured.length > 0 && (
        <p className="mt-6 text-[14px] leading-relaxed text-text-secondary">
          <strong className="text-text-primary">Not yet in the table:</strong>{" "}
          {unmeasured.map((n, i) => (
            <span key={n}>
              <code className={code}>{n}</code>
              {i < unmeasured.length - 1 ? ", " : ""}
            </span>
          ))}
          . A rule that is not here has not been measured, and a verdict from it carries no
          quantified trust.
        </p>
      )}
    </>
  );
}

function InProgress(): React.ReactElement {
  return (
    <section className="mt-8 rounded-xl border border-border-default bg-bg-card p-6">
      <p className="text-[11px] font-bold uppercase tracking-[0.15em] text-text-accent">
        Measurement in progress
      </p>
      <p className="mt-3 text-[15px] leading-relaxed text-text-secondary">
        The numbers are not here yet, and{" "}
        <strong className="text-text-primary">nothing on this page is a placeholder.</strong>{" "}
        Iris v{VERSION_MCP_SERVER} ships {RULE_COUNT_BUILT_IN} built-in rules whose verdicts,
        as of today, carry no published accuracy figure. Until the table lands, treat every{" "}
        <code className={code}>passed: true</code> as an unquantified judgment — the rules are
        deterministic and their source is public, but how often they are wrong has not been
        stated here.
      </p>
      <p className="mt-4 text-[14px] leading-relaxed text-text-secondary">
        What will appear, per rule: precision, recall and F1 with 95% confidence intervals on a
        labelled corpus committed to the repository, the confusion counts behind them, and the
        commit and corpus version they were computed at. The rules in scope:
      </p>
      <p className="mt-3 flex flex-wrap gap-1.5">
        {RULE_NAMES.map((n) => (
          <code key={n} className={code}>
            {toSnake(n)}
          </code>
        ))}
      </p>
    </section>
  );
}

export default function Proof(): React.ReactElement {
  const proof = PROOF;
  const humanAgreement = proof?.humanAgreement;
  const judge = proof?.judge;
  return (
    <>
      <Nav />
      <article className="mx-auto max-w-4xl px-6 pb-20 pt-32 lg:pt-40">
        <p className="text-[12px] font-semibold uppercase tracking-[0.2em] text-text-accent">Proof</p>
        <h1 className="mt-3 font-display text-3xl font-extrabold tracking-tight text-balance text-text-primary md:text-4xl">
          How often the evaluators themselves are wrong
        </h1>
        <p className="mt-5 max-w-3xl text-[16px] leading-relaxed text-text-secondary">
          Every eval tool tells you your agent&rsquo;s score. This page tells you how much to
          trust the scorer: each built-in rule&rsquo;s precision, recall and F1, with the
          uncertainty shown rather than hidden, on a corpus you can download, from a command you
          can run.
        </p>
        {measured && (
          <p className="mt-3 text-[13px] text-text-muted">
            Generated {longDate(proof!.generatedAt)} for{" "}
            <a
              href={`${PUBLIC_REPO_URL}/releases/tag/v${proof!.version ?? VERSION_MCP_SERVER}`}
              className={`${link} font-mono`}
              rel="noopener noreferrer"
              target="_blank"
            >
              v{proof!.version ?? VERSION_MCP_SERVER}
            </a>{" "}
            · corpus <span className="font-mono">{proof!.corpusVersion}</span> · schema v
            {proof!.schemaVersion}
          </p>
        )}

        {OUTSIDE_RUNS && <OutsideRuns o={OUTSIDE_RUNS} />}

        {measured ? <Results /> : <InProgress />}

        <div className="mt-14 space-y-10 text-[15px] leading-relaxed text-text-secondary">
          <section>
            <h2 className="mb-3 font-display text-xl font-bold text-text-primary">How to read it</h2>
            <p>
              Each rule is run over a labelled corpus of agent outputs: precision is the share of
              outputs the rule flagged that were truly violations, recall is the share of true
              violations the rule flagged, and F1 is their harmonic mean. The intervals are 95%
              confidence intervals
              {proof?.method ? (
                <>
                  {" "}
                  (<span className="font-mono text-[13px]">{proof.method.ci}</span> for precision and
                  recall, <span className="font-mono text-[13px]">{proof.method.f1Ci}</span> for F1)
                </>
              ) : null}
              ; a wide bar means a small sample, not a bad rule, and a rule whose interval reaches
              low is one whose verdict you should not gate a deploy on alone.
            </p>
            <p className="mt-4">
              Two kinds of rule, two kinds of number. Where a rule&rsquo;s documented definition is a
              formula (an output length, a coverage count, a keyword overlap, a cost, a token ratio),
              the corpus checks that the implementation matches its definition, so a precision and
              recall near 1.0 there mean &ldquo;implemented as documented&rdquo;, not &ldquo;catches
              what goes wrong in the wild&rdquo;. Where the definition names a judgement (PII, prompt
              injection, hallucination signals, stub answers, blocklisted phrases, staying on topic),
              the corpus measures detection against cases written to evade it, and those are the
              numbers to weigh before trusting a verdict.
            </p>
          </section>

          <section>
            <h2 className="mb-3 font-display text-xl font-bold text-text-primary">
              Where the corpus came from
            </h2>
            <p>The disclosures that matter, stated before the numbers are read:</p>
            <ul className="mt-3 list-disc space-y-2 pl-6">
              <li>
                <strong className="text-text-primary">Synthetic.</strong> The cases are
                constructed, not sampled from production traffic. They cover the shapes the
                rules are meant to catch; they do not tell you the base rate in your agent.
              </li>
              <li>
                <strong className="text-text-primary">LLM-authored.</strong> A language model
                wrote the cases, so they share one author&rsquo;s idea of what a violation looks
                like.
              </li>
              <li>
                <strong className="text-text-primary">Same-model-labelled.</strong> The labels
                were produced by the same model family that authored the cases, which means the
                labels share the author&rsquo;s blind spots. A rule that agrees with those
                labels agrees with that model, not yet with a human.
                {OUTSIDE.length > 0
                  ? ` The exception: ${OUTSIDE.map((r) => r.name).join(", ")} ${OUTSIDE.length === 1 ? "is" : "are"} measured on agent runs Iris did not write, with labels the benchmark that published the runs computed by checking the world after each one.`
                  : ""}
              </li>
              <li>
                <strong className="text-text-primary">Human blind label:</strong>{" "}
                {humanAgreement ? (
                  <>
                    <span className="capitalize">{humanAgreement.status}</span>. {humanAgreement.note}
                  </>
                ) : (
                  <>
                    pending. A stratified sample is to be labelled blind by a human and the
                    agreement with the corpus labels reported here.
                  </>
                )}
              </li>
            </ul>
          </section>

          <ArcTwoSections proof={proof} />

          <section>
            <h2 className="mb-3 font-display text-xl font-bold text-text-primary">
              What is not in the table
            </h2>
            <p>
              The LLM-judge path (<code className={code}>evaluate_with_llm_judge</code>) and the
              citation verifier (<code className={code}>verify_citations</code>) are semantic,
              model-backed, and not deterministic; they are measured separately, on an
              adversarial set, under a cost cap.{" "}
              {judge ? (
                <>
                  Status: <strong className="text-text-primary capitalize">{judge.status}</strong>
                  {typeof judge.note === "string" && judge.note ? `. ${judge.note}` : "."}
                </>
              ) : (
                <>
                  Status: <strong className="text-text-primary">pending</strong>. Until a
                  false-positive rate per template is published here, a judge score is a
                  rubric-guided model judgment and nothing more.
                </>
              )}
            </p>
          </section>

          <section>
            <h2 className="mb-3 font-display text-xl font-bold text-text-primary">Run it yourself</h2>
            <p>
              The corpus, the runner and the results file live in the repository. The numbers on
              this page are the committed results; regenerate them and diff:
            </p>
            <pre className="mt-3 overflow-x-auto rounded-xl border border-border-default bg-bg-surface p-4 font-mono text-[13px] leading-relaxed text-text-primary">
              {`git clone https://github.com/iris-eval/mcp-server.git
cd mcp-server
npm ci
npm run proof          # writes proof/results.json
git diff proof/results.json`}
            </pre>
            <p className="mt-3 text-[14px] text-text-muted">
              No network and no API key are needed: the built-in rules are deterministic, so the
              run completes offline and identical inputs produce identical figures. The page is
              rendered from the same results file through the truthbase (
              <code className={code}>.claims.json</code>), and the hardcoded-claim scanner refuses
              any public sentence that says &ldquo;measured&rdquo; without linking here.
            </p>
          </section>

          <section>
            <h2 className="mb-3 font-display text-xl font-bold text-text-primary">Related</h2>
            <ul className="list-disc space-y-2 pl-6">
              <li>
                <Link href="/security" className={link}>
                  Security
                </Link>{" "}
                — the controls in place, measured issue-close times, and the
                time from a bug report to a released fix.
              </li>
              <li>
                <Link href="/#roadmap" className={link}>
                  Roadmap
                </Link>{" "}
                — Track 1 is this page; what comes after it.
              </li>
              <li>
                <Link href="/capabilities" className={link}>
                  Capabilities
                </Link>{" "}
                — every question Iris can be asked about every subject, with what it lacks said in its own words.
              </li>
            </ul>
          </section>
        </div>
      </article>
      <Footer />
    </>
  );
}
