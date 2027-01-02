import { QueryObserver } from '@tanstack/react-query';
import { afterEach, expect, it, vi } from 'vitest';
import {
  createQueryClient,
  getStandupGetRunQueryKey,
  getThreadsListQueryKey,
  registerCatchUp,
  sessionStore,
} from '@/shared/api';
import { subscribeToStandupDay } from './live-day';

// The real module, watched: a test runs the catch-up it registered.
vi.mock('@/shared/api', { spy: true });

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
  vi.restoreAllMocks();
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
    /** All the reads on their way, or the first `count` of them. */
    answer: async (count = Infinity) => {
      for (const respond of waiting.splice(0, count)) respond();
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
  expect(server.reads).toBe(1);
  await vi.advanceTimersByTimeAsync(2_000);
  expect(server.reads).toBe(2);
  await answer();
  await vi.advanceTimersByTimeAsync(10_000);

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
  // An ordinary event keeps the pause.
  expect(server.reads).toBe(1);

  await vi.advanceTimersByTimeAsync(2_000);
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

  await answer();
  stop();
  await vi.advanceTimersByTimeAsync(10_000);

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

  await answer();
  sessionStore.setState({ accessToken: undefined });
  await vi.advanceTimersByTimeAsync(10_000);

  expect(server.reads).toBe(1);
});

/** Answers every read as soon as it is asked, one step of time after another. */
async function pass(ms: number, answer: () => Promise<void>) {
  for (let step = 0; step < ms; step += 100) {
    await vi.advanceTimersByTimeAsync(100);
    await answer();
  }
}

it('shares reads between fifty answers of one minute and shows the last one', async () => {
  const { server, emit, answer, shown } = open();
  for (let count = 1; count <= 50; count += 1) {
    server.answered = count;
    emit('thread:reply:new', replyIn());
    await pass(1_200, answer);
  }
  await pass(2_100, answer);

  // A pause of 1-2 s from the first event after a read, so at most one read per two answers or so.
  expect(server.reads).toBeGreaterThanOrEqual(20);
  expect(server.reads).toBeLessThanOrEqual(34);
  expect(shown()).toBe(50);
});

it('reads an answer that comes just after a read within two seconds', async () => {
  vi.spyOn(Math, 'random').mockReturnValue(0.999);
  const { server, emit, answer, shown } = open();
  server.answered = 1;
  emit('thread:reply:new', replyIn());
  await answer();

  server.answered = 2;
  emit('thread:reply:new', replyIn());
  await flush();
  expect(server.reads).toBe(1);
  await vi.advanceTimersByTimeAsync(2_000);
  await answer();

  expect(server.reads).toBe(2);
  expect(shown()).toBe(2);
});

it('reads at once again after a quiet time', async () => {
  const { server, emit, answer } = open();
  emit('thread:reply:new', replyIn());
  await answer();
  await vi.advanceTimersByTimeAsync(5_000);

  emit('thread:reply:new', replyIn());
  await flush();

  expect(server.reads).toBe(2);
});

it('spreads the catch-ups of a reconnect over a second and settles them after the read', async () => {
  vi.spyOn(Math, 'random').mockReturnValue(0.5);
  const { server, answer } = open();
  const register = vi.mocked(registerCatchUp);
  const settled = vi.fn();
  void register.mock.lastCall![0]().then(settled);

  await vi.advanceTimersByTimeAsync(499);
  expect(server.reads).toBe(0);
  await vi.advanceTimersByTimeAsync(1);
  expect(server.reads).toBe(1);
  expect(settled).not.toHaveBeenCalled();
  await answer();

  expect(settled).toHaveBeenCalled();
});

it('settles a catch-up whose page is closed before its read', async () => {
  vi.spyOn(Math, 'random').mockReturnValue(0.5);
  const { server, stop } = open();
  const settled = vi.fn();
  void vi.mocked(registerCatchUp).mock.lastCall![0]().then(settled);

  stop();
  await vi.advanceTimersByTimeAsync(1_000);

  expect(settled).toHaveBeenCalled();
  expect(server.reads).toBe(0);
});

it('starts no second read while a slow one is on its way', async () => {
  const { server, emit, answer, shown } = open();
  emit('thread:reply:new', replyIn());
  server.answered = 1;
  emit('thread:reply:new', replyIn());
  await vi.advanceTimersByTimeAsync(10_000);
  expect(server.reads).toBe(1);

  await answer();
  await answer();

  expect(server.reads).toBe(2);
  expect(shown()).toBe(1);
});

it('a reconnect gives up the first load, which may hang, and settles after its own read', async () => {
  const { server, answer, shown } = open({ loaded: false });
  await flush();
  const settled = vi.fn();
  void vi.mocked(registerCatchUp).mock.lastCall![0]().then(settled);
  server.answered = 1;
  await vi.advanceTimersByTimeAsync(1_000);
  expect(server.reads).toBe(2);
  // The first load: it saw the database before the reconnect, and shows nothing any more.
  await answer(1);
  expect(shown()).toBeUndefined();
  expect(settled).not.toHaveBeenCalled();
  await answer();

  expect(shown()).toBe(1);
  expect(settled).toHaveBeenCalled();
  await vi.advanceTimersByTimeAsync(10_000);
  expect(server.reads).toBe(2);
});

it('does not wait for a read from before the reconnect, which may hang (UL-1126)', async () => {
  const { server, emit, answer, shown } = open();
  emit('thread:reply:new', replyIn());
  await flush();
  expect(server.reads).toBe(1);
  const settled = vi.fn();
  const catchUp = vi.mocked(registerCatchUp).mock.lastCall![0];
  void catchUp().then(settled);
  await vi.advanceTimersByTimeAsync(1_000);
  expect(server.reads).toBe(2);
  // One more connect before the answer: one more read, and both wait for it.
  void catchUp().then(settled);
  server.answered = 1;
  await vi.advanceTimersByTimeAsync(1_000);
  expect(server.reads).toBe(3);
  await answer(2);
  expect(settled).not.toHaveBeenCalled();
  await answer();
  expect(settled).toHaveBeenCalledTimes(2);
  expect(shown()).toBe(1);
});

it('settles a reconnect during the first load when the page is closed meanwhile', async () => {
  const { server, answer, stop } = open({ loaded: false });
  await flush();
  const settled = vi.fn();
  void vi.mocked(registerCatchUp).mock.lastCall![0]().then(settled);
  await vi.advanceTimersByTimeAsync(1_000);

  stop();
  await answer();
  await vi.advanceTimersByTimeAsync(10_000);

  expect(settled).toHaveBeenCalled();
  expect(server.reads).toBe(2);
});

it('does not make a lost channel wait for the pause between reads', async () => {
  const { server, emit, answer } = open();
  emit('thread:reply:new', replyIn());
  await answer();
  emit('thread:reply:new', replyIn());
  await flush();
  expect(server.reads).toBe(1);

  emit('channel:removed', { channelIds: [channelId] });
  await flush();

  expect(server.reads).toBe(2);
});
