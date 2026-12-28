import { InfiniteQueryObserver } from '@tanstack/react-query';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  type GetThreadResponse,
  THREAD_REPLY_DELETED_EVENT,
  THREAD_REPLY_NEW_EVENT,
  THREAD_REPLY_UPDATED_EVENT,
  type ThreadReplyResponse,
} from '@app/contracts';
import {
  ApiError,
  createQueryClient,
  getSessionStamp,
  sessionStore,
  threadsList,
} from '@/shared/api';
import { startTestSession } from '@/shared/lib/testing';
import { noteMessageChange, READ_CHANGES_LIMIT, readUnderWay } from './message-copies';
import { appendTaskToMessage, applyTaskCreatedEvent } from './messages';
import { applyReactionChangedEvent } from './reactions';
import {
  applyAnswer,
  catchUpThread,
  loadThreadToEnd,
  selectThread,
  subscribeToThreadEvents,
  type ThreadData,
  threadQuery,
  threadQueryKey,
} from './thread';

vi.mock('@/shared/api', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/shared/api')>()),
  threadsList: vi.fn(),
  runCatchUp: vi.fn((task: () => Promise<void>) => task().catch(() => undefined)),
}));

const CHANNEL = '00000000-0000-7000-8000-000000000001';
const ROOT = '00000000-0000-7000-8000-000000000003';
const AT = '2026-12-10T10:00:00.000Z';
const KEY = threadQueryKey(CHANNEL, ROOT);
const PAGE = 3;

const idOf = (group: number, n: number) =>
  `00000000-0000-7000-8${String(group).padStart(3, '0')}-${String(n).padStart(12, '0')}`;
const TASK = { key: 'WEB-1', projectKey: 'WEB', title: 'Task', status: 'TODO' as const };

type Root = GetThreadResponse['root'];

const settle = () => new Promise<void>((resolve) => setImmediate(resolve));

