import { IDBFactory } from 'fake-indexeddb';
import { createElement, type ReactNode } from 'react';
import { type QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, renderHook } from '@testing-library/react';
import { HttpResponse, http } from 'msw';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { MessageResponse } from '@app/contracts';
import { createQueryClient, readStoredSends, sessionStore, signOut, useAuthMe } from '@/shared/api';
import { server } from '@/shared/api-mocks-node';
import {
  holdAnswer,
  holdCancelQueries,
  IntlTestProvider,
  startTestSession,
} from '@/shared/lib/testing';
import {
  addPendingChannelSend,
  getPendingChannelSend,
  resetComposerDrafts,
  restorePendingSends,
} from './composer-drafts';
import {
  appendTaskToMessage,
  catchUpChannelMessages,
  messagesQueryKey,
  useChannelMessages,
  useDeleteMessage,
  useEditMessage,
  useSendMessage,
} from './messages';
import { getNewMessagesStore } from './new-messages';

const CHANNEL = '00000000-0000-7000-8000-000000000001';
const ANNA = '00000000-0000-7000-8000-000000000004';
const AT = '2026-12-10T10:00:00.000Z';
const KEY = messagesQueryKey(CHANNEL);
const MESSAGES = '*/api/channels/:channelId/messages';

function msg(seq: number, overrides: Partial<MessageResponse> = {}): MessageResponse {
  return {
    id: `00000000-0000-7000-8000-00000000010${String(seq)}`,
    clientMsgId: `00000000-0000-7000-8000-00000000020${String(seq)}`,
    channelId: CHANNEL,
    authorId: ANNA,
    createdAt: AT,
    version: 1,
    editedAt: null,
    deletedAt: null,
    deletedByModerator: false,
    seq: String(seq),
    body: `message ${String(seq)}`,
    ...overrides,
  };
}

const feed = (...messages: MessageResponse[]) => ({
  pages: [{ messages, hasMore: false }],
  pageParams: [null],
});

const sent = msg(2, { body: 'sent' });
const saved = vi.fn();
const removed = vi.fn();
const refused = vi.fn();

function useAnswers() {
  return {
    me: useAuthMe(),
    send: useSendMessage(),
    edit: useEditMessage({ onSaved: saved, onError: refused }),
    remove: useDeleteMessage({ onDeleted: removed, onError: refused }),
  };
}

function setup() {
  startTestSession();
  const queryClient = createQueryClient({ retry: false });
  queryClient.setQueryData(KEY, feed(msg(1)));
  const { result } = renderHook(useAnswers, {
    wrapper: ({ children }: { children: ReactNode }) =>
      createElement(
        IntlTestProvider,
        null,
        createElement(QueryClientProvider, { client: queryClient }, children),
      ),
  });
  return { queryClient, result };
}

const sendIt = ({ send }: ReturnType<typeof useAnswers>) =>
  send.mutateAsync({
    channelId: CHANNEL,
    data: { clientMsgId: sent.clientMsgId, body: sent.body },
  });

/**
 * Signs out, as the button does. The cache and the unsent messages then hold what the next session
 * has put there; a sign-in and a second person in the browser are the subject of
 * `e2e/tests/late-reply-answer.spec.ts`.
 */
async function endSession(queryClient: QueryClient) {
  await act(() => signOut());
  queryClient.clear();
  const row = { clientMsgId: sent.clientMsgId, body: 'later', createdAt: 0 };
  addPendingChannelSend(CHANNEL, { ...row, status: 'pending' });
  const later = feed(msg(1, { body: 'later' }));
  queryClient.setQueryData(KEY, later);
  const cancel = vi.spyOn(queryClient, 'cancelQueries');
  const invalidate = vi.spyOn(queryClient, 'invalidateQueries');
  return () => {
    expect(queryClient.getQueryData(KEY)).toBe(later);
    expect(cancel).not.toHaveBeenCalled();
    expect(invalidate).not.toHaveBeenCalled();
    expect(getPendingChannelSend(CHANNEL, sent.clientMsgId)).toEqual({ ...row, status: 'pending' });
  };
}

beforeEach(() => {
  vi.stubGlobal('indexedDB', new IDBFactory());
});

afterEach(() => {
  resetComposerDrafts();
  vi.clearAllMocks();
  vi.unstubAllGlobals();
});

