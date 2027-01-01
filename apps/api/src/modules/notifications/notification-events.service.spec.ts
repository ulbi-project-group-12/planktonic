import { describe, expect, it, vi } from 'vitest';
import { NOTIFICATION_NEW_EVENT, type NotificationItem } from '@app/contracts';
import type { RealtimePublisher } from '../../core/realtime/realtime-publisher.js';
import type { NotificationCenterService } from './notification-center.service.js';
import { NotificationEventsService } from './notification-events.service.js';
import type { NotificationsRepository, NotificationRow } from './notifications.repository.js';

const USER = '019a8f00-0000-7000-8000-0000000000aa';

function row(id: string): NotificationRow {
  return {
    id,
    type: 'mention',
    entityType: 'MESSAGE',
    entityId: '019a8f00-0000-7000-8000-0000000000bb',
    payload: {},
    groupKey: null,
    createdAt: new Date('2026-12-21T10:00:00.000Z'),
    readAt: null,
    actor: null,
  };
}

function item(id: string): NotificationItem {
  return {
    id,
    type: 'mention',
    entityType: 'MESSAGE',
    entityId: '019a8f00-0000-7000-8000-0000000000bb',
    payload: {},
    groupKey: null,
    createdAt: '2026-12-21T10:00:00.000Z',
    readAt: null,
    actor: null,
    message: null,
    task: null,
    pullRequest: null,
  };
}

function setup(rows: (NotificationRow | null)[]) {
  const findByDedupeKey = vi.fn();
  for (const row of rows) findByDedupeKey.mockResolvedValueOnce(row);
  const repository = { findByDedupeKey } as unknown as NotificationsRepository;
  const itemsForRows = vi.fn((_userId: string, rows: NotificationRow[]) =>
    Promise.resolve(rows.map((row) => item(row.id))),
  );
  const center = { itemsForRows } as unknown as NotificationCenterService;
  const publish = vi.fn();
  const realtime = { publish } as unknown as RealtimePublisher;
  const service = new NotificationEventsService(center, repository, realtime);
  return { service, findByDedupeKey, itemsForRows, publish };
}

describe('NotificationEventsService (UL-342)', () => {
  it("publishes the center's item to the recipient's user room", async () => {
    const { service, publish, itemsForRows } = setup([row('n1')]);

    await service.publishNew([{ userId: USER, dedupeKey: 'mention:m1' }]);

    expect(publish).toHaveBeenCalledTimes(1);
    expect(publish).toHaveBeenCalledWith(`user:${USER}`, NOTIFICATION_NEW_EVENT, {
      notification: item('n1'),
    });
    expect(itemsForRows).toHaveBeenCalledWith(USER, [row('n1')]);
  });

  it('announces every entry and lowercases the user id for the lookup', async () => {
    const { service, publish, findByDedupeKey } = setup([row('n1'), row('n2')]);

    await service.publishNew([
      { userId: USER.toUpperCase(), dedupeKey: 'mention:m1' },
      { userId: USER, dedupeKey: 'mention:m2' },
    ]);

    expect(findByDedupeKey).toHaveBeenNthCalledWith(1, USER, 'mention:m1');
    expect(publish).toHaveBeenCalledTimes(2);
  });

  it('skips a row that is not there and still announces the rest', async () => {
    const { service, publish } = setup([null, row('n2')]);

    await service.publishNew([
      { userId: USER, dedupeKey: 'mention:missing' },
      { userId: USER, dedupeKey: 'mention:m2' },
    ]);

    expect(publish).toHaveBeenCalledTimes(1);
  });

  it('does not throw when the read fails: the event is best effort', async () => {
    const findByDedupeKey = vi.fn().mockRejectedValue(new Error('database down'));
    const repository = { findByDedupeKey } as unknown as NotificationsRepository;
    const center = { itemsForRows: vi.fn() } as unknown as NotificationCenterService;
    const publish = vi.fn();
    const service = new NotificationEventsService(center, repository, {
      publish,
    } as unknown as RealtimePublisher);

    await expect(
      service.publishNew([{ userId: USER, dedupeKey: 'mention:m1' }]),
    ).resolves.toBeUndefined();
    expect(publish).not.toHaveBeenCalled();
  });
});
