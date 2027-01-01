import {
  MentionNotificationPayload,
  NOTIFICATION_ENTITY_TYPES,
  StandupReminderNotificationPayload,
  ThreadRepliesNotificationPayload,
  type NotificationEntityType,
  type NotificationItem,
} from '@app/contracts';
import { routes } from '@/shared/config';

function isNotificationEntityType(type: string): type is NotificationEntityType {
  return (NOTIFICATION_ENTITY_TYPES as readonly string[]).includes(type);
}

/**
 * The channel message of a mention. The payload names the object as it was when the notification
 * was written; the resolved message carries the workspace slug and the message's current state.
 * A mismatch is safer as no link than as a link to an object the row does not describe.
 */
function mentionHref(item: NotificationItem): string | undefined {
  const payload = MentionNotificationPayload.safeParse(item.payload);
  const { message } = item;
  if (!payload.success || message === null || message.deleted) return undefined;
  const { channelId, messageId, parentId } = payload.data;
  if (
    channelId !== message.channelId ||
    messageId !== message.id ||
    parentId !== message.parentId ||
    item.entityId !== messageId
  ) {
    return undefined;
  }
  return routes.channel(
    message.channel.workspaceSlug,
    channelId,
    parentId === null ? { message: messageId } : { thread: parentId, message: messageId },
  );
}

/** The first unread reply of a thread digest. A deleted root keeps its thread, so the link stays. */
function threadRepliesHref(item: NotificationItem): string | undefined {
  const payload = ThreadRepliesNotificationPayload.safeParse(item.payload);
  const { message } = item;
  if (!payload.success || message === null) return undefined;
  const { channelId, rootMessageId, firstReplyId } = payload.data;
  if (
    channelId !== message.channelId ||
    rootMessageId !== message.id ||
    item.entityId !== rootMessageId
  ) {
    return undefined;
  }
  return routes.channel(message.channel.workspaceSlug, channelId, {
    thread: rootMessageId,
    message: firstReplyId,
  });
}

function messageHref(item: NotificationItem): string | undefined {
  if (item.type === 'mention') return mentionHref(item);
  if (item.type === 'thread_replies') return threadRepliesHref(item);
  return undefined;
}

/** The task's card; nothing to open once the task is gone or hidden. */
function taskHref(item: NotificationItem): string | undefined {
  if (
    item.type !== 'task_assigned' &&
    item.type !== 'task_blocked' &&
    item.type !== 'task_due_soon'
  ) {
    return undefined;
  }
  if (item.entityId !== item.task?.id) return undefined;
  return routes.task(item.task.workspaceSlug, item.task.projectKey, item.task.key);
}

function standupRunHref(item: NotificationItem): string | undefined {
  if (item.type !== 'standup_reminder') return undefined;
  const payload = StandupReminderNotificationPayload.safeParse(item.payload);
  if (!payload.success || item.entityId !== payload.data.runId) return undefined;
  const { workspaceSlug, projectKey, localDate } = payload.data;
  return routes.projectStandupDay(workspaceSlug, projectKey, localDate);
}

const GITHUB_URL_PREFIX = 'https://github.com/';

/** The pull request on GitHub. The address came from a webhook: no other site is opened. */
function pullRequestHref(item: NotificationItem): string | undefined {
  if (item.type !== 'review_requested') return undefined;
  if (item.entityId !== item.pullRequest?.id) return undefined;
  const { url } = item.pullRequest;
  return isGithubHref(url) ? url : undefined;
}

/** Whether a link of `notificationHref` leaves the app, so it opens in a tab of its own. */
export function isGithubHref(href: string): boolean {
  return href.startsWith(GITHUB_URL_PREFIX);
}

/**
 * Where opening a notification leads (UL-344), or `undefined` when there is nothing safe to open.
 * `entityType` is checked first and exhaustively; `type` then decides where inside that object the
 * link lands. A type or entity this build does not know gets no link rather than a guessed one.
 */
export function notificationHref(item: NotificationItem): string | undefined {
  const { entityType } = item;
  if (!isNotificationEntityType(entityType)) return undefined;
  switch (entityType) {
    case 'MESSAGE':
      return messageHref(item);
    case 'TASK':
      return taskHref(item);
    case 'PULL_REQUEST':
      return pullRequestHref(item);
    case 'STANDUP_RUN':
      return standupRunHref(item);
    default: {
      const exhaustive: never = entityType;
      throw new Error(`Unknown notification entity type: ${String(exhaustive)}`);
    }
  }
}
