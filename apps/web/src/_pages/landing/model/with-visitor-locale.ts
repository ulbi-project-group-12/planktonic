import { LOCALE_COOKIE, parseLocale, readCookie, setLocaleHref } from '@/shared/i18n';

/**
 * A link to the app host with the language this browser chose on the landing. Cookies do not
 * cross hosts, so the choice travels through the app's `/set-locale`. Without a choice the link
 * stays as it is: the app host reads its own cookies and the browser's language.
 */
export function withVisitorLocale(href: string): string {
  const locale = parseLocale(readCookie(LOCALE_COOKIE));
  if (locale === undefined) return href;
  const target = new URL(href);
  return new URL(setLocaleHref(locale, `${target.pathname}${target.search}`), target.origin).href;
}
