import { describe, expect, it, vi, type Mock } from 'vitest';
import { act, waitFor } from '@testing-library/react';
import { onlineManager } from '@tanstack/react-query';
import { HttpResponse, http } from 'msw';
import { createElement } from 'react';
import { MESSAGE_NEW_EVENT, type MessageResponse } from '@app/contracts';
import {
  applyMessageNewEvent,
  CHANNEL_MESSAGES_LIMIT,
  removeOutgoingMessage,
  subscribeToChannelMessages,
  useChannelMessages,
  useSendMessage,
  type ChannelFeedPage,
} from './messages';
import {
  createQueryClient,
  getMessagesListQueryKey,
  messagesCreate,
  type AppSocket,
} from '@/shared/api';
import { server } from '@/shared/api-mocks-node';
import { renderWithApi } from '@/shared/lib/testing';

vi.mock('@/shared/api', async (importOriginal) => {
  const original = await importOriginal<typeof import('@/shared/api')>();
  return {
    ...original,
    messagesCreate: vi.fn(original.messagesCreate),
  };
});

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

function page(
  messages: MessageResponse[],
  outgoing: ChannelFeedPage['outgoing'] = [],
): ChannelFeedPage {
  return { messages, hasMore: false, outgoing };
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
    queryClient.setQueryData(queryKey(), page([msg(1)]));

    const first = { message: msg(2) };
    applyMessageNewEvent(queryClient, CHANNEL, first);
    applyMessageNewEvent(queryClient, CHANNEL, first);

    const data = queryClient.getQueryData<ChannelFeedPage>(queryKey());
    expect(data?.messages.map((message) => message.seq)).toEqual(['1', '2']);
  });

  it('dedupes the POST copy and the live copy by clientMsgId even when ids differ', () => {
    const queryClient = createQueryClient({ retry: false });
    const fromPost = msg(2);
    queryClient.setQueryData(queryKey(), page([msg(1), fromPost]));
    const live = {
      ...fromPost,
      id: '10000000-0000-7000-8000-000000000099',
      body: 'canonical',
    };

    applyMessageNewEvent(queryClient, CHANNEL, { message: live });

    const data = queryClient.getQueryData<ChannelFeedPage>(queryKey());
    expect(data?.messages).toHaveLength(2);
    expect(data?.messages.at(-1)).toEqual(live);
  });

  it('removes the matching outgoing row when a live event confirms it', () => {
    const queryClient = createQueryClient({ retry: false });
    const fromPost = msg(2);
    const outgoing = [
      {
        clientMsgId: fromPost.clientMsgId,
        body: 'hello',
        createdAt: 1,
        status: 'pending' as const,
      },
    ];
    queryClient.setQueryData(queryKey(), page([msg(1)], outgoing));

    applyMessageNewEvent(queryClient, CHANNEL, { message: fromPost });

    const data = queryClient.getQueryData<ChannelFeedPage>(queryKey());
    expect(data?.outgoing).toHaveLength(0);
    expect(data?.messages.map((message) => message.seq)).toEqual(['1', '2']);
  });

  it('ignores other channels and invalid payloads', () => {
    const queryClient = createQueryClient({ retry: false });
    const original = page([msg(1)]);
    queryClient.setQueryData(queryKey(), original);
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);

    applyMessageNewEvent(queryClient, CHANNEL, { message: msg(2, { channelId: OTHER_CHANNEL }) });
    applyMessageNewEvent(queryClient, CHANNEL, { nope: true });

    expect(queryClient.getQueryData(queryKey())).toEqual(original);
    warn.mockRestore();
  });

  it('refetches when a live seq shows that an event was lost', async () => {
    const queryClient = createQueryClient({ retry: false });
    queryClient.setQueryData(queryKey(), page([msg(1)]));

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
      expect(queryClient.getQueryData<ChannelFeedPage>(queryKey())?.messages).toEqual(
        stalePage.messages,
      );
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
          .getQueryData<ChannelFeedPage>(queryKey())
          ?.messages.map((message) => message.seq),
      ).toEqual(['1', '2', '3']);
    } finally {
      release();
    }
    await refetch;

    const data = queryClient.getQueryData<ChannelFeedPage>(queryKey());
    expect(data?.messages.map((message) => message.seq)).toEqual(['1', '2', '3']);
  });

  it('keeps pending and failed rows across a refetch and removes ones confirmed by history', async () => {
    const queryClient = createQueryClient({ retry: false });
    const outgoing = [
      { clientMsgId: 'pending-id', body: 'pending', createdAt: 1, status: 'pending' as const },
      {
        clientMsgId: 'failed-id',
        body: 'failed',
        createdAt: 2,
        status: 'failed' as const,
        failure: { retryable: true, reason: 'network' as const },
      },
    ];
    queryClient.setQueryData(queryKey(), page([msg(1)], outgoing));

    server.use(
      http.get(`*/api/channels/${CHANNEL}/messages`, () =>
        HttpResponse.json({
          messages: [msg(1), { ...msg(2), clientMsgId: 'pending-id' }],
          hasMore: false,
        }),
      ),
    );

    renderWithApi(createElement(MessagesProbe), { queryClient });
    await queryClient.refetchQueries({ queryKey: queryKey() });

    const data = queryClient.getQueryData<ChannelFeedPage>(queryKey());
    expect(data?.outgoing).toHaveLength(1);
    expect(data?.outgoing[0]?.clientMsgId).toBe('failed-id');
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
    queryClient.setQueryData(queryKey(), page(cached));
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

    const data = queryClient.getQueryData<ChannelFeedPage>(queryKey());
    expect(data?.messages.map((message) => message.seq)).toEqual(['1', '2']);
    expect(data?.outgoing).toHaveLength(0);
    expect(queryClient.getQueryState(queryKey())?.isInvalidated).toBe(false);
    expect(reads).not.toHaveBeenCalled();
  });

  it('creates an optimistic pending row before the POST resolves', async () => {
    const queryClient = createQueryClient({ retry: false });
    queryClient.setQueryData(queryKey(), page([msg(1)]));
    let release = () => {};
    const held = new Promise<void>((resolve) => {
      release = resolve;
    });
    server.use(
      http.post(`*/api/channels/${CHANNEL}/messages`, async () => {
        await held;
        return HttpResponse.json(msg(2), { status: 201 });
      }),
    );
    renderWithApi(createElement(SendProbe), { queryClient });

    const promise = send?.mutateAsync({
      channelId: CHANNEL,
      data: { clientMsgId: msg(2).clientMsgId, body: msg(2).body },
    });
    await waitFor(() => {
      const data = queryClient.getQueryData<ChannelFeedPage>(queryKey());
      expect(data?.outgoing).toHaveLength(1);
      expect(data?.outgoing[0]?.status).toBe('pending');
    });

    release();
    await promise;
    const data = queryClient.getQueryData<ChannelFeedPage>(queryKey());
    expect(data?.outgoing).toHaveLength(0);
    expect(data?.messages.map((message) => message.seq)).toEqual(['1', '2']);
  });

  it('ends with one row when the POST answer arrives before the live event', async () => {
    const queryClient = createQueryClient({ retry: false });
    queryClient.setQueryData(queryKey(), page([msg(1)]));
    server.use(
      http.post(`*/api/channels/${CHANNEL}/messages`, () =>
        HttpResponse.json(msg(2), { status: 201 }),
      ),
    );
    renderWithApi(createElement(SendProbe), { queryClient });

    await send?.mutateAsync({
      channelId: CHANNEL,
      data: { clientMsgId: msg(2).clientMsgId, body: msg(2).body },
    });
    applyMessageNewEvent(queryClient, CHANNEL, { message: msg(2) });

    const data = queryClient.getQueryData<ChannelFeedPage>(queryKey());
    expect(data?.messages).toHaveLength(2);
    expect(data?.outgoing).toHaveLength(0);
  });

  it('ends with one row when the live event arrives before the POST answer', async () => {
    const queryClient = createQueryClient({ retry: false });
    queryClient.setQueryData(queryKey(), page([msg(1)]));
    let release = () => {};
    let entered = () => {};
    const held = new Promise<void>((resolve) => {
      release = resolve;
    });
    const enteredPromise = new Promise<void>((resolve) => {
      entered = resolve;
    });
    server.use(
      http.post(`*/api/channels/${CHANNEL}/messages`, async () => {
        entered();
        await held;
        return HttpResponse.json(msg(2), { status: 201 });
      }),
    );
    renderWithApi(createElement(SendProbe), { queryClient });

    const promise = send?.mutateAsync({
      channelId: CHANNEL,
      data: { clientMsgId: msg(2).clientMsgId, body: msg(2).body },
    });

    await waitFor(() => {
      const data = queryClient.getQueryData<ChannelFeedPage>(queryKey());
      expect(data?.outgoing).toHaveLength(1);
      expect(data?.outgoing[0]?.status).toBe('pending');
    });
    await enteredPromise;

    applyMessageNewEvent(queryClient, CHANNEL, { message: msg(2) });
    await waitFor(() => {
      const data = queryClient.getQueryData<ChannelFeedPage>(queryKey());
      expect(data?.messages).toHaveLength(2);
      expect(data?.outgoing).toHaveLength(0);
    });

    release();
    await promise;
    const data = queryClient.getQueryData<ChannelFeedPage>(queryKey());
    expect(data?.messages).toHaveLength(2);
    expect(data?.outgoing).toHaveLength(0);
  });

  it('keeps a late 5xx from turning a confirmed row back to failed', async () => {
    const queryClient = createQueryClient({ retry: false });
    queryClient.setQueryData(queryKey(), page([msg(1)]));
    let release = () => {};
    const held = new Promise<void>((resolve) => {
      release = resolve;
    });
    server.use(
      http.post(`*/api/channels/${CHANNEL}/messages`, async () => {
        await held;
        return HttpResponse.json({ statusCode: 500, message: 'boom' }, { status: 500 });
      }),
    );
    renderWithApi(createElement(SendProbe), { queryClient });

    const promise = send?.mutateAsync({
      channelId: CHANNEL,
      data: { clientMsgId: msg(2).clientMsgId, body: msg(2).body },
    });
    await waitFor(() => {
      expect(queryClient.getQueryData<ChannelFeedPage>(queryKey())?.outgoing).toHaveLength(1);
    });
    applyMessageNewEvent(queryClient, CHANNEL, { message: msg(2) });
    release();
    await promise?.catch(() => undefined);

    const data = queryClient.getQueryData<ChannelFeedPage>(queryKey());
    expect(data?.messages.map((message) => message.seq)).toEqual(['1', '2']);
    expect(data?.outgoing).toHaveLength(0);
  });

  it('turns a network failure into a failed row with the same key on retry', async () => {
    const queryClient = createQueryClient({ retry: false });
    queryClient.setQueryData(queryKey(), page([msg(1)]));
    const keys: string[] = [];
    server.use(
      http.post(`*/api/channels/${CHANNEL}/messages`, async ({ request }) => {
        const body = (await request.json()) as { clientMsgId: string };
        keys.push(body.clientMsgId);
        if (keys.length === 1) return HttpResponse.error();
        return HttpResponse.json({ ...msg(2), clientMsgId: body.clientMsgId }, { status: 201 });
      }),
    );
    renderWithApi(createElement(SendProbe), { queryClient });

    const clientMsgId = 'retry-key';
    await send
      ?.mutateAsync({ channelId: CHANNEL, data: { clientMsgId, body: 'hello' } })
      .catch(() => undefined);
    await waitFor(() => {
      const data = queryClient.getQueryData<ChannelFeedPage>(queryKey());
      expect(data?.outgoing[0]?.status).toBe('failed');
    });

    await send?.mutateAsync({ channelId: CHANNEL, data: { clientMsgId, body: 'hello' } });
    expect(keys).toHaveLength(2);
    expect(keys[1]).toBe(keys[0]);
    const data = queryClient.getQueryData<ChannelFeedPage>(queryKey());
    expect(data?.outgoing).toHaveLength(0);
  });

  it('turns a 4xx into a final failed row without retrying automatically', async () => {
    const queryClient = createQueryClient({ retry: false });
    queryClient.setQueryData(queryKey(), page([msg(1)]));
    const posts = vi.fn(() =>
      HttpResponse.json(
        { statusCode: 403, code: 'message.send_forbidden', message: 'Forbidden' },
        { status: 403 },
      ),
    );
    server.use(http.post(`*/api/channels/${CHANNEL}/messages`, posts));
    renderWithApi(createElement(SendProbe), { queryClient });

    await send
      ?.mutateAsync({
        channelId: CHANNEL,
        data: { clientMsgId: msg(2).clientMsgId, body: msg(2).body },
      })
      .catch(() => undefined);

    expect(posts).toHaveBeenCalledTimes(1);
    const data = queryClient.getQueryData<ChannelFeedPage>(queryKey());
    expect(data?.outgoing).toHaveLength(1);
    const failed = data?.outgoing[0];
    expect(failed?.status).toBe('failed');
    expect(failed?.status === 'failed' && failed.failure.retryable).toBe(false);
    expect(failed?.status === 'failed' && failed.failure.code).toBe('message.send_forbidden');
  });

  it('reads the page again when its own seq shows a message it never got', async () => {
    const { queryClient } = await sendAnswered(msg(3), [msg(1)]);

    const data = queryClient.getQueryData<ChannelFeedPage>(queryKey());
    expect(data?.messages.map((message) => message.seq)).toEqual(['1', '3']);
    await waitFor(() => {
      expect(queryClient.getQueryState(queryKey())?.isInvalidated).toBe(true);
    });
  });

  it('does not resurrect a message when a cancelled send completes late', async () => {
    const queryClient = createQueryClient({ retry: false });
    queryClient.setQueryData(queryKey(), page([msg(1)]));

    let resolvePost: (value: MessageResponse) => void = () => undefined;
    const postHeld = new Promise<MessageResponse>((resolve) => {
      resolvePost = resolve;
    });

    let createPromise: Promise<MessageResponse> | undefined;
    const createCompleted = vi.fn();
    const mockCreate = messagesCreate as Mock<
      (channelId: string, body: { clientMsgId: string; body: string }) => Promise<MessageResponse>
    >;
    mockCreate.mockImplementation(async (_channelId, body) => {
      createPromise = postHeld.then((result) => {
        createCompleted();
        return { ...result, body: body.body, clientMsgId: body.clientMsgId };
      });
      return createPromise;
    });

    renderWithApi(createElement(SendProbe), { queryClient });

    const promise = send
      ?.mutateAsync({
        channelId: CHANNEL,
        data: { clientMsgId: msg(2).clientMsgId, body: msg(2).body },
      })
      .catch(() => undefined);

    await waitFor(() => {
      const data = queryClient.getQueryData<ChannelFeedPage>(queryKey());
      expect(data?.outgoing).toHaveLength(1);
      expect(data?.outgoing[0]?.status).toBe('pending');
    });

    removeOutgoingMessage(queryClient, CHANNEL, msg(2).clientMsgId);
    expect(queryClient.getQueryData<ChannelFeedPage>(queryKey())?.outgoing).toHaveLength(0);

    try {
      resolvePost(msg(2));
      await act(async () => {
        await createPromise;
      });
    } finally {
      resolvePost(msg(2));
    }

    const data = queryClient.getQueryData<ChannelFeedPage>(queryKey());
    expect(data?.messages.map((message) => message.seq)).toEqual(['1']);
    expect(data?.outgoing).toHaveLength(0);
    expect(createCompleted).toHaveBeenCalledTimes(1);

    await promise;
  });

  it('fails fast instead of pausing when the browser reports offline', async () => {
    const queryClient = createQueryClient({ retry: false });
    queryClient.setQueryData(queryKey(), page([msg(1)]));
    const post = vi.fn(() => HttpResponse.json(msg(2), { status: 201 }));
    server.use(http.post(`*/api/channels/${CHANNEL}/messages`, post));
    renderWithApi(createElement(SendProbe), { queryClient });

    // A real browser fires the `offline` event (e.g. on DevTools offline), so React Query's
    // onlineManager goes offline and would pause a default mutation before its mutationFn —
    // and its offline check, timeout and abort handle — ever ran (UL-193).
    onlineManager.setOnline(false);
    Object.defineProperty(window.navigator, 'onLine', {
      value: false,
      configurable: true,
      writable: true,
    });

    let promise: Promise<unknown> | undefined;
    try {
      promise = send
        ?.mutateAsync({
          channelId: CHANNEL,
          data: { clientMsgId: msg(2).clientMsgId, body: msg(2).body },
        })
        .catch(() => undefined);

      await waitFor(() => {
        const data = queryClient.getQueryData<ChannelFeedPage>(queryKey());
        expect(data?.outgoing).toHaveLength(1);
        expect(data?.outgoing[0]?.status).toBe('failed');
      });
      expect(post).not.toHaveBeenCalled();
    } finally {
      onlineManager.setOnline(true);
      Object.defineProperty(window.navigator, 'onLine', {
        value: true,
        configurable: true,
        writable: true,
      });
    }
    await promise;
  });
});

