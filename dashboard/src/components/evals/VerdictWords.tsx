/*
 * What went wrong and what to change: a failed verdict's summary and next
 * steps, as the server wrote them (Verdict.summary, Verdict.next). The
 * failure card shows them in place of the output preview, and the verdict
 * panel under its head. Names in backticks (a tool, a rule) render as code.
 */
import type { CSSProperties, ReactNode } from 'react';
import type { NextStep } from '../../api/types';

/** What each kind of next step is, in a word, for a screen reader and a tooltip. */
export const NEXT_KIND_TEXT: Record<NextStep['kind'], string> = {
  put_right: 'What the run left wrong, to correct',
  change_agent: 'What to change in the agent',
  other_runs: 'Where to look for it in other runs',
};

const styles = {
  words: { display: 'flex', flexDirection: 'column', gap: 'var(--space-1)', minWidth: 0 } as CSSProperties,
  summary: { margin: 0, fontWeight: 600, color: 'var(--text-primary)', overflowWrap: 'anywhere' } as CSSProperties,
  list: { margin: 0, paddingLeft: 'var(--space-4)', display: 'flex', flexDirection: 'column', gap: '2px', color: 'var(--text-secondary)' } as CSSProperties,
  item: { overflowWrap: 'anywhere' } as CSSProperties,
  code: { fontFamily: 'var(--font-mono)', fontSize: '0.95em' } as CSSProperties,
};

/** The text with each `name` set as code. */
export function withCode(text: string): ReactNode[] {
  return text.split(/(`[^`\n]+`)/).map((part, i) =>
    part.length > 2 && part.startsWith('`') && part.endsWith('`') ? (
      <code key={i} style={styles.code}>
        {part.slice(1, -1)}
      </code>
    ) : (
      part
    ),
  );
}

interface Props {
  summary: string;
  next?: NextStep[] | null;
  /** The failure card's row: the summary and the steps to take on this run; where to look in other runs is on the detail page. */
  compact?: boolean;
}

export function VerdictWords({ summary, next = null, compact = false }: Props) {
  const steps = (next ?? []).filter((s) => !compact || s.kind !== 'other_runs');
  return (
    <div style={styles.words} data-verdict-words="true">
      <p style={styles.summary} data-verdict-summary="true">
        {withCode(summary)}
      </p>
      {steps.length > 0 && (
        <ul style={styles.list} aria-label="What to do">
          {steps.map((s) => (
            <li key={s.kind} style={styles.item} data-next-kind={s.kind} title={NEXT_KIND_TEXT[s.kind]}>
              {withCode(s.text)}
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}