/** A thread on the server, a client that has it open, and the requests between them. */
function createWorld(total: number) {
  const queryClient = createQueryClient({ retry: false });
  /** Every text names the session it was read in: another person's must never show. */
  let session = 1;
  const fields = { channelId: CHANNEL, authorId: idOf(9, 1), createdAt: AT };
  const live = { version: 1, editedAt: null, deletedAt: null, deletedByModerator: false };
  let root: Root = { ...fields, ...live, id: ROOT, seq: '1', clientMsgId: idOf(3, 1), body: 'v1' };
  const replies: ThreadReplyResponse[] = [];
  const addReply = () => {
    const threadSeq = replies.length + 1;
    const reply: ThreadReplyResponse = {
      ...fields,
      ...live,
      id: idOf(1, threadSeq),
      clientMsgId: idOf(2, threadSeq),
      parentId: ROOT,
      threadSeq,
      body: 'v1',
    };
    replies.push(reply);
    return reply;
  };
  for (let n = 0; n < total; n += 1) addReply();

  const summary = () => ({
    replyCount: replies.length,
    lastReplyAt: AT,
    recentReplierIds: [fields.authorId],
  });
  const sign = <T extends { body: string; deletedAt: string | null }>(message: T): T => ({
    ...message,
    body: message.deletedAt === null ? `${String(session)}: ${message.body}` : '',
  });
  const read = (after: number, limit: number): GetThreadResponse => ({
    root: { ...sign(root), ...(replies.length > 0 ? { thread: summary() } : {}) },
    replies: replies.slice(after, after + limit).map(sign),
    hasMore: after + limit < replies.length,
  });

  interface Request {
    /** The api reads the thread: at once when it is asked, and with this once more, later. */
    readAgain: () => void;
    answer: () => Promise<void>;
    fail: (error?: Error) => Promise<void>;
  }
  const requests: Request[] = [];
  vi.mocked(threadsList).mockImplementation((_channelId, _rootId, params) => {
    const after = Number(params?.afterThreadSeq ?? 0);
    const limit = Math.min(Number(params?.limit), PAGE);
    const { promise, resolve, reject } = Promise.withResolvers<GetThreadResponse>();
    let page = read(after, limit);
    const done = (finish: () => void) => {
      requests.splice(requests.indexOf(request), 1);
      finish();
      return settle();
    };
    const request: Request = {
      readAgain: () => {
        page = read(after, limit);
      },
      answer: () =>
        done(() => {
          resolve(page);
        }),
      fail: (error = new Error('failed')) =>
        done(() => {
          reject(error);
        }),
    };
    requests.push(request);
    return promise;
  });

  const handlers = new Map<string, (payload: unknown) => void>();
  const unsubscribe = subscribeToThreadEvents(CHANNEL, queryClient, {
    on: (event: string, handler: (payload: unknown) => void) => handlers.set(event, handler),
    off: (event: string) => handlers.delete(event),
  } as unknown as Parameters<typeof subscribeToThreadEvents>[2]);
  const emit = (event: string, payload: unknown) => handlers.get(event)?.(payload);

  const observe = () =>
    new InfiniteQueryObserver(queryClient, threadQuery(queryClient, CHANNEL, ROOT));
  let observer = observe();
  let close: (() => void) | undefined;

  /** The highest version the client was told of by an event or an answer, by message. */
  const told = new Map<string, number>();
  const tell = ({ id, version }: { id: string; version: number }) => {
    told.set(id, Math.max(version, told.get(id) ?? 0));
  };
  const change = (index: number, deleted: boolean) => {
    const old = replies[index];
    if (old?.deletedAt !== null) return undefined;
    const version = old.version + 1;
    const { tasks, ...rest } = old;
    const body = `v${String(version)}`;
    const changed = { ...rest, version, body, deletedAt: deleted ? AT : null };
    replies[index] = tasks && !deleted ? { ...changed, tasks } : changed;
    // An event and an answer carry no task plaques.
    return sign(changed);
  };

  const cached = () => queryClient.getQueryData<ThreadData>(KEY);
  const view = () => {
    const data = cached();
    return data ? selectThread(data) : null;
  };
  return {
    queryClient,
    unsubscribe,
    requests,
    replies,
    told,
    view,
    cached,
    get observer() {
      return observer;
    },
    /** What the server shows now, all of it. */
    truth: () => ({ ...read(0, Infinity) }),
    open: () => {
      if (!close) {
        // As a panel that is mounted anew.
        observer = observe();
        close = observer.subscribe(() => undefined);
      }
      return settle();
    },
    close: () => {
      close?.();
      close = undefined;
      return settle();
    },
    isOpen: () => close !== undefined,
    edit: (index: number, { heard = true, deleted = false } = {}) => {
      const reply = change(index, deleted);
      if (!reply || !heard) return;
      tell(reply);
      emit(deleted ? THREAD_REPLY_DELETED_EVENT : THREAD_REPLY_UPDATED_EVENT, { reply });
    },
    /** The own edit or delete of a reply; `answer` is called when its answer comes. */
    ownEdit: (index: number, deleted = false) => {
      const reply = change(index, deleted);
      const stamp = getSessionStamp();
      return (
        reply &&
        (() => {
          if (applyAnswer(queryClient, CHANNEL, reply, stamp)) tell(reply);
        })
      );
    },
    add: ({ heard = true } = {}) => {
      const reply = sign(addReply());
      if (heard) emit(THREAD_REPLY_NEW_EVENT, { reply, thread: summary() });
    },
    editRoot: ({ deleted = false, heard = true } = {}) => {
      if (root.deletedAt !== null) return;
      const version = root.version + 1;
      root = { ...root, version, body: `v${String(version)}`, deletedAt: deleted ? AT : null };
      if (!heard) return;
      tell(root);
      noteMessageChange(queryClient, CHANNEL, sign(root));
    },
    /** A task is made from a reply, or removed: the version stays, and the thread hears nothing. */
    toggleTask: (index: number) => {
      const old = replies[index];
      if (old?.deletedAt !== null) return;
      const { tasks, ...rest } = old;
      replies[index] = tasks ? rest : { ...rest, tasks: [TASK] };
    },
    /** A task is made from the root, here or by somebody else: the event and the answer both come. */
    makeTask: () => {
      root = { ...root, tasks: [...(root.tasks ?? []), TASK] };
      void applyTaskCreatedEvent(queryClient, CHANNEL, {
        workspaceSlug: 'team',
        channelId: CHANNEL,
        messageId: ROOT,
        task: TASK,
        version: 1,
      });
      void appendTaskToMessage(queryClient, CHANNEL, ROOT, TASK);
    },
    /** Somebody reacts to the root. */
    reactToRoot: () => {
      applyReactionChangedEvent(
        queryClient,
        CHANNEL,
        {
          channelId: CHANNEL,
          messageId: ROOT,
          actorId: idOf(9, 2),
          emoji: '👍',
          added: true,
          actorReacted: true,
          reactions: [{ emoji: '👍', count: 1 }],
        },
        idOf(9, 1),
      );
    },
    /** The task of the root is deleted; the thread hears nothing. */
    removeTask: () => {
      const { tasks, ...rest } = root;
      if (tasks) root = rest;
    },
    /** Signs out, and another person comes; they open the thread later. */
    changePerson: async () => {
      sessionStore.setState({ accessToken: undefined });
      close?.();
      close = undefined;
      queryClient.clear();
      session += 1;
      told.clear();
      startTestSession();
      await settle();
    },
    session: () => session,
  };
}

