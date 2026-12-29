import { focusManager, type InfiniteData, QueryClientProvider } from '@tanstack/react-query';
import { act, cleanup, renderHook, waitFor } from '@testing-library/react';
import { HttpResponse, http } from 'msw';
import { createElement, type ReactNode } from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { MessageReaction, MessageResponse } from '@app/contracts';
import { createQueryClient, messagesList, type MessagesList200 } from '@/shared/api';
import { server } from '@/shared/api-mocks-node';
import { holdAnswer, leaveFromAnotherTab, startTestSession } from '@/shared/lib/testing';
import {
  appendTaskToMessage,
  applyMessageDeletedEvent,
  applyMessageUpdatedEvent,
  catchUpChannelMessages,
  messagesQueryKey,
  useChannelMessages,
} from './messages';
import { applyReactionChangedEvent, useToggleReaction } from './reactions';
import { threadQuery, threadQueryKey } from './thread';
import { unreadWindowKey, useUnreadWindow } from './unread-window';

vi.mock('@/shared/api', async (importOriginal) => {
  const original = await importOriginal<typeof import('@/shared/api')>();
  return { ...original, messagesList: vi.fn(original.messagesList) };
});

const CHANNEL = '00000000-0000-7000-8000-0000000000c1';
const ME = '00000000-0000-7000-8000-0000000000a1';
const OTHER = '00000000-0000-7000-8000-0000000000a2';
const MESSAGES = `*/api/channels/${CHANNEL}/messages`;
const REACTION = '*/api/channels/:channelId/messages/:messageId/reactions/:emoji';

type Data = InfiniteData<MessagesList200>;
type Client = ReturnType<typeof createQueryClient>;
type Counts = Record<string, number>;

function msg(seq: number, fields: Partial<MessageResponse> = {}): MessageResponse {
  const n = String(seq).padStart(12, '0');
  return {
    id: `10000000-0000-7000-8000-${n}`,
    seq: String(seq),
    channelId: CHANNEL,
    authorId: OTHER,
    clientMsgId: `20000000-0000-7000-8000-${n}`,
    body: `message ${String(seq)}`,
    createdAt: '2026-12-10T10:00:00.000Z',
    version: 1,
    editedAt: null,
    deletedAt: null,
    deletedByModerator: false,
    ...fields,
  };
}

const chip = (emoji: string, count: number, mine = false): MessageReaction => ({
  emoji,
  count,
  mine,
});

/** A `reaction:changed` of message `seq`, with its counts after the change. */
function react(client: Client, seq: number, emoji: string, counts: Counts, own?: boolean) {
  act(() => {
    applyReactionChangedEvent(
      client,
      CHANNEL,
      {
        channelId: CHANNEL,
        messageId: msg(seq).id,
        actorId: own === undefined ? OTHER : ME,
        emoji,
        added: own ?? emoji in counts,
        actorReacted: own ?? emoji in counts,
        reactions: Object.entries(counts).map(([key, count]) => ({ emoji: key, count })),
      },
      ME,
    );
  });
}

function rowIn(client: Client, key: readonly unknown[], seq: number) {
  return client
    .getQueryData<Data>(key)
    ?.pages.flatMap((page) => page.messages)
    .find((row) => row.id === msg(seq).id);
}

const chipsIn = (client: Client, key: readonly unknown[], seq: number) =>
  rowIn(client, key, seq)?.reactions;

const plaque = { key: 'WEB-2', projectKey: 'WEB', title: 'Task', status: 'TODO' as const };

const wrapperOf =
  (client: Client) =>
  ({ children }: { children: ReactNode }) =>
    createElement(QueryClientProvider, { client }, children);

const feedKey = messagesQueryKey(CHANNEL);
const windowKey = unreadWindowKey(CHANNEL, '2');

function seedFeed(client: Client, messages: MessageResponse[], hasMore = false) {
  client.setQueryData(feedKey, { pages: [{ messages, hasMore }], pageParams: [null] });
}

