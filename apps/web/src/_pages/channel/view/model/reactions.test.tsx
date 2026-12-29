import { type InfiniteData, QueryClientProvider } from '@tanstack/react-query';
import { act, renderHook, waitFor } from '@testing-library/react';
import { HttpResponse, delay, http } from 'msw';
import type { ReactNode } from 'react';
import { describe, expect, it, vi } from 'vitest';
import type { GetMessagesResponse, MessageReaction, MessageResponse } from '@app/contracts';
import { createQueryClient } from '@/shared/api';
import { server } from '@/shared/api-mocks-node';
import { messagesQueryKey } from './messages';
import {
  applyReactionChangedEvent,
  subscribeToChannelReactions,
  updateMessageReactions,
  useToggleReaction,
} from './reactions';
import { unreadWindowKey } from './unread-window';
import {
  goOffline,
  holdAnswer,
  holdCancelQueries,
  leaveFromAnotherTab,
  startTestSession,
} from '@/shared/lib/testing';

const CHANNEL = '00000000-0000-7000-8000-0000000000c1';
const ROUTE = '*/api/channels/:channelId/messages/:messageId/reactions/:emoji';

function msg(n: number, reactions?: MessageReaction[]): MessageResponse {
  return {
    id: `00000000-0000-7000-8000-00000000010${String(n)}`,
    seq: String(n),
    channelId: CHANNEL,
    authorId: '00000000-0000-7000-8000-0000000000a1',
    clientMsgId: `00000000-0000-7000-8000-00000000020${String(n)}`,
    body: `message ${String(n)}`,
    createdAt: '2026-12-10T10:00:00.000Z',
    version: 1,
    editedAt: null,
    deletedAt: null,
    deletedByModerator: false,
    ...(reactions === undefined ? {} : { reactions }),
  };
}

type Feed = InfiniteData<GetMessagesResponse>;

function seed(messages: MessageResponse[]) {
  const queryClient = createQueryClient({ retry: false });
  queryClient.setQueryData<Feed>(messagesQueryKey(CHANNEL), {
    pages: [{ messages, hasMore: false }],
    pageParams: [null],
  });
  return queryClient;
}

function chipsOf(queryClient: ReturnType<typeof seed>, id: string) {
  return queryClient
    .getQueryData<Feed>(messagesQueryKey(CHANNEL))
    ?.pages.flatMap((page) => page.messages)
    .find((message) => message.id === id)?.reactions;
}

function renderToggle(queryClient: ReturnType<typeof seed>, onError = vi.fn()) {
  const wrapper = ({ children }: { children: ReactNode }) => (
    <QueryClientProvider client={queryClient}>{children}</QueryClientProvider>
  );
  return renderHook(() => useToggleReaction(CHANNEL, { onError }), { wrapper });
}

describe('updateMessageReactions', () => {
  it('rewrites only the row it names and keeps the other pages and rows as they are', () => {
    const other = msg(2);
    const queryClient = createQueryClient({ retry: false });
    const older = { messages: [msg(1)], hasMore: true };
    queryClient.setQueryData<Feed>(messagesQueryKey(CHANNEL), {
      pages: [{ messages: [other], hasMore: true }, older],
      pageParams: [null, { beforeSeq: '2' }],
    });

    updateMessageReactions(queryClient, CHANNEL, msg(1).id, () => [
      { emoji: '👍', count: 1, mine: true },
    ]);

    const data = queryClient.getQueryData<Feed>(messagesQueryKey(CHANNEL));
    expect(data?.pages[0]?.messages[0]).toBe(other);
    expect(data?.pages[1]?.messages[0]?.reactions).toEqual([{ emoji: '👍', count: 1, mine: true }]);
    expect(data?.pageParams).toEqual([null, { beforeSeq: '2' }]);
  });
});

describe('updateMessageReactions in an unread window (UL-229)', () => {
  it('rewrites the copy the unread window shows as well', () => {
    const queryClient = seed([]);
    const windowKey = unreadWindowKey(CHANNEL, '1');
    queryClient.setQueryData(windowKey, {
      pages: [{ messages: [msg(1)], hasMore: false }],
      pageParams: [{ aroundSeq: '1' }],
    });

    updateMessageReactions(queryClient, CHANNEL, msg(1).id, () => [
      { emoji: '👍', count: 1, mine: true },
    ]);

    const window = queryClient.getQueryData<Feed>(windowKey);
    expect(window?.pages[0]?.messages[0]?.reactions).toEqual([
      { emoji: '👍', count: 1, mine: true },
    ]);
    expect(window?.pageParams).toEqual([{ aroundSeq: '1' }]);
  });
});

