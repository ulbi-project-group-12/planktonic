import type { LucideIcon } from 'lucide-react';
import {
  AtSign,
  Bell,
  CalendarClock,
  ClipboardList,
  GitPullRequest,
  MessagesSquare,
  OctagonAlert,
  UserCheck,
} from 'lucide-react';
import { useFormatter, useLocale, useTranslations } from 'next-intl';
import {
  StandupReminderNotificationPayload,
  TaskDueSoonNotificationPayload,
  ThreadRepliesNotificationPayload,
  type NotificationItem,
  type NotificationType,
} from '@app/contracts';
import { formatStandupDate } from '@/entities/standup/@x/notification';

/** How one notification type looks in the center: its icon and its text. */
export interface NotificationView {
  icon: LucideIcon;
  Text: (props: { item: NotificationItem }) => string;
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
  const { message } = item;
  if (message === null) return t('threadReplies.hidden');
  const payload = ThreadRepliesNotificationPayload.safeParse(item.payload);
  if (!payload.success) return t('fallback');
  const { count } = payload.data;
  if (message.channel.type === 'DM' || message.channel.type === 'GROUP') {
    return t('threadReplies.direct', { count });
  }
  return t('threadReplies.inChannel', { count, channel: message.channel.name ?? '' });
}

function StandupReminderText({ item }: { item: NotificationItem }): string {
  const t = useTranslations('layout.notifications');
  const locale = useLocale();
  // The server empties the id of a reminder whose project the reader cannot see (UL-1068).
  if (item.entityId === '') return t('standupReminder.hidden');
  const payload = StandupReminderNotificationPayload.safeParse(item.payload);
  if (!payload.success) return t('fallback');
  return t('standupReminder.text', {
    project: payload.data.projectKey,
    date: formatStandupDate(payload.data.localDate, locale),
  });
}

function TaskAssignedText({ item: { actor, task } }: { item: NotificationItem }): string {
  const t = useTranslations('layout.notifications');
  if (!task) return t('task.hidden');
  const name = actor?.name ?? t('mention.someone');
  return t('task.assigned', { name, key: task.key, title: task.title });
}

function TaskBlockedText({ item: { actor, task } }: { item: NotificationItem }): string {
  const t = useTranslations('layout.notifications');
  if (!task) return t('task.hidden');
  const name = actor?.name ?? t('mention.someone');
  return t('task.blocked', { name, key: task.key, title: task.title });
}

function TaskDueSoonText({ item }: { item: NotificationItem }): string {
  const t = useTranslations('layout.notifications');
  const format = useFormatter();
  const { task } = item;
  if (!task) return t('task.hidden');
  const payload = TaskDueSoonNotificationPayload.safeParse(item.payload);
  if (!payload.success) return t('fallback');
  return t('task.dueSoon', {
    key: task.key,
    title: task.title,
    date: format.dateTime(new Date(payload.data.dueAt), 'dateTime'),
  });
}

function ReviewRequestedText({ item: { actor, pullRequest } }: { item: NotificationItem }): string {
  const t = useTranslations('layout.notifications.review');
  if (!pullRequest) return t('hidden');
  const { repository, number, title } = pullRequest;
  // As a string: a number would get a thousands separator.
  const values = { pullRequest: `${repository}#${String(number)}`, title };
  // Whoever asked may have no account here: then nobody is named.
  return actor === null
    ? t('requestedBySomeone', values)
    : t('requested', { ...values, name: actor.name });
}

function FallbackText(): string {
  return useTranslations('layout.notifications')('fallback');
}

/**
 * Type → row view (UL-341). A ticket that adds a type adds one entry here; the list itself does
 * not change. A type this build does not know (a newer server) gets `fallbackNotificationView`.
 */
export const notificationViews: Partial<Record<NotificationType, NotificationView>> = {
  mention: { icon: AtSign, Text: MentionText },
  task_assigned: { icon: UserCheck, Text: TaskAssignedText },
  task_blocked: { icon: OctagonAlert, Text: TaskBlockedText },
  task_due_soon: { icon: CalendarClock, Text: TaskDueSoonText },
  thread_replies: { icon: MessagesSquare, Text: ThreadRepliesText },
  review_requested: { icon: GitPullRequest, Text: ReviewRequestedText },
  standup_reminder: { icon: ClipboardList, Text: StandupReminderText },
};

export const fallbackNotificationView: NotificationView = {
  icon: Bell,
  Text: FallbackText,
};

export function notificationView(type: string): NotificationView {
  return Object.hasOwn(notificationViews, type)
    ? (notificationViews[type as NotificationType] ?? fallbackNotificationView)
    : fallbackNotificationView;
}
