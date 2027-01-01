import { describe, expect, it, vi } from 'vitest';
import { NOTIFICATION_READ_EVENT } from '@app/contracts';
import type { AccessService } from '../../core/access/access.service.js';
import type { RealtimePublisher } from '../../core/realtime/realtime-publisher.js';
import { NotificationCenterService } from './notification-center.service.js';
import type { NotificationRow, NotificationsRepository } from './notifications.repository.js';

const BOB = '0193b3a0-7c1e-7000-8000-0000000000b2';
const ANN = '0193b3a0-7c1e-7000-8000-0000000000a1';
const READABLE = '0193b3a0-7c1e-7000-8000-000000000011';
const CLOSED = '0193b3a0-7c1e-7000-8000-000000000012';
const M1 = '0193b3a0-7c1e-7000-8000-000000000021';
const M2 = '0193b3a0-7c1e-7000-8000-000000000022';

function row(id: string, entityId: string): NotificationRow {
  return {
    id,
    type: 'mention',
    entityType: 'MESSAGE',
    entityId,
    payload: { messageId: entityId },
    groupKey: null,
    createdAt: new Date('2026-12-13T10:00:00.000Z'),
    readAt: null,
    actor: null,
  };
}

function message(id: string, channelId: string) {
  return {
    id,
    channelId,
    parentId: null,
    deletedAt: null,
    channel: { type: 'PUBLIC' as const, name: 'general', workspace: { slug: 'team' } },
  };
}

const T1 = '0193b3a0-7c1e-7000-8000-000000000031';
const T2 = '0193b3a0-7c1e-7000-8000-000000000032';
const GONE = '0193b3a0-7c1e-7000-8000-000000000033';
const WORKSPACE = '0193b3a0-7c1e-7000-8000-000000000041';
const OPEN_PROJECT = '0193b3a0-7c1e-7000-8000-000000000051';
const LEFT_PROJECT = '0193b3a0-7c1e-7000-8000-000000000052';
const RUN1 = '0193b3a0-7c1e-7000-8000-000000000061';
const RUN2 = '0193b3a0-7c1e-7000-8000-000000000062';

function task(id: string, projectId: string, number: number) {
  const project = { key: 'WEB', workspaceId: WORKSPACE, workspace: { slug: 'team' } };
  return { id, number, title: `Task ${String(number)}`, projectId, project };
}

function taskRow(id: string, entityId: string): NotificationRow {
  return {
    ...row(id, entityId),
    type: 'task_due_soon',
    entityType: 'TASK',
    payload: { dueAt: '2026-12-23T12:00:00.000Z' },
    actor: { id: BOB, name: 'Ann' },
  };
}

function reminderRow(id: string, runId: string): NotificationRow {
  return {
    ...row(id, runId),
    type: 'standup_reminder',
    entityType: 'STANDUP_RUN',
    payload: { runId, projectId: OPEN_PROJECT, projectKey: 'WEB', workspaceSlug: 'team' },
    readAt: new Date('2026-12-13T11:00:00.000Z'),
  };
}

const PR1 = '0193b3a0-7c1e-7000-8000-000000000071';
const PR2 = '0193b3a0-7c1e-7000-8000-000000000072';
const SEEN_REPO = '0193b3a0-7c1e-7000-8000-000000000081';
const LOST_REPO = '0193b3a0-7c1e-7000-8000-000000000082';

function pullRequest(id: string, projectRepoId: string, number: number) {
  const url = `https://github.com/acme/web/pull/${String(number)}`;
  const title = `Change ${String(number)}`;
  return { id, number, title, url, projectRepoId, projectRepo: { fullName: 'acme/web' } };
}

function reviewRow(id: string, entityId: string): NotificationRow {
  return {
    ...row(id, entityId),
    type: 'review_requested',
    entityType: 'PULL_REQUEST',
    actor: { id: ANN, name: 'Ann' },
  };
}

