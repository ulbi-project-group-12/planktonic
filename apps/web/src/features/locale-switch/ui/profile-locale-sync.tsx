'use client';

import { useEffect } from 'react';
import type { Locale } from '@/shared/i18n';
import { useApplyProfileLocale } from '../model/use-apply-profile-locale';

/**
 * Rendered by the signed-in shell once the profile is loaded: the saved language (UL-451) wins
 * over the switcher's cookie and the browser. On a device that has not seen it yet (a new
 * browser, a language changed on another device) the page re-renders once in it.
 */
export function ProfileLocaleSync({ locale }: { locale: Locale | null }) {
  const apply = useApplyProfileLocale();
  useEffect(() => {
    apply(locale);
  }, [apply, locale]);
  return null;
}