type World = ReturnType<typeof createWorld>;

const seqs = (world: World) => world.view()?.replies.map((reply) => reply.threadSeq);

/** Answers the requests under way and those that follow from them. */
async function answerAll(world: World) {
  for (let request = world.requests[0]; request; request = world.requests[0]) {
    await request.answer();
  }
  await settle();
}

beforeEach(() => {
  startTestSession();
});

afterEach(() => {
  vi.mocked(threadsList).mockReset();
});

/** Every way a page of replies comes into the cache. `at` is a reply that it brings. */
const LOADS = [
  { name: 'the first read', total: 3, at: 1, load: (world: World) => world.open() },
  {
    name: 'a re-read of all pages',
    total: 6,
    at: 1,
    prepare: async (world: World) => {
      await world.open();
      await answerAll(world);
      void world.observer.fetchNextPage();
      await answerAll(world);
    },
    load: (world: World) => world.queryClient.refetchQueries({ queryKey: KEY }),
  },
  {
    name: '"Load more", for a reply that is loaded',
    total: 6,
    at: 1,
    prepare: open,
    load: (world: World) => world.observer.fetchNextPage(),
  },
  {
    name: '"Load more", for a reply that it brings',
    total: 6,
    at: 4,
    prepare: open,
    load: (world: World) => world.observer.fetchNextPage(),
  },
  {
    name: 'the load to the end',
    total: 6,
    at: 4,
    prepare: open,
    load: (world: World) => loadThreadToEnd(world.queryClient, CHANNEL, ROOT),
  },
  {
    name: 'the catch-up after a reconnect',
    total: 2,
    at: 2,
    prepare: async (world: World) => {
      await open(world);
      world.add({ heard: false });
    },
    load: (world: World) => catchUpThread(world.queryClient, CHANNEL, ROOT),
  },
];

async function open(world: World) {
  await world.open();
  await answerAll(world);
}