function setup(rows: NotificationRow[]) {
  const repository = {
    list: vi.fn().mockResolvedValue(rows),
    findMessages: vi.fn().mockResolvedValue([message(M1, READABLE), message(M2, CLOSED)]),
    findTasks: vi.fn().mockResolvedValue([]),
    findStandupRuns: vi.fn().mockResolvedValue([]),
    findPullRequests: vi.fn().mockResolvedValue([]),
    countUnread: vi.fn(),
    markRead: vi.fn(),
    markAllRead: vi.fn(),
  };
  const access = {
    listAllReadableChannelIds: vi.fn().mockResolvedValue([READABLE]),
    can: vi.fn((_user: unknown, permission: string, scope: { projectId?: string }) =>
      Promise.resolve(permission === 'project.task.read' && scope.projectId === OPEN_PROJECT),
    ),
  };
  const canSeeRepo = vi.fn((_user: unknown, id: string) => Promise.resolve(id === SEEN_REPO));
  const realtime = { publish: vi.fn() };
  Object.assign(access, {
    listReadableProjectIds: vi.fn().mockResolvedValue([OPEN_PROJECT]),
    canSeeRepo,
  });
  const service = new NotificationCenterService(
    repository as unknown as NotificationsRepository,
    access as unknown as AccessService,
    realtime as unknown as RealtimePublisher,
  );
  return { service, repository, access, canSeeRepo, realtime };
}

