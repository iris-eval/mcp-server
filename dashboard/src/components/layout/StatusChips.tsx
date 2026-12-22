/*
 * The header's chips. Each one is a fact the server stated on
 * its last answer, never a constant:
 *
 *   - StatusPill — from the health poll and the connection store (shellStatus);
 *   - JudgeChip  — whether the LLM judge is on (health) and, when it is off,
 *                  a button that opens the server's own steps to enable it
 *                  (capabilities) in a panel: six steps of about 2,000
 *                  characters are a procedure to read, not a hover;
 *   - DemoChip   — health.mode === 'demo'.
 *
 * Every chip is focusable and carries its sentence in a tooltip, so the
 * keyboard reader gets the same explanation as the pointer.
 */
import { useEffect, useState, type CSSProperties } from 'react';
import { Tooltip } from '../shared/Tooltip';
import { usePopover } from '../shared/usePopover';
import type { CapabilitiesSummary, HealthResponse } from '../../api/types';
import { STATUS_COPY, type ShellStatus, type StatusTone } from './shellStatus';

const TONE: Record<StatusTone, { fg: string; bg: string }> = {
  pass: { fg: 'var(--eval-pass)', bg: 'rgba(34, 197, 94, 0.12)' },
  muted: { fg: 'var(--eval-skipped)', bg: 'rgba(148, 163, 184, 0.16)' },
  warn: { fg: 'var(--eval-warn)', bg: 'rgba(245, 158, 11, 0.14)' },
  fail: { fg: 'var(--eval-fail)', bg: 'rgba(239, 68, 68, 0.14)' },
};

const chip: CSSProperties = {
  display: 'inline-flex',
  alignItems: 'center',
  gap: 'var(--space-1_5)',
  padding: '2px var(--space-2)',
  borderRadius: 'var(--radius-pill)',
  fontSize: 'var(--text-caption-xs)',
  fontFamily: 'var(--font-mono)',
  fontWeight: 600,
  whiteSpace: 'nowrap',
  cursor: 'default',
};

const dot: CSSProperties = {
  width: '6px',
  height: '6px',
  borderRadius: '50%',
};

const stepList: CSSProperties = {
  margin: 'var(--space-2) 0 0',
  paddingLeft: '1.25em',
  display: 'grid',
  gap: 'var(--space-2)',
};

/**
 * The chip as a button: the same look, and nothing a browser adds to a button.
 * No `font` shorthand: it would come after the chip's own font keys and reset them.
 */
const chipButton: CSSProperties = {
  ...chip,
  border: 'none',
  margin: 0,
  lineHeight: 'inherit',
  cursor: 'pointer',
};

const PANEL_WIDTH_PX = 380;
const PANEL_MAX_HEIGHT_PX = 440;
const EDGE_MARGIN_PX = 8;
const PANEL_GAP_PX = 8;

const panel: CSSProperties = {
  position: 'fixed',
  background: 'var(--bg-card)',
  color: 'var(--text-primary)',
  border: '1px solid var(--border-default)',
  borderRadius: 'var(--radius)',
  boxShadow: 'var(--shadow-lg)',
  padding: 'var(--space-3) var(--space-4)',
  fontSize: 'var(--text-body-sm)',
  lineHeight: 1.5,
  overflowY: 'auto',
  zIndex: 50,
  textAlign: 'left',
};

/**
 * Where the steps panel goes: under the chip, as wide as it can be up to
 * 380 px, inside the viewport by 8 px a side, and no taller than the room
 * below (it scrolls inside when the steps are longer).
 */
export function panelPlace(
  chipRect: { left: number; bottom: number },
  viewport: { width: number; height: number },
): { left: number; top: number; width: number; maxHeight: number } {
  const width = Math.min(PANEL_WIDTH_PX, viewport.width - 2 * EDGE_MARGIN_PX);
  const left = Math.max(EDGE_MARGIN_PX, Math.min(chipRect.left, viewport.width - EDGE_MARGIN_PX - width));
  const top = chipRect.bottom + PANEL_GAP_PX;
  const maxHeight = Math.max(120, Math.min(PANEL_MAX_HEIGHT_PX, viewport.height - top - EDGE_MARGIN_PX));
  return { left: Math.round(left), top: Math.round(top), width: Math.round(width), maxHeight: Math.round(maxHeight) };
}

