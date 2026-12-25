/*
 * MakeRuleModal — the rule composer (B3).
 *
 * Opens from MomentDetailPage's "Make this a rule" CTA. Pre-fills the
 * rule shape from the source moment's failed-rule context, lets the user
 * edit (name / description / severity / pattern), runs a live preview
 * against historical traces, requires explicit confirmation before
 * deploying.
 *
 * The composer is intentionally narrow in scope: it covers the rule types
 * that map cleanly from observed-moment patterns (regex, keywords, length,
 * per-trace cost). Authoring json_schema rules is left to deploy_rule /
 * the dedicated editor surface.
 */
import { useEffect, useMemo, useRef, useState } from 'react';
import { Link } from 'react-router';
import type {
  CustomRuleType,
  DecisionMomentDetail,
  RulePreviewResult,
  RuleSeverity,
  DeployRuleRequest,
  StoppedBy,
} from '../../api/types';
import { api } from '../../api/client';
import { useFocusTrap } from '../shared/useFocusTrap';
import { SCORE_ONLY_SENTENCE, VETO_SENTENCE, whenRuleRuns } from '../shared/tooltipText';

const RULE_TYPE_OPTIONS: Array<{
  value: CustomRuleType;
  label: string;
  hint: string;
  configKey: string;
  defaultEvalType: 'completeness' | 'relevance' | 'safety' | 'cost' | 'custom';
}> = [
  { value: 'regex_no_match', label: 'Regex must NOT match', hint: 'Output fails if pattern appears (e.g., $\\d+ for prices, /API_KEY/ for credentials)', configKey: 'pattern', defaultEvalType: 'safety' },
  { value: 'regex_match', label: 'Regex must match', hint: 'Output fails if pattern is missing (e.g., signature footer, citation marker)', configKey: 'pattern', defaultEvalType: 'completeness' },
  { value: 'excludes_keywords', label: 'Output must NOT contain keywords', hint: 'Comma-separated list of forbidden words/phrases', configKey: 'keywords', defaultEvalType: 'safety' },
  { value: 'contains_keywords', label: 'Output must contain keywords', hint: 'Comma-separated list of required words/phrases', configKey: 'keywords', defaultEvalType: 'completeness' },
  { value: 'min_length', label: 'Output must be at least N chars', hint: 'Numeric character minimum', configKey: 'min_length', defaultEvalType: 'completeness' },
  { value: 'max_length', label: 'Output must be at most N chars', hint: 'Numeric character maximum', configKey: 'max_length', defaultEvalType: 'completeness' },
  // config key is the canonical one from src/eval/rules/config-keys.ts (max_cost).
  { value: 'cost_threshold', label: 'Trace cost must be at most $N', hint: 'USD ceiling per trace. Fails a trace that cost more; skips one with no cost.', configKey: 'max_cost', defaultEvalType: 'cost' },
];

/*
 * Severity is the field that changed meaning in v0.5.0: it used to be a
 * sort key, it is now a gate. The option label says which side of that
 * line each value sits on, and the hint below the select says what a
 * failure does to the verdict (tooltipText.ts).
 */
const SEVERITY_OPTIONS: Array<{ value: RuleSeverity; label: string }> = [
  { value: 'low', label: 'low — score only' },
  { value: 'medium', label: 'medium — score only' },
  { value: 'high', label: 'high — hard-fail (veto)' },
  { value: 'critical', label: 'critical — hard-fail (veto)' },
];

export function isHardFailSeverity(severity: RuleSeverity): boolean {
  return severity === 'high' || severity === 'critical';
}

/** What a failure does, in the words of the verdict and not of the API's fields. */
function severityEffect(severity: RuleSeverity): string {
  return isHardFailSeverity(severity) ? VETO_SENTENCE : SCORE_ONLY_SENTENCE;
}

