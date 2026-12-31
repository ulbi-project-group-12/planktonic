import type { MailLocale } from '../mail-locale.js';
import type { AccountStatusCopy } from '../messages/account-status.copy.js';
import { accountStatusEn } from '../messages/en/account-status.js';
import { accountStatusRu } from '../messages/ru/account-status.js';
import { escapeHtml, layout } from './html.js';

const COPY: Record<MailLocale, (product: string) => AccountStatusCopy> = {
  en: accountStatusEn,
  ru: accountStatusRu,
};

function letter(lang: MailLocale, subject: string, lines: readonly string[], footer: string) {
  return {
    subject,
    text: [...lines, footer].join('\n\n'),
    html: layout({
      lang,
      title: subject,
      paragraphs: lines.map(
        (line) =>
          `<p style="margin:0 0 16px;font-size:15px;line-height:22px">${escapeHtml(line)}</p>`,
      ),
      footer: escapeHtml(footer),
    }),
  };
}

/** The letter to a user whose account an admin closed (UL-565), with the admin's own words. */
export function accountBlockedLetter(
  locale: MailLocale,
  { productName, reason }: { productName: string; reason: string },
): { subject: string; text: string; html: string } {
  const copy = COPY[locale](productName);
  return letter(
    locale,
    copy.blockedSubject,
    [copy.blockedIntro, `${copy.reasonLabel}: ${reason}`],
    copy.blockedHelp,
  );
}

/** The letter to a user whose account works again. The admin's reason stays in the journal. */
export function accountUnblockedLetter(
  locale: MailLocale,
  { productName }: { productName: string },
): { subject: string; text: string; html: string } {
  const copy = COPY[locale](productName);
  return letter(locale, copy.unblockedSubject, [copy.unblockedIntro], copy.unblockedHelp);
}
