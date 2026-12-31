import type { AccountStatusCopy } from '../account-status.copy.js';

/** Russian: the letters about a closed and a reopened account (UL-565). */
export const accountStatusRu = (product: string): AccountStatusCopy => ({
  blockedSubject: `Ваш аккаунт ${product} заблокирован`,
  blockedIntro: `Администратор заблокировал ваш аккаунт ${product}. Вы вышли на всех устройствах и не можете войти.`,
  reasonLabel: 'Причина',
  blockedHelp: 'Если вы считаете, что это ошибка, напишите в поддержку.',
  unblockedSubject: `Ваш аккаунт ${product} снова активен`,
  unblockedIntro: `Администратор разблокировал ваш аккаунт ${product}. Вы снова можете войти; рабочие пространства и роли остались прежними.`,
  unblockedHelp: 'Если войти не получается, напишите в поддержку.',
});
