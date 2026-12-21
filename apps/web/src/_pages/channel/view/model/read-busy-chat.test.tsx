import { QueryClientProvider, QueryObserver } from '@tanstack/react-query';
import { renderHook } from '@testing-library/react';
import type { ReactNode } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  type ListChannelsResponse,
  type ListDirectMessagesResponse,
  MESSAGE_NEW_EVENT,
  READ_UPDATED_EVENT,
} from '@app/contracts';
import { findChannelUnread, subscribeToUnread, useSendChannelRead } from '@/entities/channel';
import {
  type AppSocket,
  createQueryClient,
  getAuthMeQueryKey,
  getChannelListDirectMessagesQueryKey,
  getChannelListQueryKey,
} from '@/shared/api';
import { createReadTracker } from './read-tracker';

const api = vi.hoisted(() => ({
  markRead: undefined as
    ((channelId: string, body: { seq: string }) => Promise<unknown>) | undefined,
}));
vi.mock('@/shared/api', async (importOriginal) => ({
  ...(await importOriginal<object>()),
  channelMarkRead: (channelId: string, body: { seq: string }) => api.markRead?.(channelId, body),
}));

const ME = '019a8f00-0000-7000-8000-000000000001';
const PEER = '019a8f00-0000-7000-8000-000000000004';
const CHANNEL = '019a8f00-0000-7000-8000-0000000000e1';
const MINUTE = 60_000;

/** An event reaches the tabs this long after the commit; a request takes twice as long each way. */
const EVENT_MS = 30;
const HALF_REQUEST_MS = 60;
const wait = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

/** The server with one channel, read to its end at 50, and the open tabs of one user. */
function world() {
  const server = { last: 50, read: 50, own: new Set<number>(), loads: 0, marks: 0 };
  const truth = () =>
    server.last - server.read - [...server.own].filter((seq) => seq > server.read).length;
  const unread = () => ({
    lastReadSeq: String(server.read),
    unreadCount: truth(),
    mentionCount: 0,
  });
  const sockets: Map<string, (payload: unknown) => void>[] = [];
  const publish = (event: string, payload: unknown) => {
    setTimeout(() => {
      for (const handlers of sockets) handlers.get(event)?.(payload);
    }, EVENT_MS);
  };
  const answer =
    <T,>(read: () => T) =>
    async () => {
      server.loads += 1;
      await wait(HALF_REQUEST_MS);
      const result = read();
      await wait(HALF_REQUEST_MS);
      return result;
    };
  api.markRead = async (channelId, { seq }) => {
    server.marks += 1;
    await wait(HALF_REQUEST_MS);
    server.read = Math.max(server.read, Math.min(Number(seq), server.last));
    const state = { channelId, ...unread() };
    publish(READ_UPDATED_EVENT, state);
    await wait(HALF_REQUEST_MS);
    return state;
  };

  /** A tab with the project's channels and the direct messages in its sidebar. */
  const openTab = () => {
    const queryClient = createQueryClient();
    queryClient.setQueryDefaults(getAuthMeQueryKey(), { gcTime: Infinity });
    queryClient.setQueryData(getAuthMeQueryKey(), { id: ME });
    const handlers = new Map<string, (payload: unknown) => void>();
    sockets.push(handlers);
    subscribeToUnread(queryClient, {
      on: (event: string, handler: (payload: unknown) => void) => handlers.set(event, handler),
      off: (event: string) => handlers.delete(event),
    } as unknown as Pick<AppSocket, 'on' | 'off'>);
    new QueryObserver<ListChannelsResponse>(queryClient, {
      queryKey: getChannelListQueryKey('team', 'WEB'),
      queryFn: answer(() => [
        {
          id: CHANNEL,
          name: 'general',
          description: '',
          type: 'PUBLIC' as const,
          archivedAt: null,
          ...unread(),
        },
      ]),
    }).subscribe(() => undefined);
    new QueryObserver<ListDirectMessagesResponse>(queryClient, {
      queryKey: getChannelListDirectMessagesQueryKey('team'),
      queryFn: answer(() => []),
    }).subscribe(() => undefined);
    return {
      queryClient,
      handlers,
      count: () => findChannelUnread(queryClient, CHANNEL)?.unreadCount,
    };
  };

  /** Reads every message in this tab a second after it has arrived, as the open feed does. */
  const readIn = ({ queryClient, handlers }: ReturnType<typeof openTab>) => {
    const wrapper = ({ children }: { children: ReactNode }) => (
      <QueryClientProvider client={queryClient}>{children}</QueryClientProvider>
    );
    const { result } = renderHook(() => useSendChannelRead(), { wrapper });
    const tracker = createReadTracker((seq) => result.current(CHANNEL, seq), {
      active: true,
      readThroughSeq: String(server.read),
    });
    const count = handlers.get(MESSAGE_NEW_EVENT);
    handlers.set(MESSAGE_NEW_EVENT, (payload) => {
      count?.(payload);
      const { seq, authorId } = (payload as { message: { seq: string; authorId: string } }).message;
      if (authorId === ME) tracker.noteOwn(seq);
      else tracker.update({}, seq, true);
    });
    return tracker;
  };

  const send = (own = false) => {
    server.last += 1;
    if (own) server.own.add(server.last);
    publish(MESSAGE_NEW_EVENT, {
      message: {
        id: '019a8f00-0000-7000-8000-0000000000f1',
        seq: String(server.last),
        channelId: CHANNEL,
        authorId: own ? ME : PEER,
        clientMsgId: '019a8f00-0000-7000-8000-0000000000f2',
        body: 'hi',
        createdAt: '2026-12-10T10:00:00.000Z',
        version: 1,
        editedAt: null,
        deletedAt: null,
        deletedByModerator: false,
      },
    });
  };
  return { server, truth, openTab, readIn, send };
}

