import { describe, expect, it, vi } from 'vitest';
import type { NotificationLevel } from '@app/contracts';
import type { OutboxService } from '../../core/outbox/outbox.service.js';
import type { Prisma } from '../../generated/prisma/client.js';
import type { NotificationLevelRepository } from './notification-level.repository.js';
import { NotificationService, type NotifyInput } from './notification.service.js';
import type { NotificationsRepository } from './notifications.repository.js';

const ANN = '0193b3a0-7c1e-7000-8000-0000000000a1';
const BOB = '0193b3a0-7c1e-7000-8000-0000000000b2';
const WORKSPACE = '0193b3a0-7c1e-7000-8000-000000000010';
const MESSAGE = '0193b3a0-7c1e-7000-8000-000000000020';
const CHANNEL = '0193b3a0-7c1e-7000-8000-000000000011';
const NOTIFICATION = '0193b3a0-7c1e-7000-8000-000000000030';
const OWN_TX = { tx: 'own' } as unknown as Prisma.TransactionClient;

function setup(inserted: boolean[] = [true], level: NotificationLevel = 'ALL') {
  const queue = [...inserted];
  // As the repository: the event is added for a written row only, in the transaction of the row.
  const insertUnlessDuplicate = vi.fn<NotificationsRepository['insertUnlessDuplicate']>(
    async (_row, onCreated, client) => {
      if (queue.shift() !== true) return null;
      await onCreated(client ?? OWN_TX, NOTIFICATION);
      return NOTIFICATION;
    },
  );
  const add = vi.fn().mockResolvedValue({ id: 'event' });
  const repository = { insertUnlessDuplicate } as unknown as NotificationsRepository;
  const find = vi.fn().mockResolvedValue(level);
  const findMany = vi.fn().mockResolvedValue(new Map([[BOB, level]]));
  const levels = { find, findMany } as unknown as NotificationLevelRepository;
  return {
    service: new NotificationService(repository, levels, { add } as unknown as OutboxService),
    add,
    insertUnlessDuplicate,
    find,
    findMany,
  };
}

const input: NotifyInput = {
  userId: BOB,
  actorId: ANN,
  workspaceId: WORKSPACE,
  type: 'mention',
  entityType: 'MESSAGE',
  entityId: MESSAGE,
  payload: { messageId: MESSAGE },
  dedupeKey: `mention:${MESSAGE}`,
};

describe('NotificationService.notify (UL-341)', () => {
  it('inserts the row through the unique index and reports a repeat as a duplicate', async () => {
    const { service, insertUnlessDuplicate } = setup([true, false]);

    await expect(service.notify(input)).resolves.toBe('created');
    await expect(service.notify(input)).resolves.toBe('duplicate');

    expect(insertUnlessDuplicate).toHaveBeenCalledTimes(2);
    expect(insertUnlessDuplicate).toHaveBeenCalledWith(
      {
        userId: BOB,
        workspaceId: WORKSPACE,
        actorId: ANN,
        type: 'mention',
        entityType: 'MESSAGE',
        entityId: MESSAGE,
        payload: { messageId: MESSAGE },
        dedupeKey: `mention:${MESSAGE}`,
        groupKey: null,
      },
      expect.any(Function),
      undefined,
    );
  });

  it('adds notification.created only when the row was created, in the transaction of the row', async () => {
    const { service, add } = setup([true, false, true]);
    const tx = { tx: 'caller' } as unknown as Prisma.TransactionClient;

    await service.notify(input);
    await service.notify(input);
    expect(add).toHaveBeenCalledExactlyOnceWith(OWN_TX, 'notification.created', {
      notificationId: NOTIFICATION,
    });

    await service.notify({ ...input, type: 'thread_replies' }, undefined, tx);
    expect(add).toHaveBeenLastCalledWith(tx, 'notification.created', {
      notificationId: NOTIFICATION,
    });
  });

  it('never notifies the actor about their own action, whatever the letter case', async () => {
    const { service, insertUnlessDuplicate } = setup();

    await expect(service.notify({ ...input, userId: ANN.toUpperCase() })).resolves.toBe(
      'own_action',
    );
    expect(insertUnlessDuplicate).not.toHaveBeenCalled();
  });

  it('notifies anyone when there is no actor (the scheduler)', async () => {
    const { service } = setup();

    await expect(service.notify({ ...input, actorId: null })).resolves.toBe('created');
  });

  it('refuses a key with user-visible text or spaces', async () => {
    const { service, insertUnlessDuplicate } = setup();

    await expect(service.notify({ ...input, dedupeKey: 'mention: hello there' })).rejects.toThrow();
    expect(insertUnlessDuplicate).not.toHaveBeenCalled();
  });
});

describe('NotificationService.notify, channel levels (UL-348)', () => {
  const inChannel: NotifyInput = { ...input, channelId: CHANNEL };
  const reply: NotifyInput = { ...inChannel, type: 'thread_replies' };

  it.each([
    ['ALL', 'created', 'created'],
    ['MENTIONS', 'created', 'muted'],
    ['NONE', 'muted', 'muted'],
  ] as const)('at %s: a mention is %s, thread replies are %s', async (level, mention, replies) => {
    const { service, insertUnlessDuplicate, find } = setup([true, true], level);

    await expect(service.notify(inChannel)).resolves.toBe(mention);
    await expect(service.notify(reply)).resolves.toBe(replies);

    expect(find).toHaveBeenCalledWith(BOB, CHANNEL);
    expect(insertUnlessDuplicate).toHaveBeenCalledTimes(
      [mention, replies].filter((outcome) => outcome === 'created').length,
    );
  });

  it('never mutes a type addressed to the person, or a notification without a channel', async () => {
    const { service, find } = setup([true, true], 'NONE');

    await expect(service.notify({ ...inChannel, type: 'standup_reminder' })).resolves.toBe(
      'created',
    );
    await expect(service.notify(input)).resolves.toBe('created');
    expect(find).not.toHaveBeenCalled();
  });

  it('uses levels read for the whole batch, with no query per recipient', async () => {
    const { service, find, findMany } = setup([true], 'NONE');
    const levels = await service.channelLevels(CHANNEL, [BOB.toUpperCase(), ANN]);

    await expect(service.notify(inChannel, levels)).resolves.toBe('muted');
    // Not in the map: never changed the level, so notified as before.
    await expect(
      service.notify({ ...inChannel, userId: ANN, actorId: null }, levels),
    ).resolves.toBe('created');
    expect(findMany).toHaveBeenCalledExactlyOnceWith([BOB, ANN], CHANNEL, undefined);
    expect(find).not.toHaveBeenCalled();
  });
});
