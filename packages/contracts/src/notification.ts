import { z } from 'zod';
import { ChannelType } from './channel.js';
import { MentionKind } from './mention.js';
import { ProjectKey } from './project.js';
import { StandupLocalDate } from './standup.js';
import { WorkspaceSlug } from './workspace.js';

/**
 * The notification center (UL-341, docs/notifications.md). A notification is a row the server
 * writes for one user (`NotificationService.notify()`); the center, Telegram and push only read
 * and deliver it. The list is the caller's own rows only, newest first.
 */

/**
 * Every notification type, the shared list from docs/notifications.md. The server writes one of
 * these; the client maps each to a row view. `NotificationItem.type` stays a plain string so an
 * older client never fails on a type a newer server adds: it shows its fallback view instead.
 */
export const NOTIFICATION_TYPES = [
  'mention',
  'task_assigned',
  'task_blocked',
  'task_due_soon',
  'review_requested',
  'thread_replies',
  'standup_reminder',
] as const;

export const NotificationType = z.enum(NOTIFICATION_TYPES);

export type NotificationType = z.infer<typeof NotificationType>;

/** What a notification is about (`entityType`, docs/notifications.md). */
export const NOTIFICATION_ENTITY_TYPES = [
  'MESSAGE',
  'TASK',
  'PULL_REQUEST',
  'STANDUP_RUN',
] as const;

export const NotificationEntityType = z.enum(NOTIFICATION_ENTITY_TYPES);

export type NotificationEntityType = z.infer<typeof NotificationEntityType>;

/** Longest `dedupeKey` (docs/notifications.md: ASCII, at most 200 characters). */
export const NOTIFICATION_DEDUPE_KEY_MAX = 200;

/** A dedupe or group key: `<prefix>:<id>[:<id>…]`, printable ASCII, no user-visible text. */
export const NotificationKey = z
  .string()
  .min(1)
  .max(NOTIFICATION_DEDUPE_KEY_MAX)
  .regex(/^[\x21-\x7e]+$/, 'key must be printable ASCII without spaces');

/**
 * `payload` of a `mention` (docs/notifications.md, "mention"). No message text: the center shows
 * the message as it is now, so a later edit or a delete is respected.
 */
export const MentionNotificationPayload = z.object({
  channelId: z.uuid(),
  messageId: z.uuid(),
  /** The thread root for a reply, `null` for a channel message. */
  parentId: z.uuid().nullable(),
  authorId: z.uuid(),
  kind: MentionKind,
});

export type MentionNotificationPayload = z.infer<typeof MentionNotificationPayload>;

/**
 * `payload` of a `standup_reminder` (docs/notifications.md, "standup_reminder"): the day to open.
 * Empty, and `entityId` an empty string, while the reader cannot see the project (UL-1068).
 * No channel or message id: the thread's channel may become private later, and the day's own
 * endpoint decides who sees them. The slug and key are as they were when the row was written.
 */
export const StandupReminderNotificationPayload = z.object({
  configId: z.uuid(),
  runId: z.uuid(),
  projectId: z.uuid(),
  /** The day in the standup's time zone. */
  localDate: StandupLocalDate,
  workspaceSlug: WorkspaceSlug,
  projectKey: ProjectKey,
});

export type StandupReminderNotificationPayload = z.infer<typeof StandupReminderNotificationPayload>;
export type StandupReminderNotificationPayloadInput = z.input<
  typeof StandupReminderNotificationPayload
>;

/** The most authors a `thread_replies` payload names. */
export const THREAD_REPLIES_AUTHORS_LIMIT = 3;

/**
 * `payload` of a `thread_replies` digest (docs/notifications.md, "thread_replies"): the replies in one
 * thread this person has not seen, without their text.
 */
export const ThreadRepliesNotificationPayload = z.object({
  channelId: z.uuid(),
  rootMessageId: z.uuid(),
  count: z.number().int().positive(),
  /** The first and the last counted reply: a client opens the thread at the first one. */
  firstReplyId: z.uuid(),
  lastReplyId: z.uuid(),
  /** `threadSeq` of the last counted reply: the person's next digest counts from there. */
  lastThreadSeq: z.number().int().positive(),
  /** Who wrote them, the latest first. */
  authorIds: z.array(z.uuid()).min(1).max(THREAD_REPLIES_AUTHORS_LIMIT),
});

export type ThreadRepliesNotificationPayload = z.infer<typeof ThreadRepliesNotificationPayload>;

/**
 * `payload` of a `task_due_soon` (docs/notifications.md, "task_*"). The other task types store an
 * empty one: `entityId` names the task, and its key and title come with the item's `task`, only to
 * whoever may read the task now.
 */
export const TaskDueSoonNotificationPayload = z.object({
  /** The deadline the task had when the notification was made, ISO 8601. */
  dueAt: z.iso.datetime(),
});

export type TaskDueSoonNotificationPayload = z.infer<typeof TaskDueSoonNotificationPayload>;

/** How many notifications one page holds at most, and by default. */
export const NOTIFICATIONS_PAGE_LIMIT = 30;

/**
 * `GET /notifications?cursor=&limit=`. The cursor is the `id` of the last item of the previous
 * page: ids are UUIDv7, so they sort by creation time and the page is a keyset on `id`.
 */
