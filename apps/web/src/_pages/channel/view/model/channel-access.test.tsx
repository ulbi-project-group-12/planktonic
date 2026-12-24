import { act, renderHook, waitFor } from '@testing-library/react';
import {
  type QueryClient,
  type QueryKey,
  QueryClientProvider,
  QueryObserver,
  useQuery,
} from '@tanstack/react-query';
import type { ReactNode } from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { applyChannelRemoved } from '@/entities/channel';
import { ApiError, createQueryClient, getChannelGetByIdQueryKey } from '@/shared/api';
import { useChannelRefused } from './channel-access';
import { linkedMessagesKey } from './linked-message';
import { messagesQueryKey } from './messages';
import { unreadWindowKey } from './unread-window';

const CHANNEL = '019a8f00-0000-7000-8000-0000000000c1';
const OTHER = '019a8f00-0000-7000-8000-0000000000c2';

const keysOf = (channelId: string) => ({
  live: messagesQueryKey(channelId),
  window: unreadWindowKey(channelId, '3'),
  lookup: [...linkedMessagesKey(channelId), 'm'] as const,
});
type Read = keyof ReturnType<typeof keysOf>;
const READS: Read[] = ['live', 'window', 'lookup'];

const refusal = (status: number, code: string) =>
  new ApiError(status, { statusCode: status, code, message: 'no' });

let queryClient: QueryClient;

/** The hook over three reads whose requests the test answers one by one. */
function setup(client = createQueryClient({ retry: false })) {
  queryClient = client;
  const requests: {
    read: Read;
    queryKey: QueryKey;
    ok: () => void;
    fail: (error: Error) => void;
  }[] = [];
  const useRead = (read: Read, channelId: string) =>
    useQuery({
      queryKey: keysOf(channelId)[read],
      enabled: false,
      queryFn: ({ queryKey }) =>
        new Promise((resolve, reject) => {
          requests.push({
            read,
            queryKey,
            ok: () => {
              resolve({ pages: [], pageParams: [] });
            },
            fail: reject,
          });
        }),
    });
  const hook = renderHook(
    ({ channelId }: { channelId: string }) => {
      const reads = {
        live: useRead('live', channelId),
        window: useRead('window', channelId),
        lookup: useRead('lookup', channelId),
      };
      return { refused: useChannelRefused(channelId), reads };
    },
    {
      initialProps: { channelId: CHANNEL },
      wrapper: ({ children }: { children: ReactNode }) => (
        <QueryClientProvider client={queryClient}>{children}</QueryClientProvider>
      ),
    },
  );
  const flush = () =>
    act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 5));
    });
  /** Until the read is over; the refusal store hears of it a tick later. */
  const settled = async (queryKey: QueryKey) => {
    await waitFor(() => {
      // The query itself can be gone by then.
      expect(queryClient.getQueryState(queryKey)?.fetchStatus ?? 'idle').toBe('idle');
    });
    await flush();
  };
  /** Sends a request; the answer settles it. */
  const ask = async (read: Read) => {
    const sent = requests.length;
    act(() => {
      void hook.result.current.reads[read].refetch();
    });
    const request = await waitFor(() => {
      const last = requests[sent];
      if (last?.read !== read) throw new Error('not sent');
      return last;
    });
    await flush();
    return {
      ok: async () => {
        request.ok();
        await settled(request.queryKey);
      },
      fail: async (error: Error) => {
        request.fail(error);
        await settled(request.queryKey);
      },
    };
  };
  return { ask, hook, refused: () => hook.result.current.refused };
}

