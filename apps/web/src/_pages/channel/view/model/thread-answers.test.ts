import { createElement, type ReactNode } from 'react';
import { type QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, renderHook, waitFor } from '@testing-library/react';
import { HttpResponse, http } from 'msw';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { GetThreadResponse, ThreadReplyResponse } from '@app/contracts';
import { createQueryClient, signOut } from '@/shared/api';
import { server } from '@/shared/api-mocks-node';
import { holdAnswer, startTestSession } from '@/shared/lib/testing';
import {
  addPendingChannelSend,
  getPendingChannelSend,
  hasPendingChannelSend,
  resetComposerDrafts,
} from './composer-drafts';
import {
  type ThreadData,
  threadDraftKey,
  threadQueryKey,
  useDeleteReply,
  useEditReply,
  useSendReply,
  useThread,
} from './thread';

const CHANNEL = '00000000-0000-7000-8000-000000000001';
const ROOT = '00000000-0000-7000-8000-000000000003';
const AT = '2026-12-10T10:00:00.000Z';
const KEY = threadQueryKey(CHANNEL, ROOT);
const REPLIES = '*/api/channels/:channelId/messages/:rootId/replies';

const fields = {
  channelId: CHANNEL,
  authorId: '00000000-0000-7000-8000-000000000004',
  createdAt: AT,
  version: 1,
  editedAt: null,
  deletedAt: null,
  deletedByModerator: false,
};

const root: GetThreadResponse['root'] = {
  ...fields,
  id: ROOT,
  seq: '1',
  clientMsgId: '00000000-0000-7000-8000-000000000005',
  body: 'root',
};

function reply(threadSeq: number, overrides: Partial<ThreadReplyResponse> = {}) {
  return {
    ...fields,
    id: `00000000-0000-7000-8000-00000000010${String(threadSeq)}`,
    clientMsgId: `00000000-0000-7000-8000-00000000020${String(threadSeq)}`,
    body: `reply ${String(threadSeq)}`,
    parentId: ROOT,
    threadSeq,
    ...overrides,
  };
}

const thread = (replies: ThreadReplyResponse[], hasMore = false): ThreadData => ({
  pages: [{ root, replies, hasMore }],
  pageParams: [0],
});

function useAnswers() {
  return { send: useSendReply(), edit: useEditReply(), remove: useDeleteReply() };
}

function setup(data: ThreadData) {
  startTestSession();
  const queryClient = createQueryClient({ retry: false });
  queryClient.setQueryData(KEY, data);
  const { result } = renderHook(useAnswers, {
    wrapper: ({ children }: { children: ReactNode }) =>
      createElement(QueryClientProvider, { client: queryClient }, children),
  });
  return { queryClient, result };
}

const target = { channelId: CHANNEL, rootId: ROOT };
const sent = reply(2, { body: 'sent' });
const draftKey = threadDraftKey(ROOT);

/**
 * Signs out, as the button does. The cache and the unsent replies then hold what the next session
 * has put there; a sign-in and a second person in the browser are the subject of
 * `e2e/tests/late-reply-answer.spec.ts`.
 */
async function endSession(queryClient: QueryClient) {
  await act(() => signOut());
  queryClient.clear();
  addPendingChannelSend(draftKey, {
    clientMsgId: sent.clientMsgId,
    body: 'later',
    createdAt: 0,
    status: 'pending',
  });
  const later = thread([reply(1, { body: 'later' })], true);
  queryClient.setQueryData(KEY, later);
  return () => {
    expect(queryClient.getQueryData(KEY)).toBe(later);
    expect(queryClient.getQueryState(KEY)?.isInvalidated).toBe(false);
    expect(hasPendingChannelSend(draftKey, sent.clientMsgId)).toBe(true);
  };
}

afterEach(() => {
  resetComposerDrafts();
});