describe.each(LOADS)('$name', ({ total, at, prepare, load }) => {
  async function start() {
    const world = createWorld(total);
    await prepare?.(world);
    void Promise.resolve(load(world)).catch(() => undefined);
    await settle();
    expect(world.requests).toHaveLength(1);
    return world;
  }

  it.each([
    {
      what: 'an edit',
      change: (world: World) => {
        world.edit(at);
      },
    },
    {
      what: 'a delete',
      change: (world: World) => {
        world.edit(at, { deleted: true });
      },
    },
    { what: 'the answer to an own edit', change: (world: World) => world.ownEdit(at)?.() },
    {
      what: 'an edit of the root',
      change: (world: World) => {
        world.editRoot();
      },
    },
    {
      what: 'a delete of the root',
      change: (world: World) => {
        world.editRoot({ deleted: true });
      },
    },
    {
      what: 'a task made from the root',
      change: (world: World) => {
        world.makeTask();
      },
    },
    {
      what: 'a task made from the root and an edit of it',
      change: (world: World) => {
        world.makeTask();
        world.editRoot();
      },
    },
    {
      // The panel shows no chips: a reaction only must not disturb the read or the task.
      what: 'a task made from the root and a reaction to it',
      change: (world: World) => {
        world.reactToRoot();
        world.makeTask();
        world.reactToRoot();
        expect(world.requests).toHaveLength(1);
      },
    },
  ])('keeps $what that comes while it is on its way', async ({ change }) => {
    const world = await start();
    change(world);
    await answerAll(world);

    expect(world.view()?.replies[at]).toEqual(world.truth().replies[at]);
    expect(world.view()?.root).toEqual(world.truth().root);
  });

  it('shows or counts a new reply that comes while it is on its way', async () => {
    const world = await start();
    world.add();
    await answerAll(world);

    expect(world.view()?.root.thread?.replyCount).toBe(world.replies.length);
    if (!world.observer.getCurrentResult().hasNextPage) {
      expect(seqs(world)).toEqual(world.replies.map((reply) => reply.threadSeq));
    }
  });

  it('brings nothing to the next person', async () => {
    const world = await start();
    world.edit(at);
    await world.changePerson();
    await world.open();
    // The new read first, then the late answer.
    await world.requests.at(-1)?.answer();
    await answerAll(world);

    expect(world.view()?.replies.every((reply) => reply.body.startsWith('2: '))).toBe(true);
    expect(world.view()?.replies[at] ?? world.replies[at]).toMatchObject({ version: 2 });
  });

  it('leaves nothing of the thread when it is refused, until a later read succeeds', async () => {
    const world = await start();
    await world.requests[0]?.fail(new ApiError(404, { code: 'message.not_found' }));
    expect(world.view()).toBeNull();
    // Written into the cache by nobody; the event asks whether the thread is open again.
    for (const request of [...world.requests]) await request.fail(new ApiError(404, {}));
    world.add();
    await settle();
    expect(world.view()).toBeNull();
    expect(world.requests).toHaveLength(1);
    await answerAll(world);

    expect(world.view()?.replies.length).toBeGreaterThan(0);
  });

  it('does not refuse the thread to the next person', async () => {
    const world = await start();
    const late = world.requests[0];
    await world.changePerson();
    await world.open();
    await world.requests.at(-1)?.answer();
    await late?.fail(new ApiError(404, {}));

    expect(world.view()).not.toBeNull();
  });

  it('does not bring back a thread that is gone from the cache', async () => {
    const world = await start();
    await world.close();
    world.queryClient.removeQueries({ queryKey: KEY });
    await answerAll(world);

    expect(world.cached()).toBeUndefined();
  });
});

describe('a task made from the root', () => {
  it('shows under it at once, and once for the event and the own answer', async () => {
    const world = createWorld(6);
    await open(world);
    void world.observer.fetchNextPage();
    await answerAll(world);
    world.makeTask();
    expect(world.requests).toEqual([]);
    expect(world.cached()?.pages.map((page) => page.root.tasks)).toEqual([[TASK], [TASK]]);
  });

  it('goes with the next read once the task is deleted', async () => {
    const world = createWorld(3);
    await open(world);
    world.makeTask();
    world.removeTask();
    void world.observer.refetch();
    await answerAll(world);
    expect(world.view()?.root).toEqual(world.truth().root);
  });

  it('brings nothing back into a refused thread', async () => {
    const world = createWorld(3);
    await open(world);
    void world.observer.refetch();
    await settle();
    await world.requests[0]!.fail(new ApiError(404, { code: 'message.not_found' }));
    world.makeTask();
    expect(world.cached()).toBeUndefined();
  });

  it('is not remembered past the read or the session', async () => {
    const world = createWorld(3);
    void world.open();
    await settle();
    world.makeTask();
    const { tasks } = readUnderWay(world.queryClient, KEY)!;
    expect(tasks()).toHaveLength(2);
    sessionStore.setState({ accessToken: undefined });
    expect(tasks()).toEqual([]);
  });
});

