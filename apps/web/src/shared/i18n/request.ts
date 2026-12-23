import { cookies, headers } from 'next/headers';
import { getRequestConfig } from 'next-intl/server';
import { LOCALE_COOKIE, PROFILE_LOCALE_COOKIE } from './config';
import { formats } from './formats';
import { messages } from './messages';
import { resolveLocale } from './resolve-locale';
import { FALLBACK_TIME_ZONE, parseTimeZone, TIME_ZONE_COOKIE } from './viewer-time-zone';

/**
 * next-intl's per-request config (wired in next.config.ts). The app has no locale in its URLs:
 * the language comes from the request, see `resolveLocale`. The signed-in user's saved language
 * reaches the server as the `profile_locale` cookie (UL-451): the access token lives only in the
 * tab's memory, so the server cannot ask the api. The time zone is the device's, from the
 * `time_zone` cookie (UL-871): without `timeZone` next-intl would use the server's own.
 */
export default getRequestConfig(async () => {
  const [cookieStore, headerList] = await Promise.all([cookies(), headers()]);
  const locale = resolveLocale({
    profile: cookieStore.get(PROFILE_LOCALE_COOKIE)?.value,
    cookie: cookieStore.get(LOCALE_COOKIE)?.value,
    acceptLanguage: headerList.get('accept-language'),
  });
  const timeZone = parseTimeZone(cookieStore.get(TIME_ZONE_COOKIE)?.value) ?? FALLBACK_TIME_ZONE;
  return { locale, messages: messages[locale], formats, timeZone };
});
