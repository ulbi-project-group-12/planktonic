import { QueryObserver } from '@tanstack/react-query';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { CHANNEL_REMOVED_EVENT, type ListDecisionsResponse } from '@app/contracts';
import { createQueryClient, getDecisionListQueryKey } from '@/shared/api';
import { subscribeToDecisionSources } from './live-sources';

const LOST = '0198e99f-5b4d-7b3f-b58f-0e675c876ea1';
const KEPT = '0198e99f-5b4d-7b3f-b58f-0e675c876ea2';
const MESSAGE = '0198e99f-5b4d-7b3f-b58f-0e675c876eb1';
const queryKey = getDecisionListQueryKey('team', 'WEB');

const from = (channelId: string | null) => ({
  title: 'Use PostgreSQL',
  sourceMessage: channelId && {
    messageId: MESSAGE,
    channelId,
    deleted: false,
    channelReadable: true,
  },
});
const HIDDEN = {
  title: 'Use PostgreSQL',
  sourceMessage: { messageId: null, channelId: null, deleted: false, channelReadable: false },
};

/** The same, saved from a thread (UL-378). */
const fromThread = (channelId: string) => ({
  title: 'Use PostgreSQL',
  sourceMessage: null,
  sourceThread: { rootId: MESSAGE, channelId, deleted: true, channelReadable: true },
});

const cleanups: (() => void)[] = [];
afterEach(() => {
  for (const cleanup of cleanups.splice(0)) cleanup();
});

/** An open list whose reads stay unanswered until the test answers them, by their order. */
function open(cached?: unknown[]) {
  const queryClient = createQueryClient({ retry: false });
  if (cached) queryClient.setQueryData(queryKey, cached);
  const reads: ((answer: unknown) => void)[] = [];
  const observer = new QueryObserver(queryClient, {
    queryKey,
    queryFn: () => new Promise<unknown>((resolve) => reads.push(resolve)),
    staleTime: Infinity,
  });
  cleanups.push(observer.subscribe(() => undefined));

  const handlers = new Map<string, (payload: unknown) => void>();
  const socket = {
    on: (event: string, handler: (payload: unknown) => void) => handlers.set(event, handler),
    off: (event: string) => handlers.delete(event),
  };
  const stop = subscribeToDecisionSources(
    'team',
    'WEB',
    queryClient,
    socket as unknown as Parameters<typeof subscribeToDecisionSources>[3],
  );
  cleanups.push(stop);
  return {
    queryClient,
    reads,
    handlers,
    stop,
    lose: (...channelIds: string[]) => handlers.get(CHANNEL_REMOVED_EVENT)?.({ channelIds }),
    shown: () => queryClient.getQueryData<ListDecisionsResponse>(queryKey),
  };
}

describe('subscribeToDecisionSources', () => {
  it('drops the ids of a lost channel at once and reads the list again', async () => {
    const { lose, shown, reads } = open([from(LOST), from(KEPT), from(null)]);

    lose(LOST);

    expect(shown()).toEqual([HIDDEN, from(KEPT), from(null)]);
    await vi.waitFor(() => {
      expect(reads).toHaveLength(1);
    });
  });

  it('drops the ids of a thread in a lost channel, and that its root was deleted', () => {
    const { lose, shown } = open([fromThread(LOST), fromThread(KEPT)]);
    lose(LOST);
    expect(shown()).toEqual([
      {
        title: 'Use PostgreSQL',
        sourceMessage: null,
        sourceThread: { rootId: null, channelId: null, deleted: false, channelReadable: false },
      },
      fromThread(KEPT),
    ]);
  });

  it('keeps the ids away when the read that follows never answers or an older one does', async () => {
    const { lose, shown, reads, queryClient } = open([from(LOST)]);
    void queryClient.refetchQueries({ queryKey });
    await vi.waitFor(() => {
      expect(reads).toHaveLength(1);
    });

    lose(LOST);
    await vi.waitFor(() => {
      expect(reads).toHaveLength(2);
    });
    reads[0]?.([from(LOST)]);
    await Promise.resolve();
    expect(shown()).toEqual([HIDDEN]);
  });

  it('replaces a first load, which may have been read before the loss', async () => {
    const { lose, shown, reads } = open();
    expect(reads).toHaveLength(1);

    lose(LOST);
    await vi.waitFor(() => {
      expect(reads).toHaveLength(2);
    });
    reads[0]?.([from(LOST)]);
    reads[1]?.([HIDDEN]);
    await vi.waitFor(() => {
      expect(shown()).toEqual([HIDDEN]);
    });
  });

  it('leaves the list alone for another channel, an invalid payload and after the page closed', async () => {
    const { lose, shown, reads, handlers, stop } = open([from(KEPT)]);
    lose(LOST);
    handlers.get(CHANNEL_REMOVED_EVENT)?.({ channelIds: 'nope' });
    await Promise.resolve();
    expect(reads).toHaveLength(0);
    expect(shown()).toEqual([from(KEPT)]);

    stop();
    expect(handlers.size).toBe(0);
  });
});
