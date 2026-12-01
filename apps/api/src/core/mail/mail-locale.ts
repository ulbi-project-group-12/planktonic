import type { Locale } from '@app/contracts';
import { requestLocale } from '../i18n/request-locale.js';

export type MailLocale = Locale;

/**
 * The language of a letter (UL-451): the recipient's saved language; for an account without one
 * (created before UL-451 and not signed in since) or an address with no account, the language of
 * the request that caused the letter. docs/i18n.md records the rule.
 */
export function letterLocale(
  saved: Locale | null | undefined,
  acceptLanguage: string | undefined,
): MailLocale {
  return saved ?? requestLocale(acceptLanguage);
}
