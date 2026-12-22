import type { LucideIcon } from 'lucide-react';
import { AtSign, Bell, ClipboardList, MessagesSquare } from 'lucide-react';
import { useLocale, useTranslations } from 'next-intl';
import {
  StandupReminderNotificationPayload,
  ThreadRepliesNotificationPayload,
  type NotificationItem,
  type NotificationType,
} from '@app/contracts';
import { formatStandupDate } from '@/entities/standup/@x/notification';
import { routes } from '@/shared/config';

/** How one notification type looks in the center: its icon, its text and where it leads. */
export interface NotificationView {
  icon: LucideIcon;
  Text: (props: { item: NotificationItem }) => string;
  /** Where clicking the row goes; `undefined` when there is nothing to open. */
  href: (item: NotificationItem) => string | undefined;
}

function MentionText({ item }: { item: NotificationItem }): string {
  const t = useTranslations('layout.notifications.mention');
  const name = item.actor?.name ?? t('someone');
  const { message } = item;
  if (message === null) return t('hidden', { name });
  if (message.deleted) return t('deleted', { name });
  if (message.channel.type === 'DM' || message.channel.type === 'GROUP') {
    return t('direct', { name });
  }
  return t('inChannel', { name, channel: message.channel.name ?? '' });
}

function ThreadRepliesText({ item }: { item: NotificationItem }): string {
  const t = useTranslations('layout.notifications');
  const payload = ThreadRepliesNotificationPayload.safeParse(item.payload);
  if (!payload.success) return t('fallback');
  const { count } = payload.data;
  const { message } = item;
  if (message === null) return t('threadReplies.hidden', { count });
  if (message.channel.type === 'DM' || message.channel.type === 'GROUP') {
    return t('threadReplies.direct', { count });
  }
  return t('threadReplies.inChannel', { count, channel: message.channel.name ?? '' });
}

function StandupReminderText({ item }: { item: NotificationItem }): string {
  const t = useTranslations('layout.notifications');
  const locale = useLocale();
  const payload = StandupReminderNotificationPayload.safeParse(item.payload);
  if (!payload.success) return t('fallback');
  return t('standupReminder.text', {
    project: payload.data.projectKey,
    date: formatStandupDate(payload.data.localDate, locale),
  });
}

function FallbackText(): string {
  return useTranslations('layout.notifications')('fallback');
}

/**
 * Type → row view (UL-341). A ticket that adds a type adds one entry here; the list itself does
 * not change. A type this build does not know (a newer server) gets `fallbackNotificationView`.
 */
export const notificationViews: Partial<Record<NotificationType, NotificationView>> = {
  mention: {
    icon: AtSign,
    Text: MentionText,
    href: ({ message }) =>
      message === null || message.deleted
        ? undefined
        : routes.channel(
            message.channel.workspaceSlug,
            message.channelId,
            message.parentId === null
              ? { message: message.id }
              : { thread: message.parentId, message: message.id },
          ),
  },
  thread_replies: {
    icon: MessagesSquare,
    Text: ThreadRepliesText,
    // A deleted root keeps its thread, so the link stays.
    href: ({ message, payload }) => {
      const digest = ThreadRepliesNotificationPayload.safeParse(payload);
      if (message === null || !digest.success) return undefined;
      return routes.channel(message.channel.workspaceSlug, message.channelId, {
        thread: message.id,
        message: digest.data.firstReplyId,
      });
    },
  },
  standup_reminder: {
    icon: ClipboardList,
    Text: StandupReminderText,
    href: (item) => {
      const payload = StandupReminderNotificationPayload.safeParse(item.payload);
      if (!payload.success) return undefined;
      const { workspaceSlug, projectKey, localDate } = payload.data;
      return routes.projectStandupDay(workspaceSlug, projectKey, localDate);
    },
  },
};

export const fallbackNotificationView: NotificationView = {
  icon: Bell,
  Text: FallbackText,
  href: () => undefined,
};

export function notificationView(type: string): NotificationView {
  return Object.hasOwn(notificationViews, type)
    ? (notificationViews[type as NotificationType] ?? fallbackNotificationView)
    : fallbackNotificationView;
}
