import { describe, expect, it } from 'vitest';
import type { NotificationItem } from '@app/contracts';
import { isGithubHref, notificationHref } from './notification-href';

const CHANNEL = '00000000-0000-7000-8000-000000000001';
const MESSAGE = '00000000-0000-7000-8000-000000000002';
const ROOT = '00000000-0000-7000-8000-000000000003';
const REPLY = '00000000-0000-7000-8000-000000000004';
const AUTHOR = '00000000-0000-7000-8000-000000000005';
const TASK = '00000000-0000-7000-8000-000000000006';
const RUN = '00000000-0000-7000-8000-000000000007';

function mentionPayload(parentId: string | null = null) {
  return {
    channelId: CHANNEL,
    messageId: MESSAGE,
    parentId,
    authorId: AUTHOR,
    kind: 'USER',
  };
}

function message(
  parentId: string | null = null,
  deleted = false,
): NonNullable<NotificationItem['message']> {
  return {
    id: MESSAGE,
    channelId: CHANNEL,
    parentId,
    deleted,
    channel: { type: 'PUBLIC', name: 'general', workspaceSlug: 'team' },
  };
}

function item(overrides: Partial<NotificationItem> = {}): NotificationItem {
  return {
    id: '00000000-0000-7000-8000-0000000000ff',
    type: 'mention',
    entityType: 'MESSAGE',
    entityId: MESSAGE,
    payload: mentionPayload(),
    groupKey: null,
    createdAt: '2026-12-21T10:00:00.000Z',
    readAt: null,
    actor: { id: AUTHOR, name: 'Ann' },
    message: message(),
    task: null,
    pullRequest: null,
    ...overrides,
  };
}

function threadItem(overrides: Partial<NotificationItem> = {}): NotificationItem {
  return item({
    type: 'thread_replies',
    entityId: ROOT,
    payload: {
      channelId: CHANNEL,
      rootMessageId: ROOT,
      count: 3,
      firstReplyId: REPLY,
      lastReplyId: REPLY,
      lastThreadSeq: 3,
      authorIds: [AUTHOR],
    },
    actor: null,
    message: {
      id: ROOT,
      channelId: CHANNEL,
      parentId: null,
      deleted: false,
      channel: { type: 'PUBLIC', name: 'general', workspaceSlug: 'team' },
    },
    ...overrides,
  });
}

function taskItem(type: string, overrides: Partial<NotificationItem> = {}): NotificationItem {
  return item({
    type,
    entityType: 'TASK',
    entityId: TASK,
    payload: type === 'task_due_soon' ? { dueAt: '2026-12-24T14:05:00.000Z' } : {},
    actor: null,
    message: null,
    task: {
      id: TASK,
      key: 'WEB-7',
      title: 'Fix login',
      projectKey: 'WEB',
      workspaceSlug: 'team',
    },
    ...overrides,
  });
}

function standupItem(overrides: Partial<NotificationItem> = {}): NotificationItem {
  return item({
    type: 'standup_reminder',
    entityType: 'STANDUP_RUN',
    entityId: RUN,
    payload: {
      configId: RUN,
      runId: RUN,
      projectId: RUN,
      localDate: '2026-12-10',
      workspaceSlug: 'team',
      projectKey: 'WEB',
    },
    actor: null,
    message: null,
    ...overrides,
  });
}

