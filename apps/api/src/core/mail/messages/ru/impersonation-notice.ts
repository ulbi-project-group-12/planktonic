import type { ImpersonationNoticeCopy } from '../impersonation-notice.copy.js';

/** The support sign-in letter in Russian; `product` is the display name (UL-550). */
export const impersonationNoticeRu = (product: string): ImpersonationNoticeCopy => ({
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
});