export const ListNotificationsQuery = z.object({
  cursor: z.uuid().optional(),
  limit: z
    .string()
    .regex(/^[1-9][0-9]*$/, 'limit must be a positive integer')
    .max(3)
    .transform(Number)
    .pipe(z.number().max(NOTIFICATIONS_PAGE_LIMIT))
    .default(NOTIFICATIONS_PAGE_LIMIT),
});

export type ListNotificationsQueryInput = z.input<typeof ListNotificationsQuery>;
export type ListNotificationsQuery = z.output<typeof ListNotificationsQuery>;

/** Who caused the notification, with the name they have now; `null` for the scheduler. */
export const NotificationActor = z.object({
  id: z.uuid(),
  name: z.string(),
});

export type NotificationActor = z.infer<typeof NotificationActor>;

/**
 * The message a `MESSAGE` notification points at, resolved when the list is read. `null` when the
 * caller can no longer read its channel (ADR-0002 §4) or the message is gone: the row stays, but
 * says nothing about the channel, the message or its people (UL-884): `payload` is empty, `entityId`
 * is an empty string, `groupKey` and `actor` are `null`.
 */
export const NotificationMessage = z.object({
  id: z.uuid(),
  channelId: z.uuid(),
  parentId: z.uuid().nullable(),
  /** The message was deleted after the notification: the row has nothing to open. */
  deleted: z.boolean(),
  channel: z.object({
    type: ChannelType,
    /** The channel name; `null` for a DM or a group, which the client titles itself. */
    name: z.string().nullable(),
    workspaceSlug: z.string(),
  }),
});

export type NotificationMessage = z.infer<typeof NotificationMessage>;

/**
 * The task a `TASK` notification points at, as it is when the list is read (UL-345). `null` when
 * the task is gone or the caller may not read it now (`project.task.read`): the row stays, but
 * says nothing about the task. No blocking reason and no description.
 */
export const NotificationTask = z.object({
  id: z.uuid(),
  key: z.string(),
  title: z.string(),
  projectKey: z.string(),
  workspaceSlug: z.string(),
});

export type NotificationTask = z.infer<typeof NotificationTask>;

/**
 * The pull request a `PULL_REQUEST` notification points at, as it is when the list is read (UL-346).
 * `null` when its repository is not connected any more or the caller may not see it now
 * (ADR-0011): the row stays, but names nothing, not even the id.
 */
export const NotificationPullRequest = z.object({
  id: z.uuid(),
  number: z.number().int().positive(),
  title: z.string(),
  /** The repository on GitHub, `owner/name`. */
  repository: z.string(),
  /** Its page on GitHub. A client opens it only when it starts with `https://github.com/`. */
  url: z.string(),
});

export type NotificationPullRequest = z.infer<typeof NotificationPullRequest>;

export const NotificationItem = z.object({
  id: z.uuid(),
  /** One of `NOTIFICATION_TYPES`, or a newer one this client does not know yet. */
  type: z.string(),
  entityType: z.string(),
  /**
   * Empty for a `MESSAGE` row whose `message` is `null`, for a `PULL_REQUEST` row whose `pullRequest`
   * is `null`, and for a `STANDUP_RUN` row of a project the caller cannot read now.
   */
  entityId: z.string(),
  /** The type's own fields (for `mention`, `MentionNotificationPayload`). */
  payload: z.record(z.string(), z.unknown()),
  groupKey: z.string().nullable(),
  /** ISO 8601. */
  createdAt: z.iso.datetime(),
  /** ISO 8601; `null` while unread. */
  readAt: z.iso.datetime().nullable(),
  actor: NotificationActor.nullable(),
  message: NotificationMessage.nullable(),
  /**
   * Always `null` for a row that is not about a task. A server older than the client sends no field
   * at all (a rolled back release): the same as `null`.
   */
  task: NotificationTask.nullable().default(null),
  /** Always `null` for a row that is not about a pull request; left out by an older server. */
  pullRequest: NotificationPullRequest.nullable().default(null),
});

export type NotificationItem = z.infer<typeof NotificationItem>;

export const ListNotificationsResponse = z.object({
  items: z.array(NotificationItem),
  /** Pass back as `cursor` for the next (older) page; `null` on the last page. */
  nextCursor: z.uuid().nullable(),
});

export type ListNotificationsResponse = z.infer<typeof ListNotificationsResponse>;

/** `GET /notifications/unread-count`: the caller's rows with no `readAt` yet. */
export const NotificationUnreadCountResponse = z.object({
  unreadCount: z.number().int().min(0),
});

export type NotificationUnreadCountResponse = z.infer<typeof NotificationUnreadCountResponse>;

/** Path params of `PATCH /notifications/:id/read`. */
export const NotificationReadParams = z.object({ id: z.uuid() });

export type NotificationReadParams = z.infer<typeof NotificationReadParams>;

/**
 * `PATCH /notifications/:id/read`: the stored read mark. A repeated request answers the same
 * shape with the first `readAt` and changes nothing.
 */
export const NotificationReadResponse = z.object({
  id: z.uuid(),
  readAt: z.iso.datetime(),
});

export type NotificationReadResponse = z.infer<typeof NotificationReadResponse>;

/**
 * `PATCH /notifications/read-all`: every unread row created at or before `upTo` was marked read
 * at that same instant. `readCount` says how many rows this request marked; a retry that found
 * them read already answers `0` and causes no realtime event.
 */
export const NotificationReadAllResponse = z.object({
  upTo: z.iso.datetime(),
  readCount: z.number().int().min(0),
});

export type NotificationReadAllResponse = z.infer<typeof NotificationReadAllResponse>;
