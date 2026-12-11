// UL-442: a removal from a channel takes the user out of its call, after the removal commits.
import { describe, expect, it, vi } from 'vitest';
import type { AccessService } from '../../core/access/access.service.js';
import type { RealtimePublisher } from '../../core/realtime/realtime-publisher.js';
import { settingsStub } from '../../core/settings/settings.testing.js';
import type { VoiceRoomsService } from '../voice/voice-rooms.service.js';
import { WorkspaceSlug } from '@app/contracts';
import type { ChannelsRepository } from './channels.repository.js';
import { ChannelsService } from './channels.service.js';

const CHANNEL_ID = '0193A4F2-7C1D-7B3E-8F00-00000000000A';
const ADMIN_ID = '0193a4f2-0000-7000-8000-0000000000ad';
const TARGET_ID = '0193A4F2-0000-7000-8000-0000000000AA';
const SLUG = WorkspaceSlug.parse('team');

function setup() {
  const removeMember = vi.fn<ChannelsRepository['removeMember']>();
  const leaveChannel = vi.fn<ChannelsRepository['leaveChannel']>();
  const publish = vi.fn<RealtimePublisher['publish']>();
  const publishToChannel = vi
    .fn<RealtimePublisher['publishToChannel']>()
    .mockResolvedValue(undefined);
  const removeFromRooms = vi
    .fn<VoiceRoomsService['removeFromRooms']>()
    .mockResolvedValue(undefined);
  const service = new ChannelsService(
    { removeMember, leaveChannel } as unknown as ChannelsRepository,
    {} as AccessService,
    { publish, publishToChannel } as unknown as RealtimePublisher,
    { removeFromRooms } as unknown as VoiceRoomsService,
    settingsStub(),
  );
  return { service, removeMember, leaveChannel, removeFromRooms };
}

describe('ChannelsService: voice rooms on removal (UL-442)', () => {
  it('removes a member from the channel call once the removal is committed', async () => {
    const { service, removeMember, removeFromRooms } = setup();
    removeMember.mockImplementation(() => {
      expect(removeFromRooms).not.toHaveBeenCalled();
      return Promise.resolve('removed');
    });

    await service.removeMember('team', CHANNEL_ID, ADMIN_ID, TARGET_ID);

    expect(removeFromRooms).toHaveBeenCalledExactlyOnceWith([CHANNEL_ID.toLowerCase()], TARGET_ID);
  });

  it.each(['channel_not_found', 'forbidden', 'member_not_found'] as const)(
    'touches no call when the removal is refused (%s)',
    async (result) => {
      const { service, removeMember, removeFromRooms } = setup();
      removeMember.mockResolvedValue(result);

      await expect(service.removeMember('team', CHANNEL_ID, ADMIN_ID, TARGET_ID)).rejects.toThrow();
      expect(removeFromRooms).not.toHaveBeenCalled();
    },
  );

  it('takes a member who leaves out of the channel call', async () => {
    const { service, leaveChannel, removeFromRooms } = setup();
    leaveChannel.mockResolvedValue({
      result: 'removed',
      type: 'PRIVATE',
      successorId: undefined,
    });

    await service.leaveChannel(SLUG, CHANNEL_ID, TARGET_ID);

    expect(removeFromRooms).toHaveBeenCalledExactlyOnceWith([CHANNEL_ID.toLowerCase()], TARGET_ID);
  });
});