const styles = {
  backdrop: {
    position: 'fixed',
    inset: 0,
    background: 'oklch(0% 0 0 / 0.65)',
    display: 'flex',
    alignItems: 'center',
    justifyContent: 'center',
    zIndex: 100,
    padding: 'var(--space-4)',
  } as const,
  modal: {
    background: 'var(--bg-secondary)',
    border: '1px solid var(--border-color)',
    borderRadius: 'var(--border-radius-lg)',
    width: 'min(100%, 720px)',
    maxHeight: '90vh',
    display: 'flex',
    flexDirection: 'column',
  } as const,
  header: {
    padding: 'var(--space-4) var(--space-5)',
    borderBottom: '1px solid var(--border-color)',
    display: 'flex',
    justifyContent: 'space-between',
    alignItems: 'center',
  } as const,
  title: {
    margin: 0,
    fontSize: 'var(--font-size-lg)',
    fontWeight: 700,
  } as const,
  body: {
    padding: 'var(--space-5)',
    overflow: 'auto',
    display: 'flex',
    flexDirection: 'column',
    gap: 'var(--space-4)',
  } as const,
  field: {
    display: 'flex',
    flexDirection: 'column',
    gap: 'var(--space-1)',
  } as const,
  label: {
    fontSize: 'var(--font-size-xs)',
    color: 'var(--text-muted)',
    fontFamily: 'var(--font-mono)',
    textTransform: 'uppercase',
    letterSpacing: '0.05em',
  } as const,
  hint: {
    fontSize: 'var(--font-size-xs)',
    color: 'var(--text-muted)',
  } as const,
  input: {
    background: 'var(--bg-tertiary)',
    color: 'var(--text-primary)',
    border: '1px solid var(--border-color)',
    borderRadius: 'var(--border-radius-sm)',
    padding: 'var(--space-2) var(--space-3)',
    fontSize: 'var(--font-size-sm)',
    fontFamily: 'inherit',
  } as const,
  monoInput: {
    fontFamily: 'var(--font-mono)',
  } as const,
  twoCol: {
    display: 'grid',
    gridTemplateColumns: '1fr 1fr',
    gap: 'var(--space-3)',
  } as const,
  textarea: {
    minHeight: '60px',
    resize: 'vertical',
  } as const,
  preview: {
    background: 'var(--bg-tertiary)',
    border: '1px solid var(--border-color)',
    borderRadius: 'var(--border-radius)',
    padding: 'var(--space-3)',
    display: 'flex',
    flexDirection: 'column',
    gap: 'var(--space-2)',
    fontSize: 'var(--font-size-sm)',
  } as const,
  previewStat: {
    display: 'flex',
    gap: 'var(--space-3)',
    fontFamily: 'var(--font-mono)',
  } as const,
  previewExample: {
    fontSize: 'var(--font-size-xs)',
    color: 'var(--text-muted)',
    fontFamily: 'var(--font-mono)',
    background: 'var(--bg-primary)',
    padding: 'var(--space-1) var(--space-2)',
    borderRadius: 'var(--border-radius-sm)',
    overflow: 'hidden',
    textOverflow: 'ellipsis',
    whiteSpace: 'nowrap',
  } as const,
  footer: {
    padding: 'var(--space-4) var(--space-5)',
    borderTop: '1px solid var(--border-color)',
    display: 'flex',
    justifyContent: 'space-between',
    alignItems: 'center',
    gap: 'var(--space-3)',
  } as const,
  footerLeft: {
    display: 'flex',
    gap: 'var(--space-2)',
  } as const,
  btn: {
    appearance: 'none',
    border: '1px solid var(--border-color)',
    background: 'var(--bg-tertiary)',
    color: 'var(--text-secondary)',
    borderRadius: 'var(--border-radius-sm)',
    padding: 'var(--space-2) var(--space-4)',
    cursor: 'pointer',
    fontSize: 'var(--font-size-sm)',
    fontFamily: 'inherit',
  } as const,
  btnPrimary: {
    background: 'var(--accent-primary)',
    color: 'var(--text-on-accent)',
    borderColor: 'var(--accent-primary)',
    fontWeight: 600,
  } as const,
  btnDisabled: {
    opacity: 0.5,
    cursor: 'not-allowed',
  } as const,
  errorMsg: {
    color: 'var(--accent-error)',
    fontSize: 'var(--font-size-xs)',
  } as const,
  confirmBox: {
    scrollMargin: 'var(--space-5)',
    background: 'oklch(28% 0.10 80 / 0.20)',
    border: '1px solid var(--accent-warning)',
    borderRadius: 'var(--border-radius)',
    padding: 'var(--space-3)',
    fontSize: 'var(--font-size-sm)',
    color: 'var(--text-primary)',
    display: 'flex',
    flexDirection: 'column',
    gap: 'var(--space-2)',
  } as const,
};