describe('NotificationCenterService.list (UL-341)', () => {
  it("reads only the caller's rows, one more than the page, after the cursor", async () => {
    const { service, repository } = setup([]);

    await service.list(BOB, { limit: 2, cursor: M1.toUpperCase() });

    expect(repository.list).toHaveBeenCalledWith(BOB, 3, M1);
  });

  it('pages with the last id and hides the message of a channel the caller cannot read', async () => {
    const ids = ['0193b3a0-7c1e-7000-8000-000000000103', '0193b3a0-7c1e-7000-8000-000000000102'];
    const { service } = setup([
      row(ids[0]!, M1),
      row(ids[1]!, M2),
      row('0193b3a0-7c1e-7000-8000-000000000101', M1),
    ]);

    const page = await service.list(BOB, { limit: 2 });

    expect(page.nextCursor).toBe(ids[1]);
    expect(page.items.map((item) => item.id)).toEqual(ids);
    expect(page.items[0]?.message).toEqual({
      id: M1,
      channelId: READABLE,
      parentId: null,
      deleted: false,
      channel: { type: 'PUBLIC', name: 'general', workspaceSlug: 'team' },
    });
    expect(page.items[1]?.message).toBeNull();
  });

  it('names neither the channel, the message nor the people of a closed channel (UL-884)', async () => {
    const actor = { id: ANN, name: 'Ann' };
    const mention = (entityId: string, channelId: string) => ({
      ...row(entityId, entityId),
      payload: { channelId, messageId: entityId, parentId: null, authorId: ANN, kind: 'USER' },
      actor,
    });
    const digest = (entityId: string, channelId: string) => ({
      ...row(entityId, entityId),
      type: 'thread_replies',
      payload: { channelId, rootMessageId: entityId, count: 3, authorIds: [ANN] },
      groupKey: `thread:${entityId}`,
    });
    const { service, access } = setup([
      mention(M1, READABLE),
      digest(M1, READABLE),
      mention(M2, CLOSED),
      digest(M2, CLOSED),
    ]);

    const { items } = await service.list(BOB, { limit: 5 });

    expect(items[0]).toMatchObject({ entityId: M1, payload: { authorId: ANN }, actor });
    expect(items[1]).toMatchObject({
      entityId: M1,
      payload: { count: 3, authorIds: [ANN] },
      groupKey: `thread:${M1}`,
    });
    for (const hidden of items.slice(2)) {
      expect(hidden).toMatchObject({ entityId: '', groupKey: null, actor: null, message: null });
      expect(hidden.payload).toEqual({});
      // The row's own id stays: it is what marks it read.
      expect(hidden.id).toBe(M2);
      expect(JSON.stringify({ ...hidden, id: '' })).not.toMatch(
        new RegExp([CLOSED, M2, ANN].join('|')),
      );
    }
    expect(access.listAllReadableChannelIds).toHaveBeenCalledOnce();
  });

  it('names a task only to whoever may read it now, and nothing of a hidden one (UL-345)', async () => {
    const { service, repository } = setup([taskRow(M1, T1), taskRow(M2, T2), taskRow(T1, GONE)]);
    repository.findTasks.mockResolvedValue([task(T1, OPEN_PROJECT, 1), task(T2, LEFT_PROJECT, 2)]);

    const { items } = await service.list(BOB, { limit: 5 });

    expect(repository.findTasks).toHaveBeenCalledWith([T1, T2, GONE]);
    expect(items[0]).toMatchObject({
      payload: { dueAt: '2026-12-23T12:00:00.000Z' },
      actor: { name: 'Ann' },
      message: null,
      task: { id: T1, key: 'WEB-1', title: 'Task 1', projectKey: 'WEB', workspaceSlug: 'team' },
    });
    for (const hidden of items.slice(1)) {
      expect(hidden).toMatchObject({ payload: {}, actor: null, task: null });
      expect(hidden.payload).toEqual({});
    }
  });

  it('checks a project once for all of its tasks, and none without task rows (UL-345)', async () => {
    const { service, repository, access } = setup([taskRow(M1, T1), taskRow(M2, T2)]);
    repository.findTasks.mockResolvedValue([task(T1, OPEN_PROJECT, 1), task(T2, OPEN_PROJECT, 2)]);
    await service.list(BOB, { limit: 5 });
    expect(access.can).toHaveBeenCalledExactlyOnceWith({ id: BOB }, 'project.task.read', {
      workspaceId: WORKSPACE,
      projectId: OPEN_PROJECT,
    });

    const messages = setup([row(M1, M1)]);
    await messages.service.list(BOB, { limit: 5 });
    expect(messages.repository.findTasks).not.toHaveBeenCalled();
  });

  it('names nothing of a standup reminder of a project the caller cannot read (UL-1068)', async () => {
    const { service, repository, access } = setup([
      reminderRow(M1, RUN1),
      reminderRow(M2, RUN2),
      reminderRow(T1, GONE),
    ]);
    repository.findStandupRuns.mockResolvedValue([
      { id: RUN1, config: { projectId: OPEN_PROJECT } },
      { id: RUN2, config: { projectId: LEFT_PROJECT } },
    ]);

    const { items } = await service.list(BOB, { limit: 5 });

    expect(items[0]).toMatchObject({ entityId: RUN1, payload: { projectKey: 'WEB' } });
    for (const [index, id] of [M2, T1].entries()) {
      expect(items[index + 1]).toEqual({
        id,
        type: 'standup_reminder',
        entityType: 'STANDUP_RUN',
        entityId: '',
        payload: {},
        groupKey: null,
        createdAt: '2026-12-13T10:00:00.000Z',
        readAt: '2026-12-13T11:00:00.000Z',
        actor: null,
        message: null,
        task: null,
        pullRequest: null,
      });
    }
    expect(repository.findStandupRuns).toHaveBeenCalledExactlyOnceWith([RUN1, RUN2, GONE]);
    expect(
      (access as unknown as { listReadableProjectIds: unknown }).listReadableProjectIds,
    ).toHaveBeenCalledExactlyOnceWith({ id: BOB }, [OPEN_PROJECT, LEFT_PROJECT]);
  });

  it('reads no standup run for a page without reminders (UL-1068)', async () => {
    const { service, repository } = setup([row(M1, M1)]);
    await service.list(BOB, { limit: 5 });
    expect(repository.findStandupRuns).not.toHaveBeenCalled();
  });

  it('names a pull request only to whoever sees its repository now (UL-346)', async () => {
    const { service, repository, canSeeRepo } = setup([
      reviewRow(M1, PR1),
      reviewRow(T1, PR1),
      reviewRow(M2, PR2),
      reviewRow(T2, GONE),
    ]);
    repository.findPullRequests.mockResolvedValue([
      pullRequest(PR1, SEEN_REPO, 1),
      pullRequest(PR2, LOST_REPO, 2),
    ]);

    const { items } = await service.list(BOB, { limit: 5 });

    expect(items[0]).toMatchObject({
      entityId: PR1,
      actor: { name: 'Ann' },
      pullRequest: {
        id: PR1,
        number: 1,
        title: 'Change 1',
        repository: 'acme/web',
        url: 'https://github.com/acme/web/pull/1',
      },
    });
    // The id of the connection is not the client's business.
    expect(JSON.stringify(items)).not.toContain(SEEN_REPO);
    for (const hidden of items.slice(2)) {
      expect(hidden).toMatchObject({ entityId: '', actor: null, pullRequest: null });
      expect(hidden.payload).toEqual({});
    }
    expect(repository.findPullRequests).toHaveBeenCalledExactlyOnceWith([PR1, PR2, GONE]);
    expect(canSeeRepo.mock.calls).toEqual([
      [{ id: BOB }, SEEN_REPO],
      [{ id: BOB }, LOST_REPO],
    ]);
  });

  it('answers the last page without a cursor', async () => {
    const { service } = setup([row('0193b3a0-7c1e-7000-8000-000000000101', M1)]);

    await expect(service.list(BOB, { limit: 2 })).resolves.toMatchObject({ nextCursor: null });
  });
});