describe('the memory of a read', () => {
  const kept = (world: World) => readUnderWay(world.queryClient, KEY)?.changes().length ?? 0;

  async function reading() {
    const world = createWorld(6);
    await open(world);
    void world.observer.fetchNextPage();
    await settle();
    world.edit(4);
    world.edit(4);
    world.edit(5);
    const foreign: ThreadReplyResponse = { ...world.replies[0]!, id: 'x', parentId: 'y' };
    noteMessageChange(world.queryClient, CHANNEL, foreign);
    expect(kept(world)).toBe(2);
    return world;
  }

  it.each([
    { end: 'its answer', act: (world: World) => world.requests[0]!.answer() },
    { end: 'its failure', act: (world: World) => world.requests[0]!.fail() },
    { end: 'closing the thread', act: (world: World) => world.close() },
    { end: 'the end of the session', act: (world: World) => world.changePerson() },
    {
      end: 'the loss of the channel',
      act: async (world: World) => {
        world.queryClient.removeQueries({ queryKey: KEY });
        await settle();
      },
    },
  ])('is emptied by $end', async ({ act }) => {
    const world = await reading();
    const { changes } = readUnderWay(world.queryClient, KEY)!;
    await act(world);

    expect(changes()).toEqual([]);
    expect(readUnderWay(world.queryClient, KEY)).toBeUndefined();
    world.edit(4);
    expect(changes()).toEqual([]);
  });

  it('is emptied by the end of the session even before the cache is cleared', async () => {
    const world = await reading();
    sessionStore.setState({ accessToken: undefined });
    expect(kept(world)).toBe(0);
  });

  it('of a load outside the query ends with it, answered or failed', async () => {
    const world = createWorld(6);
    await open(world);
    void loadThreadToEnd(world.queryClient, CHANNEL, ROOT);
    await answerAll(world);
    void catchUpThread(world.queryClient, CHANNEL, ROOT).catch(() => undefined);
    await settle();
    await world.requests[0]!.fail();
    const asked = vi.fn();
    noteMessageChange(world.queryClient, CHANNEL, {
      ...world.replies[0]!,
      id: 'x',
      // Whoever still follows the thread looks whether the message is in it.
      get parentId() {
        asked();
        return ROOT;
      },
    });

    expect(asked).not.toHaveBeenCalled();
  });

  it('lasts through every page of a re-read, and a second read has its own', async () => {
    const world = createWorld(6);
    await open(world);
    void world.observer.fetchNextPage();
    await answerAll(world);
    void world.observer.refetch();
    await settle();
    await world.requests[0]!.answer();
    world.edit(1);
    const { changes } = readUnderWay(world.queryClient, KEY)!;
    expect(changes()).toHaveLength(1);

    void world.observer.refetch();
    await settle();
    expect(changes()).toEqual([]);
    expect(kept(world)).toBe(0);
    await answerAll(world);
    expect(world.view()?.replies).toEqual(world.truth().replies);
  });

  it.each([
    { name: 'a read by the query', load: (world: World) => world.observer.fetchNextPage() },
    {
      name: 'the load to the end',
      load: (world: World) =>
        loadThreadToEnd(world.queryClient, CHANNEL, ROOT).catch(() => undefined),
    },
  ])(
    'is limited: with more changes than it holds, $name brings nothing and is followed by another',
    async ({ load }) => {
      const world = createWorld(6);
      await open(world);
      void load(world);
      await settle();
      world.edit(4, { deleted: true });
      for (let n = 0; n < READ_CHANGES_LIMIT; n += 1) {
        noteMessageChange(world.queryClient, CHANNEL, {
          ...world.replies[0]!,
          id: `other ${String(n)}`,
        });
      }
      expect(kept(world)).toBeLessThanOrEqual(READ_CHANGES_LIMIT);
      await world.requests[0]!.answer();
      await vi.waitFor(() => {
        expect(world.requests).toHaveLength(1);
      });
      expect(seqs(world)).toEqual([1, 2, 3]);
      await answerAll(world);

      void world.observer.fetchNextPage();
      await answerAll(world);
      expect(world.view()?.replies[4]?.deletedAt).toBe(AT);
    },
  );
});

