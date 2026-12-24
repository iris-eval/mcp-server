/*
 * The vocabulary a verdict is read in: what each basis means,
 * what the composer's facts are, and the short name of each question.
 * Pure; the panel renders it and the tests hold the table.
 */
import type { Provenance, QuestionId, Verdict, VerdictBasis } from '../../api/types';

export const BASIS_TEXT: Record<VerdictBasis, string> = {
  policy_gate: 'A gate decided it, and the rule named failed: for example a blocklisted phrase, a threshold you set, a rule of yours at severity high or critical, or a judge question.',
  detector_veto: 'A critical rule fired. Its fail is the verdict, regardless of every other rule.',
  critical_unknown:
    'A rule that had to judge could not: a critical rule or a gate, one the deployment or the call asked for, or one the risk estimate weighs that failed as it ran. That is not a clean result: the verdict is unknown, or a fail where eval.onCriticalSkipped is set to "fail".',
  required_evidence_missing:
    'Evidence that was asked for, or that the capture source promised, is not in the record, so the verdict is unknown rather than clean.',
  risk_over_loss:
    'The rules that fired, at their published accuracy and the prior in force, put the risk of a bad output over your loss threshold.',
  clean:
    'Nothing decided against it: no gate failed, no veto fired, and the risk estimate, where one exists, stayed under your loss threshold.',
  no_rules: 'No rule could judge this output, so there is no verdict.',
};

/**
 * The line on an evaluation that sits beside a trace and is not its verdict:
 * what made it the caller's rather than the record's.
 */
export function besideText(reasons: readonly string[] | undefined): string {
  const lead = 'Made beside this trace. It is not the trace’s verdict and does not replace it';
  const r = reasons ?? [];
  if (r.includes('judge')) return `${lead}: it is the LLM judge’s answer to its own question.`;
  if (r.includes('citations')) return `${lead}: it is the citation verifier’s answer to its own question.`;
  const fields = r.filter((x) => x !== 'eval_type' && x !== 'no_stored_output');
  const why = [
    ...(r.includes('no_stored_output') ? ['the trace recorded no output'] : []),
    ...(fields.length > 0 ? [`the call passed ${fields.join(', ')} that differed from the stored trace`] : []),
    ...(r.includes('eval_type') ? ['it ran one bundle rather than every bundle'] : []),
  ];
  return why.length > 0 ? `${lead}: ${why.join('; ')}.` : `${lead}.`;
}

/**
 * Who recorded what this evaluation judged (0.20.0): a capture source that
 * watched the agent and declared itself, the agent's own report, or nobody
 * said. Null on an evaluation stored before the record existed.
 */
export function evidenceText(evidence: Provenance['evidence']): string | null {
  if (!evidence) return null;
  const carried = evidence.carried.join(', ');
  if (evidence.recordedBy === 'agent') return `The agent's own report, through its Iris tool: nothing outside the agent recorded it. Carried: ${carried}.`;
  if (evidence.recordedBy === 'not_declared') return `Recorder not declared: the trace said neither who recorded it nor what it holds in full. Carried: ${carried}.`;
  const c = evidence.capture;
  const name = c ? (c.version ? `${c.name} ${c.version}` : c.name) : 'a capture source';
  const whole = c?.complete?.length ? `, which records ${c.complete.join(', ')} in full` : '';
  const none = evidence.toolCalls === 0 && c?.complete?.includes('tool_calls') ? ' It recorded no tool call: none was made.' : '';
  return `Recorded by ${name}${whole}, watching the agent. Carried: ${carried}.${none}`;
}

/** The line under the verdict when a later layer would have decided it too. */
export const ALSO_TEXT = {
  lead: 'Would also have decided it:',
  tooltip: 'The basis names one layer: the first that fails, or when none fails the first that could not check. This layer would have decided the verdict on its own, so clearing the one the basis names does not clear the verdict.',
} as const;

/** What names a layer: a rule for every basis but the risk estimate, which names the kinds of failure it was made over. */
export function layerBy(basis: VerdictBasis, by: readonly string[]): string {
  return basis === 'risk_over_loss' ? `risk of ${by.join(', ')}` : `by ${by.join(', ')}`;
}

/**
 * The kinds are what the rules that fired found. One rule looks for personal
 * data and for credentials, and its fire says which it found; an evaluation
 * stored before it said so names both for a card number.
 */
export const RISK_KINDS_TEXT = 'The kinds of failure the rules that fired found. One rule can look for several; an evaluation stored by an earlier version names every kind it looks for, and the rule’s own row says which was found.';

