import type { BotRepliesCopy } from '../bot-replies.copy.js';

/** The bot's replies in Russian; `product` is the display name. */
export const botRepliesRu = (product: string): BotRepliesCopy => ({
  greeting:
    `Привет! Это бот ${product}. Сюда будут приходить уведомления: упоминания, назначенные ` +
    'задачи, запросы ревью и напоминания о стендапе. Привяжите Telegram в настройках уведомлений.',
  linked: `Готово: Telegram привязан к вашему аккаунту ${product}. Уведомления будут приходить сюда.`,
  linkInvalid:
    'Ссылка устарела или уже использована. Откройте настройки уведомлений ' +
    `в ${product} и получите новую.`,
  unlinked:
    `Telegram отвязан от ${product}: уведомления сюда больше не придут. ` +
    'Привязать снова можно в настройках уведомлений.',
});
