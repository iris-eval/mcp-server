/*
 * Tooltip — accessible hover + focus tooltip primitive.
 *
 * Renders a child trigger and a positioned tooltip popup. Shows on hover
 * (after a configurable delay), on keyboard focus, or on long-press
 * (touch). Hides on blur, mouse leave, Escape, and any scroll or resize.
 *
 * Accessibility:
 *   - Trigger gets aria-describedby pointing at the tooltip while it shows
 *   - Tooltip uses role="tooltip", and is aria-hidden while it does not show
 *   - prefers-reduced-motion is respected (no fade animation)
 *   - Works for touch + keyboard, not just mouse
 *
 * Placement: the tooltip is drawn in a portal on document.body with fixed
 * positioning, placed from the trigger's box when it shows, so no ancestor
 * that clips its overflow cuts it off (the main pane scrolls; the collapsed
 * sidebar is a 64 px rail). On the side asked for (below by default) when it
 * fits there, else on the other side when it fits there, else on the side
 * with more room, never above the top of the viewport; moved sideways to stay
 * 8 px inside it. We
 * don't need a full positioning engine (popper/floating-ui) for short
 * explanations; the cost-of-a-dep tradeoff isn't worth it.
 *
 * The box is as wide as its text, up to 280 px. Placed inside its trigger's
 * wrapper with a maximum width but no width of its own, it took only the room
 * the trigger left it: beside a short label about 75 px, a word or two a line.
 */
import {
  cloneElement,
  isValidElement,
  useCallback,
  useEffect,
  useId,
  useRef,
  useState,
  type ReactElement,
  type ReactNode,
} from 'react';
import { createPortal } from 'react-dom';

const SHOW_DELAY_MS = 350;
const FONT_OFFSET_PX = 8;
const EDGE_MARGIN_PX = 8;

const styles = {
  wrapper: {
    position: 'relative',
    display: 'inline-flex',
  } as const,
  tooltip: {
    position: 'fixed',
    left: 0,
    top: 0,
    // Above the welcome tour (130), the shortcuts overlay (120) and every
    // dialog: a tooltip shown is the topmost thing on the page.
    zIndex: 200,
    pointerEvents: 'none',
    background: 'var(--bg-tertiary)',
    color: 'var(--text-primary)',
    border: '1px solid var(--border-color)',
    borderRadius: 'var(--border-radius-sm)',
    padding: 'var(--space-1) var(--space-2)',
    fontSize: 'var(--font-size-xs)',
    fontFamily: 'inherit',
    boxShadow: 'var(--shadow-md)',
    width: 'max-content',
    maxWidth: `min(280px, calc(100vw - ${2 * EDGE_MARGIN_PX}px))`,
    whiteSpace: 'normal',
    lineHeight: 1.5,
    opacity: 0,
    transition: 'opacity var(--transition-fast), transform var(--transition-fast)',
  } as const,
  tooltipVisible: {
    opacity: 1,
  } as const,
};

/**
 * Whether a tooltip `height` tall goes above its trigger: on the side asked
 * for when it fits there, else on the other side when it fits there, else on
 * the side with more room. `roomAbove` and `roomBelow` are what is left
 * between the trigger and each edge of the viewport, less the gap and margin.
 */
export function placeAbove(asked: 'top' | 'bottom', height: number, roomAbove: number, roomBelow: number): boolean {
  const fitsAbove = height <= roomAbove;
  const fitsBelow = height <= roomBelow;
  if (asked === 'top' ? fitsAbove : fitsBelow) return asked === 'top';
  if (asked === 'top' ? fitsBelow : fitsAbove) return asked !== 'top';
  return roomAbove > roomBelow;
}

/**
 * Where a tooltip `width` wide, centred on `center`, starts so it sits
 * inside the viewport with 8 px to spare: centred when it fits, against
 * the near edge when it does not.
 */
export function fitLeft(center: number, width: number, viewportWidth: number): number {
  const lo = EDGE_MARGIN_PX;
  const hi = viewportWidth - EDGE_MARGIN_PX;
  const start = center - width / 2;
  if (start < lo || width > hi - lo) return lo;
  if (start + width > hi) return Math.round(hi - width);
  return Math.round(start);
}

interface TooltipProps {
  /** Tooltip text (kept short; one-line metric explanations). */
  content: ReactNode;
  /** The trigger — typically a small inline element (badge, icon, label). */
  children: ReactElement;
  /** Override placement. Default = bottom (auto-flips to top near viewport edge). */
  placement?: 'bottom' | 'top';
  /** Show delay in ms (mouseover). Default 350. */
  delayMs?: number;
  /** Disable for cases where the parent renders a richer popover already. */
  disabled?: boolean;
}

function prefersReducedMotion(): boolean {
  if (typeof window === 'undefined' || !window.matchMedia) return false;
  return window.matchMedia('(prefers-reduced-motion: reduce)').matches;
}