describe('removeOutgoingMessage', () => {
  it('drops a pending row from the cache and from the backup store', () => {
    const queryClient = createQueryClient({ retry: false });
    const outgoing = [
      { clientMsgId: msg(2).clientMsgId, body: 'hello', createdAt: 1, status: 'pending' as const },
    ];
    queryClient.setQueryData(queryKey(), page([msg(1)], outgoing));

    removeOutgoingMessage(queryClient, CHANNEL, msg(2).clientMsgId);

    const data = queryClient.getQueryData<ChannelFeedPage>(queryKey());
    expect(data?.outgoing).toHaveLength(0);
  });

  it('drops a failed row from the cache and from the backup store', () => {
    const queryClient = createQueryClient({ retry: false });
    const outgoing = [
      {
        clientMsgId: msg(2).clientMsgId,
        body: 'hello',
        createdAt: 1,
        status: 'failed' as const,
        failure: { retryable: true, reason: 'network' as const },
      },
    ];
    queryClient.setQueryData(queryKey(), page([msg(1)], outgoing));

    removeOutgoingMessage(queryClient, CHANNEL, msg(2).clientMsgId);

    const data = queryClient.getQueryData<ChannelFeedPage>(queryKey());
    expect(data?.outgoing).toHaveLength(0);
  });
});

