import { ForbiddenException, NotFoundException } from '@nestjs/common';
import { describe, expect, it, vi } from 'vitest';
import type { AccessService } from '../../core/access/access.service.js';
import { apiError } from '../../core/errors/api-error.js';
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
  },
};

function setup({ canPin = true, readable = true } = {}) {
  const repository = {
    pin: vi.fn<PinsRepository['pin']>().mockResolvedValue(pinRow),
    unpin: vi.fn<PinsRepository['unpin']>().mockResolvedValue(undefined),
    list: vi.fn<PinsRepository['list']>().mockResolvedValue([pinRow]),
  };
  const access = {
    assertCanRead: vi.fn(() =>
      readable ? Promise.resolve(channel) : Promise.reject(apiError(404, 'channel.not_found')),
    ),
    can: vi.fn<AccessService['can']>().mockResolvedValue(canPin),
  };
  const service = new PinsService(
    repository as unknown as PinsRepository,
    access as unknown as AccessService,
  );
  return { service, repository, access };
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
});
