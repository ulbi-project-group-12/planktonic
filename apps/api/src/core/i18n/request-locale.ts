import { DEFAULT_LOCALE, type Locale, LOCALES } from '@app/contracts';

/**
 * The language of a request from its Accept-Language: the first language we have, by q-order,
 * English otherwise. The same rule as the web app's `localeFromAcceptLanguage`. The web sends its
 * interface language in this header (`shared/api/http-client.ts`), so for the web this is the
 * language the person is looking at, not the browser's default.
 */
export function requestLocale(acceptLanguage: string | undefined): Locale {
  if (!acceptLanguage) return DEFAULT_LOCALE;
  const ranges = acceptLanguage
    .slice(0, 512)
    .split(',')
    .map((part, index) => {
      const [tag = '', ...params] = part.trim().split(';');
      const q = params
        .map((param) => /^\s*q=([0-9.]+)\s*$/.exec(param)?.[1])
        .find((value) => value !== undefined);
      return { tag: tag.trim().toLowerCase(), q: q === undefined ? 1 : Number(q), index };
    })
    .filter((range) => range.tag && Number.isFinite(range.q) && range.q > 0)
    .sort((a, b) => b.q - a.q || a.index - b.index);
  for (const { tag } of ranges) {
    const primary = tag.split('-')[0];
    const match = LOCALES.find((locale) => locale === primary);
    if (match) return match;
  }
  return DEFAULT_LOCALE;
}

/** The web app's language-switcher cookie (`apps/web/src/shared/i18n/config.ts`, path `/`). */
const INTERFACE_LOCALE_COOKIE = 'locale';

/**
 * The language of a browser navigation, which (unlike the web's API calls) carries no interface
 * language in Accept-Language: the switcher's cookie when it names a language we have, the
 * browser's Accept-Language otherwise. The same order the web app resolves for a visitor.
 */
export function navigationLocale(
  cookieHeader: string | undefined,
  acceptLanguage: string | undefined,
): Locale {
  for (const part of (cookieHeader ?? '').split(';')) {
    const [name, value] = part.trim().split('=');
    if (name !== INTERFACE_LOCALE_COOKIE) continue;
    const match = LOCALES.find((locale) => locale === value?.trim());
    if (match) return match;
  }
  return requestLocale(acceptLanguage);
}