export function Tooltip({
  content,
  children,
  placement = 'bottom',
  delayMs = SHOW_DELAY_MS,
  disabled = false,
}: TooltipProps) {
  const id = useId();
  const tooltipId = `tt-${id.replace(/[:]/g, '')}`;
  const [open, setOpen] = useState(false);
  const [place, setPlace] = useState({ left: 0, top: 0, above: placement === 'top' });
  const wrapperRef = useRef<HTMLSpanElement>(null);
  const tooltipRef = useRef<HTMLSpanElement>(null);
  const showTimer = useRef<number | null>(null);
  const reduced = prefersReducedMotion();

  const clearShow = useCallback(() => {
    if (showTimer.current) {
      window.clearTimeout(showTimer.current);
      showTimer.current = null;
    }
  }, []);

  const show = useCallback(() => {
    if (disabled) return;
    clearShow();
    showTimer.current = window.setTimeout(() => {
      // Placed from the trigger's box while the tooltip is still hidden (it
      // is laid out at opacity 0), and set in the same render that shows
      // it, so it appears in place rather than sliding there.
      const wrapper = wrapperRef.current;
      if (wrapper) {
        const rect = wrapper.getBoundingClientRect();
        const width = tooltipRef.current?.offsetWidth ?? 0;
        const height = tooltipRef.current?.offsetHeight ?? 0;
        const roomAbove = rect.top - FONT_OFFSET_PX - EDGE_MARGIN_PX;
        const roomBelow = window.innerHeight - rect.bottom - FONT_OFFSET_PX - EDGE_MARGIN_PX;
        const above = placeAbove(placement, height, roomAbove, roomBelow);
        const viewportWidth = document.documentElement.clientWidth || window.innerWidth;
        setPlace({
          left: fitLeft(rect.left + rect.width / 2, width, viewportWidth),
          // A box taller than either room runs past the bottom rather than the top,
          // so its first lines show.
          top: Math.max(EDGE_MARGIN_PX, above ? rect.top - FONT_OFFSET_PX - height : rect.bottom + FONT_OFFSET_PX),
          above,
        });
      }
      setOpen(true);
    }, reduced ? 0 : delayMs);
  }, [clearShow, delayMs, disabled, placement, reduced]);

  const hide = useCallback(() => {
    clearShow();
    setOpen(false);
  }, [clearShow]);

  useEffect(() => () => clearShow(), [clearShow]);

  // Escape dismisses; so does any scroll or resize, since the tooltip is
  // placed once, from where the trigger was when it showed.
  useEffect(() => {
    if (!open) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') hide();
    };
    window.addEventListener('keydown', onKey);
    window.addEventListener('scroll', hide, true);
    window.addEventListener('resize', hide);
    return () => {
      window.removeEventListener('keydown', onKey);
      window.removeEventListener('scroll', hide, true);
      window.removeEventListener('resize', hide);
    };
  }, [open, hide]);

  if (!isValidElement(children)) {
    return children as never;
  }

  // Inject aria-describedby + handlers onto the child.
  const childProps = (children as ReactElement<Record<string, unknown>>).props;
  const triggerProps: Record<string, unknown> = {
    'aria-describedby': open ? tooltipId : undefined,
    onMouseEnter: (...args: unknown[]) => {
      show();
      const fn = childProps.onMouseEnter as ((...a: unknown[]) => void) | undefined;
      fn?.(...args);
    },
    onMouseLeave: (...args: unknown[]) => {
      hide();
      const fn = childProps.onMouseLeave as ((...a: unknown[]) => void) | undefined;
      fn?.(...args);
    },
    onFocus: (...args: unknown[]) => {
      show();
      const fn = childProps.onFocus as ((...a: unknown[]) => void) | undefined;
      fn?.(...args);
    },
    onBlur: (...args: unknown[]) => {
      hide();
      const fn = childProps.onBlur as ((...a: unknown[]) => void) | undefined;
      fn?.(...args);
    },
  };

  const cloned = cloneElement(children as ReactElement, triggerProps);

  const rise = open ? 0 : place.above ? -4 : 4;
  const tooltipStyle = {
    ...styles.tooltip,
    ...(open ? styles.tooltipVisible : {}),
    left: `${place.left}px`,
    top: `${place.top}px`,
    transform: `translateY(${rise}px)`,
    ...(reduced ? { transition: 'none' } : {}),
  };

  return (
    <span ref={wrapperRef} style={styles.wrapper}>
      {cloned}
      {!disabled &&
        createPortal(
          <span
            ref={tooltipRef}
            id={tooltipId}
            role="tooltip"
            aria-hidden={open ? undefined : true}
            style={tooltipStyle}
          >
            {content}
          </span>,
          document.body,
        )}
    </span>
  );
}
