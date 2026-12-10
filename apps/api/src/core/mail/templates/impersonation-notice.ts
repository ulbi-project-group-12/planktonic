import type { MailLocale } from '../mail-locale.js';
import { escapeHtml, layout } from './html.js';

export interface ImpersonationNoticeLetter {
  state: 'started' | 'ended';
  productName: string;
  reason: string;
  ticketRef: string;
  /** Started: when it ends at the latest. Ended: when it ended. Formatted for the reader. */
  until: string;
}

interface Copy {
  endedSubject: string;
  endedIntro: (at: string) => string;
  subject: string;
  intro: string;
  reasonLabel: string;
  ticketLabel: string;
  until: (until: string) => string;
  readOnly: string;
  endIt: string;
}

const COPY = (product: string): Record<MailLocale, Copy> => ({
  en: {
    endedSubject: `${product} support signed out of your account`,
    endedIntro: (at) => `The support sign-in to your account ended at ${at}.`,
    subject: `${product} support signed in to your account`,
    intro: `A ${product} support administrator signed in to your account to answer a support request.`,
    reasonLabel: 'Reason',
    ticketLabel: 'Ticket',
    until: (until) => `The sign-in ends by ${until}.`,
    readOnly:
      'It is read-only: support sees what you see in public channels, nothing in private channels or direct messages, and cannot write, change or delete anything.',
    endIt: 'You can end it at any time under Settings → Sessions.',
  },
  ru: {
    endedSubject: `Поддержка ${product} вышла из вашего аккаунта`,
    endedIntro: (at) => `Вход поддержки в ваш аккаунт завершён в ${at}.`,
    subject: `Поддержка ${product} вошла в ваш аккаунт`,
    intro: `Администратор поддержки ${product} вошёл в ваш аккаунт, чтобы разобрать обращение.`,
    reasonLabel: 'Причина',
    ticketLabel: 'Обращение',
    until: (until) => `Вход закончится не позже ${until}.`,
    readOnly:
      'Только чтение: поддержка видит то же, что и вы, в открытых каналах, ничего в закрытых каналах и личных сообщениях, и не может ничего писать, менять или удалять.',
    endIt: 'Завершить вход можно в любой момент: Настройки → Сеансы.',
  },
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
