import type { BotRepliesCopy } from '../bot-replies.copy.js';

/** The bot's replies in Russian; `product` is the display name. */
export const botRepliesRu = (product: string): BotRepliesCopy => ({
  greeting:
    `Привет! Это бот ${product}. Сюда будут приходить уведомления: упоминания, назначенные ` +
    'задачи, запросы ревью и напоминания о стендапе. Привяжите Telegram в настройках уведомлений.',
  linked: (account) =>
    `Готово: Telegram привязан к аккаунту ${product} ${account}. Уведомления будут приходить сюда.`,
  chatTaken:
    `Этот Telegram уже привязан к другому аккаунту ${product}. ` +
    'Сначала отвяжите его в настройках уведомлений того аккаунта, потом откройте ссылку снова.',
  alreadyLinked: `Этот Telegram уже привязан к аккаунту ${product}.`,
  linkInvalid:
    'Ссылка устарела или уже использована. Откройте настройки уведомлений ' +
    `в ${product} и получите новую.`,
  unlinked:
    `Telegram отвязан от ${product}: уведомления сюда больше не придут. ` +
    'Привязать снова можно в настройках уведомлений.',
});
