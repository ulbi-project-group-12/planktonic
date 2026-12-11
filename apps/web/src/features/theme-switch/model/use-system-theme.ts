'use client';

import { useLayoutEffect } from 'react';
import { applyResolvedTheme, getSystemTheme, readStoredTheme, resolveTheme } from './theme';

/**
 * Keeps the page in the system theme while it is mounted, for a page without the theme switch
 * (the landing, UL-584). The stored choice is never written: on unmount, as when the visitor
 * goes on into the app, the stored theme comes back.
 *
 * A layout effect, not a passive one: on a client-side navigation both the switch on mount and
 * the restore on unmount land in the commit, before the browser paints the new page.
 */
export function useSystemTheme(): void {
  useLayoutEffect(() => {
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