interface Props {
  moment: DecisionMomentDetail;
  onClose: () => void;
  onDeployed: () => void;
}

interface RuleFormState {
  name: string;
  description: string;
  severity: RuleSeverity;
  evalType: 'completeness' | 'relevance' | 'safety' | 'cost' | 'custom';
  ruleType: CustomRuleType;
  configValue: string;
}

/**
 * The threshold the run was held to when `rule` failed on it, from the
 * rule's own evidence; '' when the row carries none. The number the composer
 * starts from: one of its own would be stricter or looser than anything the
 * author has seen, and a fixed $0.05 failed about half the runs it was
 * previewed on.
 */
export function failedThreshold(moment: DecisionMomentDetail, rule: string, stat: string): string {
  for (const e of moment.evals) {
    const row = e.ruleResults.find((r) => r.ruleName === rule && !r.passed && !r.skipped);
    for (const item of row?.evidence ?? []) {
      if (item.type === 'count' && item.stat === stat && item.threshold !== undefined) return String(item.threshold);
    }
  }
  return '';
}

/** Which traces a preview counted: all of the window's, or the newest of them when the replay stopped at its cap. */
export function previewScope(preview: Pick<RulePreviewResult, 'tracesEvaluated' | 'tracesInWindow'>): string {
  const read = preview.tracesEvaluated.toLocaleString();
  return preview.tracesInWindow > preview.tracesEvaluated
    ? `the newest ${read} of ${preview.tracesInWindow.toLocaleString()} traces in the last 7 days`
    : `the ${read} ${preview.tracesEvaluated === 1 ? 'trace' : 'traces'} in the last 7 days`;
}

/** Why a check was not made on a trace, by the limit that stopped it (`stoppedBy` on a rule's result). */
const STOPPED_BECAUSE: Record<StoppedBy, string> = {
  pattern: 'the pattern ran out of its 100 ms matching time',
  breaker: 'the preview stopped running the pattern once it had run out of its matching time on 3 traces',
  host: 'the machine running Iris was too busy to run the pattern',
  start_waits: 'the machine running Iris was too busy to start the pattern',
  request_time: 'the time for the checks was spent',
  evaluation_time: 'the time for the checks was spent',
  schema_check: 'the time for the checks was spent',
  sandbox_error: "the pattern's match threw in the sandbox",
};

const traces = (n: number): string => `${n.toLocaleString()} ${n === 1 ? 'trace' : 'traces'}`;

/** Why the preview could not check the traces it did not, and, where the machine was too busy, what a deployed rule does then (a skip with its reason). */
function notCheckedWhy(preview: Pick<RulePreviewResult, 'notJudgedBy'>): string {
  const byWords = new Map<string, number>();
  for (const [limit, n] of Object.entries(preview.notJudgedBy) as Array<[StoppedBy, number]>) {
    byWords.set(STOPPED_BECAUSE[limit], (byWords.get(STOPPED_BECAUSE[limit]) ?? 0) + n);
  }
  const why = byWords.size === 1 ? [...byWords.keys()][0] : [...byWords].map(([words, n]) => `${n.toLocaleString()}: ${words}`).join('; ');
  const busy = (preview.notJudgedBy.host ?? 0) + (preview.notJudgedBy.start_waits ?? 0) > 0;
  return `(${why})${busy ? ', and a deployed rule that finds the machine this busy reports that evaluation not checked, with the reason' : ''}`;
}

/** The traces the preview could not check, and why, as one sentence; empty when it checked them all. */
export function notJudgedSentence(preview: Pick<RulePreviewResult, 'notJudged' | 'notJudgedBy'>): string {
  if (preview.notJudged === 0) return '';
  return `The preview could not check ${traces(preview.notJudged)} ${notCheckedWhy(preview)}.`;
}

