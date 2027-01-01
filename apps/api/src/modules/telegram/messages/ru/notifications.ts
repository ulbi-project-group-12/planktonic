import type { TelegramNotificationsCopy } from '../notifications.copy.js';

/** Notifications in Telegram, in Russian. */
export const telegramNotificationsRu: TelegramNotificationsCopy = {
  mentionPublic: (author, channel) => `${author} упоминает вас в #${channel}`,
  mentionPrivate: (channel) => `Новое упоминание в #${channel}`,
  mentionDirect: 'Новое упоминание в личном сообщении',
  taskAssigned: (actor, key, title) =>
    actor === null
      ? `Вам назначена задача ${key}: ${title}`
      : `${actor}: вам назначена задача ${key}: ${title}`,
  taskBlocked: (key, title) => `Задача ${key} заблокирована: ${title}`,
  taskDueSoon: (key, title, due) => `Срок задачи ${key} — ${due}: ${title}`,
  reviewRequested: (actor, name, title) =>
    actor === null
      ? `Вас просят о ревью ${name}: ${title}`
      : `${actor}: нужно ваше ревью ${name}: ${title}`,
  standupReminder: (project, date) => `Пора заполнить стендап: ${project}, ${date}`,
};
