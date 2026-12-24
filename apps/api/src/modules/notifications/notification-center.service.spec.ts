import { describe, expect, it, vi } from 'vitest';
import type { AccessService } from '../../core/access/access.service.js';
import { NotificationCenterService } from './notification-center.service.js';
import type { NotificationRow, NotificationsRepository } from './notifications.repository.js';

const BOB = '0193b3a0-7c1e-7000-8000-0000000000b2';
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

function setup(rows: NotificationRow[]) {
  const repository = {
    list: vi.fn().mockResolvedValue(rows),
    findMessages: vi.fn().mockResolvedValue([message(M1, READABLE), message(M2, CLOSED)]),
    countUnread: vi.fn(),
  };
  const access = { listAllReadableChannelIds: vi.fn().mockResolvedValue([READABLE]) };
  const service = new NotificationCenterService(
    repository as unknown as NotificationsRepository,
    access as unknown as AccessService,
  );
  return { service, repository };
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

  it('leaves the activity out of a digest of a channel the caller cannot read (UL-347)', async () => {
    const digest = (entityId: string) => ({
      ...row(entityId, entityId),
      type: 'thread_replies',
      payload: { channelId: CLOSED, rootMessageId: entityId, count: 3, authorIds: [BOB] },
    });
    const { service } = setup([digest(M1), digest(M2)]);

    const { items } = await service.list(BOB, { limit: 2 });

    expect(items[0]?.payload).toMatchObject({ count: 3, authorIds: [BOB] });
    expect(items[1]?.payload).toEqual({ channelId: CLOSED, rootMessageId: M2 });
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
