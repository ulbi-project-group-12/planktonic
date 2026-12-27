import { ForbiddenException, NotFoundException } from '@nestjs/common';
import { describe, expect, it, vi } from 'vitest';
import type { AccessService } from '../../core/access/access.service.js';
import { apiError } from '../../core/errors/api-error.js';
import type { RealtimePublisher } from '../../core/realtime/realtime-publisher.js';
import type { PinRow, PinsRepository } from './pins.repository.js';
import { PinsService } from './pins.service.js';

const CHANNEL = '00000000-0000-7000-8000-000000000001';
const USER = '00000000-0000-7000-8000-000000000002';
const MESSAGE = '00000000-0000-7000-8000-000000000003';

const channel = {
  id: CHANNEL,
  type: 'PUBLIC' as const,
  workspaceId: '00000000-0000-7000-8000-000000000005',
  projectId: '00000000-0000-7000-8000-000000000006',
  name: 'channel',
  description: '',
  archivedAt: null,
};

const pinRow: PinRow = {
  channelId: CHANNEL,
  messageId: MESSAGE,
  pinnedById: USER,
  pinnedAt: new Date('2026-12-10T10:00:00.000Z'),
  message: {
    id: MESSAGE,
    seq: 7n,
    channelId: CHANNEL,
    authorId: USER,
    clientMsgId: '019a8f00-0000-7000-8000-000000000004',
    body: 'hello',
    createdAt: new Date('2026-12-10T09:00:00.000Z'),
    editedAt: null,
    deletedAt: null,
    deletedById: null,
    version: 1,
    forwardedFromId: null,
    forwardedChannelId: null,
    forwardedBody: null,
    forwardedCreatedAt: null,
    parentId: null,
    threadSeq: null,
    replyCount: 0,
    lastReplyAt: null,
    kind: 'USER',
  },
};

function setup({ canPin = true, readable = true, created = true, removed = true } = {}) {
  const repository = {
    pin: vi
      .fn<PinsRepository['pin']>()
      .mockResolvedValue({ row: pinRow, created, projectRepoId: null }),
    unpin: vi.fn<PinsRepository['unpin']>().mockResolvedValue(removed),
    list: vi.fn<PinsRepository['list']>().mockResolvedValue([pinRow]),
  };
  const access = {
    assertCanRead: vi.fn(() =>
      readable ? Promise.resolve(channel) : Promise.reject(apiError(404, 'channel.not_found')),
    ),
    can: vi.fn<AccessService['can']>().mockResolvedValue(canPin),
  };
  const realtime = {
    publishToChannel: vi.fn().mockResolvedValue(undefined),
    publishToPeople: vi.fn().mockResolvedValue(undefined),
  };
  const service = new PinsService(
    repository as unknown as PinsRepository,
    access as unknown as AccessService,
    realtime as unknown as RealtimePublisher,
  );
  return { service, repository, access, realtime };
}

describe('PinsService', () => {
  it('lists the pins with their messages in the API shape', async () => {
    const { service } = setup();

    const { pins } = await service.list(CHANNEL, USER);

    expect(pins).toHaveLength(1);
    expect(pins[0]).toMatchObject({
      channelId: CHANNEL,
      messageId: MESSAGE,
      pinnedById: USER,
      pinnedAt: '2026-12-10T10:00:00.000Z',
      message: { id: MESSAGE, seq: '7', body: 'hello' },
    });
  });

  it('checks the pin permission on the channel it read', async () => {
    const { service, access, repository } = setup();

    await service.pin(CHANNEL, MESSAGE, USER);

    expect(access.can).toHaveBeenCalledWith({ id: USER }, 'channel.message.pin', { channel });
    expect(repository.pin).toHaveBeenCalledWith(CHANNEL, MESSAGE, USER);
  });

  it('refuses changes without the pin permission (an archived channel) with 403', async () => {
    const { service, repository } = setup({ canPin: false });

    await expect(service.pin(CHANNEL, MESSAGE, USER)).rejects.toBeInstanceOf(ForbiddenException);
    await expect(service.unpin(CHANNEL, MESSAGE, USER)).rejects.toBeInstanceOf(ForbiddenException);
    expect(repository.pin).not.toHaveBeenCalled();
    expect(repository.unpin).not.toHaveBeenCalled();
  });

  it('hides an unreadable channel with 404 for every route', async () => {
    const { service, repository } = setup({ readable: false });

    await expect(service.list(CHANNEL, USER)).rejects.toBeInstanceOf(NotFoundException);
    await expect(service.pin(CHANNEL, MESSAGE, USER)).rejects.toBeInstanceOf(NotFoundException);
    await expect(service.unpin(CHANNEL, MESSAGE, USER)).rejects.toBeInstanceOf(NotFoundException);
    expect(repository.list).not.toHaveBeenCalled();
  });

  it('answers 404 message.not_found when the message is not an active one of the channel', async () => {
    const { service, repository } = setup();
    repository.pin.mockResolvedValue(null);

    await expect(service.pin(CHANNEL, MESSAGE, USER)).rejects.toMatchObject({
      status: 404,
      response: { code: 'message.not_found' },
    });
  });

  it('announces a new pin to the channel after the commit (UL-249)', async () => {
    const { service, realtime } = setup();

    const pin = await service.pin(CHANNEL, MESSAGE, USER);

    expect(realtime.publishToChannel).toHaveBeenCalledWith(CHANNEL, 'pin:added', { pin });
  });

  it.each([
    ['only while the channel is its notification channel', 'repo', 1],
    ['to nobody once the repository is disconnected', null, 0],
  ])('announces a pinned pull request message %s (UL-330)', async (_, projectRepoId, times) => {
    const { service, repository, realtime } = setup();
    const row = { ...pinRow, message: { ...pinRow.message, kind: 'GITHUB' as const } };
    repository.pin.mockResolvedValue({ row, created: true, projectRepoId });

    const pin = await service.pin(CHANNEL, MESSAGE, USER);

    expect(pin.message.body).toBe('hello');
    const sent = [{ channelId: CHANNEL, projectRepoId }, 'pin:added', { pin }];
    expect(realtime.publishToPeople.mock.calls).toEqual(times === 1 ? [sent] : []);
    expect(realtime.publishToChannel).not.toHaveBeenCalled();
  });

  it('announces nothing for a repeated pin or an unpin of a message that is not pinned', async () => {
    const { service, realtime } = setup({ created: false, removed: false });

    await service.pin(CHANNEL, MESSAGE, USER);
    await service.unpin(CHANNEL, MESSAGE, USER);

    expect(realtime.publishToChannel).not.toHaveBeenCalled();
  });

  it('announces a removed pin with lowercase ids', async () => {
    const { service, realtime } = setup();

    await service.unpin(CHANNEL.toUpperCase(), MESSAGE.toUpperCase(), USER);

    expect(realtime.publishToChannel).toHaveBeenCalledWith(CHANNEL, 'pin:removed', {
      channelId: CHANNEL,
      messageId: MESSAGE,
    });
  });

  it('announces nothing when the change is refused', async () => {
    const { service, realtime } = setup({ canPin: false });

    await expect(service.pin(CHANNEL, MESSAGE, USER)).rejects.toBeInstanceOf(ForbiddenException);

    expect(realtime.publishToChannel).not.toHaveBeenCalled();
  });
});