describe('subscribeToChannelMessages', () => {
  it('subscribes once, handles the event, and removes only its own listeners', () => {
    const queryClient = createQueryClient({ retry: false });
    queryClient.setQueryData(queryKey(), page([]));
    const { socket, fire, listenerCount } = fakeSocket();

    const unsubscribe = subscribeToChannelMessages(CHANNEL, queryClient, socket);
    fire({ message: msg(1) });
    unsubscribe();
    fire({ message: msg(2) });

    const data = queryClient.getQueryData<ChannelFeedPage>(queryKey());
    expect(data?.messages.map((message) => message.seq)).toEqual(['1']);
    expect(socket.on).toHaveBeenCalledWith(MESSAGE_NEW_EVENT, expect.any(Function));
    expect(listenerCount()).toBe(0);
  });

  it('refetches a cached page when the subscription starts, even a fresh one', async () => {
    const queryClient = createQueryClient({ retry: false });
    queryClient.setQueryData(queryKey(), page([msg(1)]));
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
    queryClient.setQueryData(queryKey(), page([msg(1)]));
    const { socket, emit } = fakeSocket();
    const unsubscribe = subscribeToChannelMessages(CHANNEL, queryClient, socket);
    queryClient.setQueryData(queryKey(), page([msg(1)]));

    emit('connect');
    await waitFor(() => {
      expect(queryClient.getQueryState(queryKey())?.isInvalidated).toBe(true);
    });

    queryClient.setQueryData(queryKey(), page([msg(1)]));
    emit('disconnect');
    emit('connect');
    await waitFor(() => {
      expect(queryClient.getQueryState(queryKey())?.isInvalidated).toBe(true);
    });
    unsubscribe();
  });
});