describe('useToggleReaction (UL-246)', () => {
  it('shows the chip at once, then takes the server summary', async () => {
    const message = msg(1, [{ emoji: '👍', count: 1, mine: false }]);
    const queryClient = seed([message]);
    let requested: { method: string; emoji: string } | undefined;
    const { promise: answer, resolve: release } = Promise.withResolvers<undefined>();
    server.use(
      http.put(ROUTE, async ({ request, params }) => {
        requested = { method: request.method, emoji: String(params.emoji) };
        await answer;
        return HttpResponse.json({
          messageId: message.id,
          reactions: [{ emoji: '👍', count: 3, mine: true }],
        });
      }),
    );
    const { result } = renderToggle(queryClient);

    act(() => {
      result.current.mutate({ messageId: message.id, emoji: '👍', on: true });
    });

    await waitFor(() => {
      expect(chipsOf(queryClient, message.id)).toEqual([{ emoji: '👍', count: 2, mine: true }]);
    });
    release(undefined);
    await waitFor(() => {
      expect(result.current.isSuccess).toBe(true);
    });
    expect(requested).toEqual({ method: 'PUT', emoji: '👍' });
    expect(chipsOf(queryClient, message.id)).toEqual([{ emoji: '👍', count: 3, mine: true }]);
  });

  it('takes the reader’s reaction back with DELETE', async () => {
    const message = msg(1, [{ emoji: '🎉', count: 1, mine: true }]);
    const queryClient = seed([message]);
    const deleted = vi.fn();
    server.use(
      http.delete(ROUTE, ({ params }) => {
        deleted(params.emoji);
        return HttpResponse.json({ messageId: message.id, reactions: [] });
      }),
    );
    const { result } = renderToggle(queryClient);

    act(() => {
      result.current.mutate({ messageId: message.id, emoji: '🎉', on: false });
    });

    await waitFor(() => {
      expect(result.current.isSuccess).toBe(true);
    });
    expect(deleted).toHaveBeenCalledWith('🎉');
    expect(chipsOf(queryClient, message.id)).toEqual([]);
  });

  it('puts the chips back at once without a network, and sends nothing later (UL-843)', async () => {
    const message = msg(1, [{ emoji: '👍', count: 1, mine: false }]);
    const other = msg(2, [{ emoji: '🎉', count: 2, mine: true }]);
    const queryClient = seed([message, other]);
    const onError = vi.fn();
    const { result } = renderToggle(queryClient, onError);
    const network = goOffline(server);

    // A put and a take-back of one chip, and a chip of another message, in one queue.
    act(() => {
      result.current.mutate({ messageId: message.id, emoji: '👍', on: true });
      result.current.mutate({ messageId: message.id, emoji: '👍', on: false });
      result.current.mutate({ messageId: other.id, emoji: '🎉', on: false });
    });
    await waitFor(() => {
      expect(onError).toHaveBeenCalledTimes(3);
    });
    expect(chipsOf(queryClient, message.id)).toEqual([{ emoji: '👍', count: 1, mine: false }]);
    expect(chipsOf(queryClient, other.id)).toEqual([{ emoji: '🎉', count: 2, mine: true }]);
    expect(await network.comeBack()).toEqual([]);
  });

  it('puts the chip back as it was when the server fails, and reports the error', async () => {
    const before = [{ emoji: '👍', count: 1, mine: false }];
    const message = msg(1, before);
    const queryClient = seed([message]);
    // The answer waits for the test, so the optimistic chip is seen before the rollback.
    const { promise: answer, resolve: release } = Promise.withResolvers<undefined>();
    server.use(
      http.put(ROUTE, async () => {
        await answer;
        return HttpResponse.json(
          { statusCode: 500, code: 'internal', message: 'boom' },
          { status: 500 },
        );
      }),
    );
    const onError = vi.fn();
    const { result } = renderToggle(queryClient, onError);

    act(() => {
      result.current.mutate({ messageId: message.id, emoji: '👍', on: true });
    });
    await waitFor(() => {
      expect(chipsOf(queryClient, message.id)).toEqual([{ emoji: '👍', count: 2, mine: true }]);
    });

    release(undefined);
    await waitFor(() => {
      expect(result.current.isError).toBe(true);
    });
    expect(chipsOf(queryClient, message.id)).toEqual(before);
    expect(onError).toHaveBeenCalledTimes(1);
  });

  it('rolls back only the failed chip, keeping another one toggled meanwhile', async () => {
    const message = msg(1);
    const queryClient = seed([message]);
    server.use(
      http.put(ROUTE, ({ params }) =>
        params.emoji === '👍'
          ? HttpResponse.json({ statusCode: 500, code: 'internal', message: 'x' }, { status: 500 })
          : HttpResponse.json({
              messageId: message.id,
              reactions: [{ emoji: '🚀', count: 1, mine: true }],
            }),
      ),
    );
    const { result } = renderToggle(queryClient);

    act(() => {
      result.current.mutate({ messageId: message.id, emoji: '👍', on: true });
      result.current.mutate({ messageId: message.id, emoji: '🚀', on: true });
    });

    await waitFor(() => {
      expect(queryClient.isMutating()).toBe(0);
    });
    expect(chipsOf(queryClient, message.id)).toEqual([{ emoji: '🚀', count: 1, mine: true }]);
  });

  it('ends where it began when a quick put and take-back both fail', async () => {
    const before = [{ emoji: '🎉', count: 1, mine: false }];
    const message = msg(1, before);
    const queryClient = seed([message]);
    const fail = () =>
      HttpResponse.json({ statusCode: 500, code: 'internal', message: 'x' }, { status: 500 });
    server.use(http.put(ROUTE, fail), http.delete(ROUTE, fail));
    const { result } = renderToggle(queryClient);

    act(() => {
      result.current.mutate({ messageId: message.id, emoji: '👍', on: true });
      result.current.mutate({ messageId: message.id, emoji: '👍', on: false });
    });

    await waitFor(() => {
      expect(queryClient.isMutating()).toBe(0);
    });
    expect(chipsOf(queryClient, message.id)).toEqual(before);
  });

  it('keeps a put that went through when the take-back after it fails', async () => {
    const message = msg(1);
    const queryClient = seed([message]);
    server.use(
      http.put(ROUTE, () =>
        HttpResponse.json({
          messageId: message.id,
          reactions: [{ emoji: '👍', count: 1, mine: true }],
        }),
      ),
      http.delete(ROUTE, () =>
        HttpResponse.json({ statusCode: 500, code: 'internal', message: 'x' }, { status: 500 }),
      ),
    );
    const { result } = renderToggle(queryClient);

    act(() => {
      result.current.mutate({ messageId: message.id, emoji: '👍', on: true });
      result.current.mutate({ messageId: message.id, emoji: '👍', on: false });
    });

    await waitFor(() => {
      expect(queryClient.isMutating()).toBe(0);
    });
    expect(chipsOf(queryClient, message.id)).toEqual([{ emoji: '👍', count: 1, mine: true }]);
  });

  it('sends a quick put and take-back in that order, ending where the chip shows', async () => {
    const message = msg(1);
    const queryClient = seed([message]);
    const order: string[] = [];
    server.use(
      http.put(ROUTE, async () => {
        order.push('PUT');
        // A slow first request: without the queue the DELETE would overtake it.
        await delay(40);
        return HttpResponse.json({
          messageId: message.id,
          reactions: [{ emoji: '👍', count: 1, mine: true }],
        });
      }),
      http.delete(ROUTE, () => {
        order.push('DELETE');
        return HttpResponse.json({ messageId: message.id, reactions: [] });
      }),
    );
    const { result } = renderToggle(queryClient);

    act(() => {
      result.current.mutate({ messageId: message.id, emoji: '👍', on: true });
      result.current.mutate({ messageId: message.id, emoji: '👍', on: false });
    });

    await waitFor(() => {
      expect(queryClient.isMutating()).toBe(0);
    });
    expect(order).toEqual(['PUT', 'DELETE']);
    expect(chipsOf(queryClient, message.id)).toEqual([]);
  });
});

