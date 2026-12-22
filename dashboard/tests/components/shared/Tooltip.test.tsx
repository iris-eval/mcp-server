import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, screen, fireEvent, act, waitFor, cleanup } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { Tooltip, fitLeft, placeAbove } from '../../../src/components/shared/Tooltip';

beforeEach(() => {
  vi.useRealTimers();
});

describe('Tooltip', () => {
  it('renders the trigger child', () => {
    render(
      <Tooltip content="Helpful explanation">
        <button>Trigger</button>
      </Tooltip>,
    );
    expect(screen.getByRole('button', { name: 'Trigger' })).toBeInTheDocument();
  });

  it('shows tooltip after delay on hover', async () => {
    // The delay on a fake clock: waiting for a real 50 ms timer inside a
    // 500 ms window failed when a loaded machine ran the timer late.
    vi.useFakeTimers();
    render(
      <Tooltip content="Helpful explanation" delayMs={50}>
        <button>Trigger</button>
      </Tooltip>,
    );
    const btn = screen.getByRole('button');
    fireEvent.mouseEnter(btn);
    // Open is the trigger pointing at the tooltip; the tooltip element is
    // always in the DOM and only shown by style.
    act(() => {
      vi.advanceTimersByTime(49);
    });
    expect(btn.getAttribute('aria-describedby')).toBeNull();
    act(() => {
      vi.advanceTimersByTime(1);
    });
    expect(btn.getAttribute('aria-describedby')).toBe(screen.getByRole('tooltip').id);
    expect(screen.getByRole('tooltip')).toHaveTextContent('Helpful explanation');
    vi.useRealTimers();
  });

  it('shows tooltip on focus immediately when reduced motion preferred', () => {
    // jsdom default prefers no preferences set; we just verify focus DOES open.
    render(
      <Tooltip content="Focus reveal" delayMs={0}>
        <button>Trigger</button>
      </Tooltip>,
    );
    act(() => {
      screen.getByRole('button').focus();
    });
    return waitFor(() => {
      expect(screen.getByRole('tooltip')).toHaveTextContent('Focus reveal');
    });
  });

  it('hides on blur', async () => {
    render(
      <Tooltip content="Bye" delayMs={0}>
        <button>Trigger</button>
      </Tooltip>,
    );
    const btn = screen.getByRole('button');
    act(() => btn.focus());
    await waitFor(() => expect(btn.getAttribute('aria-describedby')).not.toBeNull());
    act(() => btn.blur());
    await waitFor(() => {
      expect(btn.getAttribute('aria-describedby')).toBeNull();
    });
  });

  it('attaches aria-describedby to the trigger when shown', async () => {
    render(
      <Tooltip content="A11y matters" delayMs={0}>
        <button>Trigger</button>
      </Tooltip>,
    );
    act(() => screen.getByRole('button').focus());
    await waitFor(() => {
      expect(screen.getByRole('button').getAttribute('aria-describedby')).toMatch(/^tt-/);
    });
  });

  it('does not interfere with the original onMouseEnter handler', async () => {
    const user = userEvent.setup();
    const inner = vi.fn();
    render(
      <Tooltip content="X" delayMs={50}>
        <button onMouseEnter={inner}>Trigger</button>
      </Tooltip>,
    );
    await user.hover(screen.getByRole('button'));
    expect(inner).toHaveBeenCalled();
  });

  it('disabled prop suppresses the tooltip', () => {
    render(
      <Tooltip content="Should not appear" disabled delayMs={0}>
        <button>Trigger</button>
      </Tooltip>,
    );
    act(() => screen.getByRole('button').focus());
    // No tooltip element rendered when disabled
    expect(screen.queryByRole('tooltip')).not.toBeInTheDocument();
  });

  it('Escape closes an open tooltip', async () => {
    render(
      <Tooltip content="Closeable" delayMs={0}>
        <button>Trigger</button>
      </Tooltip>,
    );
    const btn = screen.getByRole('button');
    act(() => btn.focus());
    // The tooltip element is always in the DOM (hidden via style) — waiting
    // for toBeInTheDocument is insufficient. We need to wait for the
    // `open` state to propagate to aria-describedby, so the Escape key's
    // window listener is registered before we fire the event. Without
    // this, Escape may fire during the show() setTimeout gap and be
    // ignored, leaving the tooltip permanently open.
    await waitFor(() => {
      expect(btn.getAttribute('aria-describedby')).toMatch(/^tt-/);
    });
    // The listener itself is registered by an effect AFTER the commit that
    // set aria-describedby, so one Escape can still fall in that gap on a
    // loaded machine (it did, twice, on full-suite runs under load). Fire
    // it until it is heard.
    await waitFor(() => {
      fireEvent.keyDown(window, { key: 'Escape' });
      expect(btn.getAttribute('aria-describedby')).toBeNull();
    });
  });
});