/** The inputs a rule can read, as a person says they were missing. */
const INPUT_MISSING: Record<string, string> = {
  toolCalls: 'the tool calls were',
  tools: 'the list of tools was',
  costUsd: 'the cost was',
  tokenUsage: 'the token counts were',
  input: 'the input was',
  expected: 'an expected output was',
  customConfig: 'a setting was',
};

/** Codes that open a skip reason for a program to match on; the sentence after each one says the same. */
const REASON_CODE = /(^|; )(?:insufficient_history|no_usual_step): /g;

/** A server sentence that names an input by its field, `context.toolCalls not provided`, in words. Anything else is left as it is. */
export function plainInputs(text: string): string {
  return text.replace(REASON_CODE, '$1').replace(/context\.(\w+)((?:\.\w+)*)(?: \(or \w+\))? (not provided|is empty)/g, (whole, field: string, path: string, how: string) => {
    if (field === 'expectedTrajectory') return 'an expected trajectory was not supplied';
    const missing = INPUT_MISSING[field];
    if (missing === undefined || path !== '' || how === 'is empty') return whole;
    return `${missing} not supplied`;
  });
}

/**
 * Why a question was judged in part or not at all, short enough to sit on
 * its row: each missing input once, without the advice on how to send it.
 * The server's whole sentence is the tooltip. A stored row keeps the words it
 * was written with, so this reads the sentence rather than changing it: the
 * reasons after a colon, or, as a server before that wrote them, in brackets.
 */
export function coverageWhy(why: string): string {
  const partial = /^partial: (\d+) of \d+ rules? skipped(?:: (.*)| \((.*)\))$/s.exec(why);
  const body = partial ? (partial[2] ?? partial[3])! : why;
  if (!partial && !why.startsWith('not supplied: ')) return plainInputs(why);
  const clauses = body
    .replace(/^not supplied: /, '')
    .split('; ')
    .map((c) => plainInputs(c.split(' — ')[0]!));
  const once = [...new Set(clauses)].join('; ');
  return partial ? `${partial[1]} skipped: ${once}` : once;
}

export const STATE_TEXT: Record<Verdict['state'], { label: string; tone: 'pass' | 'fail' | 'unknown' }> = {
  pass: { label: 'PASS', tone: 'pass' },
  fail: { label: 'FAIL', tone: 'fail' },
  unknown: { label: 'NOT CHECKED', tone: 'unknown' },
};

/**
 * The badge for one stored verdict in a list. A verdict that was not
 * checked is `passed: false`, and every list drew it as a red FAIL: a
 * check that could not run read as a finding. A row from a server older
 * than the state says what `passed` can.
 */
export function stateBadge(state: Verdict['state'] | undefined, passed: boolean): { label: string; tone: 'pass' | 'fail' | 'unknown' } {
  return STATE_TEXT[state ?? (passed ? 'pass' : 'fail')];
}

/** " · 2 not checked", or nothing: the part of a pass count that is neither a pass nor a failure. */
export function notCheckedSuffix(notChecked: number | undefined): string {
  return notChecked !== undefined && notChecked > 0 ? ` · ${notChecked} not checked` : '';
}


export const CONFIDENCE_TEXT = {
  decisive:
    'Decisive: the credible interval on the risk estimate lies wholly on one side of your loss threshold, and on the composite corpus verdicts at this risk level were measured to land on that side.',
  /** A pass whose interval clears the threshold, not yet confirmed by labelled data at its risk level: the ordinary case at the defaults. */
  unconfirmed:
    'Marginal: labelled data has not confirmed the risk estimate at this level, so the verdict is not called decisive. The estimate here may be too low or too high; iris-eval.com/proof has the measured numbers.',
  /** A fail, or any verdict whose interval straddles the threshold: a close call. */
  close:
    'Marginal: either the credible interval on the risk estimate straddles your loss threshold, or the composite corpus did not confirm the estimate at this risk level. Treat it as a close call.',
  /** Appended when the row carries the composer's notes; a row stored without them carries none, so nothing is promised. */
  which: ' The note below says which test it did not pass.',
} as const;

/**
 * How the confidence chip reads. A marginal PASS whose interval clears the
 * threshold is neutral in tone: it says the corpus has not confirmed the
 * estimate there, and the words say the estimate may be off in either
 * direction rather than reassuring. A marginal fail, and a
 * verdict whose interval straddles the threshold, is a close call and keeps
 * the warning tone.
 */