const ME = '00000000-0000-7000-8000-0000000000a1';
const OTHER = '00000000-0000-7000-8000-0000000000a2';

function changed(
  messageId: string,
  fields: {
    actorId?: string;
    emoji: string;
    added: boolean;
    actorReacted?: boolean;
    reactions: { emoji: string; count: number }[];
  },
) {
  return {
    channelId: CHANNEL,
    messageId,
    actorId: OTHER,
    actorReacted: fields.added,
    ...fields,
  };
}

describe('applyReactionChangedEvent (UL-247)', () => {
  it('takes the counts from the event and keeps the reader’s own marks', () => {
    const message = msg(1, [
      { emoji: '👍', count: 1, mine: true },
      { emoji: '🎉', count: 1, mine: false },
    ]);
    const queryClient = seed([message]);

    applyReactionChangedEvent(
      queryClient,
      CHANNEL,
      changed(message.id, {
        emoji: '🎉',
        added: false,
        reactions: [
          { emoji: '👍', count: 2 },
          { emoji: '🚀', count: 1 },
        ],
      }),
      ME,
    );

    expect(chipsOf(queryClient, message.id)).toEqual([
      { emoji: '👍', count: 2, mine: true },
      { emoji: '🚀', count: 1, mine: false },
    ]);
  });

  it('does not count the reader’s own put twice when it comes back after the optimistic chip', () => {
    const message = msg(1, [{ emoji: '👍', count: 2, mine: true }]);
    const queryClient = seed([message]);

    applyReactionChangedEvent(
      queryClient,
      CHANNEL,
      changed(message.id, {
        actorId: ME,
        emoji: '👍',
        added: true,
        reactions: [{ emoji: '👍', count: 2 }],
      }),
      ME,
    );

    expect(chipsOf(queryClient, message.id)).toEqual([{ emoji: '👍', count: 2, mine: true }]);
  });

  it('marks the chip as the reader’s own when they reacted in another tab', () => {
    const message = msg(1, [{ emoji: '👍', count: 1, mine: false }]);
    const queryClient = seed([message]);

    applyReactionChangedEvent(
      queryClient,
      CHANNEL,
      changed(message.id, {
        actorId: ME.toUpperCase(),
        emoji: '👍',
        added: true,
        reactions: [{ emoji: '👍', count: 2 }],
      }),
      ME,
    );

    expect(chipsOf(queryClient, message.id)).toEqual([{ emoji: '👍', count: 2, mine: true }]);
  });

  it('takes the reader’s own mark from actorReacted, not from the operation', () => {
    // Another tab of the reader took 👍 back and someone else put it before the counts were read.
    const message = msg(1, [{ emoji: '👍', count: 1, mine: false }]);
    const queryClient = seed([message]);

    applyReactionChangedEvent(
      queryClient,
      CHANNEL,
      changed(message.id, {
        actorId: ME,
        emoji: '👍',
        added: true,
        actorReacted: false,
        reactions: [{ emoji: '👍', count: 1 }],
      }),
      ME,
    );

    expect(chipsOf(queryClient, message.id)).toEqual([{ emoji: '👍', count: 1, mine: false }]);
  });

  it('ignores a malformed payload and another channel’s event', () => {
    const message = msg(1, [{ emoji: '👍', count: 1, mine: true }]);
    const queryClient = seed([message]);
    const before = queryClient.getQueryData(messagesQueryKey(CHANNEL));

    applyReactionChangedEvent(queryClient, CHANNEL, { messageId: message.id }, ME);
    applyReactionChangedEvent(
      queryClient,
      CHANNEL,
      {
        ...changed(message.id, { emoji: '👍', added: false, reactions: [] }),
        channelId: '00000000-0000-7000-8000-0000000000c2',
      },
      ME,
    );

    expect(queryClient.getQueryData(messagesQueryKey(CHANNEL))).toBe(before);
  });

  it('leaves a chip the reader is toggling right now as it is, and takes the others', async () => {
    const message = msg(1, [{ emoji: '👍', count: 1, mine: false }]);
    const queryClient = seed([message]);
    const { promise: answer, resolve: release } = Promise.withResolvers<undefined>();
    server.use(
      http.put(ROUTE, async () => {
        await answer;
        return HttpResponse.json({
          messageId: message.id,
          reactions: [
            { emoji: '👍', count: 2, mine: true },
            { emoji: '🎉', count: 1, mine: false },
          ],
        });
      }),
    );
    const { result } = renderToggle(queryClient);
    act(() => {
      result.current.mutate({ messageId: message.id, emoji: '👍', on: true });
    });
    await waitFor(() => {
      expect(chipsOf(queryClient, message.id)).toEqual([{ emoji: '👍', count: 2, mine: true }]);
    });

    // Another reader's 🎉 committed before this reader's 👍: its counts lack the 👍 in flight.
    applyReactionChangedEvent(
      queryClient,
      CHANNEL,
      changed(message.id, {
        emoji: '🎉',
        added: true,
        reactions: [
          { emoji: '👍', count: 1 },
          { emoji: '🎉', count: 1 },
        ],
      }),
      ME,
    );

    expect(chipsOf(queryClient, message.id)).toEqual([
      { emoji: '👍', count: 2, mine: true },
      { emoji: '🎉', count: 1, mine: false },
    ]);
    release(undefined);
    await waitFor(() => {
      expect(result.current.isSuccess).toBe(true);
    });
    expect(chipsOf(queryClient, message.id)).toEqual([
      { emoji: '👍', count: 2, mine: true },
      { emoji: '🎉', count: 1, mine: false },
    ]);
  });
});

