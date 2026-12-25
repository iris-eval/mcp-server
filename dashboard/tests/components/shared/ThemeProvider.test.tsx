import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { ThemeProvider, useTheme } from '../../../src/components/layout/ThemeProvider';

function ProbeTheme() {
  const { theme } = useTheme();
  return <span data-testid="probe">{theme}</span>;
}

function ToggleProbe() {
  const { theme, toggleTheme } = useTheme();
  const nextLabel = theme === 'dark' ? 'light' : 'dark';
  return (
    <button type="button" onClick={toggleTheme} aria-label={`Switch to ${nextLabel} theme`}>
      toggle
    </button>
  );
}

/*
 * The system colour scheme each test runs under, stated by the test rather
 * than left to the DOM library: jsdom 31.1.0 added window.matchMedia, so a
 * test that states none gets whatever jsdom answers.
 */
function preferScheme(scheme: 'dark' | 'light') {
  vi.stubGlobal('matchMedia', (query: string) => ({
    matches: query === `(prefers-color-scheme: ${scheme})`,
    media: query,
    onchange: null,
    addEventListener: () => {},
    removeEventListener: () => {},
    addListener: () => {},
    removeListener: () => {},
    dispatchEvent: () => false,
  }));
}

describe('ThemeProvider', () => {
  beforeEach(() => {
    window.localStorage.removeItem('iris-theme');
    document.documentElement.removeAttribute('data-theme');
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('defaults to dark theme when no preference is stored and prefers-color-scheme is dark', () => {
    preferScheme('dark');
    render(
      <ThemeProvider>
        <ProbeTheme />
      </ThemeProvider>,
    );
    expect(screen.getByTestId('probe')).toHaveTextContent('dark');
    expect(document.documentElement.getAttribute('data-theme')).toBe('dark');
  });

  it('follows a light system preference when no preference is stored', () => {
    preferScheme('light');
    render(
      <ThemeProvider>
        <ProbeTheme />
      </ThemeProvider>,
    );
    expect(screen.getByTestId('probe')).toHaveTextContent('light');
    expect(document.documentElement.getAttribute('data-theme')).toBe('light');
  });

  it('defaults to dark where the browser has no matchMedia', () => {
    vi.stubGlobal('matchMedia', undefined);
    render(
      <ThemeProvider>
        <ProbeTheme />
      </ThemeProvider>,
    );
    expect(screen.getByTestId('probe')).toHaveTextContent('dark');
    expect(document.documentElement.getAttribute('data-theme')).toBe('dark');
  });

  it('reads the stored theme on mount', () => {
    preferScheme('dark');
    window.localStorage.setItem('iris-theme', 'light');
    render(
      <ThemeProvider>
        <ProbeTheme />
      </ThemeProvider>,
    );
    expect(screen.getByTestId('probe')).toHaveTextContent('light');
    expect(document.documentElement.getAttribute('data-theme')).toBe('light');
  });

  it('keeps a stored dark theme under a light system preference', () => {
    preferScheme('light');
    window.localStorage.setItem('iris-theme', 'dark');
    render(
      <ThemeProvider>
        <ProbeTheme />
      </ThemeProvider>,
    );
    expect(screen.getByTestId('probe')).toHaveTextContent('dark');
    expect(document.documentElement.getAttribute('data-theme')).toBe('dark');
  });

  it('toggles theme via toggleTheme and persists', async () => {
    preferScheme('dark');
    const user = userEvent.setup();
    render(
      <ThemeProvider>
        <ToggleProbe />
        <ProbeTheme />
      </ThemeProvider>,
    );
    expect(screen.getByTestId('probe')).toHaveTextContent('dark');
    await user.click(screen.getByRole('button', { name: 'Switch to light theme' }));
    expect(screen.getByTestId('probe')).toHaveTextContent('light');
    expect(window.localStorage.getItem('iris-theme')).toBe('light');
    expect(document.documentElement.getAttribute('data-theme')).toBe('light');
  });
});
