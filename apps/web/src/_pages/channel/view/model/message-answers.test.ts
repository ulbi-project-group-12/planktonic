import { IDBFactory } from 'fake-indexeddb';
import { createElement, type ReactNode } from 'react';
import { type QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, renderHook } from '@testing-library/react';
import { HttpResponse, http } from 'msw';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { MessageResponse } from '@app/contracts';
import { createQueryClient, readStoredSends } from '@/shared/api';
import { server } from '@/shared/api-mocks-node';
import {
  holdAnswer,
  holdCancelQueries,
  leaveFromAnotherTab,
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
  useDeleteMessage,
  useEditMessage,
  useSendMessage,
} from './messages';
import { getNewMessagesStore } from './new-messages';

const CHANNEL = '00000000-0000-7000-8000-000000000001';
const ANNA = '00000000-0000-7000-8000-000000000004';
const BOB = '00000000-0000-7000-8000-000000000005';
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
      createElement(QueryClientProvider, { client: queryClient }, children),
  });
  return { queryClient, result };
}

const sendIt = ({ send }: ReturnType<typeof useAnswers>) =>
  send.mutateAsync({
    channelId: CHANNEL,
    data: { clientMsgId: sent.clientMsgId, body: sent.body },
  });

/** Another person comes in this tab. They have the channel, and a send with the same key. */
async function changePerson(queryClient: QueryClient) {
  await act(() => leaveFromAnotherTab({ queryClient }));
  startTestSession();
  const row = { clientMsgId: sent.clientMsgId, body: 'theirs', createdAt: 0 };
  addPendingChannelSend(CHANNEL, { ...row, status: 'pending' });
  const theirs = feed(msg(1, { body: 'theirs' }));
  queryClient.setQueryData(KEY, theirs);
  const cancel = vi.spyOn(queryClient, 'cancelQueries');
  const invalidate = vi.spyOn(queryClient, 'invalidateQueries');
  return () => {
    expect(queryClient.getQueryData(KEY)).toBe(theirs);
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
    'to $name does not reach the next person',
    async ({ method, path, answer, ask }) => {
      const { queryClient, result } = setup();
      const held = holdAnswer(() => HttpResponse.json(answer));
      server.use(http[method](path, held.handler));
      const asked = ask(result.current);
      await held.asked;
      const expectTheirs = await changePerson(queryClient);

      held.answer();
      await act(() => asked);

      expectTheirs();
      expect(saved).not.toHaveBeenCalled();
      expect(removed).not.toHaveBeenCalled();
    },
  );

  it.each(ANSWERS)(
    'that refuses $name does not reach the next person',
    async ({ method, path, refusal, ask }) => {
      const { queryClient, result } = setup();
      const status = refusal === 'message.not_found' ? 404 : 403;
      const held = holdAnswer(() =>
        HttpResponse.json({ statusCode: status, code: refusal, message: 'no' }, { status }),
      );
      server.use(http[method](path, held.handler));
      const asked = ask(result.current).catch(() => 'refused');
      await held.asked;
      const expectTheirs = await changePerson(queryClient);

      held.answer();
      expect(await act(() => asked)).toBe('refused');

      expectTheirs();
      expect(refused).not.toHaveBeenCalled();
    },
  );

  it.each(ANSWERS.slice(1))(
    'to $name stops when the person changes while the reads are cancelled',
    async ({ method, path, answer, ask }) => {
      const { queryClient, result } = setup();
      server.use(http[method](path, () => HttpResponse.json(answer)));
      const { cancel, release } = holdCancelQueries(queryClient);
      const asked = ask(result.current);
      await vi.waitFor(() => {
        expect(cancel).toHaveBeenCalled();
      });
      cancel.mockClear();
      const expectTheirs = await changePerson(queryClient);

      release();
      await act(() => asked);

      expectTheirs();
      expect(saved).not.toHaveBeenCalled();
      expect(removed).not.toHaveBeenCalled();
    },
  );

  it('a send that fails after its session ended waits for its author, not for the next person', async () => {
    const { queryClient, result } = setup();
    await restorePendingSends(ANNA);
    const held = holdAnswer(() => new HttpResponse(null, { status: 422 }));
    server.use(http.post(MESSAGES, held.handler));
    const asked = sendIt(result.current).catch(() => 'failed');
    await held.asked;
    await act(() => leaveFromAnotherTab({ queryClient }));
    startTestSession();
    await restorePendingSends(BOB);

    held.answer();
    expect(await act(() => asked)).toBe('failed');

    expect(getPendingChannelSend(CHANNEL, sent.clientMsgId)).toBeUndefined();
    expect(await readStoredSends()).toMatchObject([{ userId: ANNA, row: { body: 'sent' } }]);

    await act(() => leaveFromAnotherTab({ queryClient }));
    startTestSession();
    await restorePendingSends(ANNA);
    expect(getPendingChannelSend(CHANNEL, sent.clientMsgId)).toMatchObject({
      body: 'sent',
      status: 'failed',
      failure: { retryable: true },
    });
  });
});

describe('a late read of missed messages (UL-897)', () => {
  it('does not reach the next person', async () => {
    const { queryClient } = setup();
    const held = holdAnswer(() => HttpResponse.json({ messages: [sent], hasMore: false }));
    server.use(http.get(MESSAGES, held.handler));
    const read = catchUpChannelMessages(queryClient, CHANNEL);
    await held.asked;
    const expectTheirs = await changePerson(queryClient);

    held.answer();
    await read;

    expectTheirs();
  });

  it('is not counted for the next person, who reads history too', async () => {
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
    await changePerson(queryClient);
    const theirs = openHistory();

    held.answer();
    await read;

    expect(theirs.getState()).toMatchObject({ count: 0, historyCursor: undefined });
  });
});

it('a new task does not go on a message of the next person (UL-897)', async () => {
  const { queryClient } = setup();
  const { cancel, release } = holdCancelQueries(queryClient);
  const task = { key: 'WEB-1', projectKey: 'WEB', title: 'Task', status: 'TODO' as const };
  const attached = appendTaskToMessage(queryClient, CHANNEL, msg(1).id, task);
  cancel.mockClear();
  const expectTheirs = await changePerson(queryClient);

  release();
  await attached;

  expectTheirs();
});
