'use client';

import { useRouter } from 'next/navigation';
import { useLocale } from 'next-intl';
import { useCallback } from 'react';
import { forgetProfileLocale, type Locale, rememberProfileLocale } from '@/shared/i18n';

/**
 * The language this tab has asked the server to re-render in and is still waiting for. Shared by
 * every caller in the tab (the settings form and the shell's sync both apply one save), so one
 * change refreshes once. Cookies cannot carry this: another tab may already have written them.
 */
let refreshingTo: Locale | undefined;

/** Tests only: forget a refresh a previous test asked for. */
export function resetPendingLocaleRefresh(): void {
  refreshingTo = undefined;
}

/**
 * Puts the signed-in user's saved language (UL-451) into effect: mirrors it into the cookies the
 * server reads first, and re-renders the page when this tab shows another language. The access
 * token lives only in the tab's memory, so this mirror is how the server learns the profile's
 * language. An account without a saved language drops the mirror: the visitor's own choice
 * applies.
 */
export function useApplyProfileLocale(): (locale: Locale | null | undefined) => void {
  const router = useRouter();
  const current = useLocale();
  return useCallback(
    (locale) => {
      if (!locale) {
        forgetProfileLocale();
        return;
      }
      rememberProfileLocale(locale);
      // Decided by what this tab renders, not by the cookies: a tab still in English must switch
      // even when another tab has already written `ru` into them.
      if (locale === current) {
        refreshingTo = undefined;
        return;
      }
      if (refreshingTo === locale) return;
      refreshingTo = locale;
      router.refresh();
    },
    [router, current],
  );
}
