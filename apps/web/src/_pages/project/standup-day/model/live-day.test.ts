import { QueryObserver } from '@tanstack/react-query';
import { afterEach, expect, it, vi } from 'vitest';
import {
  createQueryClient,
  getStandupGetRunQueryKey,
  getThreadsListQueryKey,
  sessionStore,
} from '@/shared/api';
import { subscribeToStandupDay } from './live-day';

const address = { workspaceSlug: 'my-team', projectKey: 'WEB', localDate: '2026-12-10' };
const channelId = '019a8f00-0000-7000-8000-000000000101';
const rootId = '019a8f00-0000-7000-8000-000000000401';
const otherId = '019a8f00-0000-7000-8000-000000000999';

function replyIn(parentId = rootId, channel = channelId) {
  return {
    reply: {
      id: '019a8f00-0000-7000-8000-000000000601',
      channelId: channel,
      authorId: '019a8f00-0000-7000-8000-000000000501',
      clientMsgId: '019a8f00-0000-7000-8000-000000000602',
      body: 'done',
      createdAt: '2026-12-10T01:00:00.000Z',
      version: 1,
      editedAt: null,
      deletedAt: null,
      deletedByModerator: false,
      parentId,
      threadSeq: 1,
    },
  };
}

const flush = () => vi.advanceTimersByTimeAsync(0);

const cleanups: (() => void)[] = [];
afterEach(() => {
  for (const cleanup of cleanups.splice(0)) cleanup();
  vi.useRealTimers();
});

/** An open day whose reads stay unanswered until `answer()`; each says how many had answered. */
function open({ loaded = true } = {}) {
  vi.useFakeTimers();
  const queryClient = createQueryClient({ retry: false });
  const queryKey = getStandupGetRunQueryKey(
    address.workspaceSlug,
    address.projectKey,
    address.localDate,
  );
  const server = { answered: 0, reads: 0, threadReads: 0 };
  const waiting: (() => void)[] = [];
  const day = (answered: number) => ({ channelId, threadRootId: rootId, answered });
  if (loaded) queryClient.setQueryData(queryKey, day(0));
  const observer = new QueryObserver(queryClient, {
    queryKey,
    queryFn: () => {
      server.reads += 1;
      // What the database holds when the request gets there, not when the answer arrives.
      const seen = day(server.answered);
      return new Promise((resolve) => {
        waiting.push(() => {
          resolve(seen);
        });
      });
    },
    staleTime: Infinity,
  });
  cleanups.push(observer.subscribe(() => undefined));
  const threadKey = [...getThreadsListQueryKey(channelId, rootId), {}];
  queryClient.setQueryData(threadKey, {});
  const thread = new QueryObserver(queryClient, {
    queryKey: threadKey,
    queryFn: () => {
      server.threadReads += 1;
      return {};
    },
    staleTime: Infinity,
  });
  cleanups.push(thread.subscribe(() => undefined));

  const handlers = new Map<string, (payload: unknown) => void>();
  const socket = {
    on: (event: string, handler: (payload: unknown) => void) => handlers.set(event, handler),
    off: (event: string) => handlers.delete(event),
  };
  const stop = subscribeToStandupDay(
    address,
    queryClient,
    socket as unknown as Parameters<typeof subscribeToStandupDay>[2],
  );
  cleanups.push(stop);
  return {
    server,
    handlers,
    stop,
    emit: (event: string, payload: unknown) => handlers.get(event)?.(payload),
    answer: async () => {
      for (const respond of waiting.splice(0)) respond();
      await flush();
    },
    shown: () => queryClient.getQueryData<{ answered: number }>(queryKey)?.answered,
  };
}

it.each(['thread:reply:new', 'thread:reply:updated', 'thread:reply:deleted'])(
  'reads the day and its thread again on %s',
  async (event) => {
    const { server, emit, answer, shown } = open();
    server.answered = 1;

    emit(event, replyIn());
    await answer();

    expect(server).toMatchObject({ reads: 1, threadReads: 1 });
    expect(shown()).toBe(1);
  },
);

it('reads once more after a read, however many answers came during it', async () => {
  const { server, emit, answer, shown } = open();
  server.answered = 1;
  emit('thread:reply:new', replyIn());
  for (server.answered = 2; server.answered < 6; server.answered += 1) {
    emit('thread:reply:new', replyIn());
  }
  await flush();
  expect(server.reads).toBe(1);

  await answer();
  expect(server.reads).toBe(2);
  await answer();
  await answer();

  expect(server.reads).toBe(2);
  expect(shown()).toBe(6);
});

it('ignores replies of another thread or channel and what is not a reply', async () => {
  const { server, emit } = open();

  emit('thread:reply:new', replyIn(otherId));
  emit('thread:reply:new', replyIn(rootId, otherId));
  emit('thread:reply:new', { reply: { channelId, parentId: rootId } });
  emit('channel:removed', { channelIds: [otherId] });
  await flush();

  expect(server.reads).toBe(0);
});

it('reads again after the first load when a reply came during it', async () => {
  const { server, emit, answer, shown } = open({ loaded: false });
  await flush();
  server.answered = 1;
  emit('thread:reply:new', replyIn());
  await answer();
  expect(shown()).toBe(0);

  await answer();

  expect(server.reads).toBe(2);
  expect(shown()).toBe(1);
});

it('reads the day again when its channel is closed to the reader', async () => {
  const { server, emit } = open();

  emit('channel:removed', { channelIds: [otherId, channelId] });
  await flush();

  expect(server.reads).toBe(1);
});

it('stops with the page: no listeners and no read left to do', async () => {
  const { server, handlers, emit, answer, stop } = open();
  emit('thread:reply:new', replyIn());
  emit('thread:reply:new', replyIn());

  stop();
  await answer();

  expect(server.reads).toBe(1);
  expect(handlers.size).toBe(0);
});

it('reads nothing more once the session has ended', async () => {
  sessionStore.setState({ accessToken: 'first' });
  cleanups.push(() => {
    sessionStore.setState({ accessToken: undefined });
  });
  const { server, emit, answer } = open();
  emit('thread:reply:new', replyIn());
  emit('thread:reply:new', replyIn());

  sessionStore.setState({ accessToken: undefined });
  await answer();

  expect(server.reads).toBe(1);
});
