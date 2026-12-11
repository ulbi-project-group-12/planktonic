import { act, renderHook } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { THEME_STORAGE_KEY } from './theme';
import { useSystemTheme } from './use-system-theme';

type Listener = (event: MediaQueryListEvent) => void;

function stubSystemTheme(initiallyDark: boolean) {
  const listeners = new Set<Listener>();
  const state = { dark: initiallyDark };
  vi.stubGlobal(
    'matchMedia',
    vi.fn().mockImplementation((query: string) => ({
      get matches() {
        return state.dark;
      },
      media: query,
      addEventListener: (_: string, listener: Listener) => listeners.add(listener),
      removeEventListener: (_: string, listener: Listener) => listeners.delete(listener),
    })),
  );
  return {
    listeners,
    change(dark: boolean) {
      state.dark = dark;
      for (const listener of listeners) listener({ matches: dark } as MediaQueryListEvent);
    },
  };
}

describe('useSystemTheme', () => {
  const root = document.documentElement;

  beforeEach(() => {
    localStorage.clear();
    root.classList.remove('dark');
    root.style.colorScheme = '';
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('shows the system theme over a stored choice and leaves the choice stored', () => {
    stubSystemTheme(false);
    localStorage.setItem(THEME_STORAGE_KEY, 'dark');
    root.classList.add('dark');

    renderHook(() => {
      useSystemTheme();
    });

    expect(root.classList.contains('dark')).toBe(false);
    expect(root.style.colorScheme).toBe('light');
    expect(localStorage.getItem(THEME_STORAGE_KEY)).toBe('dark');
  });

  it('follows a change of the system theme while mounted', () => {
    const system = stubSystemTheme(false);

    renderHook(() => {
      useSystemTheme();
    });
    act(() => {
      system.change(true);
    });

    expect(root.classList.contains('dark')).toBe(true);
    expect(root.style.colorScheme).toBe('dark');
  });

  it('brings the stored theme back and stops listening on unmount', () => {
    const system = stubSystemTheme(false);
    localStorage.setItem(THEME_STORAGE_KEY, 'dark');

    const { unmount } = renderHook(() => {
      useSystemTheme();
    });
    unmount();

    expect(root.classList.contains('dark')).toBe(true);
    expect(root.style.colorScheme).toBe('dark');
    expect(system.listeners.size).toBe(0);
  });
});