describe('subscribeToChannelReactions', () => {
  it('applies reaction:changed while subscribed and stops after the cleanup', () => {
    const message = msg(1, [{ emoji: '👍', count: 1, mine: false }]);
    const queryClient = seed([message]);
    const handlers = new Map<string, (payload: unknown) => void>();
    const socket = {
      on: vi.fn((event: string, handler: (payload: unknown) => void) => {
        handlers.set(event, handler);
      }),
      off: vi.fn((event: string) => {
        handlers.delete(event);
      }),
    };

    const unsubscribe = subscribeToChannelReactions(
      CHANNEL,
      queryClient,
      socket as unknown as Parameters<typeof subscribeToChannelReactions>[2],
      ME,
    );
    handlers.get('reaction:changed')?.(
      changed(message.id, { emoji: '👍', added: true, reactions: [{ emoji: '👍', count: 2 }] }),
    );
    expect(chipsOf(queryClient, message.id)).toEqual([{ emoji: '👍', count: 2, mine: false }]);

    unsubscribe();
    expect(socket.off).toHaveBeenCalledWith('reaction:changed', expect.any(Function));
    expect(handlers.size).toBe(0);
  });
});

describe('a reaction:changed during the reader’s own toggle', () => {
  it('reads the feed again instead of trusting the toggle’s possibly older answer', async () => {
    const message = msg(1, [{ emoji: '👍', count: 1, mine: false }]);
    const queryClient = seed([message]);
    const invalidate = vi.spyOn(queryClient, 'invalidateQueries');
    const { promise: answer, resolve: release } = Promise.withResolvers<undefined>();
    server.use(
      http.put(ROUTE, async () => {
        await answer;
        return HttpResponse.json({
          messageId: message.id,
          reactions: [{ emoji: '👍', count: 2, mine: true }],
        });
      }),
    );
    const { result } = renderToggle(queryClient);
    act(() => {
      result.current.mutate({ messageId: message.id, emoji: '👍', on: true });
    });
    await waitFor(() => {
      expect(chipsOf(queryClient, message.id)).toEqual([{ emoji: '👍', count: 2, mine: true }]);
    });

    applyReactionChangedEvent(
      queryClient,
      CHANNEL,
      changed(message.id, { emoji: '👍', added: true, reactions: [{ emoji: '👍', count: 3 }] }),
      ME,
    );
    release(undefined);

    await waitFor(() => {
      expect(invalidate).toHaveBeenCalledWith({ queryKey: messagesQueryKey(CHANNEL) });
    });
  });

  it('reads the feed again when the toggle then fails', async () => {
    const message = msg(1, [{ emoji: '👍', count: 1, mine: false }]);
    const queryClient = seed([message]);
    const invalidate = vi.spyOn(queryClient, 'invalidateQueries');
    const { promise: answer, resolve: release } = Promise.withResolvers<undefined>();
    server.use(
      http.put(ROUTE, async () => {
        await answer;
        return HttpResponse.json(
          { statusCode: 500, code: 'internal', message: 'x' },
          { status: 500 },
        );
      }),
    );
    const { result } = renderToggle(queryClient);
    act(() => {
      result.current.mutate({ messageId: message.id, emoji: '👍', on: true });
    });
    await waitFor(() => {
      expect(chipsOf(queryClient, message.id)).toEqual([{ emoji: '👍', count: 2, mine: true }]);
    });

    applyReactionChangedEvent(
      queryClient,
      CHANNEL,
      changed(message.id, { emoji: '👍', added: true, reactions: [{ emoji: '👍', count: 2 }] }),
      ME,
    );
    release(undefined);

    await waitFor(() => {
      expect(invalidate).toHaveBeenCalledWith({ queryKey: messagesQueryKey(CHANNEL) });
    });
  });
});

