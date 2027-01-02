/**
 * The app's languages (UL-450). English is the default; Russian is complete: every UI string
 * exists in both. Logs, system errors and server messages stay English only.
 */
export const LOCALES = ['en', 'ru'] as const;

export type Locale = (typeof LOCALES)[number];

export const DEFAULT_LOCALE: Locale = 'en';

/** The cookie the language switcher writes; read on every request. */
export const LOCALE_COOKIE = 'locale';

/**
 * The signed-in user's saved language (UL-451), mirrored from the profile by the app
 * (`features/locale-switch`) so the server can render the first byte in it. It comes first in
 * `resolveLocale`; sign-out removes it. Not a secret: the same value the profile shows.
 */
export const PROFILE_LOCALE_COOKIE = 'profile_locale';

/** A year: the choice should outlive the session and still hold on the next visit. */
export const LOCALE_COOKIE_MAX_AGE = 60 * 60 * 24 * 365;

/**
 * One catalog file per namespace and locale: `messages/<locale>/<namespace>.json`. Each area
 * of the app owns its namespace, so parallel translation work never touches the same file.
 * The folder → namespace map is in docs/i18n.md.
 */
export const NAMESPACES = [
  'common',
  'layout',
  'ui',
  'errors',
  'landing',
  'auth',
  'legal',
  'account',
  'invite',
  'workspace',
  'project',
  'members',
  'channel',
  'chat',
  'task',
  'search',
  'admin',
  'ai',
] as const;

export type Namespace = (typeof NAMESPACES)[number];

/** Read by server components only; too long to send to the browser with every page. */
const SERVER_ONLY_NAMESPACES: ReadonlySet<string> = new Set<Namespace>(['legal']);

/** The messages the browser gets: a client component cannot read a server-only namespace. */
export function clientMessages<T extends object>(messages: T): Partial<T> {
  return Object.fromEntries(
    Object.entries(messages).filter(([namespace]) => !SERVER_ONLY_NAMESPACES.has(namespace)),
  ) as Partial<T>;
}

/** The `<html lang>` / BCP 47 tag and the og:locale for each locale. */
export const LOCALE_TAGS: Record<Locale, { lang: string; ogLocale: string }> = {
  en: { lang: 'en', ogLocale: 'en_US' },
  ru: { lang: 'ru', ogLocale: 'ru_RU' },
};

/**
 * A language's own name, written in that language and capitalised: `English` for `en`, the
 * Russian word for Russian for `ru`. The language switcher and the profile show each option
 * this way whatever the UI language is, so a reader always finds their own. It comes from the
 * runtime's CLDR data (Node and every supported browser ship it), so no dictionary holds a
 * second copy of it (UL-457: Cyrillic lives in messages/ru only).
 */
export function localeName(locale: Locale): string {
  const name = new Intl.DisplayNames([locale], { type: 'language' }).of(locale) ?? locale;
  return name.charAt(0).toLocaleUpperCase(locale) + name.slice(1);
}

export function isLocale(value: unknown): value is Locale {
  return typeof value === 'string' && (LOCALES as readonly string[]).includes(value);
}