describe('NotificationCenterService.unreadCount (UL-342)', () => {
  it("returns the repository count of the caller's unread rows", async () => {
    const { service, repository } = setup([]);
    repository.countUnread.mockResolvedValue(7);

    await expect(service.unreadCount(BOB)).resolves.toEqual({ unreadCount: 7 });
    expect(repository.countUnread).toHaveBeenCalledWith(BOB);
  });
});

describe('NotificationCenterService read marks (UL-343)', () => {
  const id = '0193b3a0-7c1e-7000-8000-000000000201';

  it('answers the stored mark and publishes it only when this request changed the row', async () => {
    const { service, repository, realtime } = setup([]);
    const readAt = new Date('2026-12-21T10:00:00.000Z');
    repository.markRead.mockResolvedValue({ readAt, changed: true });

    await expect(service.markRead(BOB, id)).resolves.toEqual({ id, readAt: readAt.toISOString() });
    expect(repository.markRead).toHaveBeenCalledWith(BOB, id, expect.any(Date));
    expect(realtime.publish).toHaveBeenCalledWith('user:' + BOB, NOTIFICATION_READ_EVENT, {
      id,
      readAt: readAt.toISOString(),
    });
  });

  it('keeps a repeated read silent', async () => {
    const { service, repository, realtime } = setup([]);
    const readAt = new Date('2026-12-21T10:00:00.000Z');
    repository.markRead.mockResolvedValue({ readAt, changed: false });

    await expect(service.markRead(BOB, id)).resolves.toEqual({ id, readAt: readAt.toISOString() });
    expect(realtime.publish).not.toHaveBeenCalled();
  });

  it('answers 404 for a notification the caller does not own', async () => {
    const { service, repository, realtime } = setup([]);
    repository.markRead.mockResolvedValue(null);

    await expect(service.markRead(BOB, id)).rejects.toMatchObject({
      response: { statusCode: 404, code: 'notification.not_found' },
    });
    expect(realtime.publish).not.toHaveBeenCalled();
  });

  it('publishes the read-all cutoff only when rows changed', async () => {
    const { service, repository, realtime } = setup([]);
    repository.markAllRead.mockResolvedValue(2);

    const response = await service.markAllRead(BOB);

    expect(response.readCount).toBe(2);
    expect(repository.markAllRead).toHaveBeenCalledWith(BOB, new Date(response.upTo));
    expect(realtime.publish).toHaveBeenCalledWith('user:' + BOB, NOTIFICATION_READ_EVENT, {
      all: true,
      upTo: response.upTo,
    });
  });

  it('does not publish an empty read-all', async () => {
    const { service, repository, realtime } = setup([]);
    repository.markAllRead.mockResolvedValue(0);

    await expect(service.markAllRead(BOB)).resolves.toMatchObject({ readCount: 0 });
    expect(realtime.publish).not.toHaveBeenCalled();
  });
});
