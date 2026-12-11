'use client';

import { useEffect } from 'react';
import { applyResolvedTheme, getSystemTheme, readStoredTheme, resolveTheme } from './theme';

/**
 * Keeps the page in the system theme while it is mounted, for a page without the theme switch
 * (the landing, UL-584). The stored choice is never written: on unmount, as when the visitor
 * goes on into the app, the stored theme comes back.
 */
export function useSystemTheme(): void {
  useEffect(() => {
    applyResolvedTheme(getSystemTheme());
    const media = window.matchMedia('(prefers-color-scheme: dark)');
    const handler = (event: MediaQueryListEvent) => {
      applyResolvedTheme(event.matches ? 'dark' : 'light');
    };
    media.addEventListener('change', handler);
    return () => {
      media.removeEventListener('change', handler);
      applyResolvedTheme(resolveTheme(readStoredTheme()));
    };
  }, []);
}