afterEach(() => {
  focusManager.setFocused(undefined);
});

/**
 * Every way message 1 gets into the cache from a read, or is read again there. What `start` returns
 * sends the request; the chips are looked up under `key`.
 */
const loads: {
  name: string;
  key: readonly unknown[];
  /** It is no query: its answer is there with a write into the cache. */
  writes?: boolean;
  start: (client: Client, row: MessageResponse) => () => Promise<unknown>;
}[] = [
  {
    name: 'an older page',
    key: feedKey,
    start: (client) => {
      seedFeed(client, [msg(2)], true);
      const { result } = renderHook(() => useChannelMessages(CHANNEL, ME), {
        wrapper: wrapperOf(client),
      });
      return () => result.current.fetchNextPage();
    },
  },
  {
    name: 'the first read',
    key: feedKey,
    start: (client) => () => {
      renderHook(() => useChannelMessages(CHANNEL, ME), { wrapper: wrapperOf(client) });
      return Promise.resolve();
    },
  },
  {
    name: 'a re-read of the newest page',
    key: feedKey,
    start: (client, row) => {
      seedFeed(client, [row]);
      renderHook(() => useChannelMessages(CHANNEL, ME), { wrapper: wrapperOf(client) });
      return () => client.refetchQueries({ queryKey: feedKey });
    },
  },
  {
    name: 'a catch-up',
    key: feedKey,
    start: (client) => {
      seedFeed(client, [msg(0)]);
      return () => catchUpChannelMessages(client, CHANNEL);
    },
  },
  {
    name: 'the recovery of a history window',
    writes: true,
    key: feedKey,
    start: (client, row) => {
      client.setQueryData(feedKey, {
        pages: [{ messages: [row], hasMore: false, offset: 0 }],
        pageParams: [{ beforeSeq: '2', endOffset: 1, limit: 1 }],
      });
      focusManager.setFocused(false);
      renderHook(() => useChannelMessages(CHANNEL, ME), { wrapper: wrapperOf(client) });
      return () => {
        focusManager.setFocused(true);
        return Promise.resolve();
      };
    },
  },
  {
    name: 'the window around an unread message',
    key: windowKey,
    start: (client) => () => {
      renderHook(() => useUnreadWindow(CHANNEL, '2'), { wrapper: wrapperOf(client) });
      return Promise.resolve();
    },
  },
  {
    name: 'an older page of the window',
    key: windowKey,
    start: (client) => {
      client.setQueryData(windowKey, {
        pages: [{ messages: [msg(2)], hasMore: true }],
        pageParams: [{ aroundSeq: '2' }],
      });
      const { result } = renderHook(() => useUnreadWindow(CHANNEL, '2'), {
        wrapper: wrapperOf(client),
      });
      return () => result.current.fetchPreviousPage();
    },
  },
  {
    name: 'a re-read of the window',
    key: windowKey,
    start: (client, row) => {
      client.setQueryData(windowKey, {
        pages: [{ messages: [row], hasMore: false }],
        pageParams: [{ aroundSeq: '2' }],
      });
      renderHook(() => useUnreadWindow(CHANNEL, '2'), { wrapper: wrapperOf(client) });
      return () => client.refetchQueries({ queryKey: windowKey });
    },
  },
];

