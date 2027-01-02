// UL-767: removing or leaving a channel writes its durable voice revocation inside the removal
// transaction (through a repository callback), never in a post-commit in-process retry.
import { describe, expect, it, vi } from 'vitest';
import { WorkspaceSlug } from '@app/contracts';
import type { Prisma } from '../../generated/prisma/client.js';
import type { AccessService } from '../../core/access/access.service.js';
import type { UserRateLimits } from '../../core/rate-limit/user-rate-limits.js';
import type { RealtimePublisher } from '../../core/realtime/realtime-publisher.js';
import { settingsStub } from '../../core/settings/settings.testing.js';
import type { VoiceRevocationService } from '../voice/voice-revocation.service.js';
import type { ChannelsRepository } from './channels.repository.js';
import { ChannelsService } from './channels.service.js';

const CHANNEL_ID = '0193A4F2-7C1D-7B3E-8F00-00000000000A';
const ADMIN_ID = '0193a4f2-0000-7000-8000-0000000000ad';
const TARGET_ID = '0193A4F2-0000-7000-8000-0000000000AA';
const SLUG = WorkspaceSlug.parse('team');
const TX = { marker: 'tx' } as unknown as Prisma.TransactionClient;

function setup() {
  const removeMember = vi.fn<ChannelsRepository['removeMember']>();
  const leaveChannel = vi.fn<ChannelsRepository['leaveChannel']>();
  const acceptInvite = vi.fn<ChannelsRepository['acceptInvite']>();
  const publish = vi.fn<RealtimePublisher['publish']>();
  const publishToChannel = vi
    .fn<RealtimePublisher['publishToChannel']>()
    .mockResolvedValue(undefined);
  const record = vi.fn<VoiceRevocationService['record']>().mockResolvedValue(undefined);
  const rotate = vi.fn<VoiceRevocationService['rotate']>().mockResolvedValue(undefined);
  const service = new ChannelsService(
    { removeMember, leaveChannel, acceptInvite } as unknown as ChannelsRepository,
    {} as AccessService,
    { publish, publishToChannel } as unknown as RealtimePublisher,
    { record, rotate } as unknown as VoiceRevocationService,
    settingsStub(),
    {} as UserRateLimits,
  );
  return { service, removeMember, leaveChannel, acceptInvite, publish, record, rotate };
}

describe('ChannelsService: durable voice revocation (UL-767)', () => {
  it('records a revocation inside the channel removal transaction', async () => {
    const { service, removeMember, record, publish } = setup();
    removeMember.mockImplementation(
      async (_slug, _channelId, _actorId, _targetId, afterRemoved) => {
        await afterRemoved?.(TX, [CHANNEL_ID.toLowerCase()]);
        return 'removed';
      },
    );

    await service.removeMember('team', CHANNEL_ID, ADMIN_ID, TARGET_ID);

    expect(record).toHaveBeenCalledExactlyOnceWith(TX, {
      channelIds: [CHANNEL_ID.toLowerCase()],
      userId: TARGET_ID.toLowerCase(),
    });
    expect(record.mock.invocationCallOrder[0]).toBeLessThan(
      publish.mock.invocationCallOrder[0] ?? Infinity,
    );
  });

  it('fails the request (rolls back the removal) when the transactional record fails', async () => {
    const { service, removeMember, record, publish } = setup();
    record.mockRejectedValue(new Error('db write failed'));
    removeMember.mockImplementation(
      async (_slug, _channelId, _actorId, _targetId, afterRemoved) => {
        await afterRemoved?.(TX, [CHANNEL_ID.toLowerCase()]);
        return 'removed';
      },
    );

    await expect(service.removeMember('team', CHANNEL_ID, ADMIN_ID, TARGET_ID)).rejects.toThrow(
      'db write failed',
    );
    expect(publish).not.toHaveBeenCalled();
  });

  it.each(['channel_not_found', 'forbidden', 'member_not_found'] as const)(
    'touches no voice record when the removal is refused (%s)',
    async (result) => {
      const { service, removeMember, record } = setup();
      removeMember.mockResolvedValue(result);

      await expect(service.removeMember('team', CHANNEL_ID, ADMIN_ID, TARGET_ID)).rejects.toThrow();
      expect(record).not.toHaveBeenCalled();
    },
  );

  it('records a revocation when a member leaves PRIVATE or GROUP', async () => {
    const { service, leaveChannel, record } = setup();
    for (const type of ['PRIVATE', 'GROUP'] as const) {
      leaveChannel.mockImplementationOnce(async (_slug, _channelId, _userId, afterRemoved) => {
        await afterRemoved?.(TX, [CHANNEL_ID.toLowerCase()]);
        return { result: 'removed', type, successorId: undefined };
      });

      await service.leaveChannel(SLUG, CHANNEL_ID, TARGET_ID);

      expect(record).toHaveBeenLastCalledWith(TX, {
        channelIds: [CHANNEL_ID.toLowerCase()],
        userId: TARGET_ID.toLowerCase(),
      });
    }
    expect(record).toHaveBeenCalledTimes(2);
  });

  it('rotates generation when a PRIVATE invite acceptance actually grants membership', async () => {
    const { service, acceptInvite, rotate } = setup();
    acceptInvite.mockImplementation(async (_slug, channelId, _inviteId, _userId, afterGranted) => {
      await afterGranted?.(TX, [channelId.toLowerCase()]);
      return {
        id: channelId.toLowerCase(),
        type: 'PRIVATE' as const,
        name: 'secret',
        description: '',
        archivedAt: null,
      };
    });

    await service.acceptInvite(
      'team',
      CHANNEL_ID,
      '0193a4f2-0000-7000-8000-0000000000cc',
      TARGET_ID,
    );

    expect(rotate).toHaveBeenCalledExactlyOnceWith(TX, {
      channelIds: [CHANNEL_ID.toLowerCase()],
      userId: TARGET_ID.toLowerCase(),
    });
  });
});
