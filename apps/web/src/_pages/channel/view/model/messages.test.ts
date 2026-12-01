import { describe, expect, it, vi } from 'vitest';
import { waitFor } from '@testing-library/react';
import { MESSAGE_NEW_EVENT, type MessageResponse } from '@app/contracts';
import {
  applyMessageNewEvent,
  CHANNEL_MESSAGES_LIMIT,
  subscribeToChannelMessages,
} from './messages';
import { createQueryClient, getMessagesListQueryKey, type AppSocket } from '@/shared/api';

const CHANNEL = '00000000-0000-7000-8000-000000000001';
const OTHER_CHANNEL = '00000000-0000-7000-8000-000000000002';
const AUTHOR = '00000000-0000-7000-8000-000000000003';

function msg(seq: number, overrides: Partial<MessageResponse> = {}): MessageResponse {
  const n = String(seq).padStart(12, '0');
  return {
    id: `10000000-0000-7000-8000-${n}`,
    seq: String(seq),
    channelId: CHANNEL,
    authorId: AUTHOR,
    clientMsgId: `20000000-0000-7000-8000-${n}`,
    body: `message ${String(seq)}`,
    createdAt: '2026-11-18T10:00:00.000Z',
    ...overrides,
  };
}

function queryKey(channelId = CHANNEL) {
  return getMessagesListQueryKey(channelId, { limit: String(CHANNEL_MESSAGES_LIMIT) });
}

function fakeSocket() {
  const listeners = new Set<(payload: unknown) => void>();
  const socket = {
    on: vi.fn((event: string, listener: (payload: unknown) => void) => {
      expect(event).toBe(MESSAGE_NEW_EVENT);
      listeners.add(listener);
      return socket;
    }),
    off: vi.fn((event: string, listener: (payload: unknown) => void) => {
      listeners.delete(listener);
      return socket;
    }),
  } as unknown as Pick<AppSocket, 'on' | 'off'>;
  return {
    socket,
    fire(payload: unknown) {
      for (const listener of [...listeners]) listener(payload);
    },
  };
}

describe('applyMessageNewEvent', () => {
  it('appends a live message to the cached newest page, once for a repeated event', () => {
    const queryClient = createQueryClient({ retry: false });
    queryClient.setQueryData(queryKey(), { messages: [msg(1)], hasMore: false });

    const first = { message: msg(2) };
    applyMessageNewEvent(queryClient, CHANNEL, first);
    applyMessageNewEvent(queryClient, CHANNEL, first);

    const page = queryClient.getQueryData<{ messages: MessageResponse[] }>(queryKey());
    expect(page?.messages.map((message) => message.seq)).toEqual(['1', '2']);
  });

  it('dedupes the POST copy and the live copy by clientMsgId even when ids differ', () => {
    const queryClient = createQueryClient({ retry: false });
    const fromPost = msg(2);
    queryClient.setQueryData(queryKey(), { messages: [msg(1), fromPost], hasMore: false });
    const live = {
      ...fromPost,
      id: '10000000-0000-7000-8000-000000000099',
      body: 'canonical',
    };

    applyMessageNewEvent(queryClient, CHANNEL, { message: live });

    const page = queryClient.getQueryData<{ messages: MessageResponse[] }>(queryKey());
    expect(page?.messages).toHaveLength(2);
    expect(page?.messages.at(-1)).toEqual(live);
  });

  it('ignores other channels and invalid payloads', () => {
    const queryClient = createQueryClient({ retry: false });
    const original = { messages: [msg(1)], hasMore: false };
    queryClient.setQueryData(queryKey(), original);
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);

    applyMessageNewEvent(queryClient, CHANNEL, { message: msg(2, { channelId: OTHER_CHANNEL }) });
    applyMessageNewEvent(queryClient, CHANNEL, { nope: true });

    expect(queryClient.getQueryData(queryKey())).toEqual(original);
    warn.mockRestore();
  });

  it('refetches when a live seq shows that an event was lost', async () => {
    const queryClient = createQueryClient({ retry: false });
    queryClient.setQueryData(queryKey(), { messages: [msg(1)], hasMore: false });

    applyMessageNewEvent(queryClient, CHANNEL, { message: msg(3) });

    await waitFor(() => {
      expect(queryClient.getQueryState(queryKey())?.isInvalidated).toBe(true);
    });
  });
});

describe('subscribeToChannelMessages', () => {
  it('subscribes once, handles the event, and removes only its own listener', () => {
    const queryClient = createQueryClient({ retry: false });
    queryClient.setQueryData(queryKey(), { messages: [], hasMore: false });
    const { socket, fire } = fakeSocket();

    const unsubscribe = subscribeToChannelMessages(CHANNEL, queryClient, socket);
    fire({ message: msg(1) });
    unsubscribe();
    fire({ message: msg(2) });

    const page = queryClient.getQueryData<{ messages: MessageResponse[] }>(queryKey());
    expect(page?.messages.map((message) => message.seq)).toEqual(['1']);
    expect(socket.on).toHaveBeenCalledOnce();
    expect(socket.off).toHaveBeenCalledOnce();
  });
});
