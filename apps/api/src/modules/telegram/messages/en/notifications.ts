import type { TelegramNotificationsCopy } from '../notifications.copy.js';

/** Notifications in Telegram, in English. */
export const telegramNotificationsEn: TelegramNotificationsCopy = {
  mentionPublic: (author, channel) => `${author} mentioned you in #${channel}`,
  mentionPrivate: (channel) => `New mention in #${channel}`,
  mentionDirect: 'New mention in a direct message',
  taskAssigned: (actor, key, title) =>
    actor === null
      ? `You were assigned ${key}: ${title}`
      : `${actor} assigned you ${key}: ${title}`,
  taskBlocked: (key, title) => `${key} was blocked: ${title}`,
  taskDueSoon: (key, title, due) => `${key} is due ${due}: ${title}`,
  reviewRequested: (actor, name, title) =>
    actor === null
      ? `You were asked for a review of ${name}: ${title}`
      : `${actor} asked for your review of ${name}: ${title}`,
  standupReminder: (project, date) => `Time to fill in the standup: ${project}, ${date}`,
};
