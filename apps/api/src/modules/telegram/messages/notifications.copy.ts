/**
 * What the bot says about a notification (UL-356), in one language: one line, without the link. The
 * values are put in as they are: the message has no `parse_mode`, so nothing in them is markup.
 */
export interface TelegramNotificationsCopy {
  /** A public channel only: the one place where the author is named. */
  mentionPublic: (author: string, channel: string) => string;
  mentionPrivate: (channel: string) => string;
  /** A direct message or a group. */
  mentionDirect: string;
  /** `actor` is null once that account is gone. */
  taskAssigned: (actor: string | null, key: string, title: string) => string;
  taskBlocked: (key: string, title: string) => string;
  taskDueSoon: (key: string, title: string, due: string) => string;
  /** `actor` is null when who asked is not known here; `name` is `owner/repository#number`. */
  reviewRequested: (actor: string | null, name: string, title: string) => string;
  standupReminder: (project: string, date: string) => string;
}
