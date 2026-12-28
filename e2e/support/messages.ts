import { readFileSync } from 'node:fs';

/**
 * Accessible names come from the web app's catalogs (apps/web/messages/<locale>), not from
 * literals in the tests: a copy edit in the catalog changes the test's expectation with it, and
 * no test hard-codes UI text in either language. The default browser is pinned to English in
 * playwright.config.ts, so ordinary tests use `t` (the English catalog); the `chromium-ru`
 * project's tests use `translator('ru')` (UL-467).
 */
export type Locale = 'en' | 'ru';

const catalogs = new Map<string, unknown>();

function lookup(locale: Locale, namespace: string, path: string[]): unknown {
  const id = `${locale}/${namespace}`;
  if (!catalogs.has(id)) {
    const file = new URL(`../../apps/web/messages/${id}.json`, import.meta.url);
    catalogs.set(id, JSON.parse(readFileSync(file, 'utf8')) as unknown);
  }
  let node = catalogs.get(id);
  for (const segment of path) {
    node =
      typeof node === 'object' && node !== null
        ? (node as Record<string, unknown>)[segment]
        : undefined;
  }
  return node;
}

export type Translate = (key: string, values?: Record<string, string>) => string;

/**
 * The text of `key` (`namespace.path.to.message`, as `useTranslations` sees it) in `locale`, with
 * simple `{name}` arguments and `{name, plural, =0 {…} one {# …} other {# …}}` filled in. Other ICU syntax
 * and rich-text tags are not supported: use a role or a regular expression for those.
 */
export function translator(locale: Locale): Translate {
  const plurals = new Intl.PluralRules(locale);
  return (key, values = {}) => {
    const [namespace, ...path] = key.split('.');
    const message = namespace === undefined ? undefined : lookup(locale, namespace, path);
    if (typeof message !== 'string') throw new Error(`No ${locale} message for ${key}`);
    return message
      .replace(
        /\{(\w+), plural,((?:\s*(?:=\d+|\w+) \{[^{}]*\})+)\s*\}/g,
        (match, name: string, forms: string) => {
          const value = values[name];
          if (value === undefined) return match;
          const texts = new Map(
            Array.from(forms.matchAll(/(=\d+|\w+) \{([^{}]*)\}/g), ([, form, text]) => [
              form,
              text,
            ]),
          );
          const text =
            texts.get(`=${value}`) ??
            texts.get(plurals.select(Number(value))) ??
            texts.get('other');
          return text?.replaceAll('#', value) ?? match;
        },
      )
      .replace(/\{(\w+)\}/g, (match, name: string) => values[name] ?? match);
  };
}

/** The English text of `key`; see `translator`. */
export const t: Translate = translator('en');

/**
 * A language's own name, as the language switcher and the profile's language field show it
 * (`localeName` in apps/web/src/shared/i18n/config.ts): `English`, `Русский` in every UI language.
 */
export function localeName(locale: Locale): string {
  const name = new Intl.DisplayNames([locale], { type: 'language' }).of(locale) ?? locale;
  return name.charAt(0).toLocaleUpperCase(locale) + name.slice(1);
}