describe('two loads at once', () => {
  it('keep what the other one has brought', async () => {
    const world = createWorld(8);
    await open(world);
    void world.queryClient.refetchQueries({ queryKey: KEY });
    void loadThreadToEnd(world.queryClient, CHANNEL, ROOT);
    await settle();
    const [reread] = world.requests;
    await world.requests[1]!.answer();
    await world.requests[1]!.answer();
    expect(seqs(world)).toHaveLength(8);

    await reread!.answer();

    expect(seqs(world)).toEqual([1, 2, 3, 4, 5, 6, 7, 8]);
    expect(world.observer.getCurrentResult().hasNextPage).toBe(false);
  });

  it('hold a page once that both have asked for', async () => {
    const world = createWorld(8);
    await open(world);
    void world.observer.fetchNextPage();
    void loadThreadToEnd(world.queryClient, CHANNEL, ROOT);
    await settle();
    const [more] = world.requests;
    await world.requests[1]!.answer();
    await world.requests[1]!.answer();
    await more!.answer();

    expect(world.cached()?.pageParams).toEqual([0, 3, 6]);
    expect(seqs(world)).toEqual([1, 2, 3, 4, 5, 6, 7, 8]);
    expect(world.observer.getCurrentResult().hasNextPage).toBe(false);
  });
});

describe('an older answer that comes after a newer one', () => {
  it('to a re-read does not undo what a catch-up has brought', async () => {
    const world = createWorld(2);
    await open(world);
    world.add({ heard: false });
    void world.observer.refetch();
    void catchUpThread(world.queryClient, CHANNEL, ROOT);
    await settle();
    const [older, newer] = world.requests;
    world.edit(2, { heard: false });
    world.editRoot({ heard: false });
    newer!.readAgain();
    await newer!.answer();
    expect(world.view()).toMatchObject({ root: { version: 2 }, replies: [{}, {}, { version: 2 }] });

    await older!.answer();

    expect(world.view()?.replies).toEqual(world.truth().replies);
    expect(world.view()?.root).toEqual(world.truth().root);
  });

  it('for the same page keeps the newer copies and the replies after it', async () => {
    const world = createWorld(5);
    await open(world);
    void world.observer.fetchNextPage();
    void loadThreadToEnd(world.queryClient, CHANNEL, ROOT);
    await settle();
    const [older, newer] = world.requests;
    world.edit(3, { heard: false });
    newer!.readAgain();
    await newer!.answer();
    world.add();
    expect(seqs(world)).toEqual([1, 2, 3, 4, 5, 6]);

    await older!.answer();

    expect(world.view()?.replies).toEqual(world.truth().replies);
  });
});

it('a catch-up keeps an edit that came while the thread had more to load', async () => {
  const world = createWorld(2);
  await open(world);
  world.add({ heard: false });
  void catchUpThread(world.queryClient, CHANNEL, ROOT);
  await settle();
  // An edited reply past the loaded pages is not put into the cache. The next read ends before it.
  const whole = world.cached()!;
  world.queryClient.setQueryData<ThreadData>(KEY, {
    ...whole,
    pages: whole.pages.map((page) => ({ ...page, hasMore: true })),
  });
  world.edit(2);
  world.queryClient.setQueryData<ThreadData>(KEY, whole);
  expect(seqs(world)).toEqual([1, 2]);

  await answerAll(world);

  expect(world.view()?.replies).toEqual(world.truth().replies);
});

describe('a live reply past a hole', () => {
  it('stays while the hole is being loaded, and its page brings a newer copy of it', async () => {
    const world = createWorld(3);
    await open(world);
    for (let n = 4; n < 9; n += 1) world.add({ heard: false });
    world.add();
    await settle();
    // The catch-up for the hole does not get through.
    await world.requests[0]!.fail();
    expect(seqs(world)).toEqual([1, 2, 3, 9]);
    world.edit(8, { heard: false });

    void world.observer.fetchNextPage();
    await answerAll(world);
    expect(seqs(world)).toEqual([1, 2, 3, 4, 5, 6, 9]);
    expect(world.view()?.replies.at(-1)?.version).toBe(1);

    void world.observer.fetchNextPage();
    await answerAll(world);
    expect(world.view()?.replies).toEqual(world.truth().replies);
  });
});