describe('useChannelRefused', () => {
  afterEach(() => {
    queryClient.clear();
  });

  it.each(READS)('is set by a refusal of the %s read, and only by one', async (read) => {
    const { ask, refused } = setup();
    for (const error of [
      refusal(500, 'internal.unexpected'),
      refusal(404, 'message.not_found'),
      new TypeError('Failed to fetch'),
    ]) {
      await (await ask(read)).fail(error);
      expect(refused()).toBe(false);
    }
    for (const status of [401, 403, 404]) {
      await (await ask(read)).fail(refusal(status, 'channel.not_found'));
      expect(refused()).toBe(true);
      await (await ask(read)).ok();
      expect(refused()).toBe(false);
    }
  });

  it.each(READS.flatMap((first) => READS.map((second) => [first, second] as const)))(
    'a refusal of the %s read outlives what the %s one had asked before, and its failures',
    async (first, second) => {
      const { ask, refused } = setup();
      const late = first === second ? null : await ask(second);
      await (await ask(first)).fail(refusal(403, 'channel.forbidden'));
      await late?.ok();
      expect(refused()).toBe(true);
      await (await ask(second)).fail(refusal(500, 'internal.unexpected'));
      expect(refused()).toBe(true);
      await (await ask(second)).fail(new TypeError('Failed to fetch'));
      expect(refused()).toBe(true);
      // The feed and a window answer for themselves; a lookup is not repeated while refused.
      await (await ask(second)).ok();
      expect(refused()).toBe(first !== 'lookup' && first !== second);
      await (await ask(first)).ok();
      expect(refused()).toBe(false);
    },
  );

  it('keeps each refusal until its own read succeeds, in whatever order they come', async () => {
    const { ask, refused } = setup();
    await (await ask('live')).fail(refusal(403, 'channel.forbidden'));
    const live = await ask('live');
    await (await ask('window')).fail(refusal(403, 'channel.forbidden'));
    // Sent after the refusal of the feed: that one is over.
    await live.ok();
    expect(refused()).toBe(true);
    await (await ask('window')).ok();
    expect(refused()).toBe(false);
  });

  it('is ended by any later read once the refused window is gone', async () => {
    const { ask, refused } = setup();
    await (await ask('window')).fail(refusal(403, 'channel.forbidden'));
    act(() => {
      queryClient.removeQueries({ queryKey: keysOf(CHANNEL).window });
    });
    expect(refused()).toBe(true);
    await (await ask('live')).ok();
    expect(refused()).toBe(false);
  });

  it('takes a write into the refused feed for no answer, and reads the feed again', async () => {
    const { ask, refused } = setup();
    await (await ask('live')).fail(refusal(403, 'channel.forbidden'));
    const readAgain = vi.spyOn(queryClient, 'invalidateQueries');
    act(() => {
      queryClient.setQueryData(keysOf(CHANNEL).live, { pages: [], pageParams: [] });
    });
    await waitFor(() => {
      expect(readAgain).toHaveBeenCalledWith({ queryKey: keysOf(CHANNEL).live, exact: true });
    });
    expect(refused()).toBe(true);
  });

  it('counts a request that took the place of one from before the refusal', async () => {
    const { ask, refused } = setup();
    await (await ask('live')).ok();
    await ask('live');
    await (await ask('lookup')).fail(refusal(403, 'channel.forbidden'));
    await (await ask('live')).ok();
    expect(refused()).toBe(false);
  });

  it.each(READS)(
    'keeps a refusal of the %s read for the next visit, its query gone',
    async (read) => {
      const first = setup();
      const older = read === 'live' ? null : await first.ask('live');
      await (await first.ask(read)).fail(refusal(403, 'channel.forbidden'));
      first.hook.unmount();
      // Nobody is there: a window and a lookup go at once, an answer from before still comes.
      if (read !== 'live') queryClient.removeQueries({ queryKey: keysOf(CHANNEL)[read] });
      await older?.ok();
      const second = setup(queryClient);
      expect(second.refused()).toBe(true);
      await (await second.ask('live')).ok();
      expect(second.refused()).toBe(false);
      second.hook.unmount();
      expect(setup(queryClient).refused()).toBe(false);
    },
  );

  it('ends once nothing of the channel is cached any more, as at the end of a session', async () => {
    const first = setup();
    await (await first.ask('lookup')).fail(refusal(403, 'channel.forbidden'));
    first.hook.unmount();
    queryClient.clear();
    expect(setup(queryClient).refused()).toBe(false);
  });

  it('takes a removal from the channel for a refusal, until a read sent after it', async () => {
    const { ask, refused } = setup();
    // The page of the channel is still finding out: its rows stay in the cache meanwhile.
    const page = new QueryObserver(queryClient, {
      queryKey: getChannelGetByIdQueryKey('dev', CHANNEL),
      queryFn: () => new Promise(() => {}),
    }).subscribe(() => undefined);
    const live = await ask('live');
    const lookup = await ask('lookup');
    act(() => {
      void applyChannelRemoved(queryClient, { channelIds: [OTHER] });
    });
    expect(refused()).toBe(false);
    act(() => {
      void applyChannelRemoved(queryClient, { channelIds: [CHANNEL.toUpperCase()] });
    });
    await waitFor(() => {
      expect(refused()).toBe(true);
    });
    await lookup.ok();
    await live.ok();
    expect(queryClient.getQueryData(keysOf(CHANNEL).lookup)).toBeUndefined();
    expect(refused()).toBe(true);
    await (await ask('live')).ok();
    expect(refused()).toBe(false);
    page();
  });

  it('is of one client: another tab or session finds out by itself', async () => {
    const first = setup();
    await (await first.ask('lookup')).fail(refusal(403, 'channel.forbidden'));
    expect(first.refused()).toBe(true);
    expect(setup().refused()).toBe(false);
  });

  it('is of its own channel, and knows a refusal from an earlier visit', async () => {
    const { ask, hook, refused } = setup();
    await (await ask('live')).fail(refusal(403, 'channel.forbidden'));
    hook.rerender({ channelId: OTHER });
    expect(refused()).toBe(false);
    hook.rerender({ channelId: CHANNEL });
    expect(refused()).toBe(true);
  });
});