describe('a chat without a pause (UL-796)', () => {
  beforeEach(() => {
    vi.useFakeTimers({ now: new Date('2026-12-10T10:00:00Z') });
  });
  afterEach(() => {
    vi.clearAllTimers();
    vi.useRealTimers();
  });

  it('is read without loading the lists again and again', async () => {
    const { server, truth, openTab, readIn, send } = world();
    const tab = openTab();
    await vi.advanceTimersByTimeAsync(1_000);
    readIn(tab);
    server.loads = 0;
    // 170 messages a minute, some of them the reader's own, written on another device.
    for (let sent = 1; sent <= 5 * 170; sent += 1) {
      send(sent % 40 === 0);
      await vi.advanceTimersByTimeAsync(MINUTE / 170);
    }
    expect(server.marks).toBeGreaterThan(5 * 50);
    // It was 20 a minute. The live events prove every count, so nothing is left to ask.
    expect(server.loads).toBe(0);
    await vi.advanceTimersByTimeAsync(3_000);
    expect(truth()).toBe(0);
    expect(tab.count()).toBe(0);
  });

  it('is loaded once a minute while older messages, some of them own, are read as well', async () => {
    const { server, openTab, readIn, send } = world();
    for (let sent = 1; sent <= 400; sent += 1) send(sent % 7 === 0);
    await vi.advanceTimersByTimeAsync(1_000);
    const tab = openTab();
    await vi.advanceTimersByTimeAsync(1_000);
    const tracker = readIn(tab);
    server.loads = 0;
    for (let second = 1; second <= 300; second += 1) {
      if (server.own.has(50 + second)) tracker.noteOwn(String(50 + second));
      else tracker.update({}, String(50 + second), true);
      send();
      await vi.advanceTimersByTimeAsync(1_000);
    }
    expect(server.loads).toBeLessThanOrEqual(6);
  });

  it('shows the right count at once in a tab that only listens', async () => {
    const { server, openTab, readIn, send } = world();
    for (let sent = 1; sent <= 20; sent += 1) send();
    await vi.advanceTimersByTimeAsync(1_000);
    const listening = openTab();
    const tracker = readIn(openTab());
    await vi.advanceTimersByTimeAsync(1_000);
    let arrived = server.last;
    const onMessage = listening.handlers.get(MESSAGE_NEW_EVENT);
    listening.handlers.set(MESSAGE_NEW_EVENT, (payload) => {
      onMessage?.(payload);
      arrived += 1;
    });
    const shown: [number | undefined, number][] = [];
    const onRead = listening.handlers.get(READ_UPDATED_EVENT);
    listening.handlers.set(READ_UPDATED_EVENT, (payload) => {
      onRead?.(payload);
      shown.push([listening.count(), arrived - server.read]);
    });
    for (let sent = 1; sent <= 100; sent += 1) {
      send();
      await vi.advanceTimersByTimeAsync(MINUTE / 170);
      // The messages from before are read ten at a time, the new ones once those are done.
      if (sent === 20 || sent === 40) {
        for (let seq = 41 + sent / 2; seq <= 50 + sent / 2; seq += 1) {
          tracker.update({}, String(seq), true);
        }
      }
    }
    expect(shown.length).toBeGreaterThan(10);
    for (const [count, unread] of shown) expect(count).toBe(unread);
  });
});