describe.each(loads)('a reaction during $name (UL-903)', ({ key, writes = false, start }) => {
  /** Runs the load; `during` happens after the api has read message 1 with `before`. */
  async function run(before: MessageReaction[] | undefined, during: (client: Client) => void) {
    const row = msg(1, before && { reactions: before });
    const client = createQueryClient({ retry: false });
    const held = holdAnswer(() => HttpResponse.json({ messages: [row], hasMore: false }));
    const begin = start(client, row);
    server.use(http.get(MESSAGES, held.handler));
    let landed: Promise<unknown> = Promise.resolve();
    act(() => {
      landed = begin();
    });
    await held.asked;
    during(client);
    const write = vi.spyOn(client, 'setQueryData');
    held.answer();
    await act(() => landed);
    await waitFor(() => {
      expect(client.isFetching()).toBe(0);
      expect(!writes || write.mock.calls.length > 0).toBe(true);
    });
    return client;
  }

  it('is there afterwards, with the marks of this reader', async () => {
    const client = await run([chip('👍', 1, true)], (current) => {
      react(current, 1, '👍', { '👍': 2 });
      react(current, 1, '🎉', { '👍': 2, '🎉': 1 });
    });
    expect(chipsIn(client, key, 1)).toEqual([chip('👍', 2, true), chip('🎉', 1)]);
  });

  it('is gone afterwards when it was taken back', async () => {
    const client = await run([chip('👍', 1)], (current) => {
      react(current, 1, '👍', {});
    });
    expect(chipsIn(client, key, 1)).toEqual([]);
  });

  it('is this reader’s own from another tab, also when others react after it', async () => {
    const client = await run([chip('👍', 1, true)], (current) => {
      react(current, 1, '👍', {}, false);
      react(current, 1, '🎉', { '🎉': 1 }, true);
      react(current, 1, '👍', { '👍': 1, '🎉': 1 });
    });
    expect(chipsIn(client, key, 1)).toEqual([chip('👍', 1), chip('🎉', 1, true)]);
  });

  it('is on the edited copy, and not on a deleted message', async () => {
    const edited = msg(1, { version: 2, body: 'edited' });
    const change = (current: Client) => {
      react(current, 1, '👍', { '👍': 1 });
      act(() => {
        applyMessageUpdatedEvent(current, CHANNEL, { message: edited });
      });
    };
    const client = await run(undefined, change);
    expect(chipsIn(client, key, 1)).toEqual([chip('👍', 1)]);

    const other = await run([chip('👍', 1)], (current) => {
      change(current);
      act(() => {
        applyMessageDeletedEvent(current, CHANNEL, {
          message: msg(1, { version: 3, body: '', deletedAt: '2026-12-10T11:00:00.000Z' }),
        });
      });
    });
    expect(chipsIn(other, key, 1)).toBeUndefined();
  });

  it('comes with the plaque of a task made meanwhile', async () => {
    const before = { ...plaque, key: 'WEB-1' };
    const client = await run(undefined, (current) => {
      act(() => {
        void appendTaskToMessage(current, CHANNEL, msg(1).id, before);
        void appendTaskToMessage(current, CHANNEL, msg(1).id, plaque);
        void appendTaskToMessage(current, CHANNEL, msg(1).id, plaque);
      });
    });
    expect(rowIn(client, key, 1)?.tasks).toEqual([before, plaque]);
  });

  it('does not touch what the answer says when it came before the request', async () => {
    const row = msg(1, { reactions: [chip('👍', 3)] });
    const client = createQueryClient({ retry: false });
    const begin = start(client, row);
    react(client, 1, '👍', { '👍': 1 });
    server.use(http.get(MESSAGES, () => HttpResponse.json({ messages: [row], hasMore: false })));
    await act(() => begin());
    await waitFor(() => {
      expect(chipsIn(client, key, 1)).toEqual([chip('👍', 3)]);
    });
  });
});

