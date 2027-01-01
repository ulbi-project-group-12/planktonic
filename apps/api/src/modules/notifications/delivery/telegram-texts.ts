import type { ChannelType, Locale } from '@app/contracts';
import { telegramNotificationsEn } from '../../telegram/messages/en/notifications.js';
import type { TelegramNotificationsCopy } from '../../telegram/messages/notifications.copy.js';
import { telegramNotificationsRu } from '../../telegram/messages/ru/notifications.js';

/** The most of a public message's text that leaves the app (docs/notifications.md A7). */
export const TELEGRAM_PREVIEW_MAX = 200;
/** The Bot API's limit of one message. */
export const TELEGRAM_TEXT_MAX = 4096;

/** A mention, whatever its channel: what of it may be told is decided here, in one place. */
export interface MentionFacts {
  type: 'mention';
  channel: { type: ChannelType; name: string | null };
  author: string;
  /** The plain text of the message as it is now. */
  text: string;
}

export type TelegramFacts =
  | MentionFacts
  | { type: 'task_assigned'; actor: string | null; key: string; title: string }
  | { type: 'task_blocked'; key: string; title: string }
  | { type: 'task_due_soon'; key: string; title: string; dueAt: Date; tz: string }
  /** `name` is `owner/repository#number`. */
  | { type: 'review_requested'; actor: string | null; name: string; title: string }
  | { type: 'standup_reminder'; project: string; localDate: string };

/** The types that go to Telegram (docs/notifications.md, the table): those with a text here. */
const TELEGRAM_TYPES: Record<TelegramFacts['type'], true> = {
  mention: true,
  task_assigned: true,
  task_blocked: true,
  task_due_soon: true,
  review_requested: true,
  standup_reminder: true,
};

export function isTelegramType(type: string): type is TelegramFacts['type'] {
  return Object.hasOwn(TELEGRAM_TYPES, type);
}

const COPY: Record<Locale, TelegramNotificationsCopy> = {
  en: telegramNotificationsEn,
  ru: telegramNotificationsRu,
};

/** The message, its last line the link, which is never cut. Plain text, sent without `parse_mode`. */
export function telegramText(facts: TelegramFacts, locale: Locale, link: string): string {
  return `${cut(body(facts, locale), TELEGRAM_TEXT_MAX - link.length - 1)}\n${link}`;
}

function body(facts: TelegramFacts, locale: Locale): string {
  const copy = COPY[locale];
  switch (facts.type) {
    case 'mention':
      return mentionBody(facts, copy);
    case 'task_assigned': {
      const actor = facts.actor === null ? null : oneLine(facts.actor);
      return copy.taskAssigned(actor, facts.key, oneLine(facts.title));
    }
    case 'task_blocked':
      return copy.taskBlocked(facts.key, oneLine(facts.title));
    case 'task_due_soon': {
      const due = dateTime(facts.dueAt, locale, facts.tz);
      return copy.taskDueSoon(facts.key, oneLine(facts.title), due);
    }
    case 'review_requested': {
      const actor = facts.actor === null ? null : oneLine(facts.actor);
      return copy.reviewRequested(actor, facts.name, oneLine(facts.title));
    }
    case 'standup_reminder':
      return copy.standupReminder(facts.project, calendarDate(facts.localDate, locale));
  }
}

/** Only a public channel gives its author and text (rule A7); anything else falls to the least. */
function mentionBody({ channel, author, text }: MentionFacts, copy: TelegramNotificationsCopy) {
  if (channel.type === 'PUBLIC') {
    const preview = Array.from(oneLine(text));
    const shown =
      preview.length > TELEGRAM_PREVIEW_MAX
        ? `${preview.slice(0, TELEGRAM_PREVIEW_MAX - 1).join('')}…`
        : preview.join('');
    const line = copy.mentionPublic(oneLine(author), oneLine(channel.name ?? ''));
    return shown === '' ? line : `${line}\n${shown}`;
  }
  if (channel.type === 'PRIVATE') return copy.mentionPrivate(oneLine(channel.name ?? ''));
  return copy.mentionDirect;
}

/** What people wrote stays on its line, so nothing of it can stand where our link is. */
function oneLine(value: string): string {
  return value.replace(/\s+/gu, ' ').trim();
}

/** By code points, but measured in UTF-16 units: never over the limit, however Telegram counts. */
function cut(value: string, max: number): string {
  if (value.length <= max) return value;
  let kept = '';
  for (const char of value) {
    if (kept.length + char.length > max - 1) break;
    kept += char;
  }
  return `${kept}…`;
}

function dateTime(at: Date, locale: Locale, timeZone: string): string {
  const parts = { dateStyle: 'medium', timeStyle: 'short' } as const;
  try {
    return new Intl.DateTimeFormat(locale, { ...parts, timeZone }).format(at);
  } catch {
    // A zone this Node does not know: a wrong hour would be worse than a foreign one.
    return `${new Intl.DateTimeFormat(locale, { ...parts, timeZone: 'UTC' }).format(at)} UTC`;
  }
}

/** `YYYY-MM-DD` is a day already: no time zone may move it. */
function calendarDate(localDate: string, locale: Locale): string {
  return new Intl.DateTimeFormat(locale, { dateStyle: 'long', timeZone: 'UTC' }).format(
    new Date(`${localDate}T00:00:00Z`),
  );
}