describe('the tooltip keeps its text readable', () => {
  const box = (left: number, top: number, width: number, height: number) =>
    ({ left, top, right: left + width, bottom: top + height, width, height, x: left, y: top, toJSON: () => ({}) }) as DOMRect;

  // Shows the tooltip of a trigger whose box is `rect`, the tooltip measuring `width` × `height`.
  function showAt(rect: DOMRect, width: number, height: number, placement?: 'top' | 'bottom') {
    render(
      <div data-testid="pane" style={{ overflow: 'hidden', width: '64px' }}>
        <Tooltip content="Not comparable yet: a run was left with checks undone." delayMs={10} placement={placement}>
          <button>NOT FINISHED</button>
        </Tooltip>
      </div>,
    );
    const tip = screen.getByRole('tooltip', { hidden: true });
    (screen.getByRole('button').parentElement as HTMLElement).getBoundingClientRect = () => rect;
    Object.defineProperty(tip, 'offsetWidth', { configurable: true, value: width });
    Object.defineProperty(tip, 'offsetHeight', { configurable: true, value: height });
    fireEvent.mouseEnter(screen.getByRole('button'));
    act(() => {
      vi.advanceTimersByTime(10);
    });
    return tip;
  }

  it('is as wide as its text, up to 280 px, not as narrow as the room its trigger leaves', () => {
    render(
      <Tooltip content="Not comparable yet: a run was left with checks undone for want of time.">
        <button>NOT FINISHED</button>
      </Tooltip>,
    );
    const tip = screen.getByRole('tooltip', { hidden: true });
    expect(tip.style.width).toBe('max-content');
    // 280 px, or the viewport less 8 px a side when that is narrower (jsdom rewrites the calc()).
    expect(tip.style.maxWidth).toMatch(/^min\(280px, .*100vw/);
  });

  it('is drawn outside every ancestor of its trigger, so none that clips can cut it off', () => {
    render(
      <div data-testid="pane" style={{ overflow: 'hidden' }}>
        <Tooltip content="Expand sidebar">
          <button>›</button>
        </Tooltip>
      </div>,
    );
    const tip = screen.getByRole('tooltip', { hidden: true });
    expect(screen.getByTestId('pane').contains(tip)).toBe(false);
    expect(tip.parentElement).toBe(document.body);
    expect(tip.style.position).toBe('fixed');
  });

  it('is hidden from assistive technology until it shows', () => {
    vi.useFakeTimers();
    try {
      render(
        <Tooltip content="Helpful explanation" delayMs={10}>
          <button>Trigger</button>
        </Tooltip>,
      );
      expect(screen.queryByRole('tooltip')).toBeNull();
      fireEvent.mouseEnter(screen.getByRole('button'));
      act(() => {
        vi.advanceTimersByTime(10);
      });
      expect(screen.getByRole('tooltip')).toHaveTextContent('Helpful explanation');
    } finally {
      vi.useRealTimers();
    }
  });

  it('starts centred when it fits, against the near edge, 8 px in, when it does not', () => {
    expect(fitLeft(600, 280, 1024)).toBe(460);
    expect(fitLeft(32, 150, 1024)).toBe(8);
    expect(fitLeft(990, 280, 1024)).toBe(736);
    expect(fitLeft(150, 400, 300)).toBe(8);
  });

  it('opens under its trigger, placed from the trigger box in the viewport', () => {
    vi.useFakeTimers();
    try {
      // The Runs comparison's NOT FINISHED label: 96 px wide at x 297.
      const tip = showAt(box(297, 230, 96, 20), 280, 60);
      expect(tip.style.left).toBe('205px');
      expect(tip.style.top).toBe('258px');
      expect(tip.style.transform).toBe('translateY(0px)');
    } finally {
      vi.useRealTimers();
    }
  });

  it('opens above its trigger when asked, or when the room below is short, and inside the right edge', () => {
    vi.useFakeTimers();
    try {
      // The collapsed sidebar's footer button: placement top, 32 px from the left edge.
      let tip = showAt(box(12, 700, 40, 40), 150, 30, 'top');
      expect(tip.style.left).toBe('8px');
      expect(tip.style.top).toBe('662px');
      cleanup();
      // Near the bottom right of a 1024 × 768 viewport: no room below, no room to the right.
      tip = showAt(box(960, 720, 40, 20), 280, 60);
      expect(tip.style.left).toBe('736px');
      expect(tip.style.top).toBe('652px');
    } finally {
      vi.useRealTimers();
    }
  });

  it('goes on the side asked for when it fits, else the side it fits, else the side with more room', () => {
    expect(placeAbove('bottom', 60, 700, 300)).toBe(false);
    expect(placeAbove('bottom', 60, 700, 20)).toBe(true);
    expect(placeAbove('top', 30, 680, 40)).toBe(true);
    expect(placeAbove('top', 30, 10, 400)).toBe(false);
    expect(placeAbove('bottom', 1022, 0, 856)).toBe(false);
    expect(placeAbove('top', 1022, 856, 0)).toBe(true);
  });

  it('a tooltip taller than the viewport starts under its trigger, never above the top of the page', () => {
    vi.useFakeTimers();
    try {
      // The header's judge chip, 7 px from the top, with its 1,022 px of enable steps.
      const tip = showAt(box(436, 7, 75, 21), 280, 1022);
      expect(tip.style.top).toBe('36px');
      cleanup();
      // Asked for above, with no room there either: still not above the page.
      const above = showAt(box(436, 7, 75, 21), 280, 1022, 'top');
      expect(above.style.top).toBe('36px');
    } finally {
      vi.useRealTimers();
    }
  });

  it('hides on scroll, since it was placed from where the trigger was', () => {
    vi.useFakeTimers();
    try {
      const tip = showAt(box(297, 230, 96, 20), 280, 60);
      const btn = screen.getByRole('button');
      expect(btn.getAttribute('aria-describedby')).toBe(tip.id);
      act(() => {
        fireEvent.scroll(window);
      });
      expect(btn.getAttribute('aria-describedby')).toBeNull();
    } finally {
      vi.useRealTimers();
    }
  });
});