export function StatusPill({ status }: { status: ShellStatus }) {
  const copy = STATUS_COPY[status];
  const tone = TONE[copy.tone];
  return (
    <Tooltip content={copy.sentence}>
      <span
        style={{ ...chip, color: tone.fg, background: tone.bg }}
        data-status={status}
        role="status"
        aria-label={`Connection: ${copy.label}. ${copy.sentence}`}
        tabIndex={0}
      >
        <span style={{ ...dot, background: tone.fg }} aria-hidden="true" />
        {copy.label}
      </span>
    </Tooltip>
  );
}

export function JudgeChip({
  health,
  capabilities,
}: {
  health: HealthResponse | null;
  capabilities: CapabilitiesSummary | null;
}) {
  const [open, setOpen] = useState(false);
  const [place, setPlace] = useState<ReturnType<typeof panelPlace> | null>(null);
  // Opening focuses the panel; Escape closes it and returns to the chip; a click or Tab elsewhere closes it.
  const { triggerRef, popoverRef } = usePopover<HTMLButtonElement, HTMLDivElement>(open, setOpen);

  // Placed from where the chip is; a resize moves the chip, so the panel closes rather than float away from it.
  useEffect(() => {
    if (!open) return;
    const close = () => setOpen(false);
    window.addEventListener('resize', close);
    return () => window.removeEventListener('resize', close);
  }, [open]);

  // Health is polled and wins on state; capabilities is read once and carries the steps.
  const judge = health?.judge ?? capabilities?.judge ?? null;
  if (!judge) return null;
  const provider = judge.provider ?? capabilities?.judge?.provider ?? null;
  const steps = capabilities?.judge?.howToEnable ?? [];
  const on = judge.enabled;

  if (on || steps.length === 0) {
    const sentence = on
      ? `The LLM judge is on${provider ? ` (${provider})` : ''}: semantic rules run through it when you evaluate. The key stays on the server.`
      : 'The LLM judge is off: semantic rules skip and say so.';
    return (
      <Tooltip content={sentence}>
        <span
          style={{ ...chip, color: (on ? TONE.pass : TONE.muted).fg, background: (on ? TONE.pass : TONE.muted).bg }}
          data-judge={on ? 'on' : 'off'}
          aria-label={on ? `LLM judge on${provider ? `, ${provider}` : ''}` : 'LLM judge off'}
          tabIndex={0}
        >
          {on ? `judge ${provider ?? 'on'}` : 'judge off'}
        </span>
      </Tooltip>
    );
  }

  const toggle = () => {
    if (!open) {
      const rect = triggerRef.current?.getBoundingClientRect();
      setPlace(
        panelPlace(
          { left: rect?.left ?? EDGE_MARGIN_PX, bottom: rect?.bottom ?? 0 },
          { width: document.documentElement.clientWidth || window.innerWidth, height: window.innerHeight },
        ),
      );
    }
    setOpen(!open);
  };

  return (
    <>
      <Tooltip content="The LLM judge is off: semantic rules skip and say so. Select it for the steps to turn it on." disabled={open}>
        <button
          ref={triggerRef}
          type="button"
          style={{ ...chipButton, color: TONE.muted.fg, background: TONE.muted.bg }}
          data-judge="off"
          aria-label="LLM judge off: show the steps to turn it on"
          aria-haspopup="dialog"
          aria-expanded={open}
          onClick={toggle}
        >
          judge off
        </button>
      </Tooltip>
      {open && place && (
        <div
          ref={popoverRef}
          role="dialog"
          aria-label="Turn on the LLM judge"
          data-judge-steps=""
          style={{ ...panel, left: place.left, top: place.top, width: place.width, maxHeight: place.maxHeight }}
        >
          <div>The LLM judge is off: semantic rules skip and say so. To turn it on:</div>
          <ol style={stepList}>
            {steps.map((step) => (
              <li key={step}>{step}</li>
            ))}
          </ol>
        </div>
      )}
    </>
  );
}

export function DemoChip() {
  return (
    <Tooltip content="This server runs on seeded demo data. Nothing here is your traffic, and new traces are not accepted.">
      <span
        style={{ ...chip, color: TONE.warn.fg, background: TONE.warn.bg, letterSpacing: '0.04em' }}
        data-demo="true"
        aria-label="Demo server: seeded data, not your traffic"
        tabIndex={0}
      >
        DEMO
      </span>
    </Tooltip>
  );
}
