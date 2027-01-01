import { describe, expect, it } from 'vitest';
import {
  ListNotificationsQuery,
  MentionNotificationPayload,
  NOTIFICATIONS_PAGE_LIMIT,
  NotificationItem,
  NotificationKey,
  NotificationReadAllResponse,
  NotificationReadParams,
  NotificationReadResponse,
  NotificationPullRequest,
  NotificationTask,
  NotificationUnreadCountResponse,
  StandupReminderNotificationPayload,
  TaskDueSoonNotificationPayload,
  ThreadRepliesNotificationPayload,
} from './notification.js';

const ID = '0193b3a0-7c1e-7000-8000-000000000001';

describe('notifications (UL-341)', () => {
  it('defaults the page size, caps it and takes a uuid cursor only', () => {
    expect(ListNotificationsQuery.parse({})).toEqual({ limit: NOTIFICATIONS_PAGE_LIMIT });
    expect(ListNotificationsQuery.parse({ limit: '5', cursor: ID })).toEqual({
      limit: 5,
      cursor: ID,
    });
    expect(ListNotificationsQuery.safeParse({ limit: '0' }).success).toBe(false);
    expect(ListNotificationsQuery.safeParse({ limit: '31' }).success).toBe(false);
    expect(ListNotificationsQuery.safeParse({ cursor: 'yesterday' }).success).toBe(false);
  });

  it('accepts a type the client does not know yet', () => {
    const item = {
      id: ID,
      type: 'something_new',
      entityType: 'SOMETHING',
      entityId: ID,
      payload: {},
      groupKey: null,
      createdAt: '2026-12-13T10:00:00.000Z',
      readAt: null,
      actor: null,
      message: null,
      task: null,
      pullRequest: null,
    };
    expect(NotificationItem.parse(item)).toEqual(item);
    // As an older server sends it: JSON leaves an undefined field out.
    expect(NotificationItem.parse({ ...item, pullRequest: undefined })).toEqual(item);
  });

  it('checks the standup reminder payload', () => {
    const payload = {
      configId: ID,
      runId: ID,
      projectId: ID,
      localDate: '2026-12-10',
      workspaceSlug: 'team',
      projectKey: 'WEB',
    };
    expect(StandupReminderNotificationPayload.parse(payload)).toEqual(payload);
    // Ids of the thread and its channel are not part of it, so they are never passed on.
    expect(
      StandupReminderNotificationPayload.parse({ ...payload, channelId: ID, threadRootId: ID }),
    ).toEqual(payload);
    for (const broken of [
      { localDate: '2026-02-30' },
      { workspaceSlug: '../admin' },
      { projectKey: 'web/x' },
      { runId: undefined },
    ]) {
      expect(StandupReminderNotificationPayload.safeParse({ ...payload, ...broken }).success).toBe(
        false,
      );
    }
  });

  it('checks the mention payload', () => {
    const payload = { channelId: ID, messageId: ID, parentId: null, authorId: ID, kind: 'USER' };
    expect(MentionNotificationPayload.parse(payload)).toEqual(payload);
    expect(MentionNotificationPayload.safeParse({ ...payload, kind: 'ALL' }).success).toBe(false);
  });

  it('checks the thread digest payload (UL-347)', () => {
    const payload = {
      channelId: ID,
      rootMessageId: ID,
      count: 3,
      firstReplyId: ID,
      lastReplyId: ID,
      lastThreadSeq: 7,
      authorIds: [ID],
    };
    expect(ThreadRepliesNotificationPayload.parse(payload)).toEqual(payload);
    for (const broken of [{ count: 0 }, { authorIds: [] }, { authorIds: [ID, ID, ID, ID] }]) {
      expect(ThreadRepliesNotificationPayload.safeParse({ ...payload, ...broken }).success).toBe(
        false,
      );
    }
  });

  it('keeps only the deadline of a task_due_soon payload (UL-345)', () => {
    const dueAt = '2026-12-23T12:00:00.000Z';
    const titled = { dueAt, taskId: ID, title: 'Secret plan', key: 'WEB-1' };
    expect(TaskDueSoonNotificationPayload.parse(titled)).toEqual({ dueAt });
    expect(TaskDueSoonNotificationPayload.safeParse({}).success).toBe(false);
  });

  it('names a task by its key, title and place only (UL-345)', () => {
    const task = {
      id: ID,
      key: 'WEB-1',
      title: 'Ship it',
      projectKey: 'WEB',
      workspaceSlug: 'team',
    };
    expect(NotificationTask.parse({ ...task, blockedReason: 'API' })).toEqual(task);
    expect(NotificationTask.safeParse({ ...task, key: undefined }).success).toBe(false);
  });

  it('names a pull request by its number, title, repository and address only (UL-346)', () => {
    const pullRequest = {
      id: ID,
      number: 2,
      title: 'Ship it',
      repository: 'acme/web',
      url: 'https://github.com/acme/web/pull/2',
    };
    expect(NotificationPullRequest.parse({ ...pullRequest, headRef: 'secret' })).toEqual(
      pullRequest,
    );
    expect(NotificationPullRequest.safeParse({ ...pullRequest, url: undefined }).success).toBe(
      false,
    );
  });

  it('keeps keys ASCII, short and without spaces', () => {
    expect(NotificationKey.parse(`mention:${ID}`)).toBe(`mention:${ID}`);
    expect(NotificationKey.safeParse('mention: x').success).toBe(false);
    expect(NotificationKey.safeParse('упоминание').success).toBe(false);
    expect(NotificationKey.safeParse('k'.repeat(201)).success).toBe(false);
    expect(NotificationKey.safeParse('').success).toBe(false);
  });

  it('accepts a non-negative integer unread count only', () => {
    const zero = { unreadCount: 0 };
    const several = { unreadCount: 7 };

    expect(NotificationUnreadCountResponse.parse(zero)).toEqual(zero);
    expect(NotificationUnreadCountResponse.parse(several)).toEqual(several);

    expect(NotificationUnreadCountResponse.safeParse({ unreadCount: -1 }).success).toBe(false);
    expect(NotificationUnreadCountResponse.safeParse({ unreadCount: 1.5 }).success).toBe(false);
    expect(NotificationUnreadCountResponse.safeParse({}).success).toBe(false);
  });

  it('takes only a uuid notification id in the read path params (UL-343)', () => {
    expect(NotificationReadParams.parse({ id: ID })).toEqual({ id: ID });
    expect(NotificationReadParams.safeParse({ id: 'not-a-uuid' }).success).toBe(false);
  });

  it('checks the single-read response (UL-343)', () => {
    const response = { id: ID, readAt: '2026-12-21T10:00:00.000Z' };

    expect(NotificationReadResponse.parse(response)).toEqual(response);
    expect(NotificationReadResponse.safeParse({ id: ID, readAt: null }).success).toBe(false);
    expect(NotificationReadResponse.safeParse({ id: 'x', readAt: response.readAt }).success).toBe(
      false,
    );
  });

  it('checks the read-all response with its creation cutoff (UL-343)', () => {
    const response = { upTo: '2026-12-21T10:00:00.000Z', readCount: 3 };

    expect(NotificationReadAllResponse.parse(response)).toEqual(response);
    expect(NotificationReadAllResponse.parse({ ...response, readCount: 0 })).toEqual({
      ...response,
      readCount: 0,
    });
    expect(NotificationReadAllResponse.safeParse({ ...response, readCount: -1 }).success).toBe(
      false,
    );
    expect(NotificationReadAllResponse.safeParse({ readCount: 1 }).success).toBe(false);
  });
});