/** Where the preview checked none and could not check some: what happened to the traces, in the same words on the count line and in the confirm step. */
export function noneCheckedWords(preview: Pick<RulePreviewResult, 'wouldSkip' | 'notJudged' | 'notJudgedBy' | 'tracesEvaluated'>): string {
  const skips = preview.wouldSkip > 0 ? `the rule would skip ${preview.wouldSkip.toLocaleString()} and ` : '';
  return `${skips}the preview could not check ${preview.notJudged === preview.tracesEvaluated ? 'any' : preview.notJudged.toLocaleString()} ${notCheckedWhy(preview)}`;
}

/** The traces the pattern ran out of its own matching time on, which the deployed rule would skip; empty when there were none. */
export function outOfTimeSentence(preview: Pick<RulePreviewResult, 'wouldSkipBy'>): string {
  const n = preview.wouldSkipBy.pattern ?? 0;
  if (n === 0) return '';
  return `The pattern ran out of the 100 ms one match may take on ${traces(n)}, so the deployed rule would skip ${n === 1 ? 'it' : 'them'}. Rewrite the pattern so that no two parts of it can match the same characters, and bound how often each may repeat (\\d{1,15}, not \\d+).`;
}

/** What the confirm step says the preview found: a count of failures only over the traces it checked. */
function PreviewFinding({ preview }: { preview: RulePreviewResult }) {
  const scope = previewScope(preview);
  if (preview.notJudged === 0) {
    return (
      <>
        Of {scope},<strong> {preview.wouldFail.toLocaleString()}</strong> would have failed it.
      </>
    );
  }
  const checked = preview.wouldFail + preview.wouldPass;
  return checked === 0 ? (
    <>
      Of {scope}, {noneCheckedWords(preview)}.
    </>
  ) : (
    <>
      Of {scope},<strong> {preview.wouldFail.toLocaleString()}</strong> of the {checked.toLocaleString()} the preview checked would have failed it. {notJudgedSentence(preview)}
    </>
  );
}

export function suggestInitialState(moment: DecisionMomentDetail): RuleFormState {
  // If a safety rule failed, suggest a regex_no_match rule (most common
  // safety extension). If a length rule failed, suggest the matching length
  // rule. If the cost rule failed, suggest a per-trace cost cap. Else fall
  // back to regex_no_match in safety.
  const failed = moment.ruleSnapshot.failed;
  if (failed.includes('no_pii') || failed.includes('no_blocklist_words') || failed.includes('no_injection_patterns') || failed.includes('no_stub_output')) {
    return {
      name: `my_${failed[0]}_extension`,
      description: `Custom extension building on ${failed[0]}.`,
      severity: 'high',
      evalType: 'safety',
      ruleType: 'regex_no_match',
      configValue: '',
    };
  }
  if (failed.includes('min_output_length')) {
    return {
      name: 'my_min_length',
      description: 'Minimum output length.',
      severity: 'medium',
      evalType: 'completeness',
      ruleType: 'min_length',
      configValue: failedThreshold(moment, 'min_output_length', 'length'),
    };
  }
  if (failed.includes('cost_under_threshold')) {
    // This used to pre-fill `max_length` with 0.05 — "output must be at most
    // 0.05 characters" under a name and description that said cost cap. The
    // check type has to be the cost one. Severity stays score-only: a budget
    // overrun becomes a hard gate only when the author chooses high/critical.
    return {
      name: 'my_cost_cap',
      description: 'Per-trace cost cap.',
      severity: 'medium',
      evalType: 'cost',
      ruleType: 'cost_threshold',
      configValue: failedThreshold(moment, 'cost_under_threshold', 'cost'),
    };
  }
  return {
    name: 'my_custom_rule',
    description: 'Pattern observed in this Decision Moment.',
    severity: 'medium',
    evalType: 'safety',
    ruleType: 'regex_no_match',
    configValue: '',
  };
}