describe('a toggle answered after the session ended', () => {
  it.each([
    ['before anyone signs in', false],
    ['after somebody else signed in', true],
  ])('keeps the next reader’s chips %s', async (_name, nextUserSignsIn) => {
    startTestSession();
    const held = holdAnswer(() =>
      HttpResponse.json({ reactions: [{ emoji: '👍', count: 1, mine: true }] }),
    );
    server.use(http.put(ROUTE, held.handler));
    const message = msg(1);
    const queryClient = seed([message]);
    const { result } = renderToggle(queryClient);

    const toggled = result.current.mutateAsync({ messageId: message.id, emoji: '👍', on: true });
    await held.asked;
    await leaveFromAnotherTab({ queryClient, nextUserSignsIn });
    // The same channel, loaded again for whoever uses the tab now.
    queryClient.setQueryData<Feed>(messagesQueryKey(CHANNEL), {
      pages: [{ messages: [message], hasMore: false }],
      pageParams: [null],
    });
    held.answer();
    await toggled;

    expect(chipsOf(queryClient, message.id)).toBeUndefined();
  });
});

describe('the next reader after a failed toggle of an ended session', () => {
  it('rolls back to their own chips', async () => {
    startTestSession();
    const first = holdAnswer(() => new HttpResponse(null, { status: 500 }));
    const second = holdAnswer(() => new HttpResponse(null, { status: 500 }));
    server.use(http.put(ROUTE, first.handler), http.delete(ROUTE, second.handler));
    const message = msg(1);
    const queryClient = seed([message]);
    const { result } = renderToggle(queryClient);
    const toggle = { messageId: message.id, emoji: '👍' };
    // The first toggle fails while the second one waits for it: it leaves "not mine" behind.
    const put = result.current.mutateAsync({ ...toggle, on: true }).catch(() => undefined);
    await first.asked;
    act(() => {
      result.current.mutate({ ...toggle, on: false });
    });
    await waitFor(() => {
      expect(queryClient.isMutating()).toBe(2);
    });
    first.answer();
    await put;

    // The second one is never answered before the next reader, whose chip is their own.
    await leaveFromAnotherTab({ queryClient, nextUserSignsIn: true });
    const mine = [{ emoji: '👍', count: 1, mine: true }];
    queryClient.setQueryData<Feed>(messagesQueryKey(CHANNEL), {
      pages: [{ messages: [msg(1, mine)], hasMore: false }],
      pageParams: [null],
    });
    server.use(http.delete(ROUTE, () => new HttpResponse(null, { status: 500 })));
    await act(async () => {
      await result.current.mutateAsync({ ...toggle, on: false }).catch(() => undefined);
    });

    expect(chipsOf(queryClient, message.id)).toEqual(mine);
    second.answer();
  });
});

describe('a toggle whose session ends before it is sent', () => {
  it('is not sent as the next reader and leaves their chips alone', async () => {
    startTestSession();
    const sent = vi.fn(() => HttpResponse.json({ reactions: [] }));
    server.use(http.put(ROUTE, sent));
    const message = msg(1);
    const queryClient = seed([message]);
    const onError = vi.fn();
    const { result } = renderToggle(queryClient, onError);
    const held = holdCancelQueries(queryClient);

    const toggled = result.current.mutateAsync({ messageId: message.id, emoji: '👍', on: true });
    const refused = expect(toggled).rejects.toMatchObject({ status: 401 });
    await waitFor(() => {
      expect(held.cancel).toHaveBeenCalled();
    });
    await leaveFromAnotherTab({ queryClient, nextUserSignsIn: true });
    queryClient.setQueryData<Feed>(messagesQueryKey(CHANNEL), {
      pages: [{ messages: [message], hasMore: false }],
      pageParams: [null],
    });
    const chips = vi.spyOn(queryClient, 'setQueryData');
    held.release();
    await refused;

    expect(sent).not.toHaveBeenCalled();
    expect(chips).not.toHaveBeenCalled();
    expect(onError).not.toHaveBeenCalled();
  });
});