describe('a reaction while pages load (UL-903)', () => {
  function openFeed(client: Client) {
    return renderHook(() => useChannelMessages(CHANNEL, ME), { wrapper: wrapperOf(client) }).result;
  }

  it('does not cancel or repeat an older page in a busy channel', async () => {
    const client = createQueryClient({ retry: false });
    seedFeed(client, [msg(3)], true);
    const feed = openFeed(client);
    const requests = vi.fn();
    const held = holdAnswer(() =>
      HttpResponse.json({ messages: [msg(1), msg(2)], hasMore: false }),
    );
    server.use(
      http.get(MESSAGES, ({ request }) => {
        requests(new URL(request.url).search);
        return held.handler();
      }),
    );
    const loading = feed.current.fetchNextPage();
    await held.asked;
    for (let count = 1; count <= 20; count += 1) {
      for (const seq of [1, 2, 3]) react(client, seq, '👍', { '👍': count });
    }
    held.answer();
    await act(() => loading);

    expect([1, 2, 3].map((seq) => chipsIn(client, feedKey, seq))).toEqual(
      Array.from({ length: 3 }, () => [chip('👍', 20)]),
    );
    expect(requests).toHaveBeenCalledTimes(1);
  });

  it('is not put over the newer answer of a repeated request', async () => {
    const client = createQueryClient();
    client.setDefaultOptions({ queries: { retry: 1, retryDelay: 0 } });
    seedFeed(client, [msg(2)], true);
    const feed = openFeed(client);
    const first = holdAnswer(() => new HttpResponse(null, { status: 500 }));
    // The event of the second 👍 is lost; the repeated request knows of it.
    const row = msg(1, { reactions: [chip('👍', 2)] });
    server.use(
      http.get(MESSAGES, first.handler, { once: true }),
      http.get(MESSAGES, () => HttpResponse.json({ messages: [row], hasMore: false })),
    );
    const loading = feed.current.fetchNextPage();
    await first.asked;
    react(client, 1, '👍', { '👍': 1 });
    first.answer();
    await act(() => loading);

    expect(chipsIn(client, feedKey, 1)).toEqual([chip('👍', 2)]);
  });

  it('stays on a loaded row when the oldest page has changed under the older one', async () => {
    const client = createQueryClient({ retry: false });
    seedFeed(client, [msg(2), msg(3)], true);
    const feed = openFeed(client);
    const held = holdAnswer(() => HttpResponse.json({ messages: [msg(1)], hasMore: false }));
    server.use(http.get(MESSAGES, held.handler));
    const loading = feed.current.fetchNextPage();
    await held.asked;
    react(client, 3, '👍', { '👍': 1 });
    // The page now begins elsewhere, so the result is made of the rows the read started with.
    act(() => {
      client.setQueryData<Data>(
        feedKey,
        (data) =>
          data && {
            ...data,
            pages: data.pages.map((p) => ({ ...p, messages: p.messages.slice(1) })),
          },
      );
    });
    held.answer();
    await act(() => loading);

    expect(chipsIn(client, feedKey, 3)).toEqual([chip('👍', 1)]);
  });

  it('stays with a task made in the same load, in the feed and under the open thread', async () => {
    const client = createQueryClient({ retry: false });
    seedFeed(client, [msg(1)]);
    openFeed(client);
    const thread = holdAnswer(() =>
      HttpResponse.json({ root: msg(1), replies: [], hasMore: false }),
    );
    const page = holdAnswer(() => HttpResponse.json({ messages: [msg(1)], hasMore: false }));
    server.use(
      http.get(`${MESSAGES}/:rootId/replies`, thread.handler),
      http.get(MESSAGES, page.handler),
    );
    const reads = Promise.allSettled([
      client.infiniteQuery(threadQuery(client, CHANNEL, msg(1).id)),
      client.refetchQueries({ queryKey: feedKey }),
    ]);
    await Promise.all([thread.asked, page.asked]);
    const task = { key: 'WEB-1', projectKey: 'WEB', title: 'Task', status: 'TODO' as const };
    react(client, 1, '👍', { '👍': 1 });
    await act(() => appendTaskToMessage(client, CHANNEL, msg(1).id, task));
    react(client, 1, '👍', { '👍': 2 });
    thread.answer();
    page.answer();
    await act(() => reads);

    const row = client.getQueryData<Data>(feedKey)?.pages[0]?.messages[0];
    expect(row).toMatchObject({ reactions: [chip('👍', 2)], tasks: [task] });
    expect(client.getQueryData(threadQueryKey(CHANNEL, msg(1).id))).toMatchObject({
      pages: [{ root: { tasks: [task] } }],
    });
  });

  // A read outside a query: between its answer and its write a few promises are settled.
  it.each(loads.filter(({ name }) => name === 'a catch-up' || name.includes('history window')))(
    'is not lost between the answer and the write of $name',
    async ({ key, start }) => {
      const chips: unknown[] = [];
      for (let delay = 0; delay < 20; delay += 1) {
        const client = createQueryClient({ retry: false });
        const begin = start(client, msg(1));
        let heard = false;
        vi.mocked(messagesList).mockImplementationOnce(() => {
          void (async () => {
            for (let step = 0; step < delay; step += 1) await Promise.resolve();
            react(client, 1, '👍', { '👍': 1 });
            heard = true;
          })();
          return Promise.resolve({ messages: [msg(1)], hasMore: false });
        });
        server.use(http.get(MESSAGES, () => HttpResponse.json({ messages: [], hasMore: false })));
        await act(() => begin());
        await waitFor(() => {
          expect(heard && client.isFetching() === 0).toBe(true);
        });
        chips.push(chipsIn(client, key, 1));
        cleanup();
      }
      expect(chips).toEqual(Array.from({ length: 20 }, () => [chip('👍', 1)]));
    },
  );

  it('is forgotten with the session', async () => {
    startTestSession();
    const client = createQueryClient({ retry: false });
    seedFeed(client, [msg(0)]);
    const held = holdAnswer(() => HttpResponse.json({ messages: [msg(1)], hasMore: false }));
    server.use(http.get(MESSAGES, held.handler));
    const caughtUp = catchUpChannelMessages(client, CHANNEL);
    await held.asked;
    react(client, 1, '👍', { '👍': 1 });
    await leaveFromAnotherTab({ queryClient: client, nextUserSignsIn: true });
    seedFeed(client, [msg(0)]);
    held.answer();
    await caughtUp;

    expect(chipsIn(client, feedKey, 1)).toBeUndefined();
  });
});

