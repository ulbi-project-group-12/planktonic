import { describe, expect, it, vi } from 'vitest';
import { waitFor } from '@testing-library/react';
import { HttpResponse, http } from 'msw';
import { createElement } from 'react';
import { MESSAGE_NEW_EVENT, type MessageResponse } from '@app/contracts';
import {
  applyMessageNewEvent,
  CHANNEL_MESSAGES_LIMIT,
  subscribeToChannelMessages,
  useChannelMessages,
  useEditMessage,
  useSendMessage,
} from './messages';
import { createQueryClient, getMessagesListQueryKey, type AppSocket } from '@/shared/api';
import { server } from '@/shared/api-mocks-node';
import { renderWithApi } from '@/shared/lib/testing';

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
    version: 1,
    editedAt: null,
    ...overrides,
  };
}

function queryKey(channelId = CHANNEL) {
  return getMessagesListQueryKey(channelId, { limit: String(CHANNEL_MESSAGES_LIMIT) });
}

function fakeSocket() {
  const listeners = new Map<string, Set<(payload?: unknown) => void>>();
  const socket = {
    on: vi.fn((event: string, listener: (payload?: unknown) => void) => {
      const set = listeners.get(event) ?? new Set();
      set.add(listener);
      listeners.set(event, set);
      return socket;
    }),
    off: vi.fn((event: string, listener: (payload?: unknown) => void) => {
      listeners.get(event)?.delete(listener);
      return socket;
    }),
  } as unknown as Pick<AppSocket, 'on' | 'off'>;
  const emit = (event: string, payload?: unknown) => {
    for (const listener of [...(listeners.get(event) ?? [])]) listener(payload);
  };
  return {
    socket,
    fire(payload: unknown) {
      emit(MESSAGE_NEW_EVENT, payload);
    },
    emit,
    listenerCount: () => [...listeners.values()].reduce((sum, set) => sum + set.size, 0),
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

function MessagesProbe() {
  useChannelMessages(CHANNEL);
  return null;
}

describe('useChannelMessages', () => {
  it('keeps a live message that arrives while a refetch is in flight', async () => {
    const queryClient = createQueryClient({ retry: false });
    const stalePage = { messages: [msg(1), msg(2)], hasMore: false };
    let calls = 0;
    let release = () => {};
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    server.use(
      http.get(`*/api/channels/${CHANNEL}/messages`, async () => {
        calls += 1;
        if (calls > 1) await gate;
        return HttpResponse.json(stalePage);
      }),
    );

    renderWithApi(createElement(MessagesProbe), { queryClient });
    await waitFor(() => {
      expect(queryClient.getQueryData(queryKey())).toEqual(stalePage);
    });
    expect(calls).toBe(1);

    const refetch = queryClient.refetchQueries({ queryKey: queryKey() });
    try {
      await waitFor(() => {
        expect(calls).toBe(2);
      });
      applyMessageNewEvent(queryClient, CHANNEL, { message: msg(3) });
      expect(
        queryClient
          .getQueryData<{ messages: MessageResponse[] }>(queryKey())
          ?.messages.map((message) => message.seq),
      ).toEqual(['1', '2', '3']);
    } finally {
      release();
    }
    await refetch;

    const page = queryClient.getQueryData<{ messages: MessageResponse[] }>(queryKey());
    expect(page?.messages.map((message) => message.seq)).toEqual(['1', '2', '3']);
  });
});

describe('useSendMessage', () => {
  let send: ReturnType<typeof useSendMessage> | undefined;
  function SendProbe() {
    send = useSendMessage(CHANNEL);
    return null;
  }

  async function sendAnswered(answer: MessageResponse, cached: MessageResponse[]) {
    const queryClient = createQueryClient({ retry: false });
    queryClient.setQueryData(queryKey(), { messages: cached, hasMore: false });
    const reads = vi.fn(() => HttpResponse.json({ messages: cached, hasMore: false }));
    server.use(
      http.post(`*/api/channels/${CHANNEL}/messages`, () =>
        HttpResponse.json(answer, { status: 201 }),
      ),
      http.get(`*/api/channels/${CHANNEL}/messages`, reads),
    );
    renderWithApi(createElement(SendProbe), { queryClient });
    await send?.mutateAsync({
      channelId: CHANNEL,
      data: { clientMsgId: answer.clientMsgId, body: answer.body },
    });
    return { queryClient, reads };
  }

  it('shows its own message at once without reading the page again', async () => {
    const { queryClient, reads } = await sendAnswered(msg(2), [msg(1)]);

    const page = queryClient.getQueryData<{ messages: MessageResponse[] }>(queryKey());
    expect(page?.messages.map((message) => message.seq)).toEqual(['1', '2']);
    expect(queryClient.getQueryState(queryKey())?.isInvalidated).toBe(false);
    expect(reads).not.toHaveBeenCalled();
  });

  it('reads the page again when its own seq shows a message it never got', async () => {
    const { queryClient } = await sendAnswered(msg(3), [msg(1)]);

    const page = queryClient.getQueryData<{ messages: MessageResponse[] }>(queryKey());
    expect(page?.messages.map((message) => message.seq)).toEqual(['1', '3']);
    await waitFor(() => {
      expect(queryClient.getQueryState(queryKey())?.isInvalidated).toBe(true);
    });
  });
});

describe('useEditMessage', () => {
  let edit: ReturnType<typeof useEditMessage> | undefined;
  function EditProbe() {
    edit = useEditMessage(CHANNEL);
    return null;
  }

  async function editAnswered(answer: MessageResponse, cached: MessageResponse[]) {
    const queryClient = createQueryClient({ retry: false });
    queryClient.setQueryData(queryKey(), { messages: cached, hasMore: true });
    const reads = vi.fn(() => HttpResponse.json({ messages: cached, hasMore: true }));
    server.use(
      http.patch(`*/api/channels/${CHANNEL}/messages/${answer.id}`, () =>
        HttpResponse.json(answer),
      ),
      http.get(`*/api/channels/${CHANNEL}/messages`, reads),
    );
    renderWithApi(createElement(EditProbe), { queryClient });
    await edit?.mutateAsync({
      channelId: CHANNEL,
      messageId: answer.id,
      data: { body: answer.body, version: answer.version - 1 },
    });
    return { queryClient, reads };
  }

  it('replaces only the edited message in the cached page without an extra GET', async () => {
    const [a, b] = [msg(1), msg(2)];
    const answer = { ...a, body: 'edited', version: 2, editedAt: '2026-11-18T12:00:00.000Z' };
    const { queryClient, reads } = await editAnswered(answer, [a, b]);

    const page = queryClient.getQueryData<{ messages: MessageResponse[]; hasMore: boolean }>(
      queryKey(),
    );
    expect(page?.messages).toEqual([answer, b]);
    expect(page?.hasMore).toBe(true);
    expect(reads).not.toHaveBeenCalled();
  });

  it('leaves the page unchanged when the edited message is not in the cache', async () => {
    const answer = { ...msg(99), body: 'edited', version: 2, editedAt: '2026-11-18T12:00:00.000Z' };
    const { queryClient } = await editAnswered(answer, [msg(1), msg(2)]);

    const page = queryClient.getQueryData<{ messages: MessageResponse[] }>(queryKey());
    expect(page?.messages.map((m) => m.seq)).toEqual(['1', '2']);
  });

  it('invalidates the page on a 409 conflict so the feed can refresh in the background', async () => {
    const [a, b] = [msg(1), msg(2)];
    const queryClient = createQueryClient({ retry: false });
    queryClient.setQueryData(queryKey(), { messages: [a, b], hasMore: false });
    server.use(
      http.patch(`*/api/channels/${CHANNEL}/messages/${a.id}`, () =>
        HttpResponse.json(
          {
            statusCode: 409,
            code: 'message.version_conflict',
            message: 'Conflict',
            error: 'Conflict',
          },
          { status: 409 },
        ),
      ),
    );
    renderWithApi(createElement(EditProbe), { queryClient });
    await expect(
      edit?.mutateAsync({
        channelId: CHANNEL,
        messageId: a.id,
        data: { body: 'edited', version: 1 },
      }),
    ).rejects.toBeDefined();

    await waitFor(() => {
      expect(queryClient.getQueryState(queryKey())?.isInvalidated).toBe(true);
    });
  });
});

describe('subscribeToChannelMessages', () => {
  it('subscribes once, handles the event, and removes only its own listeners', () => {
    const queryClient = createQueryClient({ retry: false });
    queryClient.setQueryData(queryKey(), { messages: [], hasMore: false });
    const { socket, fire, listenerCount } = fakeSocket();

    const unsubscribe = subscribeToChannelMessages(CHANNEL, queryClient, socket);
    fire({ message: msg(1) });
    unsubscribe();
    fire({ message: msg(2) });

    const page = queryClient.getQueryData<{ messages: MessageResponse[] }>(queryKey());
    expect(page?.messages.map((message) => message.seq)).toEqual(['1']);
    expect(socket.on).toHaveBeenCalledWith(MESSAGE_NEW_EVENT, expect.any(Function));
    expect(listenerCount()).toBe(0);
  });

  it('refetches a cached page when the subscription starts, even a fresh one', async () => {
    const queryClient = createQueryClient({ retry: false });
    queryClient.setQueryData(queryKey(), { messages: [msg(1)], hasMore: false });
    expect(queryClient.getQueryState(queryKey())?.isInvalidated).toBe(false);
    const { socket } = fakeSocket();

    const unsubscribe = subscribeToChannelMessages(CHANNEL, queryClient, socket);

    await waitFor(() => {
      expect(queryClient.getQueryState(queryKey())?.isInvalidated).toBe(true);
    });
    unsubscribe();
  });

  it('refetches the page on every connect while subscribed, the first one included', async () => {
    const queryClient = createQueryClient({ retry: false });
    queryClient.setQueryData(queryKey(), { messages: [msg(1)], hasMore: false });
    const { socket, emit } = fakeSocket();
    const unsubscribe = subscribeToChannelMessages(CHANNEL, queryClient, socket);
    // Subscribing reads the page again (see the next test); start from a valid page.
    queryClient.setQueryData(queryKey(), { messages: [msg(1)], hasMore: false });

    // The first connect after the page loaded: a message saved before the socket joined the
    // channel room never comes as an event.
    emit('connect');
    await waitFor(() => {
      expect(queryClient.getQueryState(queryKey())?.isInvalidated).toBe(true);
    });

    queryClient.setQueryData(queryKey(), { messages: [msg(1)], hasMore: false });
    emit('disconnect');
    emit('connect');
    await waitFor(() => {
      expect(queryClient.getQueryState(queryKey())?.isInvalidated).toBe(true);
    });
    unsubscribe();
  });
});
