'use client';

import { useRouter } from 'next/navigation';
import { useLocale } from 'next-intl';
import { useCallback } from 'react';
import { forgetProfileLocale, type Locale, rememberProfileLocale } from '@/shared/i18n';

/**
 * Puts the signed-in user's saved language (UL-451) into effect: mirrors it into the cookies the
 * server reads first, and re-renders the page when it is shown in another language.
 * The access token lives only in the tab's memory, so this mirror is how the server learns the
 * profile's language. An account without a saved language drops the mirror: the visitor's own
 * choice applies.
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
      // Only a change of the cookies re-renders: of two callers for one save (the form and the
      // shell's sync), the second finds them written and does not refresh again.
      if (rememberProfileLocale(locale) && locale !== current) router.refresh();
    },
    [router, current],
  );
}