describe('the root of a cached thread', () => {
  it('takes no older copy, and none once the channel is closed', async () => {
    const world = createWorld(1);
    await open(world);
    const { root } = world.truth();
    world.editRoot();
    expect(world.view()?.root.version).toBe(2);
    noteMessageChange(world.queryClient, CHANNEL, root);
    expect(world.view()?.root.version).toBe(2);

    world.unsubscribe();
    world.editRoot();
    expect(world.view()?.root.version).toBe(2);
  });
});

describe('copies of the same version', () => {
  it('let a removed task go with a re-read, and an edit keeps the one there is', async () => {
    const world = createWorld(2);
    world.toggleTask(0);
    await open(world);
    world.edit(0);
    expect(world.view()?.replies[0]).toMatchObject({ version: 2, tasks: [TASK] });

    world.toggleTask(0);
    void world.observer.refetch();
    await answerAll(world);

    expect(world.view()?.replies[0]?.tasks).toBeUndefined();
  });

  it('take the task that a catch-up brings', async () => {
    const world = createWorld(1);
    await open(world);
    world.add({ heard: false });
    void catchUpThread(world.queryClient, CHANNEL, ROOT);
    await settle();
    world.toggleTask(1);
    world.requests[0]!.readAgain();
    await answerAll(world);

    expect(world.view()?.replies[1]?.tasks).toEqual([TASK]);
  });
});

describe('any order of loads and events', () => {
  /** A small seeded generator (mulberry32): the same runs every time. */
  function createRandom(seed: number) {
    let state = seed;
    const next = () => {
      state = (state + 0x6d2b79f5) | 0;
      let t = Math.imul(state ^ (state >>> 15), 1 | state);
      t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
      return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
    };
    return { below: (n: number) => Math.floor(next() * n), chance: (p: number) => next() < p };
  }

  async function run(seed: number) {
    const random = createRandom(seed);
    const world = createWorld(random.below(9));
    const answers: (() => void)[] = [];
    const steps: string[] = [];
    /** What the reader has seen last, by message. */
    const seen = new Map<string, number>();
    let count = 0;
    let isGone = true;
    const heard = () => ({ heard: random.chance(0.85) });
    const quietly = (promise: Promise<unknown>) => void promise.catch(() => undefined);
    const forget = () => {
      seen.clear();
      count = 0;
      isGone = true;
    };

    /** Plain comparisons: thousands of `expect` calls would take most of the time. */
    const assert = (holds: boolean, what: string) => {
      if (!holds) throw new Error(`${what} (seed ${String(seed)}: ${steps.join(', ')})`);
    };
    const check = () => {
      const view = world.view();
      if (isGone) assert(view === null, 'a thread that is gone came back');
      if (!view) return;
      for (const { id, version, body, deletedAt } of [view.root, ...view.replies]) {
        const known = Math.max(world.told.get(id) ?? 0, seen.get(id) ?? 0);
        assert(version >= known, `an older copy: ${String(version)} after ${String(known)}`);
        // Exactly what the server had in that version, for this person.
        const text = deletedAt === null ? `${String(world.session())}: v${String(version)}` : '';
        assert(body === text, `the text "${body}" instead of "${text}"`);
        seen.set(id, version);
      }
      const shown = view.replies.map((reply) => reply.threadSeq);
      assert(
        shown.every((seq, index) => index === 0 || seq > (shown[index - 1] ?? 0)),
        'a reply twice or out of order',
      );
      const replyCount = view.root.thread?.replyCount ?? 0;
      assert(replyCount >= Math.max(count, shown.at(-1) ?? 0), 'the count went back');
      assert(replyCount <= world.replies.length, 'the count is too high');
      count = replyCount;
      // A reply that is counted and not shown can still be loaded.
      const isQuiet = world.requests.length === 0 && world.isOpen();
      if (isQuiet && !world.observer.getCurrentResult().hasNextPage) {
        assert(shown.length === replyCount, 'a counted reply is hidden');
      }
    };

    const actions: Record<string, () => unknown> = {
      open: () => {
        isGone = false;
        return world.open();
      },
      close: () => world.close(),
      reread: () => {
        if (world.isOpen()) quietly(world.observer.refetch());
      },
      more: () => {
        if (world.isOpen() && world.observer.getCurrentResult().hasNextPage) {
          quietly(world.observer.fetchNextPage());
        }
      },
      toEnd: () => {
        quietly(loadThreadToEnd(world.queryClient, CHANNEL, ROOT));
      },
      catchUp: () => {
        quietly(catchUpThread(world.queryClient, CHANNEL, ROOT));
      },
      edit: () => {
        world.edit(random.below(world.replies.length), heard());
      },
      delete: () => {
        world.edit(random.below(world.replies.length), { ...heard(), deleted: true });
      },
      ownEdit: () => {
        const answer = world.ownEdit(random.below(world.replies.length), random.chance(0.3));
        if (answer) answers.push(answer);
      },
      ownAnswer: () => answers.splice(random.below(answers.length), 1)[0]?.(),
      add: () => {
        world.add(heard());
      },
      root: () => {
        world.editRoot({ deleted: random.chance(0.1), ...heard() });
      },
      task: () => {
        world.toggleTask(random.below(world.replies.length));
      },
      readAgain: () => world.requests[random.below(world.requests.length)]?.readAgain(),
      answer: () => world.requests[random.below(world.requests.length)]?.answer(),
      fail: () => world.requests[random.below(world.requests.length)]?.fail(),
      lose: async () => {
        await world.close();
        world.queryClient.removeQueries({ queryKey: KEY });
        forget();
      },
      person: async () => {
        await world.changePerson();
        forget();
      },
    };
    // Loads, events and answers come often; the ends of a thread or a session seldom.
    const often = ['edit', 'delete', 'add', 'root', 'ownEdit', 'ownAnswer', 'more', 'reread'];
    const names = [
      ...Object.keys(actions),
      ...often,
      'answer',
      'answer',
      'answer',
      'answer',
      'open',
    ].filter((name) => !['lose', 'person', 'close', 'fail'].includes(name) || random.chance(0.4));

    steps.push('open');
    await actions.open?.();
    for (let step = 0; step < 24; step += 1) {
      const name = names[random.below(names.length)] ?? 'answer';
      steps.push(name);
      await actions[name]?.();
      await settle();
      check();
    }

    // In the end a reader who loads everything sees what the server has.
    steps.push('end');
    isGone = false;
    await world.open();
    await answerAll(world);
    check();
    quietly(world.observer.refetch());
    await answerAll(world);
    for (let n = 0; n < 20 && world.observer.getCurrentResult().hasNextPage; n += 1) {
      quietly(world.observer.fetchNextPage());
      await answerAll(world);
    }
    const { root, replies } = world.truth();
    expect(world.view(), `seed ${String(seed)}: ${steps.join(', ')}`).toEqual({ root, replies });
    await world.close();
  }

  it('never shows an older copy, a deleted text or a wrong count, and hides no reply', async () => {
    for (let seed = 1; seed <= 300; seed += 1) await run(seed);
    // About half a second; the limit is for a machine that is busy with much else.
  }, 30_000);
});