export function buildDefinition(form: RuleFormState): DeployRuleRequest['definition'] | null {
  const meta = RULE_TYPE_OPTIONS.find((o) => o.value === form.ruleType);
  if (!meta) return null;

  let configValue: unknown = form.configValue;
  if (form.ruleType === 'min_length' || form.ruleType === 'max_length') {
    const n = Number(form.configValue);
    if (!Number.isFinite(n) || n <= 0) return null;
    configValue = n;
  } else if (form.ruleType === 'cost_threshold') {
    // 0 is a legitimate ceiling ("must be free"); negative is not.
    const n = Number(form.configValue);
    if (form.configValue.trim() === '' || !Number.isFinite(n) || n < 0) return null;
    configValue = n;
  } else if (form.ruleType === 'contains_keywords' || form.ruleType === 'excludes_keywords') {
    const list = form.configValue
      .split(',')
      .map((s) => s.trim())
      .filter(Boolean);
    if (list.length === 0) return null;
    configValue = list;
  } else {
    if (!form.configValue.trim()) return null;
  }

  return {
    name: form.name,
    type: form.ruleType,
    config: { [meta.configKey]: configValue },
  };
}

export function MakeRuleModal({ moment, onClose, onDeployed }: Props) {
  const [form, setForm] = useState<RuleFormState>(() => suggestInitialState(moment));
  const [preview, setPreview] = useState<RulePreviewResult | null>(null);
  const [previewLoading, setPreviewLoading] = useState(false);
  const [deployLoading, setDeployLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [confirming, setConfirming] = useState(false);

  // ESC dismisses the modal
  useEffect(() => {
    const handler = (e: KeyboardEvent) => {
      if (e.key === 'Escape') onClose();
    };
    window.addEventListener('keydown', handler);
    return () => window.removeEventListener('keydown', handler);
  }, [onClose]);

  const definition = useMemo(() => buildDefinition(form), [form]);
  const canPreview = definition !== null && /^[a-z0-9._-]+$/i.test(form.name);

  const meta = RULE_TYPE_OPTIONS.find((o) => o.value === form.ruleType)!;

  // What the rule checks changed, so a count made for the old check and a confirmation resting on it no longer stand.
  const check = JSON.stringify([form.ruleType, form.configValue]);
  const checkNow = useRef(check);
  useEffect(() => {
    checkNow.current = check;
    setPreview(null);
    setConfirming(false);
  }, [check]);

  // The box opens at the end of a scrolling form, below its fold on a laptop screen, while focus stayed on a button that had gone.
  const confirmRef = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (!confirming) return;
    confirmRef.current?.focus({ preventScroll: true });
    confirmRef.current?.scrollIntoView?.({ block: 'nearest' });
  }, [confirming]);

  const onPreview = async () => {
    if (!definition) return;
    const asked = check;
    setError(null);
    setConfirming(false);
    setPreviewLoading(true);
    setPreview(null);
    try {
      const result = await api.previewCustomRule({
        definition,
        evalType: form.evalType,
        windowDays: 7,
        maxTraces: 1000,
      });
      // An answer about a check that has since been edited is not an answer about this one.
      if (checkNow.current === asked) setPreview(result);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Preview failed');
    } finally {
      setPreviewLoading(false);
    }
  };

  const onDeploy = async () => {
    if (!definition) return;
    setError(null);
    setDeployLoading(true);
    try {
      await api.deployCustomRule({
        name: form.name,
        description: form.description,
        evalType: form.evalType,
        severity: form.severity,
        definition,
        sourceMomentId: moment.id,
      });
      onDeployed();
      onClose();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Deploy failed');
      setConfirming(false);
    } finally {
      setDeployLoading(false);
    }
  };

  const trapRef = useFocusTrap<HTMLDivElement>(true);

  return (
    <div
      ref={trapRef}
      style={styles.backdrop}
      onClick={(e) => {
        if (e.target === e.currentTarget) onClose();
      }}
      role="dialog"
      aria-modal="true"
      aria-labelledby="make-rule-title"
    >
      <div style={styles.modal}>
        <div style={styles.header}>
          <h2 id="make-rule-title" style={styles.title}>
            Make this a rule
          </h2>
          <button type="button" onClick={onClose} style={styles.btn} aria-label="Close">
            ×
          </button>
        </div>

        <div style={styles.body}>
          <div style={styles.hint}>
            The form starts from what failed on this run, and the audit log records this moment as
            the rule's source. Once deployed, it runs {whenRuleRuns(form.evalType)}
          </div>

          <div style={styles.twoCol}>
            <div style={styles.field}>
              <label style={styles.label} htmlFor="rule-name">Name</label>
              <input
                id="rule-name"
                style={{ ...styles.input, ...styles.monoInput }}
                value={form.name}
                onChange={(e) => setForm({ ...form, name: e.target.value })}
                placeholder="my_custom_rule"
                pattern="^[a-z0-9._-]+$"
              />
              <span style={styles.hint}>Letters, digits, dot, dash, underscore.</span>
            </div>
            <div style={styles.field}>
              <label style={styles.label} htmlFor="rule-severity">Severity — what a failure does</label>
              <select
                id="rule-severity"
                style={styles.input}
                value={form.severity}
                onChange={(e) => setForm({ ...form, severity: e.target.value as RuleSeverity })}
                aria-describedby="rule-severity-hint"
                title={severityEffect(form.severity)}
              >
                {SEVERITY_OPTIONS.map((s) => (
                  <option key={s.value} value={s.value} title={severityEffect(s.value)}>{s.label}</option>
                ))}
              </select>
              <span
                id="rule-severity-hint"
                style={{
                  ...styles.hint,
                  ...(isHardFailSeverity(form.severity) ? { color: 'var(--accent-error)' } : {}),
                }}
              >
                {severityEffect(form.severity)}
              </span>
            </div>
          </div>

          <div style={styles.field}>
            <label style={styles.label} htmlFor="rule-desc">Description</label>
            <textarea
              id="rule-desc"
              style={{ ...styles.input, ...styles.textarea }}
              value={form.description}
              onChange={(e) => setForm({ ...form, description: e.target.value })}
              placeholder="What this rule checks for and why it matters"
            />
          </div>

          <div style={styles.twoCol}>
            <div style={styles.field}>
              <label style={styles.label} htmlFor="rule-eval-type">Eval category</label>
              <select
                id="rule-eval-type"
                style={styles.input}
                value={form.evalType}
                onChange={(e) => setForm({ ...form, evalType: e.target.value as RuleFormState['evalType'] })}
              >
                <option value="safety">safety</option>
                <option value="completeness">completeness</option>
                <option value="relevance">relevance</option>
                <option value="cost">cost</option>
                <option value="custom">custom</option>
              </select>
            </div>
            <div style={styles.field}>
              <label style={styles.label} htmlFor="rule-type">Check type</label>
              <select
                id="rule-type"
                style={styles.input}
                value={form.ruleType}
                onChange={(e) => {
                  const next = e.target.value as CustomRuleType;
                  const opt = RULE_TYPE_OPTIONS.find((o) => o.value === next);
                  setForm({
                    ...form,
                    ruleType: next,
                    evalType: opt?.defaultEvalType ?? form.evalType,
                  });
                }}
              >
                {RULE_TYPE_OPTIONS.map((o) => (
                  <option key={o.value} value={o.value}>{o.label}</option>
                ))}
              </select>
            </div>
          </div>

          <div style={styles.field}>
            <label style={styles.label} htmlFor="rule-config">{meta.configKey}</label>
            <input
              id="rule-config"
              style={{ ...styles.input, ...styles.monoInput }}
              value={form.configValue}
              onChange={(e) => setForm({ ...form, configValue: e.target.value })}
              placeholder={
                form.ruleType === 'regex_no_match' || form.ruleType === 'regex_match'
                  ? 'e.g. \\$\\d+ or (?i)password'
                  : form.ruleType === 'min_length' || form.ruleType === 'max_length'
                    ? 'e.g. 200'
                    : form.ruleType === 'cost_threshold'
                      ? 'USD, e.g. what a normal run of this agent costs'
                      : 'e.g. apology, sorry, regret'
              }
            />
            <span style={styles.hint}>{meta.hint}</span>
          </div>

          {preview && (
            <div style={styles.preview}>
              <div style={styles.previewStat}>
                {/* The scope leads the line: at its end it read as one more count. */}
                <span style={{ color: 'var(--text-muted)' }}>Of {previewScope(preview)}:</span>
                {/* Where the preview checked none, the line says what happened, as the confirm step does: no count of failures to read as "none would fail". */}
                {preview.notJudged > 0 && preview.wouldFail + preview.wouldPass === 0 ? (
                  <span>{noneCheckedWords(preview)}</span>
                ) : (
                  <>
                    {/* Each count says who stops: the rule would skip, the preview could not check. A count of failures is over the traces checked. */}
                    <span>
                      <strong>{preview.wouldFail}</strong> {preview.notJudged === 0 ? 'would fail' : `of the ${preview.wouldFail + preview.wouldPass} checked would fail`}
                    </span>
                    <span><strong>{preview.wouldPass}</strong> would pass</span>
                    {/* The preview's count before the rule's on every screen, each its own piece; a count of none is grey. */}
                    <span style={preview.notJudged === 0 ? { color: 'var(--text-muted)' } : undefined}>
                      {preview.notJudged === 0 ? 0 : <strong>{preview.notJudged}</strong>} the preview could not check
                    </span>
                    <span style={preview.wouldSkip === 0 ? { color: 'var(--text-muted)' } : undefined}>{preview.wouldSkip} the rule would skip</span>
                  </>
                )}
              </div>
              {outOfTimeSentence(preview) && <div>{outOfTimeSentence(preview)}</div>}
              {/* Where it checked none, the line above already says this. */}
              {notJudgedSentence(preview) && preview.wouldFail + preview.wouldPass > 0 && <div>{notJudgedSentence(preview)}</div>}
              {preview.examples.length > 0 && (
                <div>
                  <span style={styles.label}>Sample failures</span>
                  {preview.examples.map((ex) => (
                    <div key={ex.traceId} style={styles.previewExample} title={ex.outputPreview}>
                      [{ex.agentName}] {ex.outputPreview}
                    </div>
                  ))}
                </div>
              )}
            </div>
          )}

          {error && <div style={styles.errorMsg}>{error}</div>}

          {confirming && preview && (
            <div ref={confirmRef} tabIndex={-1} style={styles.confirmBox} role="group" aria-labelledby="confirm-deploy-title">
              <strong id="confirm-deploy-title">Confirm deploy</strong>
              <span>
                <code>{form.name}</code> will run {whenRuleRuns(form.evalType)} <PreviewFinding preview={preview} />
                {isHardFailSeverity(form.severity) && (
                  <>
                    {' '}
                    <strong>Severity {form.severity}:</strong> {VETO_SENTENCE}
                  </>
                )}{' '}
                The deploy is recorded in the{' '}
                <Link to="/audit" style={{ textDecoration: 'underline' }}>audit log</Link>.
              </span>
            </div>
          )}
        </div>

        <div style={styles.footer}>
          <div style={styles.footerLeft}>
            <button
              type="button"
              onClick={onPreview}
              disabled={!canPreview || previewLoading}
              style={{
                ...styles.btn,
                ...(!canPreview || previewLoading ? styles.btnDisabled : {}),
              }}
            >
              {previewLoading ? 'Previewing…' : 'Preview against last 7 days'}
            </button>
          </div>
          <div style={styles.footerLeft}>
            <button type="button" onClick={onClose} style={styles.btn}>
              Cancel
            </button>
            {confirming ? (
              <button
                type="button"
                onClick={onDeploy}
                disabled={deployLoading}
                style={{ ...styles.btn, ...styles.btnPrimary, ...(deployLoading ? styles.btnDisabled : {}) }}
              >
                {deployLoading ? 'Deploying…' : 'Confirm & deploy'}
              </button>
            ) : (
              <button
                type="button"
                onClick={() => setConfirming(true)}
                disabled={!canPreview || !preview}
                style={{ ...styles.btn, ...styles.btnPrimary, ...(!canPreview || !preview ? styles.btnDisabled : {}) }}
              >
                Deploy rule
              </button>
            )}
          </div>
        </div>
      </div>
    </div>
  );
}
