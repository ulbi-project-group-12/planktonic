/**
 * The site's languages (UL-449). Today only the landing is bilingual; the app stays Russian.
 *
 * The choice, made on the server so the page never flashes the other language:
 * the visitor's explicit choice (the switcher, kept in a cookie) → the browser's
 * `Accept-Language` → Russian.
 */
export const LOCALES = ['ru', 'en'] as const;

export type Locale = (typeof LOCALES)[number];

export const DEFAULT_LOCALE: Locale = 'ru';

/** The cookie the language switcher writes; read on every visit. */
export const LOCALE_COOKIE = 'locale';

/** A year: the choice should outlive the session and still hold on the next visit. */
export const LOCALE_COOKIE_MAX_AGE = 60 * 60 * 24 * 365;

/** The query parameter the switcher's links carry (`/?lang=en`), so they work without JS. */
export const LOCALE_QUERY = 'lang';

export function isLocale(value: unknown): value is Locale {
  return typeof value === 'string' && (LOCALES as readonly string[]).includes(value);
}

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

export function resolveLocale({
  cookie,
  acceptLanguage,
}: {
  cookie?: string | null;
  acceptLanguage?: string | null;
}): Locale {
  return parseLocale(cookie) ?? localeFromAcceptLanguage(acceptLanguage) ?? DEFAULT_LOCALE;
}