describe('an answer to an own reply', () => {
  type Hooks = ReturnType<typeof useAnswers>;
  const ANSWERS = [
    {
      name: 'a send',
      method: 'post' as const,
      path: REPLIES,
      answer: sent,
      ask: ({ send }: Hooks) =>
        send.mutateAsync({ ...target, clientMsgId: sent.clientMsgId, body: 'sent' }),
    },
    {
      name: 'an edit',
      method: 'patch' as const,
      path: `${REPLIES}/:replyId`,
      answer: reply(1, { body: 'edited', version: 2 }),
      ask: ({ edit }: Hooks) =>
        edit.mutateAsync({ ...target, replyId: reply(1).id, body: 'edited', version: 1 }),
    },
    {
      name: 'a delete',
      method: 'delete' as const,
      path: `${REPLIES}/:replyId`,
      answer: reply(1, { body: '', version: 2, deletedAt: AT }),
      ask: ({ remove }: Hooks) => remove.mutateAsync({ ...target, replyId: reply(1).id }),
    },
  ];

  it.each(ANSWERS)('to $name goes into the thread', async ({ method, path, answer, ask }) => {
    const { queryClient, result } = setup(thread([reply(1)]));
    server.use(http[method](path, () => HttpResponse.json(answer)));

    await act(() => ask(result.current));

    const replies = queryClient.getQueryData<ThreadData>(KEY)?.pages[0]?.replies;
    expect(replies?.find((item) => item.id === answer.id)).toEqual(answer);
  });

  it.each(ANSWERS)(
    'to $name does nothing after a sign-out',
    async ({ method, path, answer, ask }) => {
      const { queryClient, result } = setup(thread([reply(1)]));
      const held = holdAnswer(() => HttpResponse.json(answer));
      server.use(http[method](path, held.handler));
      const asked = ask(result.current);
      await held.asked;
      const expectUntouched = await endSession(queryClient);

      held.answer();
      await act(() => asked);

      expectUntouched();
    },
  );
});

it('a refusal of a reply after a sign-out does not fail a later one', async () => {
  const { queryClient, result } = setup(thread([reply(1)]));
  const held = holdAnswer(() => new HttpResponse(null, { status: 422 }));
  server.use(http.post(REPLIES, held.handler));
  const asked = result.current.send
    .mutateAsync({ ...target, clientMsgId: sent.clientMsgId, body: 'sent' })
    .catch(() => 'refused');
  await held.asked;
  const expectUntouched = await endSession(queryClient);

  held.answer();
  expect(await act(() => asked)).toBe('refused');

  expectUntouched();
  expect(getPendingChannelSend(draftKey, sent.clientMsgId)?.status).toBe('pending');
});

describe('the load after an own reply that lies past the loaded pages', () => {
  const answerSend = () => http.post(REPLIES, () => HttpResponse.json(sent, { status: 201 }));
  const ask = ({ send }: ReturnType<typeof useAnswers>) =>
    send.mutateAsync({ ...target, clientMsgId: sent.clientMsgId, body: 'sent' });

  it('when it fails, has the thread read again', async () => {
    const { queryClient, result } = setup(thread([reply(1)], true));
    server.use(
      answerSend(),
      http.get(REPLIES, () => new HttpResponse(null, { status: 500 })),
    );

    await act(() => ask(result.current));

    expect(queryClient.getQueryState(KEY)?.isInvalidated).toBe(true);
  });

  it.each([
    { how: 'fails', respond: () => new HttpResponse(null, { status: 500 }) },
    {
      how: 'is answered',
      respond: () => HttpResponse.json({ root, replies: [sent], hasMore: false }),
    },
  ])('does not touch what is there after a sign-out when it $how late', async ({ respond }) => {
    const { queryClient, result } = setup(thread([reply(1)], true));
    const held = holdAnswer(respond);
    server.use(answerSend(), http.get(REPLIES, held.handler));
    const asked = ask(result.current);
    await held.asked;
    const expectUntouched = await endSession(queryClient);
    const invalidate = vi.spyOn(queryClient, 'invalidateQueries');

    held.answer();
    await act(() => asked);

    expect(invalidate).not.toHaveBeenCalled();
    expectUntouched();
  });
});

it('an answer does not stop a first read of the thread', async () => {
  const { queryClient, result } = setup(thread([]));
  queryClient.removeQueries({ queryKey: KEY });
  const edited = reply(1, { body: 'edited', version: 2 });
  const held = holdAnswer(() => HttpResponse.json({ root, replies: [reply(1)], hasMore: false }));
  server.use(
    http.get(REPLIES, held.handler),
    http.patch(`${REPLIES}/:replyId`, () => HttpResponse.json(edited)),
  );
  const read = renderHook(() => useThread(CHANNEL, ROOT), {
    wrapper: ({ children }: { children: ReactNode }) =>
      createElement(QueryClientProvider, { client: queryClient }, children),
  });
  await held.asked;
  await act(() =>
    result.current.edit.mutateAsync({ ...target, replyId: edited.id, body: 'edited', version: 1 }),
  );
  held.answer();

  await waitFor(() => {
    expect(read.result.current.data?.replies).toEqual([edited]);
  });
});