it('a refused catch-up has the open thread read again: it may be older than the access', async () => {
  const world = createWorld(2);
  await open(world);
  void catchUpThread(world.queryClient, CHANNEL, ROOT).catch(() => undefined);
  await settle();
  await world.requests[0]?.fail(new ApiError(403, {}));

  expect(world.view()).toBeNull();
  expect(world.requests).toHaveLength(1);
  await answerAll(world);
  expect(seqs(world)).toEqual([1, 2]);
});

it.each(['a reconnect', 'a new reply'])(
  'a refused thread is asked for again by %s after a read that failed otherwise',
  async (what) => {
    const world = createWorld(2);
    await open(world);
    void world.queryClient.invalidateQueries({ queryKey: KEY });
    await world.requests[0]?.fail(new ApiError(404, {}));
    void world.queryClient.invalidateQueries({ queryKey: KEY });
    await world.requests[0]?.fail(new ApiError(500, {}));
    // By itself it asks nothing: no loop.
    expect(world.requests).toHaveLength(0);

    if (what === 'a new reply') world.add();
    else void catchUpThread(world.queryClient, CHANNEL, ROOT);
    await settle();
    expect(world.requests).toHaveLength(1);
    await answerAll(world);

    expect(seqs(world)).toEqual(world.replies.map((reply) => reply.threadSeq));
  },
);