describe('this reader’s own reaction while a page loads (UL-903)', () => {
  /** Clicks 👍 on message 1, then reads the newest page, which the api does before the click. */
  async function clickAndRead() {
    const client = createQueryClient({ retry: false });
    seedFeed(client, [msg(1)]);
    const { result } = renderHook(
      () => {
        useChannelMessages(CHANNEL, ME);
        return useToggleReaction(CHANNEL);
      },
      { wrapper: wrapperOf(client) },
    );
    const put = holdAnswer(() =>
      HttpResponse.json({ messageId: msg(1).id, reactions: [chip('👍', 1, true)] }),
    );
    const page = holdAnswer(() => HttpResponse.json({ messages: [msg(1)], hasMore: false }));
    server.use(http.put(REACTION, put.handler), http.get(MESSAGES, page.handler));
    const toggled = result.current.mutateAsync({ messageId: msg(1).id, emoji: '👍', on: true });
    await put.asked;
    const read = client.refetchQueries({ queryKey: feedKey });
    await page.asked;
    return { client, put, page, toggled, read };
  }

  it('stays when the click is answered first and its event never comes', async () => {
    const { client, put, page, toggled, read } = await clickAndRead();
    put.answer();
    await act(() => toggled);
    page.answer();
    await act(() => read);

    expect(chipsIn(client, feedKey, 1)).toEqual([chip('👍', 1, true)]);
  });

  it('stays for each of two clicks when their events never come', async () => {
    const client = createQueryClient({ retry: false });
    seedFeed(client, [msg(1)]);
    const { result } = renderHook(
      () => {
        useChannelMessages(CHANNEL, ME);
        return useToggleReaction(CHANNEL);
      },
      { wrapper: wrapperOf(client) },
    );
    const both = [chip('👍', 1, true), chip('🎉', 1, true)];
    const first = holdAnswer(() =>
      HttpResponse.json({ messageId: msg(1).id, reactions: both.slice(0, 1) }),
    );
    const page = holdAnswer(() => HttpResponse.json({ messages: [msg(1)], hasMore: false }));
    server.use(
      http.put(REACTION, first.handler, { once: true }),
      http.put(REACTION, () => HttpResponse.json({ messageId: msg(1).id, reactions: both })),
      http.get(MESSAGES, page.handler),
    );
    const click = (emoji: string) =>
      result.current.mutateAsync({ messageId: msg(1).id, emoji, on: true });
    const clicks = [click('👍'), click('🎉')];
    await first.asked;
    await waitFor(() => {
      expect(chipsIn(client, feedKey, 1)).toEqual(both);
    });
    const read = client.refetchQueries({ queryKey: feedKey });
    await page.asked;
    first.answer();
    await act(() => Promise.all(clicks));
    page.answer();
    await act(() => read);

    expect(chipsIn(client, feedKey, 1)).toEqual(both);
  });

  /** Takes 👍 and 🎉 back, one after the other; a read begun after the clicks still has both. */
  async function takeBothBack(second: () => Response) {
    const client = createQueryClient({ retry: false });
    const row = msg(1, { reactions: [chip('👍', 1, true), chip('🎉', 1, true)] });
    seedFeed(client, [row]);
    const { result } = renderHook(
      () => {
        useChannelMessages(CHANNEL, ME);
        return useToggleReaction(CHANNEL);
      },
      { wrapper: wrapperOf(client) },
    );
    const first = holdAnswer(() =>
      HttpResponse.json({ messageId: row.id, reactions: [chip('🎉', 1, true)] }),
    );
    const page = holdAnswer(() => HttpResponse.json({ messages: [row], hasMore: false }));
    server.use(
      http.delete(REACTION, first.handler, { once: true }),
      http.delete(REACTION, second),
      http.get(MESSAGES, page.handler),
    );
    const clicks = Promise.allSettled(
      ['👍', '🎉'].map((emoji) =>
        result.current.mutateAsync({ messageId: row.id, emoji, on: false }),
      ),
    );
    await first.asked;
    await waitFor(() => {
      expect(chipsIn(client, feedKey, 1)).toEqual([]);
    });
    const read = client.refetchQueries({ queryKey: feedKey });
    await page.asked;
    first.answer();
    await act(() => clicks);
    return { client, page, read };
  }

  it('does not come back when two are taken back and somebody else puts the first one', async () => {
    const { client, page, read } = await takeBothBack(() =>
      HttpResponse.json({ messageId: msg(1).id, reactions: [] }),
    );
    react(client, 1, '👍', { '👍': 1 });
    page.answer();
    await act(() => read);

    expect(chipsIn(client, feedKey, 1)).toEqual([chip('👍', 1)]);
  });

  it('does not come back when only the second of two take-backs fails', async () => {
    const { client, page, read } = await takeBothBack(
      () => new HttpResponse(null, { status: 500 }),
    );
    page.answer();
    await act(() => read);

    expect(chipsIn(client, feedKey, 1)).toEqual([chip('🎉', 1, true)]);
  });

  it('stays when the page is answered first', async () => {
    const { client, put, page, toggled, read } = await clickAndRead();
    page.answer();
    await act(() => read);
    put.answer();
    await act(() => toggled);

    expect(chipsIn(client, feedKey, 1)).toEqual([chip('👍', 1, true)]);
  });

  it('leaves the optimistic chip alone while the page is still on its way', async () => {
    const { client, put, page, toggled, read } = await clickAndRead();
    // Somebody's 🎉 was counted before the click was stored.
    react(client, 1, '🎉', { '🎉': 1 });

    expect(chipsIn(client, feedKey, 1)).toEqual([chip('🎉', 1), chip('👍', 1, true)]);
    server.use(
      http.get(MESSAGES, () =>
        HttpResponse.json({
          messages: [msg(1, { reactions: [chip('🎉', 1), chip('👍', 1, true)] })],
          hasMore: false,
        }),
      ),
    );
    put.answer();
    page.answer();
    await act(() => Promise.all([toggled, read]));
    await waitFor(() => {
      expect(client.isFetching()).toBe(0);
      expect(chipsIn(client, feedKey, 1)).toEqual([chip('🎉', 1), chip('👍', 1, true)]);
    });
  });
});
