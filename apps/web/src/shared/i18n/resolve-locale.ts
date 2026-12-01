import { DEFAULT_LOCALE, isLocale, type Locale } from './config';

/** An explicit value (a cookie, a query parameter); anything unknown is no choice at all. */
export function parseLocale(value: string | null | undefined): Locale | undefined {
  const normalized = value?.trim().toLowerCase();
  return isLocale(normalized) ? normalized : undefined;
}

/**
 * The first supported language in the visitor's order of preference: `en-US`, `en` and
 * `en-GB` all mean English, `ru-RU` Russian. Languages we do not have (de, uk, …) are
 * skipped, so `de, en;q=0.8` is English and `uk, ru;q=0.9` Russian.
 */
export function localeFromAcceptLanguage(header: string | null | undefined): Locale | undefined {
  if (!header) return undefined;
  const ranked = header
    .split(',')
    .map((part, index) => {
      const [tag = '', ...params] = part.trim().split(';');
      const qParam = params.map((param) => param.trim()).find((param) => param.startsWith('q='));
      const q = qParam === undefined ? 1 : Number(qParam.slice(2));
      return { language: tag.trim().toLowerCase().split('-')[0] ?? '', q, index };
    })
    .filter((entry) => entry.language !== '' && Number.isFinite(entry.q) && entry.q > 0)
    // Equal weights keep the header's own order.
    .sort((a, b) => b.q - a.q || a.index - b.index);
  return ranked.map((entry) => parseLocale(entry.language)).find(isLocale);
}

/**
 * The language of a request, decided on the server so the page never flashes the other one:
 * the signed-in user's saved language (UL-451, the `profile_locale` cookie) → the switcher's
 * cookie → the browser's `Accept-Language` → English.
 */
export function resolveLocale({
  profile,
  cookie,
  acceptLanguage,
}: {
  profile?: string | null;
  cookie?: string | null;
  acceptLanguage?: string | null;
}): Locale {
  return (
    parseLocale(profile) ??
    parseLocale(cookie) ??
    localeFromAcceptLanguage(acceptLanguage) ??
    DEFAULT_LOCALE
  );
}
