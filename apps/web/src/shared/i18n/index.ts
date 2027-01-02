// The light, client-safe API. The full catalogs are deliberately not exported here, so that
// importing a locale helper never pulls every message into a client bundle: the request config
// reads them from ./messages, tests from `@/shared/lib/testing`, Storybook directly. Only the
// small `errors` catalogs are, for global-error.
export {
  clientMessages,
  DEFAULT_LOCALE,
  isLocale,
  LOCALE_COOKIE,
  LOCALE_COOKIE_MAX_AGE,
  LOCALE_TAGS,
  LOCALES,
  localeName,
  NAMESPACES,
  PROFILE_LOCALE_COOKIE,
  type Locale,
  type Namespace,
} from './config';
export { errorMessages } from './error-messages';
export { adminSizeParts, fileSizeParts, formats } from './formats';
export {
  forgetProfileLocale,
  readCookie,
  rememberProfileLocale,
  rememberVisitorLocale,
} from './profile-locale';
export { localeFromAcceptLanguage, parseLocale, resolveLocale } from './resolve-locale';
export { safeReturnTo, SET_LOCALE_PATH, setLocaleHref } from './set-locale';
export {
  getBrowserTimeZone,
  observesDaylightSaving,
  TIMEZONE_OPTIONS,
  TIMEZONES,
  type TimeZoneOption,
} from './time-zones';
export { parseTimeZone, rememberBrowserTimeZone, TIME_ZONE_COOKIE } from './viewer-time-zone';
