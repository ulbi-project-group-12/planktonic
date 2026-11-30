import { cookies, headers } from 'next/headers';
import { getRequestConfig } from 'next-intl/server';
import { LOCALE_COOKIE } from './config';
import { formats } from './formats';
import { messages } from './messages';
import { resolveLocale } from './resolve-locale';

/**
 * next-intl's per-request config (wired in next.config.ts). The app has no locale in its URLs:
 * the language comes from the request, see `resolveLocale`. The profile setting arrives with
 * UL-451.
 */
export default getRequestConfig(async () => {
  const [cookieStore, headerList] = await Promise.all([cookies(), headers()]);
  const locale = resolveLocale({
    profile: undefined,
    cookie: cookieStore.get(LOCALE_COOKIE)?.value,
    acceptLanguage: headerList.get('accept-language'),
  });
  return { locale, messages: messages[locale], formats };
});
