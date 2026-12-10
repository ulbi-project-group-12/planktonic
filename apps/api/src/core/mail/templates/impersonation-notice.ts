import type { MailLocale } from '../mail-locale.js';
import { impersonationNoticeEn } from '../messages/en/impersonation-notice.js';
import type { ImpersonationNoticeCopy } from '../messages/impersonation-notice.copy.js';
import { impersonationNoticeRu } from '../messages/ru/impersonation-notice.js';
import { escapeHtml, layout } from './html.js';

export interface ImpersonationNoticeLetter {
  state: 'started' | 'ended';
  productName: string;
  reason: string;
  ticketRef: string;
  /** Started: when it ends at the latest. Ended: when it ended. Formatted for the reader. */
  until: string;
}

const COPY = (product: string): Record<MailLocale, ImpersonationNoticeCopy> => ({
  en: impersonationNoticeEn(product),
  ru: impersonationNoticeRu(product),
});

/** The letter to a user that support signed in as them (UL-550, ADR-0007 §7.8). */
export function impersonationNoticeLetter(
  locale: MailLocale,
  { state, productName, reason, ticketRef, until }: ImpersonationNoticeLetter,
): { subject: string; text: string; html: string } {
  const copy = COPY(productName)[locale];
  if (state === 'ended') {
    const lines = [copy.endedIntro(until), `${copy.ticketLabel}: ${ticketRef}`];
    return {
      subject: copy.endedSubject,
      text: lines.join('\n'),
      html: layout({
        lang: locale,
        title: copy.endedSubject,
        paragraphs: lines.map(
          (line) =>
            `<p style="margin:0 0 16px;font-size:15px;line-height:22px">${escapeHtml(line)}</p>`,
        ),
        footer: escapeHtml(copy.endIt),
      }),
    };
  }
  const text = [
    copy.intro,
    '',
    `${copy.reasonLabel}: ${reason}`,
    `${copy.ticketLabel}: ${ticketRef}`,
    '',
    copy.until(until),
    copy.readOnly,
    copy.endIt,
  ].join('\n');
  const p = (value: string) =>
    `<p style="margin:0 0 16px;font-size:15px;line-height:22px">${escapeHtml(value)}</p>`;
  const html = layout({
    lang: locale,
    title: copy.subject,
    paragraphs: [
      p(copy.intro),
      p(`${copy.reasonLabel}: ${reason}`),
      p(`${copy.ticketLabel}: ${ticketRef}`),
      p(copy.until(until)),
      p(copy.readOnly),
    ],
    footer: escapeHtml(copy.endIt),
  });
  return { subject: copy.subject, text, html };
}
