import { Logger } from '@nestjs/common';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { AccessService } from '../../core/access/access.service.js';
import type { RealtimeRooms } from '../../core/realtime/realtime-rooms.js';
import type { ChannelsRepository } from './channels.repository.js';
import { ChannelsService } from './channels.service.js';

const CHANNEL = '019a8f00-0000-7000-8000-0000000000aa';
const USER = '019a8f00-0000-7000-8000-0000000000bb';
const ADMIN = '019a8f00-0000-7000-8000-0000000000cc';

const row = {
  id: CHANNEL,
  name: 'secret',
  description: '',
  type: 'PRIVATE' as const,
  archivedAt: null,
};

function setup() {
  const acceptInvite = vi.fn<ChannelsRepository['acceptInvite']>();
  const removeMember = vi.fn<ChannelsRepository['removeMember']>();
  const listReadableUserIds = vi.fn<AccessService['listReadableUserIds']>();
  const joinUsersToChannel = vi
    .fn<RealtimeRooms['joinUsersToChannel']>()
    .mockResolvedValue(undefined);
  const leaveUserFromChannels = vi
    .fn<RealtimeRooms['leaveUserFromChannels']>()
    .mockResolvedValue(undefined);
  const service = new ChannelsService(
    { acceptInvite, removeMember } as unknown as ChannelsRepository,
    { listReadableUserIds } as unknown as AccessService,
    { joinUsersToChannel, leaveUserFromChannels } as unknown as RealtimeRooms,
  );
  return {
    service,
    acceptInvite,
    removeMember,
    listReadableUserIds,
    joinUsersToChannel,
    leaveUserFromChannels,
  };
}

afterEach(() => {
  vi.restoreAllMocks();
});

describe('ChannelsService socket rooms', () => {
  it('leaves the lower-case room when the route names the channel in upper case', async () => {
    const { service, removeMember, listReadableUserIds, leaveUserFromChannels } = setup();
    removeMember.mockResolvedValue('removed');
    listReadableUserIds.mockResolvedValue([ADMIN]);

    await service.removeMember('team', CHANNEL.toUpperCase(), ADMIN, USER.toUpperCase());

    expect(listReadableUserIds).toHaveBeenCalledExactlyOnceWith(CHANNEL);
    expect(leaveUserFromChannels).toHaveBeenCalledExactlyOnceWith(USER, [CHANNEL]);
  });

  it('leaves the room anyway when the readers cannot be read after a removal', async () => {
    vi.spyOn(Logger.prototype, 'error').mockImplementation(() => undefined);
    const { service, removeMember, listReadableUserIds, leaveUserFromChannels } = setup();
    removeMember.mockResolvedValue('removed');
    listReadableUserIds.mockRejectedValue(new Error('db down'));

    await expect(service.removeMember('team', CHANNEL, ADMIN, USER)).resolves.toBeUndefined();

    expect(leaveUserFromChannels).toHaveBeenCalledExactlyOnceWith(USER, [CHANNEL]);
  });

  it('undoes a join when access was lost while the join was on its way', async () => {
    const {
      service,
      acceptInvite,
      listReadableUserIds,
      joinUsersToChannel,
      leaveUserFromChannels,
    } = setup();
    acceptInvite.mockResolvedValue(row);
    // Read before the join: a reader. Read after it: a removal has committed in between.
    listReadableUserIds.mockResolvedValueOnce([ADMIN, USER]).mockResolvedValueOnce([ADMIN]);

    await service.acceptInvite('team', CHANNEL, 'invite', USER);

    expect(joinUsersToChannel).toHaveBeenCalledExactlyOnceWith([USER], CHANNEL);
    expect(leaveUserFromChannels).toHaveBeenCalledExactlyOnceWith(USER, [CHANNEL]);
    expect(joinUsersToChannel.mock.invocationCallOrder[0]).toBeLessThan(
      leaveUserFromChannels.mock.invocationCallOrder[0]!,
    );
  });

  it('keeps the join when the recipient still reads the channel', async () => {
    const {
      service,
      acceptInvite,
      listReadableUserIds,
      joinUsersToChannel,
      leaveUserFromChannels,
    } = setup();
    acceptInvite.mockResolvedValue(row);
    listReadableUserIds.mockResolvedValue([ADMIN, USER]);

    await service.acceptInvite('team', CHANNEL, 'invite', USER.toUpperCase());

    expect(joinUsersToChannel).toHaveBeenCalledExactlyOnceWith([USER], CHANNEL);
    expect(leaveUserFromChannels).not.toHaveBeenCalled();
  });

  it('joins nobody when the readers cannot be read', async () => {
    vi.spyOn(Logger.prototype, 'error').mockImplementation(() => undefined);
    const { service, acceptInvite, listReadableUserIds, joinUsersToChannel } = setup();
    acceptInvite.mockResolvedValue(row);
    listReadableUserIds.mockRejectedValue(new Error('db down'));

    await expect(service.acceptInvite('team', CHANNEL, 'invite', USER)).resolves.toMatchObject({
      id: CHANNEL,
    });
    expect(joinUsersToChannel).not.toHaveBeenCalled();
  });
});