describe('notificationHref (UL-344)', () => {
  describe('mention', () => {
    it('links a channel mention to the message', () => {
      expect(notificationHref(item())).toBe(
        `/workspaces/team/channels/${CHANNEL}?message=${MESSAGE}`,
      );
    });

    it('links a mention in a reply to the reply inside its thread', () => {
      expect(
        notificationHref(
          item({
            entityId: REPLY,
            payload: { ...mentionPayload(ROOT), messageId: REPLY },
            message: { ...message(ROOT), id: REPLY, channelId: CHANNEL },
          }),
        ),
      ).toBe(`/workspaces/team/channels/${CHANNEL}?message=${REPLY}&thread=${ROOT}`);
    });

    it.each([
      ['hidden', { message: null }],
      ['deleted', { message: message(null, true) }],
      ['a malformed payload', { payload: { ...mentionPayload(), parentId: 'root' } }],
      [
        'a payload that names another message',
        { payload: { ...mentionPayload(), messageId: REPLY } },
      ],
      [
        'a payload whose thread root disagrees with the message',
        {
          payload: mentionPayload(ROOT),
          message: message(),
        },
      ],
      ['an entity id that names another message', { entityId: REPLY }],
      ['the wrong entity type', { entityType: 'TASK' }],
    ])('has no link for %s', (_name, overrides) => {
      expect(notificationHref(item(overrides))).toBeUndefined();
    });
  });

  describe('thread replies', () => {
    it('links a digest to the first unread reply inside the root thread', () => {
      expect(notificationHref(threadItem())).toBe(
        `/workspaces/team/channels/${CHANNEL}?message=${REPLY}&thread=${ROOT}`,
      );
    });

    it('keeps the link when the root itself was deleted: its thread can still be read', () => {
      const rootMessage = threadItem().message;
      if (rootMessage === null) throw new Error('threadItem must have its root message');
      expect(notificationHref(threadItem({ message: { ...rootMessage, deleted: true } }))).toBe(
        `/workspaces/team/channels/${CHANNEL}?message=${REPLY}&thread=${ROOT}`,
      );
    });

    it.each([
      ['a hidden channel', { message: null }],
      [
        'a reduced hidden-channel payload',
        { payload: { channelId: CHANNEL, rootMessageId: ROOT } },
      ],
      ['a malformed payload', { payload: { count: 'many' } }],
      [
        'a payload that names another root',
        { payload: { ...threadItem().payload, rootMessageId: MESSAGE } },
      ],
      ['an entity id that names another root', { entityId: MESSAGE }],
      ['the wrong entity type', { entityType: 'TASK' }],
    ])('has no link for %s', (_name, overrides) => {
      expect(notificationHref(threadItem(overrides))).toBeUndefined();
    });

    it('has no link for a newer message notification type this build does not know', () => {
      expect(notificationHref(threadItem({ type: 'message_something_new' }))).toBeUndefined();
    });
  });

  describe('tasks', () => {
    it.each(['task_assigned', 'task_blocked', 'task_due_soon'] as const)(
      'links %s to the task card',
      (type) => {
        expect(notificationHref(taskItem(type))).toBe('/workspaces/team/projects/WEB/tasks/WEB-7');
      },
    );

    it.each(['task_assigned', 'task_blocked', 'task_due_soon'] as const)(
      'has no link for %s once the task is gone or hidden',
      (type) => {
        expect(notificationHref(taskItem(type, { task: null }))).toBeUndefined();
      },
    );

    it('has no task link for a row of an older api that does not send `task`', () => {
      const old: Partial<NotificationItem> = { ...taskItem('task_assigned') };
      delete old.task;
      expect(notificationHref(old as NotificationItem)).toBeUndefined();
    });

    it('keeps the task link when only the deadline display payload is unreadable', () => {
      expect(notificationHref(taskItem('task_due_soon', { payload: { dueAt: 'soon' } }))).toBe(
        '/workspaces/team/projects/WEB/tasks/WEB-7',
      );
    });

    it('has no link for a task notification whose entity id names another task', () => {
      expect(notificationHref(taskItem('task_assigned', { entityId: MESSAGE }))).toBeUndefined();
    });

    it('has no link for a task notification whose entity type is inconsistent', () => {
      expect(
        notificationHref(taskItem('task_assigned', { entityType: 'MESSAGE' })),
      ).toBeUndefined();
    });

    it('has no link for a newer task notification type this build does not know', () => {
      expect(notificationHref(taskItem('task_something_new'))).toBeUndefined();
    });
  });

  describe('standup reminders', () => {
    it('links a reminder to its standup day', () => {
      expect(notificationHref(standupItem())).toBe(
        '/workspaces/team/projects/WEB/standups/2026-12-10',
      );
    });

    it.each([
      ['a partial payload', { payload: { localDate: '2026-12-10' } }],
      ['an invalid date', { payload: { ...standupItem().payload, localDate: 'tomorrow' } }],
      ['an invalid slug', { payload: { ...standupItem().payload, workspaceSlug: 'Team' } }],
      ['an entity id that names another run', { entityId: MESSAGE }],
      ['the wrong entity type', { entityType: 'MESSAGE' }],
    ])('has no link for %s', (_name, overrides) => {
      expect(notificationHref(standupItem(overrides))).toBeUndefined();
    });

    it('has no link for a newer standup notification type this build does not know', () => {
      expect(notificationHref(standupItem({ type: 'standup_something_new' }))).toBeUndefined();
    });
  });

  describe('review_requested (UL-346)', () => {
    const pullRequest = {
      id: TASK,
      number: 2,
      title: 'Ship it',
      repository: 'acme/web',
      url: 'https://github.com/acme/web/pull/2',
    };
    const review = (overrides: Partial<NotificationItem> = {}) =>
      item({
        type: 'review_requested',
        entityType: 'PULL_REQUEST',
        entityId: TASK,
        payload: {},
        message: null,
        pullRequest,
        ...overrides,
      });

    it('leads to the pull request on GitHub', () => {
      expect(notificationHref(review())).toBe(pullRequest.url);
      expect(isGithubHref(pullRequest.url)).toBe(true);
      expect(isGithubHref('/workspaces/team')).toBe(false);
    });

    it.each([
      ['a pull request the reader cannot see', { entityId: '', pullRequest: null }],
      // An api older than this client leaves the field out.
      ['a row without the field', { pullRequest: undefined as unknown as null }],
      ['a pull request of another id', { entityId: RUN }],
      ['a type this build does not know', { type: 'review_something_new' }],
    ])('has no link for %s', (_name, overrides) => {
      expect(notificationHref(review(overrides))).toBeUndefined();
    });

    it.each([
      'http://github.com/acme/web/pull/2',
      'https://github.com.example.org/acme/web/pull/2',
      'https://github.com@example.org/',
      'https://example.org/https://github.com/',
      'javascript:alert(1)//https://github.com/',
      '//github.com/acme/web/pull/2',
      '',
    ])('has no link to %s', (url) => {
      expect(notificationHref(review({ pullRequest: { ...pullRequest, url } }))).toBeUndefined();
    });
  });

  describe('unknown and out-of-scope targets', () => {
    it.each([
      ['an unknown notification type', { type: 'something_new' }],
      ['an unknown entity type', { entityType: 'SOMETHING_NEW' }],
      [
        'an unknown type on a known entity',
        { type: 'something_new', entityType: 'TASK', task: taskItem('task_assigned').task },
      ],
    ])('has no link for %s', (_name, overrides) => {
      expect(notificationHref(item(overrides))).toBeUndefined();
    });
  });
});
