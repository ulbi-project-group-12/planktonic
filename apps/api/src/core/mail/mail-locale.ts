export const MAIL_LOCALES = ['en', 'ru'] as const;
export type MailLocale = (typeof MAIL_LOCALES)[number];

/**
 * The language of a letter from the request's Accept-Language: the first language we have, by
 * q-order, English otherwise. The same rule as the web app's resolveLocale; a profile language
 * (UL-451) will take precedence once it exists.
 */
export function mailLocaleFrom(acceptLanguage: string | undefined): MailLocale {
  if (!acceptLanguage) return 'en';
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
    const match = MAIL_LOCALES.find((locale) => locale === primary);
    if (match) return match;
  }
  return 'en';
}