type Hooks = ReturnType<typeof useAnswers>;
const ANSWERS = [
  {
    name: 'a send',
    method: 'post' as const,
    path: MESSAGES,
    answer: sent,
    refusal: 'message.send_forbidden',
    ask: sendIt,
  },
  {
    name: 'an edit',
    method: 'patch' as const,
    path: `${MESSAGES}/:messageId`,
    answer: msg(1, { body: 'edited', version: 2 }),
    refusal: 'message.not_found',
    ask: ({ edit }: Hooks) =>
      edit.mutateAsync({
        channelId: CHANNEL,
        messageId: msg(1).id,
        data: { body: 'edited', version: 1 },
      }),
  },
  {
    name: 'a delete',
    method: 'delete' as const,
    path: `${MESSAGES}/:messageId`,
    answer: msg(1, { body: '', version: 2, deletedAt: AT }),
    refusal: 'message.not_found',
    ask: ({ remove }: Hooks) => remove.mutateAsync({ channelId: CHANNEL, messageId: msg(1).id }),
  },
];

describe('a late answer in the feed (UL-897)', () => {
  it.each(ANSWERS)(
    'to $name does nothing after a sign-out',
    async ({ method, path, answer, ask }) => {
      const { queryClient, result } = setup();
      const held = holdAnswer(() => HttpResponse.json(answer));
      server.use(http[method](path, held.handler));
      const asked = ask(result.current);
      await held.asked;
      const expectUntouched = await endSession(queryClient);

      held.answer();
      await act(() => asked);

      expectUntouched();
      expect(saved).not.toHaveBeenCalled();
      expect(removed).not.toHaveBeenCalled();
    },
  );

  it.each(ANSWERS)(
    'that refuses $name does nothing after a sign-out',
    async ({ method, path, refusal, ask }) => {
      const { queryClient, result } = setup();
      const status = refusal === 'message.not_found' ? 404 : 403;
      const held = holdAnswer(() =>
        HttpResponse.json({ statusCode: status, code: refusal, message: 'no' }, { status }),
      );
      server.use(http[method](path, held.handler));
      const asked = ask(result.current).catch(() => 'refused');
      await held.asked;
      const expectUntouched = await endSession(queryClient);

      held.answer();
      expect(await act(() => asked)).toBe('refused');

      expectUntouched();
      expect(refused).not.toHaveBeenCalled();
    },
  );

  it.each(ANSWERS.slice(1))(
    'to $name stops at a sign-out while the reads are cancelled',
    async ({ method, path, answer, ask }) => {
      const { queryClient, result } = setup();
      server.use(http[method](path, () => HttpResponse.json(answer)));
      const { cancel, release } = holdCancelQueries(queryClient);
      const asked = ask(result.current);
      await vi.waitFor(() => {
        expect(cancel).toHaveBeenCalled();
      });
      cancel.mockClear();
      const expectUntouched = await endSession(queryClient);

      release();
      await act(() => asked);

      expectUntouched();
      expect(saved).not.toHaveBeenCalled();
      expect(removed).not.toHaveBeenCalled();
    },
  );

  it('a send refused because its session has expired waits for its author', async () => {
    const { result } = setup();
    await restorePendingSends(ANNA);
    server.use(
      http.post(MESSAGES, () => new HttpResponse(null, { status: 401 })),
      http.post('*/api/auth/refresh', () => new HttpResponse(null, { status: 401 })),
    );

    expect(await act(() => sendIt(result.current).catch(() => 'failed'))).toBe('failed');

    expect(sessionStore.getState().accessToken).toBeUndefined();
    expect(getPendingChannelSend(CHANNEL, sent.clientMsgId)).toBeUndefined();
    expect(await readStoredSends()).toMatchObject([{ userId: ANNA, row: { body: 'sent' } }]);

    startTestSession();
    await restorePendingSends(ANNA);
    expect(getPendingChannelSend(CHANNEL, sent.clientMsgId)).toMatchObject({
      body: 'sent',
      status: 'failed',
      failure: { retryable: true },
    });
  });

  it('a send that fails after a sign-out leaves nothing behind', async () => {
    const { result } = setup();
    await restorePendingSends(ANNA);
    const held = holdAnswer(() => new HttpResponse(null, { status: 422 }));
    server.use(http.post(MESSAGES, held.handler));
    const asked = sendIt(result.current).catch(() => 'failed');
    await held.asked;
    expect(await readStoredSends()).toHaveLength(1);
    await act(() => signOut());

    held.answer();
    expect(await act(() => asked)).toBe('failed');

    expect(getPendingChannelSend(CHANNEL, sent.clientMsgId)).toBeUndefined();
    expect(await readStoredSends()).toEqual([]);
  });
});

