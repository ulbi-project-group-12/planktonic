import { describe, expect, it, vi } from 'vitest';
import { READ_UPDATED_EVENT } from '@app/contracts';
import type { AccessService } from '../../core/access/access.service.js';
import type { RealtimePublisher } from '../../core/realtime/realtime-publisher.js';
import { ReadStateRepository } from './read-state.repository.js';
import { ReadStateService } from './read-state.service.js';

const CHANNEL = '00000000-0000-7000-8000-000000000001';
const USER = '00000000-0000-7000-8000-000000000002';

const channel = {
  id: CHANNEL,
  type: 'PUBLIC' as const,
  workspaceId: '00000000-0000-7000-8000-000000000005',
  projectId: '00000000-0000-7000-8000-000000000006',
  name: 'channel',
  description: '',
  archivedAt: null,
};

function setup() {
  const repository = {
    markRead: vi.fn<ReadStateRepository['markRead']>().mockResolvedValue({
      lastReadSeq: 50n,
      unreadCount: 2n,
      mentionCount: 1n,
    }),
  };
  const access = { assertCanRead: vi.fn().mockResolvedValue(channel) };
  const realtime = { publish: vi.fn() };
  const service = new ReadStateService(
    repository as unknown as ReadStateRepository,
    access as unknown as AccessService,
    realtime as unknown as RealtimePublisher,
  );
  return { service, repository, access, realtime };
}

describe('ReadStateService', () => {
  it('answers with the stored counts and publishes them to the caller (UL-787)', async () => {
    const { service, repository, access, realtime } = setup();

    await expect(service.markRead(CHANNEL, USER, '50')).resolves.toEqual({
      channelId: CHANNEL,
      lastReadSeq: '50',
      unreadCount: 2,
      mentionCount: 1,
    });
    expect(access.assertCanRead).toHaveBeenCalledWith({ id: USER }, CHANNEL);
    expect(repository.markRead).toHaveBeenCalledWith(USER, CHANNEL, 50n);
    expect(realtime.publish).toHaveBeenCalledWith(`user:${USER}`, READ_UPDATED_EVENT, {
      channelId: CHANNEL,
      lastReadSeq: '50',
      unreadCount: 2,
      mentionCount: 1,
    });
  });
});