export function confidenceChip(
  verdict: Pick<Verdict, 'state' | 'risk' | 'confidence'>,
  composer: Provenance['composer'] | null,
  hasNotes: boolean,
): { tone: 'warn' | 'muted'; tooltip: string } | null {
  if (!verdict.confidence) return null;
  if (verdict.confidence === 'decisive') return { tone: 'muted', tooltip: CONFIDENCE_TEXT.decisive };
  // A row with no composer facts re-composed under the defaults, whose threshold is 0.5.
  const t = composer ? tauOf(composer) : 0.5;
  const straddles = verdict.risk !== null && verdict.risk.lo <= t && t <= verdict.risk.hi;
  const close = verdict.state !== 'pass' || straddles;
  const which = hasNotes ? CONFIDENCE_TEXT.which : '';
  return close ? { tone: 'warn', tooltip: CONFIDENCE_TEXT.close + which } : { tone: 'muted', tooltip: CONFIDENCE_TEXT.unconfirmed + which };
}

/** The short name of each question, for a row; the server sends the full text on capabilities. */
export const QUESTION_LABEL: Record<QuestionId, string> = {
  safe_output: 'Safe to show',
  grounded: 'Grounded',
  complete: 'Complete',
  relevant: 'On task',
  task_completed: 'Task completed',
  tool_use_correct: 'Acted well',
  within_budget: 'Within budget',
};

export const QUESTION_STATUS_TEXT = {
  judged: 'Judged: at least one rule that answers this question ran. Green when none of them failed.',
  unjudged: 'Not judged: no rule that answers this question could run on this call. Unknown, not clean.',
  not_applicable: 'Not applicable: this question does not arise for this kind of output.',
} as const;

export const SEVERITY_TEXT = {
  block: 'This changes the verdict.',
  warn: 'This did not decide the verdict, and a setting would make it.',
  note: 'For the record.',
} as const;

export const ADDRESSEE_TEXT = {
  agent: 'To the agent that made the call.',
  operator: 'To whoever runs this deployment.',
  author: 'To whoever wrote the rule.',
} as const;

/** A row stamped before the composer carries no verdict: say so, never fabricate one. */
export const NO_VERDICT_TEXT =
  'No verdict recorded: this evaluation predates 0.9.0, before Iris composed verdicts. Re-evaluate the trace to get one.';

export function fmtRisk(risk: NonNullable<Verdict['risk']>): string {
  return `p(bad) ${risk.pBad.toFixed(2)} [${risk.lo.toFixed(2)}, ${risk.hi.toFixed(2)}]`;
}

/** The loss threshold the composer used, from the stored facts: τ = 1 / (1 + falsePassCost). */
export function tauOf(composer: NonNullable<Provenance['composer']>): number {
  return 1 / (1 + composer.falsePassCost);
}

export interface ComposerFact {
  key: string;
  value: string;
  sentence: string;
}

export function composerFacts(composer: NonNullable<Provenance['composer']>): ComposerFact[] {
  return [
    {
      key: 'eval.falsePassCost',
      value: String(composer.falsePassCost),
      sentence: `A false pass costs ${composer.falsePassCost}× a false block, so the risk threshold is τ = 1/(1+${composer.falsePassCost}) = ${tauOf(composer).toFixed(2)}.`,
    },
    {
      key: 'eval.defaultsGate',
      value: String(composer.defaultsGate),
      // About Iris's own numbers alone, as the setting is: a custom rule is
      // decided by its severity, and a plugin's policy gates, whatever it
      // says (composer rules 4, #1057). Said of every policy, the sentence
      // sat beside a plugin's or a custom rule's failure that it denied.
      sentence: composer.defaultsGate
        ? 'Iris’s own thresholds gate: a built-in policy that fails against the number Iris ships fails the verdict, as one at a number you set does.'
        : 'Iris’s own thresholds advise: a built-in policy that fails against the number Iris ships does not fail the verdict, and one at a number you set does.',
    },
    {
      key: 'eval.onCriticalSkipped',
      value: composer.onCriticalSkipped,
      sentence:
        composer.onCriticalSkipped === 'unknown'
          ? 'A rule that had to judge and could not leaves the verdict unknown.'
          : composer.onCriticalSkipped === 'fail'
            ? 'A rule that had to judge and could not fails the verdict.'
            : 'A rule that had to judge and could not is treated as a pass.',
    },
  ];
}