describe('a late read of missed messages (UL-897)', () => {
  it('does nothing after a sign-out', async () => {
    const { queryClient } = setup();
    const held = holdAnswer(() => HttpResponse.json({ messages: [sent], hasMore: false }));
    server.use(http.get(MESSAGES, held.handler));
    const read = catchUpChannelMessages(queryClient, CHANNEL);
    await held.asked;
    const expectUntouched = await endSession(queryClient);

    held.answer();
    await read;

    expectUntouched();
  });

  it('is not counted after a sign-out', async () => {
    const { queryClient } = setup();
    const history = {
      pages: [{ messages: [msg(1)], hasMore: true, offset: 0 }],
      pageParams: [{ beforeSeq: '2', endOffset: 1, limit: 1 }],
    };
    const openHistory = () => {
      queryClient.setQueryData(KEY, history);
      const store = getNewMessagesStore(queryClient, CHANNEL);
      store.setState({ seenThrough: 1n, isReadingHistory: true });
      return store;
    };
    openHistory();
    const held = holdAnswer(() => HttpResponse.json({ messages: [sent], hasMore: false }));
    server.use(http.get(MESSAGES, held.handler));
    const read = catchUpChannelMessages(queryClient, CHANNEL);
    await held.asked;
    await endSession(queryClient);
    const store = openHistory();

    held.answer();
    await read;

    expect(store.getState()).toMatchObject({ count: 0, historyCursor: undefined });
  });
});

it('a new task does not go on a message that is read after a sign-out (UL-897)', async () => {
  const { queryClient } = setup();
  const { cancel, release } = holdCancelQueries(queryClient);
  const task = { key: 'WEB-1', projectKey: 'WEB', title: 'Task', status: 'TODO' as const };
  const attached = appendTaskToMessage(queryClient, CHANNEL, msg(1).id, task);
  cancel.mockClear();
  const expectUntouched = await endSession(queryClient);

  release();
  await attached;

  expectUntouched();
});

it.each([
  ['its own text', 'sent', undefined],
  ['another text', 'changed', { status: 'failed', body: 'sent', draft: { text: 'sent' } }],
])(
  'a lost answer is settled by the message of a scheduled key only with %s (UL-1051)',
  async (_what, body, left) => {
    const { result } = setup();
    server.use(
      http.post(MESSAGES, () => HttpResponse.error()),
      http.get(MESSAGES, () =>
        HttpResponse.json({
          messages: [msg(1), { ...sent, body, authorId: result.current.me.data?.id }],
          hasMore: false,
        }),
      ),
    );
    addPendingChannelSend(CHANNEL, {
      clientMsgId: sent.clientMsgId,
      body: 'sent',
      draft: { text: 'sent', mentions: [] },
      createdAt: 0,
      status: 'pending',
    });
    await vi.waitFor(() => {
      expect(result.current.me.data).toBeDefined();
    });

    await act(() => sendIt(result.current).catch(() => undefined));
    const row = getPendingChannelSend(CHANNEL, sent.clientMsgId);
    if (left === undefined) expect(row).toBeUndefined();
    else expect(row).toMatchObject(left);
  },
);

// The server has said that this message is the send, so its text no longer matters.
it.each([['edited since'], ['deleted since']])(
  'an answered send leaves when the feed is read again with its message %s (UL-1051)',
  async (state) => {
    startTestSession();
    const queryClient = createQueryClient({ retry: false });
    const { result } = renderHook(
      () => {
        const me = useAuthMe();
        return { me, send: useSendMessage(), feed: useChannelMessages(CHANNEL, me.data?.id) };
      },
      {
        wrapper: ({ children }: { children: ReactNode }) =>
          createElement(
            IntlTestProvider,
            null,
            createElement(QueryClientProvider, { client: queryClient }, children),
          ),
      },
    );
    const change =
      state === 'edited since' ? { body: 'edited', editedAt: AT } : { body: '', deletedAt: AT };
    const stored = () => ({
      ...sent,
      version: 2,
      ...change,
      authorId: result.current.me.data?.id ?? '',
    });
    const page = holdAnswer(() =>
      HttpResponse.json({ messages: [msg(1), stored()], hasMore: false }),
    );
    server.use(
      http.get(MESSAGES, page.handler),
      http.post(MESSAGES, () => HttpResponse.json(stored(), { status: 201 })),
    );
    await vi.waitFor(() => {
      expect(result.current.me.data).toBeDefined();
    });
    await page.asked;
    addPendingChannelSend(CHANNEL, {
      clientMsgId: sent.clientMsgId,
      body: 'sent',
      draft: { text: 'sent', mentions: [] },
      createdAt: 0,
      status: 'pending',
    });
    await act(() =>
      result.current.send.mutateAsync({
        channelId: CHANNEL,
        data: { clientMsgId: sent.clientMsgId, body: 'sent' },
      }),
    );
    // Nothing shows it yet: the row stays until the page is there.
    expect(getPendingChannelSend(CHANNEL, sent.clientMsgId)).toBeDefined();

    page.answer();
    await vi.waitFor(() => {
      expect(result.current.feed.data?.messages).toHaveLength(2);
    });
    expect(getPendingChannelSend(CHANNEL, sent.clientMsgId)).toBeUndefined();
  },
);
