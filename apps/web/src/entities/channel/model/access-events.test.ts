import { describe, expect, it, vi } from 'vitest';
import { CHANNEL_REMOVED_EVENT } from '@app/contracts';
import {
  createQueryClient,
  getChannelGetByIdQueryKey,
  getChannelListMembersQueryKey,
  getChannelListQueryKey,
  getMessagesListQueryKey,
  type AppSocket,
} from '@/shared/api';
import { applyChannelRemoved, subscribeToChannelAccess } from './access-events';

const LOST = '0190f5a2-7c1e-7b3a-9f4d-2a6b8c1d0e5f';
const KEPT = '0190f5a2-7c1e-7b3a-9f4d-2a6b8c1d0e60';

function seeded() {
  const queryClient = createQueryClient({ retry: false });
  const keys = {
    list: getChannelListQueryKey('team', 'WEB'),
    lostDetail: getChannelGetByIdQueryKey('team', LOST),
    keptDetail: getChannelGetByIdQueryKey('team', KEPT),
    lostFeed: getMessagesListQueryKey(LOST, { limit: '50' }),
    keptFeed: getMessagesListQueryKey(KEPT, { limit: '50' }),
    lostMembers: getChannelListMembersQueryKey('team', LOST),
  };
  for (const key of Object.values(keys)) queryClient.setQueryData(key, { cached: true });
  return { queryClient, keys };
}

describe('applyChannelRemoved', () => {
  it('refetches channel lists and the lost channel, and drops its feed and roster', async () => {
    const { queryClient, keys } = seeded();

    await applyChannelRemoved(queryClient, { channelIds: [LOST.toUpperCase()] });

    const state = (key: readonly unknown[]) => queryClient.getQueryState(key);
    expect(state(keys.list)?.isInvalidated).toBe(true);
    expect(state(keys.lostDetail)?.isInvalidated).toBe(true);
    expect(state(keys.lostFeed)).toBeUndefined();
    expect(state(keys.lostMembers)).toBeUndefined();
    // Other channels keep their cache.
    expect(state(keys.keptDetail)?.isInvalidated).toBe(false);
    expect(state(keys.keptFeed)?.isInvalidated).toBe(false);
  });

  it('ignores an invalid payload', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const { queryClient, keys } = seeded();

    await applyChannelRemoved(queryClient, { channelIds: [] });

    expect(queryClient.getQueryState(keys.list)?.isInvalidated).toBe(false);
    expect(queryClient.getQueryData(keys.lostFeed)).toEqual({ cached: true });
    warn.mockRestore();
  });
});

describe('subscribeToChannelAccess', () => {
  it('listens to channel:removed until unsubscribed', () => {
    const listeners = new Set<(payload: unknown) => void>();
    const socket = {
      on: vi.fn((_event: string, listener: (payload: unknown) => void) => {
        listeners.add(listener);
      }),
      off: vi.fn((_event: string, listener: (payload: unknown) => void) => {
        listeners.delete(listener);
      }),
    } as unknown as Pick<AppSocket, 'on' | 'off'>;
    const { queryClient } = seeded();

    const unsubscribe = subscribeToChannelAccess(queryClient, socket);
    expect(socket.on).toHaveBeenCalledWith(CHANNEL_REMOVED_EVENT, expect.any(Function));
    expect(listeners.size).toBe(1);
    unsubscribe();
    expect(listeners.size).toBe(0);
  });
});
